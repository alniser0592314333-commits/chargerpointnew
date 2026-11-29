import React from "react";

type SarahMessageContentProps = {
  text: string;
};

type Block =
  | { type: "paragraph"; text: string }
  | { type: "heading"; level: number; text: string }
  | { type: "code"; language: string; text: string }
  | { type: "quote"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "rule" }
  | { type: "table"; rows: string[][] };

const isTableDivider = (line: string) =>
  /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

const tableCells = (line: string) =>
  line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());

const isBlockStart = (line: string) =>
  /^\s*```/.test(line)
  || /^#{1,3}\s+/.test(line)
  || /^\s*>/.test(line)
  || /^\s*([-*+]\s+|\d+[.)]\s+)/.test(line)
  || /^\s*-{3,}\s*$/.test(line);

const parseBlocks = (source: string): Block[] => {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }

    const fence = line.match(/^\s*```([\w.+-]*)\s*$/);
    if (fence) {
      const language = fence[1] || "text";
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", language, text: code.join("\n") });
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      index += 1;
      continue;
    }

    if (/^\s*-{3,}\s*$/.test(line)) {
      blocks.push({ type: "rule" });
      index += 1;
      continue;
    }

    if (index + 1 < lines.length && line.includes("|") && isTableDivider(lines[index + 1])) {
      const rows = [tableCells(line)];
      index += 2;
      while (index < lines.length && lines[index].trim() && lines[index].includes("|")) {
        rows.push(tableCells(lines[index]));
        index += 1;
      }
      blocks.push({ type: "table", rows });
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*>\s?/, ""));
        index += 1;
      }
      blocks.push({ type: "quote", text: quote.join(" ") });
      continue;
    }

    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      const isOrdered = Boolean(ordered);
      const items: string[] = [];
      while (index < lines.length) {
        const match = lines[index].match(isOrdered ? /^\s*\d+[.)]\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/);
        if (!match) break;
        items.push(match[1]);
        index += 1;
      }
      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index])) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    if (!paragraph.length) {
      paragraph.push(lines[index]);
      index += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
  }

  return blocks;
};

const renderInline = (value: string): React.ReactNode[] => {
  const pattern = /(\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<]+|\`[^\`]+\`|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*]+\*)/g;
  const parts = value.split(pattern);
  return parts.map((part, index) => {
    const markdownLink = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (markdownLink) {
      return <a key={index} href={markdownLink[2]} target="_blank" rel="noopener noreferrer" className="break-all text-emerald-700 underline decoration-emerald-500/50 underline-offset-2 dark:text-emerald-300">{markdownLink[1]}</a>;
    }
    if (/^https?:\/\//i.test(part)) {
      const urlMatch = part.match(/^(https?:\/\/[^\s<]+?)([.,!?،؛)]*)$/);
      const url = urlMatch?.[1] || part;
      const trailing = urlMatch?.[2] || "";
      return <React.Fragment key={index}><a href={url} target="_blank" rel="noopener noreferrer" className="break-all text-emerald-700 underline decoration-emerald-500/50 underline-offset-2 dark:text-emerald-300">{url}</a>{trailing}</React.Fragment>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return <code key={index} className="rounded-md bg-black/5 px-1.5 py-0.5 font-mono text-[0.92em] dark:bg-white/10">{part.slice(1, -1)}</code>;
    }
    if ((part.startsWith("**") && part.endsWith("**")) || (part.startsWith("__") && part.endsWith("__"))) {
      return <strong key={index} className="font-bold">{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("~~") && part.endsWith("~~")) {
      return <del key={index}>{part.slice(2, -2)}</del>;
    }
    if (part.startsWith("*") && part.endsWith("*")) {
      return <em key={index}>{part.slice(1, -1)}</em>;
    }
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
};

export const SarahMessageContent: React.FC<SarahMessageContentProps> = ({ text }) => {
  const blocks = parseBlocks(text);

  return (
    <div className="sarah-message-content min-w-0 space-y-3 break-words text-start">
      {blocks.map((block, index) => {
        if (block.type === "heading") {
          const classes = block.level === 1 ? "text-base font-extrabold" : block.level === 2 ? "text-[15px] font-bold" : "text-sm font-bold";
          return <div key={index} className={classes}>{renderInline(block.text)}</div>;
        }
        if (block.type === "code") {
          return (
            <div key={index} dir="ltr" className="overflow-hidden rounded-xl border border-black/10 bg-slate-950 text-slate-100 dark:border-white/10">
              <div className="border-b border-white/10 px-3 py-1.5 text-[10px] uppercase tracking-wider text-slate-400">{block.language}</div>
              <pre className="overflow-x-auto p-3 text-left text-xs leading-6"><code>{block.text}</code></pre>
            </div>
          );
        }
        if (block.type === "quote") {
          return <blockquote key={index} className="border-s-2 border-emerald-500/70 pe-3 text-sm opacity-90">{renderInline(block.text)}</blockquote>;
        }
        if (block.type === "rule") return <hr key={index} className="border-current/15" />;
        if (block.type === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return <ListTag key={index} className={block.ordered ? "list-decimal space-y-1 pe-6" : "list-disc space-y-1 pe-6"}>{block.items.map((item, itemIndex) => <li key={itemIndex} className="ps-1">{renderInline(item)}</li>)}</ListTag>;
        }
        if (block.type === "table") {
          const [header, ...rows] = block.rows;
          return (
            <div key={index} className="overflow-x-auto rounded-xl border border-current/15">
              <table className="w-full min-w-max border-collapse text-start text-xs">
                <thead className="bg-black/5 dark:bg-white/5"><tr>{header.map((cell, cellIndex) => <th key={cellIndex} className="border-b border-current/15 px-3 py-2 font-bold">{renderInline(cell)}</th>)}</tr></thead>
                <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex} className="border-b border-current/10 last:border-0">{header.map((_, cellIndex) => <td key={cellIndex} className="px-3 py-2 align-top">{renderInline(row[cellIndex] || "")}</td>)}</tr>)}</tbody>
              </table>
            </div>
          );
        }
        return <p key={index} className="whitespace-pre-wrap leading-7">{renderInline(block.text)}</p>;
      })}
    </div>
  );
};
