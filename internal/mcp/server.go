package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
	"tymp-studio/internal/workspace"
)

type ServerOptions struct {
	WorkspaceDir string
	CoreDir      string
	Permission   string // plan | patch-review | workspace-auto | host-unrestricted
	TurnID       string
	StagingURL   string
	Token        string
	Sv2AutoPush  bool
}

type rpcReq struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type turnDraftPayload struct {
	TurnID          string `json:"turnId"`
	WorkspaceRoot   string `json:"workspaceRoot,omitempty"`
	FilePath        string `json:"filePath"`
	Content         string `json:"content"`
	HasUnsavedDraft bool   `json:"hasUnsavedDraft"`
	DiskSHA256      string `json:"diskSha256,omitempty"`
	DiskMissing     bool   `json:"diskMissing,omitempty"`
}

type loadedScore struct {
	Text        string
	DiskSHA256  string
	DiskMissing bool
	Source      string // "unsaved-draft" | "disk"
}

// Session holds the state for a single MCP stdio server run (also directly testable).
type Session struct {
	opts           ServerOptions
	store          *workspace.Store
	eng            *engine.Engine
	conv           *converter.Pipeline
	canPropose     bool
	canDirectWrite bool
	draftLoaded    bool
	draft          *turnDraftPayload
	directWritten  map[string]bool
	httpClient     *http.Client
}

// NewSession constructs an initialized MCP Session bound to opts.WorkspaceDir and opts.CoreDir.
func NewSession(opts ServerOptions) (*Session, error) {
	store, err := workspace.NewStore(opts.WorkspaceDir)
	if err != nil {
		return nil, err
	}
	eng := engine.New(opts.CoreDir)
	svpExp := sv2.NewExporter(eng)
	conv := converter.New(eng, svpExp, "")
	return &Session{
		opts:           opts,
		store:          store,
		eng:            eng,
		conv:           conv,
		canPropose:     opts.Permission != "plan",
		canDirectWrite: opts.Permission == "workspace-auto" || opts.Permission == "host-unrestricted",
		directWritten:  make(map[string]bool),
		httpClient:     &http.Client{Timeout: 10 * time.Second},
	}, nil
}

// Close releases engine helper resources held by the MCP session.
func (s *Session) Close() {
	if s.eng != nil {
		s.eng.Close()
	}
}

// RunStdio starts the built-in MCP JSON-RPC 2.0 server over stdin/stdout for Antigravity (agy).
func RunStdio(opts ServerOptions) error {
	sess, err := NewSession(opts)
	if err != nil {
		return err
	}
	defer sess.Close()
	return sess.ServeIO(os.Stdin, os.Stdout)
}

// ServeIO runs the JSON-RPC 2.0 line loop on arbitrary streams (used by RunStdio and unit tests).
func (s *Session) ServeIO(in io.Reader, out io.Writer) error {
	writeResp := func(id any, result any, rpcErr any) {
		msg := map[string]any{"jsonrpc": "2.0", "id": id}
		if rpcErr != nil {
			msg["error"] = rpcErr
		} else {
			msg["result"] = result
		}
		b, _ := json.Marshal(msg)
		_, _ = out.Write(append(b, '\n'))
	}

	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 64*1024), 8*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var req rpcReq
		if json.Unmarshal([]byte(line), &req) != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			writeResp(req.ID, map[string]any{
				"protocolVersion": "2024-11-05",
				"serverInfo":      map[string]string{"name": "tymp-mcp", "version": "1.1.0"},
				"capabilities":    map[string]any{"tools": map[string]any{}},
			}, nil)
		case "notifications/initialized":
			// no response
		case "tools/list":
			writeResp(req.ID, map[string]any{"tools": s.ListTools()}, nil)
		case "tools/call":
			var p struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			_ = json.Unmarshal(req.Params, &p)
			resText, isErr := s.CallTool(p.Name, p.Arguments)
			writeResp(req.ID, map[string]any{
				"content": []map[string]string{{"type": "text", "text": resText}},
				"isError": isErr,
			}, nil)
		default:
			if req.ID != nil {
				writeResp(req.ID, nil, map[string]any{"code": -32601, "message": "method not found"})
			}
		}
	}
	return sc.Err()
}

