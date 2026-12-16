package sv2

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// DefaultBridgeDir is empty by default so headless/server deployments never touch host paths
// unless explicitly configured via --sv2-bridge.
const DefaultBridgeDir = ""

// ResolveDesktopBridgeDir locates the sv2-realtime-bridge v2.0 runtime heartbeat directory
// for local desktop sessions: explicit arg > SV2_BRIDGE_DIR env > %USERPROFILE%\.sv2-bridge.
func ResolveDesktopBridgeDir(explicit string) string {
	if s := strings.TrimSpace(explicit); s != "" {
		return s
	}
	if env := strings.TrimSpace(os.Getenv("SV2_BRIDGE_DIR")); env != "" {
		return env
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, ".sv2-bridge")
	}
	return ""
}

var (
	ErrBridgeUnavailable    = errors.New("sv2-realtime-bridge directory not found or offline")
	ErrConfirmRequired      = errors.New("SV2 live push requires valid confirmation token")
	ErrDuplicateTargetTrack = errors.New("duplicate SV2 target track index")
	ErrInvalidTargetTrack   = errors.New("invalid SV2 target track index (must be >= 1)")
	ErrInvalidInstanceID    = errors.New("invalid SV2 instanceId")
	ErrInstanceNotFound     = errors.New("target SV2 instance heartbeat not found")

	reSafeInstanceID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// IsValidInstanceID validates that an SV2 instance ID contains only safe filename characters.
func IsValidInstanceID(id string) bool {
	return reSafeInstanceID.MatchString(id)
}

func escapeLuaString(s string) string {
	var sb strings.Builder
	sb.Grow(len(s) + 8)
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			sb.WriteString(`\\`)
		case '"':
			sb.WriteString(`\"`)
		case '\n':
			sb.WriteString(`\n`)
		case '\r':
			sb.WriteString(`\r`)
		case 0:
			sb.WriteString(`\0`)
		default:
			sb.WriteByte(s[i])
		}
	}
	return sb.String()
}

func validateUniqueTargets(mappings []TrackMapping) error {
	seen := make(map[int]string, len(mappings))
	for _, m := range mappings {
		if m.TargetTrackIndex < 1 {
			return fmt.Errorf("%w: 源轨 %q 的目标轨索引为 %d", ErrInvalidTargetTrack, m.SourceName, m.TargetTrackIndex)
		}
		if prev, dup := seen[m.TargetTrackIndex]; dup {
			return fmt.Errorf("%w: 目标轨 #%d 被源轨 %q 与 %q 重复映射，为防止前轨被覆盖已拒绝",
				ErrDuplicateTargetTrack, m.TargetTrackIndex, prev, m.SourceName)
		}
		seen[m.TargetTrackIndex] = m.SourceName
	}
	return nil
}

type Instance struct {
	InstanceID    string  `json:"instanceId"`
	Label         string  `json:"label"`
	ProjectFile   string  `json:"projectFile"`
	Online        bool    `json:"online"`
	Enabled       bool    `json:"enabled"`
	AllowEval     bool    `json:"allowEval"`
	HostVersion   string  `json:"hostVersion,omitempty"`
	BridgeVersion string  `json:"bridgeVersion,omitempty"`
	UpdatedAt     float64 `json:"updatedAt"`
	baseDir       string
}

type PushPlan struct {
	ConfirmToken  string         `json:"confirmToken"`
	InstanceID    string         `json:"instanceId"`
	Label         string         `json:"label"`
	ProjectFile   string         `json:"projectFile"`
	FileGuardKey  string         `json:"fileGuardKey"`
	TrackMappings []TrackMapping `json:"trackMappings"`
	TotalNotes    int            `json:"totalNotes"`
	MeterCount    int            `json:"meterCount"`
	TempoCount    int            `json:"tempoCount"`
	ExpiresAt     string         `json:"expiresAt"`
	Warnings      []string       `json:"warnings"`
	payload       *Payload
	expTime       time.Time
	baseDir       string
}

