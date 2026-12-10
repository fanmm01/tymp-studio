package engine

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// daemonProc holds immutable pipes for one persistent `tymp2musicxml -daemon` child so
// I/O goroutines never race with Engine.daemon resets on cancel/timeout.
type daemonProc struct {
	cmd        *exec.Cmd
	stdin      io.WriteCloser
	stdoutPipe io.ReadCloser
	stdout     *bufio.Reader
	stderr     *tailBuffer
}

func (d *daemonProc) shutdown() {
	if d == nil {
		return
	}
	if d.stdin != nil {
		_ = d.stdin.Close()
	}
	if d.stdoutPipe != nil {
		_ = d.stdoutPipe.Close()
	}
	if d.cmd != nil && d.cmd.Process != nil {
		_ = d.cmd.Process.Kill()
	}
}

func (d *daemonProc) wait() {
	if d != nil && d.cmd != nil {
		_ = d.cmd.Wait()
	}
}

func (d *daemonProc) stderrString() string {
	if d == nil || d.stderr == nil {
		return ""
	}
	return strings.TrimSpace(d.stderr.String())
}

// ValidateMeter enforces the fixed 1/16 column grid invariant across Go & C entry points:
// den in {1,2,4,8,16,32}, 1 <= num <= 64, and (16 * num) % den == 0 (rejects e.g. 5/32 = 2.5 cols).
func ValidateMeter(beats, beatType int) error {
	if beats < 1 || beats > 64 {
		return fmt.Errorf("无效拍号分子 %d（须在 1..64 之间）", beats)
	}
	switch beatType {
	case 1, 2, 4, 8, 16, 32:
	default:
		return fmt.Errorf("无效拍号分母 %d（仅支持 1/2/4/8/16/32）", beatType)
	}
	if (16*beats)%beatType != 0 {
		return fmt.Errorf("拍号 %d/%d 每小节为 %.1f 列，当前 1/16 网格仅支持整数列拍号（如偶数分子 /32 或改用 /16）",
			beats, beatType, 16.0*float64(beats)/float64(beatType))
	}
	return nil
}

type Engine struct {
	coreDir string

	mu     sync.Mutex
	daemon *daemonProc

	instOnce sync.Once
	instJSON json.RawMessage
	instErr  error
}

type NewScoreSpec struct {
	Title       string           `json:"title"`
	Author      string           `json:"author"`
	Key         string           `json:"key"`     // e.g. "C", "G", "#Fm"
	Beats       int              `json:"beats"`   // e.g. 4
	BeatType    int              `json:"beatType"` // e.g. 4
	Tempo       float64          `json:"tempo"`   // e.g. 120
	Accu        int              `json:"accu"`    // cols per quarter, default 4
	Measures    int              `json:"measures"` // ruler width in measures, default 16
	Harmonies    int           `json:"harmonies"`
	MelodyOct    int           `json:"melodyOct"`
	AboveAuxRows int           `json:"aboveAuxRows,omitempty"` // default 1, clamped 1..4 (extensible stacked above-aux rows)
	Tuning       [6]string     `json:"tuning"`                 // empty => standard E2..E4
	Instruments  []NewInstSpec `json:"instruments"`
}

type NewInstSpec struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Program int    `json:"program"`
	Octave  int    `json:"octave"`
}

func binName(base string) string {
	if runtime.GOOS == "windows" {
		return base + ".exe"
	}
	return base
}

func FindCoreDir(hint string) string {
	if strings.EqualFold(strings.TrimSpace(hint), "none") {
		return ""
	}
	candidates := []string{hint}
	if exe, err := os.Executable(); err == nil {
		ed := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(ed, "core"),
			filepath.Join(ed, "..", "core"),
			filepath.Join(ed, "..", "..", "core"),
		)
	}
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(wd, "core"),
			filepath.Join(wd, "..", "core"),
			filepath.Join(wd, "..", "..", "core"),
		)
	}
	for _, c := range candidates {
		if c == "" {
			continue
		}
		if _, err := os.Stat(filepath.Join(c, binName("tymp2musicxml"))); err == nil {
			abs, err := filepath.Abs(c)
			if err == nil {
				return abs
			}
			return c
		}
	}
	return hint
}

func New(coreDir string) *Engine {
	return &Engine{coreDir: FindCoreDir(coreDir)}
}

func (e *Engine) BinPath(base string) string {
	if e.coreDir == "" {
		return ""
	}
	return filepath.Join(e.coreDir, binName(base))
}