// ListTools returns the tool definitions permitted under the current session permission tier.
func (s *Session) ListTools() []map[string]any {
	tools := []map[string]any{
		toolDef("tymp_get_rule", "查阅内置权威 .tymp 书写规范 docs_rule.md（不带参数返回完整目录；传 section 如 \"4.3\"/\"7\"/\"B\"/\"all\" 或 query 如 \"&r\"/\"@lN\"/\"min7\" 按需精读）", map[string]any{
			"section": propStr("章节编号、名称或 \"toc\" / \"all\"（可选）"),
			"query":   propStr("全文关键词检索（可选，空格分隔多词）"),
		}, nil),
		toolDef("tymp_get_score_summary", "读取 .tymp 曲谱结构摘要（自动优先读取当前回合未保存草稿；含作品、拍号/调号、声部行号、标记、诊断计数与行数）", map[string]any{
			"path": propStr("工作区相对路径"),
		}, []string{"path"}),
		toolDef("tymp_read_region", "按物理行号范围读取 .tymp 原文（自动优先读取当前回合未保存草稿；可选列切片避免超宽行溢出）", map[string]any{
			"path":      propStr("工作区相对路径"),
			"startLine": propInt("起始行号(1基)"),
			"endLine":   propInt("结束行号(1基)"),
			"colStart":  propInt("可选：每行起始字符索引(0基，含)"),
			"colEnd":    propInt("可选：每行结束字符索引(0基，不含)"),
		}, []string{"path"}),
		toolDef("tymp_list_instruments", "按中/英文或缩写模糊检索 instruments.h 乐器原型", map[string]any{
			"query": propStr("搜索关键字"),
		}, nil),
		toolDef("tymp_validate", "使用纯 C99 核心预检 .tymp 文本或工作区文件（不写盘、不生成提案），返回 AST 统计与诊断列表", map[string]any{
			"content": propStr("待校验的完整 .tymp 文本（与 path 二选一，优先使用 content）"),
			"path":    propStr("待校验的工作区相对路径（自动读取未保存草稿）"),
		}, nil),
		toolDef("tymp_audit_score", "乐理与演唱性自检工具（只读）：自动检查人声/器乐音域越界、超 8 秒无换气长乐句、人声超八度大跳及 C99 诊断，返回结构化问题与修改建议", map[string]any{
			"path":    propStr("工作区相对路径（自动优先读取未保存草稿）"),
			"content": propStr("可选：直接审校传入的 .tymp 原文"),
		}, nil),
	}
	if s.canPropose {
		tools = append(tools,
			toolDef("tymp_patch_lines", "【推荐局部编辑】按 1 基行号区间 [startLine..endLine] 精确替换或插入（endLine = startLine - 1 表示在 startLine 前插入），无需重写整份大谱；自动校验 C99 AST 并提醒 @lN 行号偏移", map[string]any{
				"path":            propStr("工作区相对路径"),
				"startLine":       propInt("起始行号(1基，插入模式可为 totalLines+1 表示末尾追加)"),
				"endLine":         propInt("结束行号(1基含)；若等于 startLine-1 则为纯插入"),
				"newText":         propStr("替换后的行内容（多行用 \\n 分隔；删除区间时传空字符串 \"\"）"),
				"expectedOldText": propStr("可选但强烈推荐：期望被替换的原区间文本，用于防行错位校验"),
				"explanation":     propStr("本次编曲修改说明"),
				"applyDirect":     propBool("可选：仅在 workspace-auto / host-unrestricted 模式下允许设为 true 直接原子写盘；默认 false 提交审批草案"),
			}, []string{"path", "startLine", "endLine", "newText"}),
			toolDef("tymp_propose_patch", "提交整份修订后的 .tymp 补丁草案（经 C 解析核预检后推送给用户可视化 Diff 与 A/B 试听审批）", map[string]any{
				"path":         propStr("工作区相对路径"),
				"proposedText": propStr("修订后的完整 .tymp 文本"),
				"explanation":  propStr("本次编曲修改说明"),
			}, []string{"path", "proposedText"}),
		)
	}
	if s.canDirectWrite {
		tools = append(tools,
			toolDef("tymp_apply_patch_direct", "【全权限】经 C 核校验后直接原子写盘更新 .tymp（已自动快照，可一键回滚）", map[string]any{
				"path":        propStr("工作区相对路径"),
				"newText":     propStr("修订后的完整 .tymp 文本"),
				"explanation": propStr("修改说明"),
			}, []string{"path", "newText"}),
			toolDef("tymp_apply_maintenance", "【全权限】调用 tympTools 执行结构维护（add-group / remeter / add-accomp / add-harmony，自动重排 @lN）", map[string]any{
				"path":   propStr("工作区相对路径"),
				"subcmd": propStr("add-group | remeter | add-accomp | add-harmony"),
				"args":   map[string]any{"type": "array", "items": map[string]string{"type": "string"}},
			}, []string{"path", "subcmd"}),
			toolDef("tymp_export_artifact", "【全权限】导出曲谱产物（musicxml / mid / mscz / pdf / jianpu-pdf / svp / wav）", map[string]any{
				"path":   propStr("源 .tymp 相对路径"),
				"format": propStr("导出格式"),
				"outRel": propStr("输出相对路径（如 opt/out.svp）"),
			}, []string{"path", "format", "outRel"}),
		)
	}
	return tools
}