type TrackMapping struct {
	SourceVoiceIndex int    `json:"sourceVoiceIndex"`
	SourceName       string `json:"sourceName"`
	TargetTrackIndex int    `json:"targetTrackIndex"` // 1-based SV2 track index
	NoteCount        int    `json:"noteCount"`
}

type PushResult struct {
	OK             bool           `json:"ok"`
	InstanceID     string         `json:"instanceId"`
	TracksUpdated  int            `json:"tracksUpdated"`
	NotesWritten   int            `json:"notesWritten"`
	PolyphoneHints []PolyphoneHit `json:"polyphoneHints"`
	RawResponse    string         `json:"rawResponse,omitempty"`
}

type PolyphoneHit struct {
	Track  string `json:"track"`
	Index  int    `json:"index"`
	Lyric  string `json:"lyric"`
	Hint   string `json:"hint"`
}

type BridgeClient struct {
	dir     string
	exp     *Exporter
	mu      sync.Mutex
	pending map[string]*PushPlan
}

func NewBridgeClient(dir string, exp *Exporter) *BridgeClient {
	return &BridgeClient{
		dir:     strings.TrimSpace(dir),
		exp:     exp,
		pending: make(map[string]*PushPlan),
	}
}

func (b *BridgeClient) Dir() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.dir
}

func (b *BridgeClient) SetDir(dir string) {
	b.mu.Lock()
	b.dir = strings.TrimSpace(dir)
	b.mu.Unlock()
}

// safeBridgeFileIn resolves prefix_<instanceID>.json strictly inside baseDir (which itself must be b.dir or b.dir/runtime).
func (b *BridgeClient) safeBridgeFileIn(baseDir, prefix, instanceID string) (string, error) {
	rootDir := b.Dir()
	if strings.TrimSpace(rootDir) == "" {
		return "", ErrBridgeUnavailable
	}
	if !IsValidInstanceID(instanceID) {
		return "", ErrInvalidInstanceID
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	useDir := absRoot
	if strings.TrimSpace(baseDir) != "" {
		cand, err := filepath.Abs(baseDir)
		if err != nil {
			return "", err
		}
		if cand == absRoot || cand == filepath.Join(absRoot, "runtime") {
			useDir = cand
		} else {
			return "", ErrInvalidInstanceID
		}
	}
	name := fmt.Sprintf("%s_%s.json", prefix, instanceID)
	target := filepath.Join(useDir, name)
	rel, err := filepath.Rel(useDir, target)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") || strings.ContainsAny(rel, `/\`) {
		return "", ErrInvalidInstanceID
	}
	return target, nil
}

// safeBridgeFile resolves prefix_<instanceID>.json strictly inside b.dir.
func (b *BridgeClient) safeBridgeFile(prefix, instanceID string) (string, error) {
	return b.safeBridgeFileIn("", prefix, instanceID)
}

// ListInstances inspects v2.0 hb_<id>.json heartbeat files (read-only, always safe).
func (b *BridgeClient) ListInstances() ([]Instance, error) {
	insts, _, err := b.ListInstancesDetailed()
	return insts, err
}

