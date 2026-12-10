import React from 'react';
import { FileText } from 'lucide-react';
import type { AiArtifactInfo } from '../api/types';

export interface MarkdownViewProps {
  text: string;
  artifacts?: AiArtifactInfo[];
  onOpenArtifact?: (artifact: AiArtifactInfo) => void;
  compact?: boolean;
}

function extractLinkBasename(rawHref: string): string {
  const cleaned = rawHref.split('#')[0].split('?')[0].trim();
  let decoded = cleaned;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    // keep raw if malformed percent-encoding
  }
  const normalized = decoded.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function matchArtifact(
  label: string,
  href: string,
  artifacts?: AiArtifactInfo[]
): AiArtifactInfo | undefined {
  if (!artifacts || artifacts.length === 0) return undefined;
  const baseHref = extractLinkBasename(href).toLowerCase();
  const trimLabel = label.trim().toLowerCase();
  return (
    artifacts.find((a) => a.name.toLowerCase() === baseHref && baseHref !== '') ||
    artifacts.find((a) => a.name.toLowerCase() === trimLabel && trimLabel !== '') ||
    artifacts.find((a) => a.title.trim().toLowerCase() === trimLabel && trimLabel !== '')
  );
}

function isSafeHttpUrl(href: string): boolean {
  const low = href.trim().toLowerCase();
  return low.startsWith('https://') || low.startsWith('http://');
}