func toolDef(name, desc string, props map[string]any, req []string) map[string]any {
	return map[string]any{
		"name":        name,
		"description": desc,
		"inputSchema": map[string]any{
			"type":       "object",
			"properties": props,
			"required":   req,
		},
	}
}
func propStr(desc string) map[string]string  { return map[string]string{"type": "string", "description": desc} }
func propInt(desc string) map[string]string  { return map[string]string{"type": "integer", "description": desc} }
func propBool(desc string) map[string]string { return map[string]string{"type": "boolean", "description": desc} }

func normRelPath(p string) string {
	s := strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	s = strings.TrimPrefix(s, "./")
	if s == "" {
		return ""
	}
	cleaned := filepath.ToSlash(filepath.Clean(s))
	if cleaned == "." {
		return ""
	}
	return cleaned
}

func (s *Session) fetchTurnDraft(ctx context.Context) *turnDraftPayload {
	if s.draftLoaded {
		return s.draft
	}
	s.draftLoaded = true
	if strings.TrimSpace(s.opts.StagingURL) == "" || strings.TrimSpace(s.opts.TurnID) == "" {
		return nil
	}
	endpoint := strings.TrimRight(s.opts.StagingURL, "/") + "/internal/ai/draft?turnId=" + url.QueryEscape(s.opts.TurnID)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("X-Tymp-Internal-Token", s.opts.Token)
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var payload turnDraftPayload
	if json.NewDecoder(io.LimitReader(resp.Body, 32<<20)).Decode(&payload) != nil {
		return nil
	}
	s.draft = &payload
	return s.draft
}

// readScore resolves rel against the live unsaved editor draft (if matching active turn and not yet
// directly overwritten by this MCP session) and otherwise reads from workspace disk.
func (s *Session) readScore(ctx context.Context, rel string) (*loadedScore, error) {
	if _, err := s.store.SafePath(rel); err != nil {
		return nil, err
	}
	norm := normRelPath(rel)
	if !s.directWritten[norm] {
		if d := s.fetchTurnDraft(ctx); d != nil && d.HasUnsavedDraft && normRelPath(d.FilePath) == norm {
			return &loadedScore{
				Text:        d.Content,
				DiskSHA256:  d.DiskSHA256,
				DiskMissing: d.DiskMissing,
				Source:      "unsaved-draft",
			}, nil
		}
	}
	txt, sha, err := s.store.ReadFile(rel)
	if err != nil {
		return nil, err
	}
	return &loadedScore{
		Text:        txt,
		DiskSHA256:  sha,
		DiskMissing: false,
		Source:      "disk",
	}, nil
}