// ListInstancesDetailed parses v2.0 hb_<id>.json heartbeats, checks alive+enabled+freshness,
// sorts online instances first (most recent first), and hides stale offline files older than 10 minutes.
func (b *BridgeClient) ListInstancesDetailed() ([]Instance, int, error) {
	dir := b.Dir()
	if strings.TrimSpace(dir) == "" {
		return []Instance{}, 0, nil
	}
	matches, err := filepath.Glob(filepath.Join(dir, "hb_*.json"))
	if err != nil {
		return nil, 0, err
	}
	if rt, err := filepath.Glob(filepath.Join(dir, "runtime", "hb_*.json")); err == nil {
		matches = append(matches, rt...)
	}
	now := float64(time.Now().Unix())
	out := make([]Instance, 0, len(matches))
	seen := make(map[string]int, len(matches))
	hiddenStale := 0
	for _, m := range matches {
		raw, err := os.ReadFile(m)
		if err != nil {
			continue
		}
		var obj map[string]any
		if json.Unmarshal(raw, &obj) != nil {
			continue
		}
		id, _ := obj["instance_id"].(string)
		if id == "" {
			base := strings.TrimSuffix(filepath.Base(m), ".json")
			id = strings.TrimPrefix(base, "hb_")
		}
		if !IsValidInstanceID(id) {
			continue
		}
		label, _ := obj["label"].(string)
		proj, _ := obj["project_file"].(string)
		if proj == "" {
			proj, _ = obj["project"].(string)
		}
		allowEval, _ := obj["allow_eval"].(bool)
		hostVer, _ := obj["host_version"].(string)
		bridgeVer, _ := obj["bridge_version"].(string)
		ts, _ := obj["timestamp"].(float64)

		enabled := true
		if enFlag, ok := obj["enabled"].(bool); ok {
			enabled = enFlag
		}
		alive := true
		hasAlive := false
		if alFlag, ok := obj["alive"].(bool); ok {
			alive = alFlag
			hasAlive = true
		}

		age := now - ts
		var online bool
		if onFlag, ok := obj["online"].(bool); ok {
			online = onFlag && enabled && (ts == 0 || age < 30.0)
		} else if hasAlive {
			online = alive && enabled && ts > 0 && age <= 10.0
		} else {
			online = enabled && ts > 0 && age < 15.0
		}

		if !online && ts > 0 && age > 600.0 {
			hiddenStale++
			continue
		}

		inst := Instance{
			InstanceID:    id,
			Label:         label,
			ProjectFile:   proj,
			Online:        online,
			Enabled:       enabled,
			AllowEval:     allowEval,
			HostVersion:   hostVer,
			BridgeVersion: bridgeVer,
			UpdatedAt:     ts,
			baseDir:       filepath.Dir(m),
		}
		if prevIdx, dup := seen[id]; dup {
			if inst.UpdatedAt >= out[prevIdx].UpdatedAt {
				out[prevIdx] = inst
			}
		} else {
			seen[id] = len(out)
			out = append(out, inst)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Online != out[j].Online {
			return out[i].Online
		}
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].InstanceID < out[j].InstanceID
	})
	return out, hiddenStale, nil
}

var commonPolyphones = map[string]string{
	"觉": "注意 jué / jiào（如“惟觉”易误读，可核验音素）",
	"朝": "注意 zhāo / cháo",
	"重": "注意 zhòng / chóng",
	"长": "注意 cháng / zhǎng",
	"乐": "注意 yuè / lè",
	"行": "注意 xíng / háng",
	"还": "注意 hái / huán",
	"数": "注意 shù / shǔ",
	"地": "注意 de / dì（副词“地”易误读）",
	"得": "注意 de / dé / děi",
	"着": "注意 zhe / zháo / zhuó",
	"褪": "注意 tuì / tùn（SV2 偶发误读，建议核验）",
	"冯": "注意 féng / píng",
	"露": "注意 lù / lòu",
	"血": "注意 xuè / xiě",
	"散": "注意 sàn / sǎn",
	"藏": "注意 cáng / zàng",
	"弹": "注意 tán / dàn",
	"调": "注意 diào / tiáo",
}

func ScanPolyphones(p *Payload) []PolyphoneHit {
	var hits []PolyphoneHit
	for _, tr := range p.Tracks {
		for i, n := range tr.Notes {
			if strings.TrimSpace(n.Phonemes) != "" {
				continue
			}
			rb := strings.TrimSpace(n.Ruby)
			if rb != "" {
				hits = append(hits, PolyphoneHit{
					Track: tr.Name, Index: i, Lyric: n.Lyrics,
					Hint: fmt.Sprintf("已标注读音 [%s]（非 p: 音素直写，SV2 未自动覆写音素，请在 SV2 核验或改用 [p:...]）", rb),
				})
				continue
			}
			for _, r := range n.Lyrics {
				if hint, ok := commonPolyphones[string(r)]; ok {
					hits = append(hits, PolyphoneHit{
						Track: tr.Name, Index: i, Lyric: n.Lyrics, Hint: hint,
					})
				}
			}
		}
	}
	return hits
}