function renderInline(
  line: string,
  artifacts: AiArtifactInfo[] | undefined,
  onOpenArtifact: ((artifact: AiArtifactInfo) => void) | undefined,
  keyPrefix: string
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Tokenize inline code, markdown links, bold, and italic without HTML parsing (zero XSS surface).
  const tokenRe = /(`[^`]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  let k = 0;

  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > lastIdx) {
      nodes.push(line.slice(lastIdx, m.index));
    }
    const tok = m[0];
    const key = `${keyPrefix}-${k++}`;
    if (tok.startsWith('`') && tok.endsWith('`')) {
      nodes.push(
        <code
          key={key}
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '0.9em',
            padding: '1px 4px',
            borderRadius: 4,
            background: 'var(--bg-input)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          {tok.slice(1, -1)}
        </code>
      );
    } else if (tok.startsWith('[')) {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (lm) {
        const label = lm[1];
        const href = lm[2].trim();
        const art = matchArtifact(label, href, artifacts);
        if (art && onOpenArtifact) {
          nodes.push(
            <button
              key={key}
              type="button"
              data-testid="md-artifact-link"
              className="btn btn-sm btn-ghost-border"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: 22,
                padding: '0 7px',
                margin: '0 2px',
                fontSize: 11,
                verticalAlign: 'middle',
                color: 'var(--accent)',
                borderColor: 'var(--accent)',
              }}
              onClick={() => onOpenArtifact(art)}
              title={`在 Tymp Studio 中预览 ${art.name}`}
            >
              <FileText size={11} />
              <span>{label}</span>
            </button>
          );
        } else if (isSafeHttpUrl(href)) {
          nodes.push(
            <a
              key={key}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'var(--accent)', textDecoration: 'underline' }}
            >
              {label}
            </a>
          );
        } else {
          // Non-allowlisted local file:// or unsafe URI scheme: render inert text safely.
          nodes.push(
            <code
              key={key}
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: '0.9em',
                padding: '1px 4px',
                borderRadius: 4,
                background: 'var(--bg-input)',
              }}
              title={href}
            >
              {label}
            </code>
          );
        }
      } else {
        nodes.push(tok);
      }
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      nodes.push(
        <strong key={key}>
          {renderInline(tok.slice(2, -2), artifacts, onOpenArtifact, `${key}-b`)}
        </strong>
      );
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      nodes.push(
        <em key={key}>
          {renderInline(tok.slice(1, -1), artifacts, onOpenArtifact, `${key}-i`)}
        </em>
      );
    } else {
      nodes.push(tok);
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

const ALERT_STYLES: Record<string, { label: string; border: string; bg: string; color: string }> = {
  NOTE: { label: '说明', border: 'var(--accent)', bg: 'var(--accent-soft)', color: 'var(--accent)' },
  TIP: { label: '提示', border: 'var(--success)', bg: 'var(--success-soft)', color: 'var(--success)' },
  IMPORTANT: { label: '重要', border: 'var(--accent)', bg: 'var(--accent-soft)', color: 'var(--accent)' },
  WARNING: { label: '注意', border: 'var(--warn)', bg: 'var(--warn-soft)', color: 'var(--warn)' },
  CAUTION: { label: '警告', border: 'var(--danger)', bg: 'var(--danger-soft)', color: 'var(--danger)' },
};

export const MarkdownView: React.FC<MarkdownViewProps> = ({
  text,
  artifacts,
  onOpenArtifact,
  compact = false,
}) => {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  const gap = compact ? 6 : 10;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '') {
      i++;
      continue;
    }

    // Fenced code block
    const fenceM = /^(`{3,})(.*)$/.exec(trimmed);
    if (fenceM) {
      const fence = fenceM[1];
      const lang = fenceM[2].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <div
          key={`code-${i}`}
          style={{
            borderRadius: 7,
            background: 'var(--bg-input)',
            border: '1px solid var(--border-subtle)',
            overflow: 'hidden',
          }}
        >
          {lang && (
            <div
              style={{
                fontSize: 10,
                padding: '3px 8px',
                color: 'var(--text-muted)',
                borderBottom: '1px solid var(--border-subtle)',
                fontFamily: 'var(--font-mono)',
              }}
            >
              {lang}
            </div>
          )}
          <pre
            style={{
              margin: 0,
              padding: compact ? '6px 8px' : '9px 11px',
              overflowX: 'auto',
              fontFamily: 'var(--font-mono)',
              fontSize: compact ? 11 : 12,
              lineHeight: 1.45,
            }}
          >
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(
        <hr
          key={`hr-${i}`}
          style={{ border: 'none', borderTop: '1px solid var(--border-subtle)', margin: '4px 0' }}
        />
      );
      i++;
      continue;
    }

    // Headings
    const headM = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headM) {
      const level = headM[1].length;
      const body = renderInline(headM[2], artifacts, onOpenArtifact, `h-${i}`);
      const sizes = compact ? [14.5, 13.5, 12.5, 12] : [18, 15.5, 14, 13];
      blocks.push(
        <div
          key={`h-${i}`}
          style={{
            fontSize: sizes[level - 1],
            fontWeight: 700,
            lineHeight: 1.35,
            marginTop: level <= 2 ? (compact ? 4 : 8) : 2,
            paddingBottom: level === 1 ? 4 : 0,
            borderBottom: level === 1 ? '1px solid var(--border-subtle)' : undefined,
          }}
        >
          {body}
        </div>
      );
      i++;
      continue;
    }

    // Blockquote / GitHub Alert
    if (trimmed.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const alertM = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(qLines[0] || '');
      if (alertM) {
        const style = ALERT_STYLES[alertM[1].toUpperCase()] ?? ALERT_STYLES.NOTE;
        const rest = [alertM[2], ...qLines.slice(1)].filter((s) => s.trim() !== '');
        blocks.push(
          <div
            key={`alert-${i}`}
            style={{
              borderLeft: `3px solid ${style.border}`,
              background: style.bg,
              borderRadius: '0 6px 6px 0',
              padding: compact ? '6px 8px' : '8px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 700, color: style.color }}>{style.label}</div>
            {rest.map((rl, rIdx) => (
              <div key={rIdx} style={{ lineHeight: 1.5 }}>
                {renderInline(rl, artifacts, onOpenArtifact, `al-${i}-${rIdx}`)}
              </div>
            ))}
          </div>
        );
      } else {
        blocks.push(
          <blockquote
            key={`bq-${i}`}
            style={{
              margin: 0,
              padding: '4px 10px',
              borderLeft: '3px solid var(--border-strong)',
              color: 'var(--text-secondary)',
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
            }}
          >
            {qLines.map((ql, qIdx) => (
              <div key={qIdx}>{renderInline(ql, artifacts, onOpenArtifact, `bq-${i}-${qIdx}`)}</div>
            ))}
          </blockquote>
        );
      }
      continue;
    }

    // Markdown table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      lines[i + 1].trim().includes('|') &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push(
        <div key={`tbl-${i}`} style={{ overflowX: 'auto' }}>
          <table
            style={{
              width: '100%',
              borderCollapse: 'collapse',
              fontSize: compact ? 11.5 : 12.5,
            }}
          >
            <thead>
              <tr>
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    style={{
                      textAlign: 'left',
                      padding: compact ? '4px 7px' : '6px 9px',
                      borderBottom: '1.5px solid var(--border-strong)',
                      background: 'var(--bg-panel-alt)',
                      fontWeight: 700,
                    }}
                  >
                    {renderInline(h, artifacts, onOpenArtifact, `th-${i}-${hIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, rIdx) => (
                <tr key={rIdx} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} style={{ padding: compact ? '4px 7px' : '6px 9px', verticalAlign: 'top' }}>
                      {renderInline(r[cIdx] ?? '', artifacts, onOpenArtifact, `td-${i}-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul
          key={`ul-${i}`}
          style={{
            margin: 0,
            paddingLeft: 18,
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
          }}
        >
          {items.map((it, idx) => (
            <li key={idx} style={{ lineHeight: 1.5 }}>
              {renderInline(it, artifacts, onOpenArtifact, `ul-${i}-${idx}`)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      blocks.push(
        <ol
          key={`ol-${i}`}
          style={{
            margin: 0,
            paddingLeft: 20,
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
          }}
        >
          {items.map((it, idx) => (
            <li key={idx} style={{ lineHeight: 1.5 }}>
              {renderInline(it, artifacts, onOpenArtifact, `ol-${i}-${idx}`)}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(`{3,}|#{1,4}\s+|>\s?|[-*+]\s+|\d+\.\s+|(-{3,}|\*{3,}|_{3,})$)/.test(lines[i].trim())
    ) {
      if (
        lines[i].includes('|') &&
        i + 1 < lines.length &&
        lines[i + 1].includes('|') &&
        isTableSeparator(lines[i + 1])
      ) {
        break;
      }
      pLines.push(lines[i]);
      i++;
    }
    blocks.push(
      <div key={`p-${i}`} style={{ lineHeight: 1.55, wordBreak: 'break-word' }}>
        {pLines.map((pl, pIdx) => (
          <React.Fragment key={pIdx}>
            {pIdx > 0 && <br />}
            {renderInline(pl, artifacts, onOpenArtifact, `p-${i}-${pIdx}`)}
          </React.Fragment>
        ))}
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap,
        fontSize: compact ? 12 : 13,
        color: 'var(--text-primary)',
      }}
    >
      {blocks}
    </div>
  );
};