func summarizeAST(raw []byte, lineCount int, source string) map[string]any {
	var ast map[string]any
	_ = json.Unmarshal(raw, &ast)
	voices, _ := ast["voices"].([]any)
	var vsum []map[string]any
	for _, vi := range voices {
		vm, _ := vi.(map[string]any)
		ns, _ := vm["notes"].([]any)
		vsum = append(vsum, map[string]any{
			"index": vm["index"], "line": vm["line"], "id": vm["id"],
			"nameEn": vm["nameEn"], "nameZh": vm["nameZh"],
			"isMelody": vm["isMelody"], "isHarmony": vm["isHarmony"], "isAccomp": vm["isAccomp"],
			"octaveBase": vm["octaveBase"], "noteCount": len(ns),
		})
	}
	diags, _ := ast["diagnostics"].([]any)
	works, _ := ast["works"].([]any)
	timeSegs, _ := ast["timeSegs"].([]any)
	marks, _ := ast["marks"].([]any)
	return map[string]any{
		"source":          source,
		"lineCount":       lineCount,
		"headWidth":       ast["headWidth"],
		"workCount":       len(works),
		"works":           ast["works"],
		"timeSegCount":    len(timeSegs),
		"timeSegs":        ast["timeSegs"],
		"groups":          ast["groups"],
		"voiceCount":      len(vsum),
		"voices":          vsum,
		"markCount":       len(marks),
		"marks":           ast["marks"],
		"diagnosticCount": len(diags),
		"diagnostics":     ast["diagnostics"],
	}
}

func extractDiagnosticsPreview(raw []byte, limit int) (int, []any) {
	var ast map[string]any
	if json.Unmarshal(raw, &ast) != nil {
		return 0, nil
	}
	diags, _ := ast["diagnostics"].([]any)
	if limit > 0 && len(diags) > limit {
		return len(diags), diags[:limit]
	}
	return len(diags), diags
}

var reLineCopyRef = regexp.MustCompile(`@l(\d+)(\^[+-]?\d+)?`)

type shiftedRef struct {
	AtLine    int    `json:"atLine"`
	Token     string `json:"token"`
	Target    int    `json:"targetLine"`
	Suggested string `json:"suggested"`
}

func splitPreserveLines(text string) (lines []string, eol string, trailingNL bool) {
	eol = "\n"
	if strings.Contains(text, "\r\n") {
		eol = "\r\n"
	}
	norm := strings.ReplaceAll(text, "\r\n", "\n")
	if norm == "" {
		return []string{}, eol, false
	}
	trailingNL = strings.HasSuffix(norm, "\n")
	if trailingNL {
		norm = strings.TrimSuffix(norm, "\n")
	}
	if norm == "" {
		return []string{""}, eol, trailingNL
	}
	return strings.Split(norm, "\n"), eol, trailingNL
}