// PreparePush extracts the C99-cleaned payload and creates a single-use confirmation token (no write!).
func (b *BridgeClient) PreparePush(ctx context.Context, tympText string, opts ExportOptions, instanceID, fileGuardKey string, trackMap []int) (*PushPlan, error) {
	instanceID = strings.TrimSpace(instanceID)
	if !IsValidInstanceID(instanceID) {
		return nil, ErrInvalidInstanceID
	}
	if strings.TrimSpace(b.Dir()) == "" {
		return nil, ErrBridgeUnavailable
	}
	insts, _ := b.ListInstances()
	var matched *Instance
	for i := range insts {
		if insts[i].InstanceID == instanceID {
			matched = &insts[i]
			break
		}
	}
	if matched == nil {
		return nil, ErrInstanceNotFound
	}
	payload, err := b.exp.ExtractPayload(ctx, tympText, opts)
	if err != nil {
		return nil, err
	}
	var rb [16]byte
	_, _ = rand.Read(rb[:])
	tok := hex.EncodeToString(rb[:])

	plan := &PushPlan{
		ConfirmToken: tok,
		InstanceID:   instanceID,
		FileGuardKey: fileGuardKey,
		MeterCount:   len(payload.Meters),
		TempoCount:   len(payload.Tempos),
		expTime:      time.Now().Add(5 * time.Minute),
		payload:      payload,
		baseDir:      matched.baseDir,
	}
	plan.ExpiresAt = plan.expTime.Format(time.RFC3339)
	plan.Label = matched.Label
	plan.ProjectFile = matched.ProjectFile
	if !matched.Online {
		plan.Warnings = append(plan.Warnings, "目标 SV2 实例当前心跳离线，请先在 SV2 侧栏开启 Bridge 监听")
	}
	if !matched.AllowEval {
		plan.Warnings = append(plan.Warnings, "目标 SV2 实例未启用 allow_eval，写入将被拒绝")
	}
	if plan.FileGuardKey == "" && matched.ProjectFile != "" {
		plan.FileGuardKey = filepath.Base(matched.ProjectFile)
	}
	for i, tr := range payload.Tracks {
		tgt := i + 1
		if i < len(trackMap) {
			if trackMap[i] < 1 {
				return nil, fmt.Errorf("%w: 源轨 %q 的目标轨索引 %d 无效（须 >= 1）", ErrInvalidTargetTrack, tr.Name, trackMap[i])
			}
			tgt = trackMap[i]
		}
		plan.TrackMappings = append(plan.TrackMappings, TrackMapping{
			SourceVoiceIndex: tr.VoiceIndex,
			SourceName:       tr.Name,
			TargetTrackIndex: tgt,
			NoteCount:        len(tr.Notes),
		})
		plan.TotalNotes += len(tr.Notes)
	}
	if err := validateUniqueTargets(plan.TrackMappings); err != nil {
		return nil, err
	}

	b.mu.Lock()
	b.pending[tok] = plan
	b.mu.Unlock()
	return plan, nil
}

