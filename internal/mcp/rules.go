package mcp

import (
	_ "embed"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

//go:embed docs_rule.md
var embeddedDocsRule string

// EmbeddedDocsRule returns the embedded copy of the authoritative docs_rule.md specification.
func EmbeddedDocsRule() string {
	return embeddedDocsRule
}

type ruleSection struct {
	ID        string // e.g. "1", "1.3", "4.7", "A", "B"
	Level     int    // 2 for ##, 3 for ###
	Title     string // full heading text without leading #
	StartLine int    // 1-based line number
	EndLine   int    // 1-based inclusive line number
	Body      string // section markdown text (including heading)
}

var (
	reSubSecNum   = regexp.MustCompile(`^(\d+\.\d+)\b`)
	reAppendixLet = regexp.MustCompile(`^附录\s*([A-Za-z])\b`)
)

var cnChapterMap = map[string]string{
	"一": "1",
	"二": "2",
	"三": "3",
	"四": "4",
	"五": "5",
	"六": "6",
	"七": "7",
	"八": "8",
	"九": "9",
	"十": "10",
}

func parseRuleSections(md string) []ruleSection {
	norm := strings.ReplaceAll(md, "\r\n", "\n")
	lines := strings.Split(norm, "\n")
	type hdr struct {
		idx   int
		level int
		title string
		id    string
	}
	var hdrs []hdr
	inFence := false
	for i, ln := range lines {
		trim := strings.TrimSpace(ln)
		if strings.HasPrefix(trim, "```") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if strings.HasPrefix(trim, "### ") {
			title := strings.TrimSpace(strings.TrimPrefix(trim, "### "))
			id := deriveSectionID(3, title)
			hdrs = append(hdrs, hdr{idx: i, level: 3, title: title, id: id})
		} else if strings.HasPrefix(trim, "## ") {
			title := strings.TrimSpace(strings.TrimPrefix(trim, "## "))
			id := deriveSectionID(2, title)
			hdrs = append(hdrs, hdr{idx: i, level: 2, title: title, id: id})
		}
	}
	out := make([]ruleSection, 0, len(hdrs))
	for i, h := range hdrs {
		// Section runs until the next heading of same or higher level (so "## 四" includes all 4.x).
		endIdx := len(lines) - 1
		for j := i + 1; j < len(hdrs); j++ {
			if hdrs[j].level <= h.level {
				endIdx = hdrs[j].idx - 1
				break
			}
		}
		for endIdx > h.idx && strings.TrimSpace(lines[endIdx]) == "" {
			endIdx--
		}
		out = append(out, ruleSection{
			ID:        h.id,
			Level:     h.level,
			Title:     h.title,
			StartLine: h.idx + 1,
			EndLine:   endIdx + 1,
			Body:      strings.Join(lines[h.idx:endIdx+1], "\n"),
		})
	}
	return out
}

func deriveSectionID(level int, title string) string {
	if m := reSubSecNum.FindStringSubmatch(title); len(m) == 2 {
		return m[1]
	}
	if m := reAppendixLet.FindStringSubmatch(title); len(m) == 2 {
		return strings.ToUpper(m[1])
	}
	if level == 2 {
		for cn, num := range cnChapterMap {
			if strings.HasPrefix(title, cn+"、") {
				return num
			}
		}
	}
	return title
}

func normalizeSectionArg(s string) string {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "§")
	s = strings.TrimPrefix(s, "第")
	s = strings.TrimSuffix(s, "章")
	s = strings.TrimSuffix(s, "节")
	s = strings.TrimSpace(s)
	if num, ok := cnChapterMap[s]; ok {
		return num
	}
	lower := strings.ToLower(s)
	lower = strings.TrimPrefix(lower, "appendix")
	lower = strings.TrimPrefix(lower, "附录")
	lower = strings.TrimSpace(lower)
	if len(lower) == 1 && lower[0] >= 'a' && lower[0] <= 'z' {
		return strings.ToUpper(lower)
	}
	return strings.TrimSpace(s)
}

const maxRuleResponseBytes = 14000