func applyLineRangePatch(orig string, startLine, endLine int, newText string, hasExpected bool, expectedOld string) (updated string, delta int, shifted []shiftedRef, err error) {
	lines, eol, trailingNL := splitPreserveLines(orig)
	total := len(lines)

	if startLine < 1 || startLine > total+1 {
		return "", 0, nil, fmt.Errorf("startLine=%d 越界（文件共 %d 行，合法范围 1..%d）", startLine, total, total+1)
	}
	isInsert := endLine == startLine-1
	if !isInsert && (endLine < startLine || endLine > total) {
		return "", 0, nil, fmt.Errorf("endLine=%d 无效（startLine=%d，文件共 %d 行；纯插入请传 endLine=startLine-1）", endLine, startLine, total)
	}

	var oldSlice []string
	if !isInsert {
		oldSlice = lines[startLine-1 : endLine]
	}
	if hasExpected {
		want := strings.TrimSuffix(strings.ReplaceAll(expectedOld, "\r\n", "\n"), "\n")
		got := strings.Join(oldSlice, "\n")
		if got != want {
			preview := got
			if len(preview) > 400 {
				preview = preview[:400] + "..."
			}
			return "", 0, nil, fmt.Errorf("expectedOldText 与当前 L%d-L%d 实际内容不一致，已中止补丁（请先调用 tymp_read_region 确认行号）。实际内容：\n%s", startLine, endLine, preview)
		}
	}

	normNew := strings.ReplaceAll(newText, "\r\n", "\n")
	var newSlice []string
	if normNew != "" {
		normNew = strings.TrimSuffix(normNew, "\n")
		newSlice = strings.Split(normNew, "\n")
	} else if isInsert {
		// Pure insertion of empty string is a single blank line only if caller passed "\n"; otherwise no-op.
		newSlice = nil
	}

	out := make([]string, 0, total-len(oldSlice)+len(newSlice))
	out = append(out, lines[:startLine-1]...)
	out = append(out, newSlice...)
	if isInsert {
		out = append(out, lines[startLine-1:]...)
	} else {
		out = append(out, lines[endLine:]...)
	}

	delta = len(newSlice) - len(oldSlice)
	if delta != 0 {
		threshold := startLine
		if !isInsert {
			threshold = endLine + 1
		}
		for i, ln := range out {
			matches := reLineCopyRef.FindAllStringSubmatch(ln, -1)
			for _, m := range matches {
				refNum, convErr := strconv.Atoi(m[1])
				if convErr == nil && refNum >= threshold {
					nextNum := refNum + delta
					if nextNum < 1 {
						nextNum = 1
					}
					shifted = append(shifted, shiftedRef{
						AtLine:    i + 1,
						Token:     m[0],
						Target:    refNum,
						Suggested: fmt.Sprintf("@l%d%s", nextNum, m[2]),
					})
				}
			}
		}
	}

	joined := strings.Join(out, eol)
	if len(out) > 0 && (trailingNL || strings.HasSuffix(newText, "\n")) {
		joined += eol
	}
	return joined, delta, shifted, nil
}

func (s *Session) stageProposal(ctx context.Context, rel, origText, baseSHA string, baseMissing bool, proposed, explanation string) (string, error) {
	if strings.TrimSpace(s.opts.StagingURL) == "" {
		return "", nil
	}
	body, _ := json.Marshal(map[string]any{
		"turnId":        s.opts.TurnID,
		"workspaceRoot": s.store.Root(),
		"filePath":      rel,
		"baseSha256":    baseSHA,
		"baseMissing":   baseMissing,
		"explanation":   explanation,
		"originalText":  origText,
		"proposedText":  proposed,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(s.opts.StagingURL, "/")+"/internal/ai/proposals", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Tymp-Internal-Token", s.opts.Token)
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("failed to stage proposal: %w", err)
	}
	rb, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("staging rejected (%d): %s", resp.StatusCode, string(rb))
	}
	return string(rb), nil
}