// HasCore reports whether the primary C99 parser binary is present without spawning a daemon.
func (e *Engine) HasCore() bool {
	if e == nil || e.coreDir == "" {
		return false
	}
	_, err := os.Stat(e.BinPath("tymp2musicxml"))
	return err == nil
}

func (e *Engine) startDaemonLocked() (*daemonProc, error) {
	if e.daemon != nil && e.daemon.cmd != nil && e.daemon.cmd.Process != nil {
		return e.daemon, nil
	}
	exe := e.BinPath("tymp2musicxml")
	if _, err := os.Stat(exe); err != nil {
		return nil, fmt.Errorf("missing C core binary %s: %w", exe, err)
	}
	cmd := exec.Command(exe, "-daemon")
	hideWindow(cmd)
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		_ = in.Close()
		return nil, err
	}
	tb := &tailBuffer{limit: 4096}
	cmd.Stderr = tb
	if err := cmd.Start(); err != nil {
		_ = in.Close()
		_ = out.Close()
		return nil, err
	}
	dp := &daemonProc{
		cmd:        cmd,
		stdin:      in,
		stdoutPipe: out,
		stdout:     bufio.NewReaderSize(out, 1<<20),
		stderr:     tb,
	}
	e.daemon = dp
	return dp, nil
}

func (e *Engine) resetDaemonLocked(dp *daemonProc, done <-chan struct{}) {
	if dp == nil {
		dp = e.daemon
	}
	if dp == e.daemon {
		e.daemon = nil
	}
	if dp == nil {
		return
	}
	dp.shutdown()
	if done != nil {
		// Wait for in-flight I/O goroutine to observe closed pipe and exit before reaping cmd
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
	dp.wait()
}

type tailBuffer struct {
	mu    sync.Mutex
	buf   []byte
	limit int
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.limit {
		t.buf = append([]byte(nil), t.buf[len(t.buf)-t.limit:]...)
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}

func (e *Engine) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.daemon != nil && e.daemon.stdin != nil {
		_, _ = io.WriteString(e.daemon.stdin, "-1 0\n")
	}
	e.resetDaemonLocked(e.daemon, nil)
}

// ParseAST sends raw UTF-8 .tymp text to the persistent C daemon and returns raw JSON AST.
func (e *Engine) ParseAST(ctx context.Context, text string, nolyrics bool) (json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	for attempt := 0; attempt < 2; attempt++ {
		dp, err := e.startDaemonLocked()
		if err != nil {
			return nil, err
		}
		nl := 0
		if nolyrics {
			nl = 1
		}
		raw := []byte(text)
		hdr := fmt.Sprintf("%d %d\n", len(raw), nl)

		type resp struct {
			line []byte
			err  error
		}
		ch := make(chan resp, 1)
		done := make(chan struct{})
		// Capture immutable local pipe references (never read mutable e.daemon fields inside goroutine)
		stdin := dp.stdin
		stdout := dp.stdout
		go func() {
			defer close(done)
			if _, err := io.WriteString(stdin, hdr); err != nil {
				ch <- resp{err: err}
				return
			}
			if len(raw) > 0 {
				if _, err := stdin.Write(raw); err != nil {
					ch <- resp{err: err}
					return
				}
			}
			line, err := stdout.ReadBytes('\n')
			ch <- resp{line: line, err: err}
		}()

		timer := time.NewTimer(15 * time.Second)
		select {
		case <-ctx.Done():
			timer.Stop()
			e.resetDaemonLocked(dp, done)
			return nil, ctx.Err()
		case <-timer.C:
			detail := dp.stderrString()
			e.resetDaemonLocked(dp, done)
			if detail != "" {
				return nil, fmt.Errorf("C core AST parse timed out (%s)", detail)
			}
			return nil, errors.New("C core AST parse timed out")
		case r := <-ch:
			timer.Stop()
			<-done
			if r.err != nil {
				detail := dp.stderrString()
				e.resetDaemonLocked(dp, nil)
				if attempt == 0 {
					continue
				}
				if detail != "" {
					return nil, fmt.Errorf("C core daemon failed: %w (%s)", r.err, detail)
				}
				return nil, fmt.Errorf("C core daemon failed: %w", r.err)
			}
			trimmed := bytes.TrimSpace(r.line)
			if len(trimmed) == 0 || trimmed[0] != '{' {
				detail := dp.stderrString()
				e.resetDaemonLocked(dp, nil)
				if detail != "" {
					return nil, fmt.Errorf("invalid AST response from C core (%s)", detail)
				}
				return nil, fmt.Errorf("invalid AST response from C core")
			}
			return json.RawMessage(trimmed), nil
		}
	}
	return nil, errors.New("C core daemon failed after retry")
}

func (e *Engine) ListInstruments() (json.RawMessage, error) {
	e.instOnce.Do(func() {
		cmd := exec.Command(e.BinPath("tymp2musicxml"), "-list-instruments")
		hideWindow(cmd)
		out, err := cmd.Output()
		if err != nil {
			e.instErr = err
			return
		}
		e.instJSON = json.RawMessage(bytes.TrimSpace(out))
	})
	return e.instJSON, e.instErr
}

func (e *Engine) ExportMusicXML(ctx context.Context, srcPath, dstPath string, nolyrics, dumpExpanded, verbose bool) (string, error) {
	args := []string{srcPath, dstPath}
	if nolyrics {
		args = append(args, "-nolyrics")
	}
	if !dumpExpanded {
		args = append(args, "-nodump")
	}
	if verbose {
		args = append(args, "-v")
	}
	cmd := exec.CommandContext(ctx, e.BinPath("tymp2musicxml"), args...)
	hideWindow(cmd)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return stderr.String(), fmt.Errorf("tymp2musicxml failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return stderr.String(), nil
}

func (e *Engine) ImportMusicXML(ctx context.Context, xmlPath, outTymp string, parts string) (string, error) {
	args := []string{xmlPath, outTymp}
	if strings.TrimSpace(parts) != "" {
		args = append(args, "-p", strings.TrimSpace(parts))
	}
	cmd := exec.CommandContext(ctx, e.BinPath("musicxml2tymp"), args...)
	hideWindow(cmd)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return out.String(), fmt.Errorf("musicxml2tymp failed: %w (%s)", err, strings.TrimSpace(out.String()))
	}
	return out.String(), nil
}

// RunTool executes tympTools subcommand against in-memory text (via temp file) and returns the updated .tymp text.
func (e *Engine) RunToolOnText(ctx context.Context, content string, subcmd string, extraArgs ...string) (string, string, error) {
	tmpDir, err := os.MkdirTemp("", "tymptool-*")
	if err != nil {
		return "", "", err
	}
	defer os.RemoveAll(tmpDir)
	inF := filepath.Join(tmpDir, "in.tymp")
	outF := filepath.Join(tmpDir, "out.tymp")
	if err := os.WriteFile(inF, []byte(content), 0o644); err != nil {
		return "", "", err
	}
	args := append([]string{subcmd, inF}, extraArgs...)
	args = append(args, "-o", outF)
	cmd := exec.CommandContext(ctx, e.BinPath("tympTools"), args...)
	hideWindow(cmd)
	var logBuf bytes.Buffer
	cmd.Stdout = &logBuf
	cmd.Stderr = &logBuf
	if err := cmd.Run(); err != nil {
		return "", logBuf.String(), fmt.Errorf("tympTools %s failed: %w (%s)", subcmd, err, strings.TrimSpace(logBuf.String()))
	}
	b, err := os.ReadFile(outF)
	if err != nil {
		return "", logBuf.String(), err
	}
	return string(b), strings.TrimSpace(logBuf.String()), nil
}

// GenerateNewScore builds a clean, spec-compliant .tymp template matching rule.md & newfileMaker_full0_1.
func GenerateNewScore(spec NewScoreSpec) string {
	if strings.TrimSpace(spec.Title) == "" {
		spec.Title = "Untitled Score"
	}
	if strings.TrimSpace(spec.Author) == "" {
		spec.Author = "Composer"
	}
	if strings.TrimSpace(spec.Key) == "" {
		spec.Key = "C"
	}
	if spec.Beats <= 0 {
		spec.Beats = 4
	}
	if spec.BeatType <= 0 {
		spec.BeatType = 4
	}
	if spec.Tempo <= 0 {
		spec.Tempo = 120
	}
	if spec.Accu <= 0 {
		spec.Accu = 4
	}
	if spec.Measures <= 0 {
		spec.Measures = 16
	}
	if spec.MelodyOct <= 0 || spec.MelodyOct > 8 {
		spec.MelodyOct = 4
	}
	aboveAux := spec.AboveAuxRows
	if aboveAux <= 0 {
		aboveAux = 1
	}
	if aboveAux > 4 {
		aboveAux = 4
	}
	std := [6]string{"E2", "A2", "D3", "G3", "B3", "E4"}
	for i := 0; i < 6; i++ {
		if strings.TrimSpace(spec.Tuning[i]) == "" {
			spec.Tuning[i] = std[i]
		}
	}
	if len(spec.Instruments) == 0 {
		spec.Instruments = []NewInstSpec{{ID: "PNO", Name: "Acoustic Grand Piano", Program: 1, Octave: 4}}
	}

	gt := fmt.Sprintf("&gt: {a=%s,b=%s,c=%s,d=%s,e=%s,f=%s}",
		spec.Tuning[0], spec.Tuning[1], spec.Tuning[2], spec.Tuning[3], spec.Tuning[4], spec.Tuning[5])
	tempoStr := fmt.Sprintf("%g", spec.Tempo)
	firstHead := fmt.Sprintf("{ |%d/%d |=%s |vb%s %s}", spec.Beats, spec.BeatType, spec.Key, tempoStr, gt)

	chaBef := 64
	if len(firstHead)+2 > chaBef {
		chaBef = ((len(firstHead) + 5) / 4) * 4
	}
	for i, ins := range spec.Instruments {
		oct := ins.Octave
		if oct <= 0 {
			oct = 4
		}
		h := fmt.Sprintf("(Accomponiment#%d:%s<%s; >%d", i, ins.ID, ins.Name, oct)
		if len(h)+2 > chaBef {
			chaBef = ((len(h) + 5) / 4) * 4
		}
	}
	pad := func(h, m string) string {
		if len(h) < chaBef {
			h += strings.Repeat(" ", chaBef-len(h))
		}
		return h + "||" + m + "\n"
	}

	mcols := (16 * spec.Beats) / spec.BeatType
	if mcols < 1 {
		mcols = 16
	}
	beatCols := mcols / spec.Beats
	if mcols%spec.Beats != 0 || beatCols < 1 {
		beatCols = spec.Accu * 4 / spec.BeatType
		if beatCols < 1 {
			beatCols = 1
		}
	}
	var ruler strings.Builder
	for m := 0; m < spec.Measures; m++ {
		for c := 0; c < mcols; c++ {
			if c == 0 {
				ruler.WriteByte('|')
			} else if c%beatCols == 0 {
				ruler.WriteByte('.')
			} else {
				ruler.WriteByte(' ')
			}
		}
	}
	rulerStr := ruler.String()

	var instNames []string
	for _, ins := range spec.Instruments {
		instNames = append(instNames, ins.ID)
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("%s by %s\n", spec.Title, spec.Author))
	sb.WriteString(fmt.Sprintf("instruments: %s\n", strings.Join(instNames, ", ")))
	sb.WriteString(pad("#timestamp:", rulerStr))
	sb.WriteString(pad(firstHead, ""))
	sb.WriteString(pad("chords,eg.C,Am,Bmin7:", ""))
	for a := 0; a < aboveAux; a++ {
		sb.WriteString(pad("", ""))
	}
	sb.WriteString(pad(fmt.Sprintf("/*LV.pitch range of 1st note:*/ >%d", spec.MelodyOct), ""))
	sb.WriteString(pad("", ""))
	sb.WriteString(pad("/*lyrics*/", ""))
	for h := 0; h < spec.Harmonies; h++ {
		for a := 0; a < aboveAux; a++ {
			sb.WriteString(pad("", ""))
		}
		sb.WriteString(pad("[/*Harmony*/", ""))
		sb.WriteString(pad("", ""))
		sb.WriteString(pad("/*lyrics*/", ""))
	}
	sb.WriteString(pad("#timestamp:", rulerStr))
	for i, ins := range spec.Instruments {
		oct := ins.Octave
		if oct <= 0 {
			oct = 4
		}
		id := ins.ID
		if id == "" {
			id = fmt.Sprintf("INST%d", i+1)
		}
		name := ins.Name
		if name == "" {
			name = id
		}
		h := fmt.Sprintf("(Accomponiment#%d:%s<%s; >%d", i, id, name, oct)
		for a := 0; a < aboveAux; a++ {
			sb.WriteString(pad("", ""))
		}
		sb.WriteString(pad(h, ""))
		sb.WriteString(pad("", ""))
		if i != 0 && i%5 == 0 {
			sb.WriteString(pad("#timestamp:", rulerStr))
		}
	}
	sb.WriteString(pad("}", ""))
	return sb.String()
}