// BuildSafeLua generates an in-place SV2 Lua script honoring every rule from sv2-musescore-production:
// filename guard, preserve voicebanks (never removeTrack), removeMeasureMark(0)/removeTempoMark(0),
// clean replace (delete across ALL groups before write), bidirectional setTimeRange, zero-overlap check.
func BuildSafeLua(plan *PushPlan) string {
	var sb strings.Builder
	sb.WriteString("local p = SV:getProject()\n")
	if plan.FileGuardKey != "" {
		gk := escapeLuaString(plan.FileGuardKey)
		sb.WriteString(fmt.Sprintf(
			"if not string.find(p:getFileName() or \"\", \"%s\", 1, true) then error(\"WRONG_SV2_INSTANCE\") end\n", gk))
	}
	sb.WriteString("local ta = p:getTimeAxis()\n")
	sb.WriteString("pcall(function() local ms = ta:getAllMeasureMarks(); for i = #ms, 1, -1 do ta:removeMeasureMark(ms[i].position) end end)\n")
	sb.WriteString("pcall(function() local ts = ta:getAllTempoMarks(); for i = #ts, 1, -1 do ta:removeTempoMark(ts[i].position) end end)\n")
	sb.WriteString("pcall(function() ta:removeMeasureMark(0) end)\n")
	sb.WriteString("pcall(function() ta:removeTempoMark(0) end)\n")
	for _, m := range plan.payload.Meters {
		sb.WriteString(fmt.Sprintf("ta:addMeasureMark(%d, %d, %d)\n", m.Index, m.Numerator, m.Denominator))
	}
	for _, t := range plan.payload.Tempos {
		sb.WriteString(fmt.Sprintf("ta:addTempoMark(%d, %.6f)\n", t.Position, t.BPM))
	}
	for ti, tr := range plan.payload.Tracks {
		tgt := plan.TrackMappings[ti].TargetTrackIndex
		sb.WriteString(fmt.Sprintf("do\n  while p:getNumTracks() < %d do p:addTrack(SV:create(\"Track\")) end\n", tgt))
		sb.WriteString(fmt.Sprintf("  local tr = p:getTrack(%d)\n", tgt))
		sb.WriteString("  for gi = 1, tr:getNumGroups() do\n")
		sb.WriteString("    local g = tr:getGroupReference(gi):getTarget()\n")
		sb.WriteString("    while g:getNumNotes() > 0 do g:removeNote(g:getNumNotes()) end\n")
		sb.WriteString("    pcall(function() for _, pn in ipairs({\"pitchDelta\",\"loudness\",\"tension\",\"breathiness\",\"vibratoEnv\",\"voicing\",\"gender\",\"toneShift\",\"mouthOpening\"}) do local am = g:getParameter(pn); if am then am:removeAll() end end end)\n")
		sb.WriteString("  end\n")
		sb.WriteString("  local ref = tr:getGroupReference(1)\n")
		sb.WriteString("  local grp = ref:getTarget()\n")
		sb.WriteString("  local n\n")
		var minOn, maxEnd int64
		for ni, n := range tr.Notes {
			if ni == 0 || n.Onset < minOn {
				minOn = n.Onset
			}
			if n.Onset+n.Duration > maxEnd {
				maxEnd = n.Onset + n.Duration
			}
			lyr := escapeLuaString(n.Lyrics)
			if strings.TrimSpace(n.Phonemes) != "" {
				ph := escapeLuaString(strings.TrimSpace(n.Phonemes))
				sb.WriteString(fmt.Sprintf(
					"  n = SV:create(\"Note\"); n:setTimeRange(%d, %d); n:setPitch(%d); n:setLyrics(\"%s\"); n:setPhonemes(\"%s\"); grp:addNote(n)\n",
					n.Onset, n.Duration, n.Pitch, lyr, ph))
			} else {
				sb.WriteString(fmt.Sprintf(
					"  n = SV:create(\"Note\"); n:setTimeRange(%d, %d); n:setPitch(%d); n:setLyrics(\"%s\"); grp:addNote(n)\n",
					n.Onset, n.Duration, n.Pitch, lyr))
			}
		}
		if len(tr.Notes) > 0 {
			sb.WriteString(fmt.Sprintf("  if not ref:isMain() then ref:setTimeRange(%d, %d) end\n", minOn, maxEnd))
		}
		sb.WriteString("end\n")
	}
	sb.WriteString("return \"OK\"\n")
	return sb.String()
}