// CallTool executes a single MCP tool invocation and returns (text, isError).
func (s *Session) CallTool(name string, args map[string]any) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	str := func(k string) string { v, _ := args[k].(string); return v }
	hasKey := func(k string) bool { _, ok := args[k]; return ok }
	num := func(k string) int {
		switch v := args[k].(type) {
		case float64:
			return int(v)
		case int:
			return v
		default:
			return 0
		}
	}
	boolean := func(k string) bool { b, _ := args[k].(bool); return b }

	switch name {
	case "tymp_get_rule":
		return LookupRule(str("section"), str("query")), false

	case "tymp_get_score_summary":
		loaded, err := s.readScore(ctx, str("path"))
		if err != nil {
			return err.Error(), true
		}
		raw, err := s.eng.ParseAST(ctx, loaded.Text, false)
		if err != nil {
			return err.Error(), true
		}
		lines, _, _ := splitPreserveLines(loaded.Text)
		b, _ := json.MarshalIndent(summarizeAST(raw, len(lines), loaded.Source), "", "  ")
		return string(b), false

	case "tymp_read_region":
		loaded, err := s.readScore(ctx, str("path"))
		if err != nil {
			return err.Error(), true
		}
		lines, _, _ := splitPreserveLines(loaded.Text)
		lo := num("startLine")
		hi := num("endLine")
		if lo < 1 {
			lo = 1
		}
		if hi <= 0 || hi > len(lines) {
			hi = len(lines)
		}
		colStart := num("colStart")
		colEnd := num("colEnd")
		sliceCols := hasKey("colStart") || hasKey("colEnd")
		if colStart < 0 {
			colStart = 0
		}
		var sb strings.Builder
		sb.WriteString(fmt.Sprintf("# source=%s totalLines=%d range=L%d-L%d\n", loaded.Source, len(lines), lo, hi))
		for i := lo; i <= hi && i <= len(lines); i++ {
			ln := lines[i-1]
			if sliceCols {
				rs := []rune(ln)
				cs := colStart
				if cs > len(rs) {
					cs = len(rs)
				}
				ce := colEnd
				if ce <= 0 || ce > len(rs) {
					ce = len(rs)
				}
				if ce < cs {
					ce = cs
				}
				ln = string(rs[cs:ce])
			}
			sb.WriteString(fmt.Sprintf("%4d: %s\n", i, ln))
		}
		return sb.String(), false

	case "tymp_list_instruments":
		raw, err := s.eng.ListInstruments()
		if err != nil {
			return err.Error(), true
		}
		q := strings.ToLower(strings.TrimSpace(str("query")))
		if q == "" {
			return string(raw), false
		}
		var parsed struct {
			Prototypes []map[string]any `json:"prototypes"`
		}
		_ = json.Unmarshal(raw, &parsed)
		var hits []map[string]any
		for _, p := range parsed.Prototypes {
			hay := strings.ToLower(fmt.Sprintf("%v %v %v", p["id"], p["name"], p["chinese"]))
			if strings.Contains(hay, q) {
				hits = append(hits, p)
			}
		}
		b, _ := json.MarshalIndent(hits, "", "  ")
		return string(b), false

	case "tymp_validate":
		content := str("content")
		source := "inline"
		if !hasKey("content") || (content == "" && strings.TrimSpace(str("path")) != "") {
			rel := strings.TrimSpace(str("path"))
			if rel == "" {
				return "tymp_validate 需要提供 content 或 path 参数", true
			}
			loaded, err := s.readScore(ctx, rel)
			if err != nil {
				return err.Error(), true
			}
			content = loaded.Text
			source = loaded.Source
		}
		lines, _, _ := splitPreserveLines(content)
		raw, err := s.eng.ParseAST(ctx, content, false)
		if err != nil {
			out := map[string]any{
				"ok":        false,
				"source":    source,
				"lineCount": len(lines),
				"error":     err.Error(),
			}
			b, _ := json.MarshalIndent(out, "", "  ")
			return string(b), true
		}
		diagCount, diagPreview := extractDiagnosticsPreview(raw, 40)
		var ast map[string]any
		_ = json.Unmarshal(raw, &ast)
		works, _ := ast["works"].([]any)
		timeSegs, _ := ast["timeSegs"].([]any)
		voices, _ := ast["voices"].([]any)
		marks, _ := ast["marks"].([]any)
		out := map[string]any{
			"ok":              true,
			"source":          source,
			"lineCount":       len(lines),
			"headWidth":       ast["headWidth"],
			"workCount":       len(works),
			"timeSegCount":    len(timeSegs),
			"voiceCount":      len(voices),
			"markCount":       len(marks),
			"diagnosticCount": diagCount,
			"diagnostics":     diagPreview,
		}
		b, _ := json.MarshalIndent(out, "", "  ")
		return string(b), false

	case "tymp_patch_lines":
		if !s.canPropose {
			return "forbidden in plan (read-only) mode", true
		}
		rel := str("path")
		applyDirect := boolean("applyDirect")
		if applyDirect && !s.canDirectWrite {
			return "forbidden: applyDirect=true requires workspace-auto or host-unrestricted mode", true
		}
		loaded, err := s.readScore(ctx, rel)
		if err != nil {
			return err.Error(), true
		}
		startLine := num("startLine")
		endLine := num("endLine")
		newText := str("newText")
		expectedOld := str("expectedOldText")
		hasExpected := hasKey("expectedOldText") && expectedOld != ""
		expl := str("explanation")

		updated, delta, shifted, err := applyLineRangePatch(loaded.Text, startLine, endLine, newText, hasExpected, expectedOld)
		if err != nil {
			return err.Error(), true
		}
		rawAST, err := s.eng.ParseAST(ctx, updated, false)
		if err != nil {
			return fmt.Sprintf("C core AST validation failed after line patch: %v", err), true
		}
		diagCount, diagPreview := extractDiagnosticsPreview(rawAST, 20)
		res := map[string]any{
			"ok":              true,
			"path":            rel,
			"source":          loaded.Source,
			"range":           fmt.Sprintf("L%d-L%d", startLine, endLine),
			"lineDelta":       delta,
			"diagnosticCount": diagCount,
			"diagnostics":     diagPreview,
		}
		if len(shifted) > 0 {
			res["lineRefWarning"] = fmt.Sprintf("行数变化 %+d，检测到 %d 处指向下方行的 @lN 引用可能需要同步调整（或改用 tymp_apply_maintenance 自动重排）", delta, len(shifted))
			res["affectedLineRefs"] = shifted
		}
		if applyDirect {
			sha, werr := s.store.AtomicWrite(rel, updated, true, "ai-patch-lines")
			if werr != nil {
				return werr.Error(), true
			}
			s.directWritten[normRelPath(rel)] = true
			res["mode"] = "direct"
			res["sha256"] = sha[:12]
		} else {
			staged, serr := s.stageProposal(ctx, rel, loaded.Text, loaded.DiskSHA256, loaded.DiskMissing, updated, expl)
			if serr != nil {
				return serr.Error(), true
			}
			res["mode"] = "staged"
			if staged != "" {
				var sm map[string]any
				if json.Unmarshal([]byte(staged), &sm) == nil {
					res["proposal"] = sm
				} else {
					res["stagingResponse"] = staged
				}
			} else {
				res["note"] = "补丁已通过 C 核校验（无活动 staging URL，请在回复中说明改动）"
			}
		}
		b, _ := json.MarshalIndent(res, "", "  ")
		return string(b), false

	case "tymp_audit_score":
		content := str("content")
		source := "inline"
		if !hasKey("content") || (content == "" && strings.TrimSpace(str("path")) != "") {
			rel := strings.TrimSpace(str("path"))
			if rel == "" {
				return "tymp_audit_score 需要提供 path 或 content 参数", true
			}
			loaded, err := s.readScore(ctx, rel)
			if err != nil {
				return err.Error(), true
			}
			content = loaded.Text
			source = loaded.Source
		}
		raw, err := s.eng.ParseAST(ctx, content, false)
		if err != nil {
			return fmt.Sprintf("C core AST parse failed: %v", err), true
		}
		report := runScoreTheoryAudit(raw, source)
		b, _ := json.MarshalIndent(report, "", "  ")
		return string(b), false

	case "tymp_propose_patch":
		if !s.canPropose {
			return "forbidden in plan (read-only) mode", true
		}
		rel := str("path")
		proposed := str("proposedText")
		expl := str("explanation")
		var orig, origSHA string
		baseMissing := false
		if loaded, err := s.readScore(ctx, rel); err == nil {
			orig = loaded.Text
			origSHA = loaded.DiskSHA256
			baseMissing = loaded.DiskMissing
		} else if errors.Is(err, workspace.ErrNotFound) {
			baseMissing = true
		} else {
			return err.Error(), true
		}
		// Pre-validate with C core before staging!
		rawAST, err := s.eng.ParseAST(ctx, proposed, false)
		if err != nil {
			return fmt.Sprintf("C core AST validation failed: %v", err), true
		}
		diagCount, _ := extractDiagnosticsPreview(rawAST, 0)
		staged, err := s.stageProposal(ctx, rel, orig, origSHA, baseMissing, proposed, expl)
		if err != nil {
			return err.Error(), true
		}
		if staged != "" {
			return fmt.Sprintf("补丁草案已通过 C 核校验（diagnostics=%d）并推送至 Tymp Studio 前端，等待用户 A/B 试听与审批：%s", diagCount, staged), false
		}
		return fmt.Sprintf("补丁草案已通过 C 核校验（diagnostics=%d；无活动 staging URL，请在回复中说明改动）", diagCount), false

	case "tymp_apply_patch_direct":
		if !s.canDirectWrite {
			return "forbidden: direct write requires workspace-auto or host-unrestricted mode", true
		}
		rel := str("path")
		newText := str("newText")
		rawAST, err := s.eng.ParseAST(ctx, newText, false)
		if err != nil {
			return fmt.Sprintf("C core AST validation failed, write aborted: %v", err), true
		}
		sha, err := s.store.AtomicWrite(rel, newText, true, "ai-direct")
		if err != nil {
			return err.Error(), true
		}
		s.directWritten[normRelPath(rel)] = true
		diagCount, _ := extractDiagnosticsPreview(rawAST, 0)
		return fmt.Sprintf("已通过 C 核校验（diagnostics=%d）并原子写入 %s (sha256=%s)", diagCount, rel, sha[:12]), false

	case "tymp_apply_maintenance":
		if !s.canDirectWrite {
			return "forbidden: maintenance write requires workspace-auto or host-unrestricted mode", true
		}
		rel := str("path")
		sub := str("subcmd")
		loaded, err := s.readScore(ctx, rel)
		if err != nil {
			return err.Error(), true
		}
		var eargs []string
		if rawA, ok := args["args"].([]any); ok {
			for _, it := range rawA {
				if sv, ok := it.(string); ok {
					eargs = append(eargs, sv)
				}
			}
		}
		updated, logStr, err := s.eng.RunToolOnText(ctx, loaded.Text, sub, eargs...)
		if err != nil {
			return err.Error(), true
		}
		if _, err := s.store.AtomicWrite(rel, updated, true, "ai-tool-"+sub); err != nil {
			return err.Error(), true
		}
		s.directWritten[normRelPath(rel)] = true
		return logStr, false

	case "tymp_export_artifact":
		if !s.canDirectWrite {
			return "forbidden: artifact export requires workspace-auto or host-unrestricted mode", true
		}
		rel := str("path")
		format := str("format")
		outRel := str("outRel")
		loaded, err := s.readScore(ctx, rel)
		if err != nil {
			return err.Error(), true
		}
		dstAbs, err := s.store.SafePath(outRel)
		if err != nil {
			return err.Error(), true
		}
		logStr, err := s.conv.ExportToFile(ctx, loaded.Text, converter.ExportRequest{
			Format:     format,
			SvpOpts:    sv2.ExportOptions{VocalsOnly: true, Language: "mandarin"},
			JianpuOpts: jianpu.Options{MeasuresPerRow: 4, ShowChords: true, ShowLyrics: true},
		}, dstAbs)
		if err != nil {
			return err.Error(), true
		}
		return fmt.Sprintf("导出成功: %s (%s)", filepath.ToSlash(outRel), logStr), false
	}
	return "unknown tool: " + name, true
}
