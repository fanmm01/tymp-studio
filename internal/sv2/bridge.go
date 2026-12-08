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
	"strings"
	"sync"
	"time"
)

// DefaultBridgeDir is the known sv2-realtime-bridge v2.0 directory on this machine.
const DefaultBridgeDir = `C:\Users\fanmm\Desktop\文件夹\sv2-realtime-bridge`

var (
	ErrBridgeUnavailable    = errors.New("sv2-realtime-bridge directory not found or offline")
	ErrConfirmRequired      = errors.New("SV2 live push requires valid confirmation token")
	ErrDuplicateTargetTrack = errors.New("duplicate SV2 target track index")
	ErrInvalidTargetTrack   = errors.New("invalid SV2 target track index (must be >= 1)")
)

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
	InstanceID  string  `json:"instanceId"`
	Label       string  `json:"label"`
	ProjectFile string  `json:"projectFile"`
	Online      bool    `json:"online"`
	AllowEval   bool    `json:"allowEval"`
	UpdatedAt   float64 `json:"updatedAt"`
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
	if strings.TrimSpace(dir) == "" {
		dir = DefaultBridgeDir
	}
	return &BridgeClient{
		dir:     dir,
		exp:     exp,
		pending: make(map[string]*PushPlan),
	}
}

func (b *BridgeClient) Dir() string { return b.dir }

// ListInstances inspects v2.0 hb_<id>.json heartbeat files (read-only, always safe).
func (b *BridgeClient) ListInstances() ([]Instance, error) {
	matches, err := filepath.Glob(filepath.Join(b.dir, "hb_*.json"))
	if err != nil {
		return nil, err
	}
	// Also check runtime/ subdirectory used by some v2.0 setups
	if rt, err := filepath.Glob(filepath.Join(b.dir, "runtime", "hb_*.json")); err == nil {
		matches = append(matches, rt...)
	}
	now := float64(time.Now().Unix())
	var out []Instance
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
		label, _ := obj["label"].(string)
		proj, _ := obj["project_file"].(string)
		if proj == "" {
			proj, _ = obj["project"].(string)
		}
		allowEval, _ := obj["allow_eval"].(bool)
		ts, _ := obj["timestamp"].(float64)
		online := (ts > 0 && (now-ts) < 15.0)
		if onFlag, ok := obj["online"].(bool); ok {
			online = onFlag && (ts == 0 || (now-ts) < 30.0)
		}
		out = append(out, Instance{
			InstanceID:  id,
			Label:       label,
			ProjectFile: proj,
			Online:      online,
			AllowEval:   allowEval,
			UpdatedAt:   ts,
		})
	}
	return out, nil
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
	payload, err := b.exp.ExtractPayload(ctx, tympText, opts)
	if err != nil {
		return nil, err
	}
	insts, _ := b.ListInstances()
	var matched *Instance
	for i := range insts {
		if insts[i].InstanceID == instanceID {
			matched = &insts[i]
			break
		}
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
	}
	plan.ExpiresAt = plan.expTime.Format(time.RFC3339)
	if matched != nil {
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
	} else {
		plan.Warnings = append(plan.Warnings, "未在 Bridge 目录检测到该实例心跳文件")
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
		gk := strings.ReplaceAll(strings.ReplaceAll(plan.FileGuardKey, `\`, `\\`), `"`, `\"`)
		sb.WriteString(fmt.Sprintf(
			"if not string.find(p:getFileName() or \"\", \"%s\", 1, true) then error(\"WRONG_SV2_INSTANCE\") end\n", gk))
	}
	sb.WriteString("local ta = p:getTimeAxis()\n")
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
		// Clean replace across ALL existing groups without removing the track (preserves Voicebanks!)
		sb.WriteString("  for gi = 1, tr:getNumGroups() do\n")
		sb.WriteString("    local g = tr:getGroupReference(gi):getTarget()\n")
		sb.WriteString("    while g:getNumNotes() > 0 do g:removeNote(g:getNumNotes()) end\n")
		sb.WriteString("  end\n")
		sb.WriteString("  local ref = tr:getGroupReference(1)\n")
		sb.WriteString("  local grp = ref:getTarget()\n")
		var minOn, maxEnd int64
		for ni, n := range tr.Notes {
			if ni == 0 || n.Onset < minOn {
				minOn = n.Onset
			}
			if n.Onset+n.Duration > maxEnd {
				maxEnd = n.Onset + n.Duration
			}
			lyr := strings.ReplaceAll(strings.ReplaceAll(n.Lyrics, `\`, `\\`), `"`, `\"`)
			sb.WriteString(fmt.Sprintf(
				"  local n%d = SV:create(\"Note\"); n%d:setTimeRange(%d, %d); n%d:setPitch(%d); n%d:setLyrics(\"%s\"); grp:addNote(n%d)\n",
				ni, ni, n.Onset, n.Duration, ni, n.Pitch, ni, lyr, ni))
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
	if _, err := os.Stat(b.dir); err != nil {
		return nil, ErrBridgeUnavailable
	}

	lua := BuildSafeLua(plan)
	reqID := fmt.Sprintf("tymp_%d", time.Now().UnixNano())
	reqBody, _ := json.Marshal(map[string]any{
		"id":          reqID,
		"instance_id": plan.InstanceID,
		"action":      "eval",
		"code":        lua,
	})
	reqPath := filepath.Join(b.dir, fmt.Sprintf("req_%s.json", plan.InstanceID))
	resPath := filepath.Join(b.dir, fmt.Sprintf("res_%s.json", plan.InstanceID))
	_ = os.Remove(resPath)
	if err := os.WriteFile(reqPath, reqBody, 0o644); err != nil {
		return nil, err
	}

	deadline := time.NewTimer(15 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(150 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-deadline.C:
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
			if errStr, _ := resp["error"].(string); errStr != "" {
				return nil, fmt.Errorf("SV2 bridge error: %s", errStr)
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