// ConfirmPush consumes a valid confirmation token and writes req_<id>.json to sv2-realtime-bridge v2.0.
func (b *BridgeClient) ConfirmPush(ctx context.Context, confirmToken string) (*PushResult, error) {
	if strings.TrimSpace(confirmToken) == "" {
		return nil, ErrConfirmRequired
	}
	b.mu.Lock()
	plan, ok := b.pending[confirmToken]
	if ok {
		delete(b.pending, confirmToken)
	}
	b.mu.Unlock()
	if !ok || time.Now().After(plan.expTime) {
		return nil, ErrConfirmRequired
	}
	if err := validateUniqueTargets(plan.TrackMappings); err != nil {
		return nil, err
	}
	dir := b.Dir()
	if strings.TrimSpace(dir) == "" {
		return nil, ErrBridgeUnavailable
	}
	if _, err := os.Stat(dir); err != nil {
		return nil, ErrBridgeUnavailable
	}
	targetDir := plan.baseDir
	if strings.TrimSpace(targetDir) == "" {
		if insts, ierr := b.ListInstances(); ierr == nil {
			for _, inst := range insts {
				if inst.InstanceID == plan.InstanceID && inst.baseDir != "" {
					targetDir = inst.baseDir
					break
				}
			}
		}
	}
	reqPath, err := b.safeBridgeFileIn(targetDir, "req", plan.InstanceID)
	if err != nil {
		return nil, err
	}
	resPath, err := b.safeBridgeFileIn(targetDir, "res", plan.InstanceID)
	if err != nil {
		return nil, err
	}
	lockBase, err := b.safeBridgeFileIn(targetDir, "lock", plan.InstanceID)
	if err != nil {
		return nil, err
	}
	lockPath := strings.TrimSuffix(lockBase, ".json") + ".lock"
	var ltokB [12]byte
	_, _ = rand.Read(ltokB[:])
	lockToken := fmt.Sprintf("tymp-%d-%s", os.Getpid(), hex.EncodeToString(ltokB[:]))
	lockDeadline := time.Now().Add(5 * time.Second)
	for {
		lf, lerr := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if lerr == nil {
			_, _ = lf.WriteString(lockToken)
			_ = lf.Close()
			break
		}
		// Match sv2-realtime-bridge client.py stale lock threshold (30s > 15s wait deadline)
		if st, serr := os.Stat(lockPath); serr == nil && time.Since(st.ModTime()) > 30*time.Second {
			_ = os.Remove(lockPath)
			continue
		}
		if time.Now().After(lockDeadline) {
			return nil, errors.New("SV2 bridge busy: timed out acquiring instance lock")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
	defer func() {
		if cur, rerr := os.ReadFile(lockPath); rerr == nil && string(cur) == lockToken {
			_ = os.Remove(lockPath)
		}
	}()

	lua := BuildSafeLua(plan)
	reqID := fmt.Sprintf("tymp_%d", time.Now().UnixNano())
	reqBody, _ := json.Marshal(map[string]any{
		"id":          reqID,
		"instance_id": plan.InstanceID,
		"action":      "eval_lua",
		"params": map[string]any{
			"code": lua,
		},
		"sent_at": float64(time.Now().Unix()),
	})
	_ = os.Remove(resPath)
	tmpReq := strings.TrimSuffix(reqPath, ".json") + ".tmp"
	if err := os.WriteFile(tmpReq, reqBody, 0o644); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpReq, reqPath); err != nil {
		_ = os.Remove(tmpReq)
		return nil, err
	}

	deadline := time.NewTimer(15 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(150 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			_ = os.Remove(reqPath)
			return nil, ctx.Err()
		case <-deadline.C:
			_ = os.Remove(reqPath)
			return nil, errors.New("timed out waiting for SV2 bridge response")
		case <-tick.C:
			raw, err := os.ReadFile(resPath)
			if err != nil || len(raw) == 0 {
				continue
			}
			var resp map[string]any
			if json.Unmarshal(raw, &resp) != nil {
				continue
			}
			if rid, _ := resp["id"].(string); rid != "" && rid != reqID {
				continue
			}
			_ = os.Remove(resPath)
			if errStr, _ := resp["error"].(string); errStr != "" {
				return nil, fmt.Errorf("SV2 bridge error: %s", errStr)
			}
			if okFlag, hasOk := resp["ok"].(bool); hasOk && !okFlag {
				return nil, errors.New("SV2 bridge error: command rejected (ok=false)")
			}
			return &PushResult{
				OK:             true,
				InstanceID:     plan.InstanceID,
				TracksUpdated:  len(plan.payload.Tracks),
				NotesWritten:   plan.TotalNotes,
				PolyphoneHints: ScanPolyphones(plan.payload),
				RawResponse:    string(raw),
			}, nil
		}
	}
}
