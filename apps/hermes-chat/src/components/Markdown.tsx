import { createElement, Fragment, memo, type ReactNode } from "react";
import type { HermesChatClient } from "../lib/api";
import { CodeBlock, InlineCode } from "./Copy";
import { classifyMediaUrl, MediaRenderer } from "./MediaRenderer";

// A small, dependency-free Markdown renderer. Renders to React elements (never
// dangerouslySetInnerHTML) so agent/user content can't inject markup. Covers the
// subset that shows up in Paperclip issues and Hermes chats: headings,
// bold/italic, inline code, fenced code blocks, links, images, videos,
// ordered/unordered lists, blockquotes, hr, tables, and paragraphs.

let keySeq = 0;
const nextKey = () => `md${keySeq++}`;

// Inline formatting: bold, italic, `code`, ![alt](url), [text](url), and bare autolinks.
function renderInline(
  text: string,
  client?: HermesChatClient | null,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Order matters: code first (so its contents aren't re-parsed), then media/links, then emphasis.
  const pattern =
    /(`[^`]+`)|(!\[[^\]]*\]\([^)]+\))|(\[[^\]]+\]\([^)]+\))|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*]+\*)|(_[^_]+_)|(https?:\/\/[^\s)]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("`")) {
      nodes.push(<InlineCode key={nextKey()} code={tok.slice(1, -1)} />);
    } else if (tok.startsWith("![")) {
      const inner = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(tok);
      if (inner) {
        const alt = inner[1] ?? "";
        const src = (inner[2] ?? "").trim();
        const media = classifyMediaUrl(src);
        if (media) {
          nodes.push(
            <MediaRenderer
              key={nextKey()}
              media={{ kind: media.kind, src, alt, fileId: media.fileId }}
              client={client}
            />,
          );
        } else if (/^https?:\/\//i.test(src)) {
          // Markdown image syntax pointing at an extensionless image URL
          nodes.push(
            <MediaRenderer
              key={nextKey()}
              media={{ kind: "image", src, alt }}
              client={client}
            />,
          );
        } else {
          nodes.push(tok);
        }
      } else {
        nodes.push(tok);
      }
    } else if (tok.startsWith("[")) {
      const inner = /\[([^\]]+)\]\(([^)]+)\)/.exec(tok);
      const src = inner?.[2] ?? "";
      const media = classifyMediaUrl(src);
      if (media?.kind === "audio") {
        nodes.push(
          <MediaRenderer
            key={nextKey()}
            media={{ ...media, src, alt: inner?.[1] ?? "" }}
            client={client}
          />,
        );
      } else if (inner) {
        nodes.push(
          <a
            key={nextKey()}
            href={inner[2] ?? "#"}
            target="_blank"
            rel="noreferrer noopener"
            className="md-link"
          >
            {inner[1] ?? ""}
          </a>,
        );
      } else nodes.push(tok);
    } else if (tok.startsWith("**") || tok.startsWith("__")) {
      nodes.push(
        <strong key={nextKey()}>
          {renderInline(tok.slice(2, -2), client)}
        </strong>,
      );
    } else if (tok.startsWith("*") || tok.startsWith("_")) {
      nodes.push(
        <em key={nextKey()}>{renderInline(tok.slice(1, -1), client)}</em>,
      );
    } else if (tok.startsWith("http")) {
      const media = classifyMediaUrl(tok);
      if (media) {
        nodes.push(
          <MediaRenderer
            key={nextKey()}
            media={{ kind: media.kind, src: tok, alt: "" }}
            client={client}
          />,
        );
      } else {
        nodes.push(
          <a
            key={nextKey()}
            href={tok}
            target="_blank"
            rel="noreferrer noopener"
            className="md-link"
          >
            {tok}
          </a>,
        );
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function renderLinesWithBreaks(
  lines: string[],
  client?: HermesChatClient | null,
): ReactNode[] {
  const out: ReactNode[] = [];
  lines.forEach((line, i) => {
    if (i > 0) out.push(<br key={nextKey()} />);
    out.push(<Fragment key={nextKey()}>{renderInline(line, client)}</Fragment>);
  });
  return out;
}

// Every render makes new keys, so unchanged text must not render again: it would
// end a text selection and the "Copied" note.
export const Markdown = memo(function Markdown({
  text,
  className,
  client,
}: {
  text: string;
  className?: string;
  client?: HermesChatClient | null;
}) {
  const blocks: ReactNode[] = [];
  const lines = (text ?? "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  const flushList = (ordered: boolean, items: string[]) => {
    const children = items.map((item) => (
      <li key={nextKey()}>{renderInline(item, client)}</li>
    ));
    blocks.push(
      ordered ? (
        <ol key={nextKey()} className="md-list">
          {children}
        </ol>
      ) : (
        <ul key={nextKey()} className="md-list">
          {children}
        </ul>
      ),
    );
  };

  const at = (n: number): string => lines[n] ?? "";

  while (i < lines.length) {
    const line = at(i);

    // Fenced code block
    if (/^```/.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(at(i))) code.push(at(i++));
      i++; // closing fence
      blocks.push(<CodeBlock key={nextKey()} code={code.join("\n")} />);
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Table (GFM pipe table): header row, |---|---| separator, body rows
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(at(i + 1))) {
      const splitRow = (row: string): string[] =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split(/(?<!\\)\|/)
          .map((c) => c.trim().replace(/\\\|/g, "|"));
      const header = splitRow(line);
      i += 2; // header + separator
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|?\s*$/.test(at(i))) {
        const row = splitRow(at(i++));
        // pad/trim to header width so ragged rows still render
        while (row.length < header.length) row.push("");
        rows.push(row.slice(0, header.length));
      }
      blocks.push(
        <div key={nextKey()} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {header.map((cell) => (
                  <th key={nextKey()}>{renderInline(cell, client)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={nextKey()}>
                  {row.map((cell) => (
                    <td key={nextKey()}>{renderInline(cell, client)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={nextKey()} className="md-hr" />);
      i++;
      continue;
    }

    // Heading
    // Must match whatever ends a paragraph below, so also a lone \r in the line.
    const heading = /^(#{1,6})\s+(.*)$/s.exec(line);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      const content = renderInline(heading[2] ?? "", client);
      const tag = `h${Math.min(level + 1, 6)}`;
      blocks.push(
        createElement(tag, { key: nextKey(), className: "md-h" }, content),
      );
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test(at(i)))
        quote.push(at(i++).replace(/^>\s?/, ""));
      blocks.push(
        <blockquote key={nextKey()} className="md-quote">
          {renderLinesWithBreaks(quote, client)}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(at(i)))
        items.push(at(i++).replace(/^\s*[-*+]\s+/, ""));
      flushList(false, items);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(at(i)))
        items.push(at(i++).replace(/^\s*\d+\.\s+/, ""));
      flushList(true, items);
      continue;
    }

    // Paragraph (consume until blank line or a block starter)
    const para: string[] = [];
    while (
      i < lines.length &&
      at(i).trim() !== "" &&
      !/^```/.test(at(i)) &&
      !/^(#{1,6})\s+/.test(at(i)) &&
      !/^>\s?/.test(at(i)) &&
      !/^\s*[-*+]\s+/.test(at(i)) &&
      !/^\s*\d+\.\s+/.test(at(i)) &&
      !/^(-{3,}|\*{3,}|_{3,})\s*$/.test(at(i))
    ) {
      para.push(at(i++));
    }
    blocks.push(
      <p key={nextKey()} className="md-p">
        {renderLinesWithBreaks(para, client)}
      </p>,
    );
  }

  return (
    <div className={className ? `markdown ${className}` : "markdown"}>
      {blocks}
    </div>
  );
});
