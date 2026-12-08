package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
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

// RunStdio starts the built-in MCP JSON-RPC 2.0 server over stdin/stdout for Antigravity (agy).
func RunStdio(opts ServerOptions) error {
	store, err := workspace.NewStore(opts.WorkspaceDir)
	if err != nil {
		return err
	}
	eng := engine.New(opts.CoreDir)
	defer eng.Close()
	svpExp := sv2.NewExporter(eng)
	conv := converter.New(eng, svpExp, "")

	writeResp := func(id any, result any, rpcErr any) {
		msg := map[string]any{"jsonrpc": "2.0", "id": id}
		if rpcErr != nil {
			msg["error"] = rpcErr
		} else {
			msg["result"] = result
		}
		b, _ := json.Marshal(msg)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}

	canDirectWrite := opts.Permission == "workspace-auto" || opts.Permission == "host-unrestricted"
	canPropose := opts.Permission != "plan"

	sc := bufio.NewScanner(os.Stdin)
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
				"serverInfo":      map[string]string{"name": "tymp-mcp", "version": "1.0.0"},
				"capabilities":    map[string]any{"tools": map[string]any{}},
			}, nil)
		case "notifications/initialized":
			// no response
		case "tools/list":
			tools := []map[string]any{
				toolDef("tymp_get_score_summary", "读取 .tymp 曲谱结构摘要（作品、拍号/调号、声部行号、标记、诊断计数）", map[string]any{
					"path": propStr("工作区相对路径"),
				}, []string{"path"}),
				toolDef("tymp_read_region", "按物理行号范围读取 .tymp 原文及对应列切片", map[string]any{
					"path":      propStr("工作区相对路径"),
					"startLine": propInt("起始行号(1基)"),
					"endLine":   propInt("结束行号(1基)"),
				}, []string{"path"}),
				toolDef("tymp_list_instruments", "按中/英文或缩写模糊检索 instruments.h 乐器原型", map[string]any{
					"query": propStr("搜索关键字"),
				}, nil),
			}
			if canPropose {
				tools = append(tools, toolDef("tymp_propose_patch", "提交整份或局部修订后的 .tymp 补丁草案（经 C 解析核预检后推送给用户可视化 Diff 与 A/B 试听审批）", map[string]any{
					"path":         propStr("工作区相对路径"),
					"proposedText": propStr("修订后的完整 .tymp 文本"),
					"explanation":  propStr("本次编曲修改说明"),
				}, []string{"path", "proposedText"}))
			}
			if canDirectWrite {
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
			writeResp(req.ID, map[string]any{"tools": tools}, nil)

		case "tools/call":
			var p struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			_ = json.Unmarshal(req.Params, &p)
			resText, isErr := handleToolCall(opts, store, eng, conv, p.Name, p.Arguments, canPropose, canDirectWrite)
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
func propStr(desc string) map[string]string { return map[string]string{"type": "string", "description": desc} }
func propInt(desc string) map[string]string { return map[string]string{"type": "integer", "description": desc} }

func handleToolCall(opts ServerOptions, store *workspace.Store, eng *engine.Engine, conv *converter.Pipeline,
	name string, args map[string]any, canPropose, canDirectWrite bool) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	str := func(k string) string { s, _ := args[k].(string); return s }
	num := func(k string) int { f, _ := args[k].(float64); return int(f) }

	switch name {
	case "tymp_get_score_summary":
		txt, _, err := store.ReadFile(str("path"))
		if err != nil {
			return err.Error(), true
		}
		raw, err := eng.ParseAST(ctx, txt, false)
		if err != nil {
			return err.Error(), true
		}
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
		summary := map[string]any{
			"headWidth":   ast["headWidth"],
			"works":       ast["works"],
			"timeSegs":    ast["timeSegs"],
			"groups":      ast["groups"],
			"voices":      vsum,
			"marks":       ast["marks"],
			"diagnostics": ast["diagnostics"],
		}
		b, _ := json.MarshalIndent(summary, "", "  ")
		return string(b), false

	case "tymp_read_region":
		txt, _, err := store.ReadFile(str("path"))
		if err != nil {
			return err.Error(), true
		}
		lines := strings.Split(txt, "\n")
		lo := num("startLine")
		hi := num("endLine")
		if lo < 1 {
			lo = 1
		}
		if hi <= 0 || hi > len(lines) {
			hi = len(lines)
		}
		var sb strings.Builder
		for i := lo; i <= hi && i <= len(lines); i++ {
			sb.WriteString(fmt.Sprintf("%4d: %s\n", i, strings.TrimRight(lines[i-1], "\r")))
		}
		return sb.String(), false

	case "tymp_list_instruments":
		raw, err := eng.ListInstruments()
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

	case "tymp_propose_patch":
		if !canPropose {
			return "forbidden in plan (read-only) mode", true
		}
		rel := str("path")
		proposed := str("proposedText")
		expl := str("explanation")
		orig, origSHA, err := store.ReadFile(rel)
		baseMissing := false
		if err != nil {
			orig = ""
			origSHA = ""
			baseMissing = true
		}
		// Pre-validate with C core before staging!
		if _, err := eng.ParseAST(ctx, proposed, false); err != nil {
			return fmt.Sprintf("C core AST validation failed: %v", err), true
		}
		if opts.StagingURL != "" {
			body, _ := json.Marshal(map[string]any{
				"turnId":        opts.TurnID,
				"workspaceRoot": store.Root(),
				"filePath":      rel,
				"baseSha256":    origSHA,
				"baseMissing":   baseMissing,
				"explanation":   expl,
				"originalText":  orig,
				"proposedText":  proposed,
			})
			req, _ := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(opts.StagingURL, "/")+"/internal/ai/proposals", bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-Tymp-Internal-Token", opts.Token)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				return fmt.Sprintf("failed to stage proposal: %v", err), true
			}
			rb, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode >= 300 {
				return fmt.Sprintf("staging rejected (%d): %s", resp.StatusCode, string(rb)), true
			}
			return "补丁草案已通过 C 核校验并推送至 Tymp Studio 前端，等待用户 A/B 试听与审批：" + string(rb), false
		}
		return "补丁草案已通过 C 核校验（无活动 staging URL，请在回复中说明改动）", false

	case "tymp_apply_patch_direct":
		if !canDirectWrite {
			return "forbidden: direct write requires workspace-auto or host-unrestricted mode", true
		}
		rel := str("path")
		newText := str("newText")
		if _, err := eng.ParseAST(ctx, newText, false); err != nil {
			return fmt.Sprintf("C core AST validation failed, write aborted: %v", err), true
		}
		sha, err := store.AtomicWrite(rel, newText, true, "ai-direct")
		if err != nil {
			return err.Error(), true
		}
		return fmt.Sprintf("已通过 C 核校验并原子写入 %s (sha256=%s)", rel, sha[:12]), false

	case "tymp_apply_maintenance":
		if !canDirectWrite {
			return "forbidden: maintenance write requires workspace-auto or host-unrestricted mode", true
		}
		rel := str("path")
		sub := str("subcmd")
		txt, _, err := store.ReadFile(rel)
		if err != nil {
			return err.Error(), true
		}
		var eargs []string
		if rawA, ok := args["args"].([]any); ok {
			for _, it := range rawA {
				if s, ok := it.(string); ok {
					eargs = append(eargs, s)
				}
			}
		}
		updated, logStr, err := eng.RunToolOnText(ctx, txt, sub, eargs...)
		if err != nil {
			return err.Error(), true
		}
		if _, err := store.AtomicWrite(rel, updated, true, "ai-tool-"+sub); err != nil {
			return err.Error(), true
		}
		return logStr, false

	case "tymp_export_artifact":
		if !canDirectWrite {
			return "forbidden: artifact export requires workspace-auto or host-unrestricted mode", true
		}
		rel := str("path")
		format := str("format")
		outRel := str("outRel")
		txt, _, err := store.ReadFile(rel)
		if err != nil {
			return err.Error(), true
		}
		dstAbs, err := store.SafePath(outRel)
		if err != nil {
			return err.Error(), true
		}
		logStr, err := conv.ExportToFile(ctx, txt, converter.ExportRequest{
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