// LookupRule returns the docs_rule.md TOC, matched section(s), or keyword search hits.
func LookupRule(section, query string) string {
	secs := parseRuleSections(embeddedDocsRule)
	rawSec := strings.TrimSpace(section)
	rawQuery := strings.TrimSpace(query)

	if strings.EqualFold(rawSec, "all") || strings.EqualFold(rawSec, "full") {
		return embeddedDocsRule
	}

	if (rawSec == "" && rawQuery == "") || strings.EqualFold(rawSec, "toc") || strings.EqualFold(rawSec, "list") || rawSec == "目录" {
		var sb strings.Builder
		sb.WriteString("# docs_rule.md 目录（权威 .tymp 书写规范，内置只读副本）\n")
		sb.WriteString("提示：传入 `section`（如 `\"4.3\"`、`\"7\"`、`\"B\"`、`\"和弦\"`、`\"all\"`）或 `query`（如 `\"&r\"`、`\"@lN\"`、`\"min7\"`、`\"7/8\"`）按需精读。\n\n")
		for _, s := range secs {
			indent := ""
			if s.Level == 3 {
				indent = "  "
			}
			sb.WriteString(fmt.Sprintf("%s- [%s] %s (L%d-L%d, %d B)\n", indent, s.ID, s.Title, s.StartLine, s.EndLine, len(s.Body)))
		}
		return sb.String()
	}

	var matched []ruleSection
	if rawSec != "" {
		norm := normalizeSectionArg(rawSec)
		normLow := strings.ToLower(norm)
		rawLow := strings.ToLower(rawSec)
		// 1. Exact ID match first (prefer most specific).
		for _, s := range secs {
			if strings.EqualFold(s.ID, norm) {
				matched = append(matched, s)
			}
		}
		// 2. Title substring match if no exact ID match.
		if len(matched) == 0 {
			for _, s := range secs {
				tl := strings.ToLower(s.Title)
				if strings.Contains(tl, rawLow) || (normLow != "" && strings.Contains(tl, normLow)) {
					matched = append(matched, s)
				}
			}
		}
		// 3. Fallback to treating section text as a body query.
		if len(matched) == 0 && rawQuery == "" {
			rawQuery = rawSec
		}
	}

	if rawQuery != "" {
		terms := strings.Fields(strings.ToLower(rawQuery))
		type scored struct {
			sec   ruleSection
			score int
		}
		pool := matched
		if len(pool) == 0 {
			// Prefer leaf sections (### or ## without children) to avoid duplicating whole chapters.
			for i, s := range secs {
				hasChild := s.Level == 2 && i+1 < len(secs) && secs[i+1].Level == 3
				if !hasChild {
					pool = append(pool, s)
				}
			}
		}
		var hits []scored
		for _, s := range pool {
			titleLow := strings.ToLower(s.Title)
			bodyLow := strings.ToLower(s.Body)
			score := 0
			for _, t := range terms {
				if t == "" {
					continue
				}
				if strings.Contains(titleLow, t) {
					score += 10
				}
				if c := strings.Count(bodyLow, t); c > 0 {
					score += c
				}
			}
			if score > 0 {
				hits = append(hits, scored{sec: s, score: score})
			}
		}
		sort.SliceStable(hits, func(i, j int) bool {
			if hits[i].score != hits[j].score {
				return hits[i].score > hits[j].score
			}
			return hits[i].sec.StartLine < hits[j].sec.StartLine
		})
		matched = matched[:0]
		for _, h := range hits {
			matched = append(matched, h.sec)
		}
	}

	if len(matched) == 0 {
		return fmt.Sprintf("未在 docs_rule.md 中找到匹配 section=%q query=%q 的条款。请不带参数调用 tymp_get_rule() 查看完整目录。", rawSec, rawQuery)
	}

	var sb strings.Builder
	total := 0
	shown := 0
	for _, s := range matched {
		header := fmt.Sprintf("<!-- §%s (docs_rule.md L%d-L%d) -->\n", s.ID, s.StartLine, s.EndLine)
		chunk := header + s.Body + "\n\n"
		if shown > 0 && total+len(chunk) > maxRuleResponseBytes {
			break
		}
		sb.WriteString(chunk)
		total += len(chunk)
		shown++
	}
	if shown < len(matched) {
		sb.WriteString(fmt.Sprintf("...（共命中 %d 节，已展示前 %d 节；请传入更精确的 `section` 或 `query` 查阅其余章节：", len(matched), shown))
		var rest []string
		for _, s := range matched[shown:] {
			rest = append(rest, s.ID)
		}
		sb.WriteString(strings.Join(rest, ", "))
		sb.WriteString("）\n")
	}
	return strings.TrimSpace(sb.String())
}
