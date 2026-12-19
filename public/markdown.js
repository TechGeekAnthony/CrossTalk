// Reads the text an AI writes for a document (Markdown) or a spreadsheet (CSV) into plain data. The window uses it to
// show the file, and CrossTalk uses the same to make the real PDF, Word, PowerPoint or Excel file, so what's shown is
// what's in the file. Nothing here makes HTML: every piece of text stays text.

const LINK = /^(https?:\/\/|mailto:)/i;

// One line of text → runs: [{ text, bold, italic, code, strike, link }]
export function inline(s, style = {}) {
  const runs = [];
  const put = (text, more = {}) => text && runs.push({ text, ...style, ...more });
  const RULES = [
    [/(`+)([\s\S]+?)\1/, (m) => put(m[2].replace(/^ (.+) $/, "$1"), { code: true })],
    [/!?\[([^\]\n]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/, (m) => runs.push(...inline(m[1] || m[2], { ...style, ...(LINK.test(m[2]) ? { link: m[2] } : {}) }))],
    [/\*\*(?=\S)([\s\S]*?\S)\*\*|(?<!\w)__(?=\S)([\s\S]*?\S)__(?!\w)/, (m) => runs.push(...inline(m[1] ?? m[2], { ...style, bold: true }))],
    [/~~(?=\S)([\s\S]*?\S)~~/, (m) => runs.push(...inline(m[1], { ...style, strike: true }))],
    [/(?<![\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])|(?<!\w)_(?=[^\s_])([^_]*?[^\s_])_(?!\w)/, (m) => runs.push(...inline(m[1] ?? m[2], { ...style, italic: true }))],
    [/\bhttps?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/, (m) => put(m[0], { link: m[0] })],
    [/\\([\\`*_{}[\]()#+\-.!|~>])/, (m) => put(m[1])],
    [/<br\s*\/?>/i, () => put("\n")],
  ];
  // (links inside a link's own text stay text)
  const rules = style.link ? RULES.filter((_, i) => i !== 1 && i !== 5) : RULES;
  let rest = String(s ?? "");
  while (rest) {
    let first = null;
    for (const [re, take] of rules) {
      const m = re.exec(rest);
      if (m && (!first || m.index < first.m.index)) first = { m, take };
    }
    if (!first) {
      put(rest);
      break;
    }
    put(rest.slice(0, first.m.index));
    first.take(first.m);
    rest = rest.slice(first.m.index + first.m[0].length);
  }
  return runs;
}
export const plainText = (runs) => runs.map((r) => r.text).join("");

const cells = (line) =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    // A pipe in inline code belongs to that cell, just like an escaped pipe.
    .replace(/(`+)[^`]+\1/g, (code) => code.replace(/(?<!\\)\|/g, "\\|"))
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const ITEM = /^(\s*)(?:([-*+•])|(\d{1,9})[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const RULE = /^ {0,3}([-*_])\s*(?:\1\s*){2,}$/;

// Markdown → blocks: heading { level, runs }, text { runs }, quote { runs }, list { items: [{ level, number, runs }] },
// code { lang, text }, table { head, rows, align } (cells are runs), and rule.
export function parseMarkdown(src, { chat = false } = {}) {
  const text = String(src ?? "").replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
  const lines = (chat ? text : text.replace(/^---\n(?:[\w-]+:.*\n)+---\n/, "")).split("\n");
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      i++;
      const end = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (i < lines.length && !end.test(lines[i])) body.push(lines[i++]);
      i++;
      blocks.push({ type: "code", lang: fence[2], text: body.join("\n") });
      continue;
    }
    const head = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (head) {
      blocks.push({ type: "heading", level: head[1].length, runs: inline(head[2]) });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const first = cells(line);
      const align = cells(lines[i + 1]).map((c) => (/^:-*:$/.test(c) ? "center" : /:$/.test(c) ? "right" : "left"));
      if (first.length === align.length) {
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          const row = cells(lines[i++]);
          // A stray pipe in a chat message shouldn't make the rest of the line disappear.
          if (chat && row.length > first.length) row.push(row.splice(first.length - 1).join(" | "));
          rows.push(first.map((_, n) => inline(row[n] ?? "")));
        }
        blocks.push({ type: "table", head: first.map((c) => inline(c)), rows, align });
        continue;
      }
    }
    if (/^ {0,3}>/.test(line)) {
      const body = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) body.push(lines[i++].replace(/^ {0,3}> ?/, ""));
      blocks.push({ type: "quote", runs: inline(body.join("\n").trim()) });
      continue;
    }
    if (ITEM.test(line)) {
      const items = [];
      const indents = [];
      while (i < lines.length) {
        const m = ITEM.exec(lines[i]);
        if (m && !RULE.test(lines[i])) {
          const indent = m[1].replace(/\t/g, "    ").length;
          while (indents.length && indent < indents.at(-1)) indents.pop();
          if (!indents.length || indent > indents.at(-1)) indents.push(indent);
          items.push({ level: Math.min(indents.length - 1, 5), number: m[3] ? Number(m[3]) : null, text: m[4].replace(/^\[ \]\s+/, "☐ ").replace(/^\[[xX]\]\s+/, "☑ ") });
          i++;
        } else if (lines[i].trim() && /^\s+\S/.test(lines[i]) && !FENCE.test(lines[i])) items.at(-1).text += `\n${lines[i++].trim()}`; // (an item that goes on over more lines)
        else if (!lines[i].trim() && ITEM.test(lines[i + 1] ?? "") && !RULE.test(lines[i + 1])) i++; // (a blank line between two items)
        else break;
      }
      blocks.push({ type: "list", items: items.map(({ text, ...item }) => ({ ...item, runs: inline(text) })) });
      continue;
    }
    const body = [];
    while (i < lines.length && lines[i].trim() && !(body.length && (FENCE.test(lines[i]) || /^ {0,3}#{1,6}\s/.test(lines[i]) || RULE.test(lines[i]) || /^ {0,3}>/.test(lines[i]) || ITEM.test(lines[i]) || (lines[i].includes("|") && TABLE_RULE.test(lines[i + 1] ?? "") && lines[i + 1].includes("-"))))) body.push(lines[i++].trimEnd());
    blocks.push({ type: "text", runs: inline(body.map((l) => l.trimStart()).join("\n")) });
  }
  return blocks;
}

// A presentation: slides are kept apart by --- lines; without any, every # or ## heading starts one.
// → [{ title (runs), blocks }]
export function parseSlides(src) {
  const blocks = parseMarkdown(src);
  const ruled = blocks.some((b) => b.type === "rule");
  const slides = [[]];
  for (const b of blocks) {
    if (ruled ? b.type === "rule" : b.type === "heading" && b.level <= 2 && slides.at(-1).length) slides.push([]);
    if (b.type !== "rule") slides.at(-1).push(b);
  }
  return slides
    .filter((s) => s.length)
    .map((s) => (s[0].type === "heading" ? { title: s[0].runs, blocks: s.slice(1) } : { title: [], blocks: s }));
}

// CSV (or tabs) → rows of text, quoted cells included.
export function parseCsv(src, sep = null) {
  const s = String(src ?? "").replace(/^\uFEFF/, "");
  const top = s.slice(0, (s.indexOf("\n") + 1 || s.length + 1) - 1);
  const count = (c) => top.split(c).length;
  sep ??= [",", "\t", ";"].reduce((best, c) => (count(c) > count(best) ? c : best));
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let wasQuoted = false;
  const endCell = () => (row.push(wasQuoted ? cell : cell.trim()), (cell = ""), (wasQuoted = false));
  const endRow = () => (endCell(), rows.push(row), (row = []));
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (c === '"' && !cell.trim()) (quoted = wasQuoted = true), (cell = "");
    else if (c === sep) endCell();
    else if (c === "\n") endRow();
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) endRow();
  while (rows.length && rows.at(-1).every((c) => !c)) rows.pop();
  return rows;
}

// A workbook: CSV, where a line "# Sheet: Name" starts each sheet (none: one sheet). → [{ name, rows }]
export function parseSheets(src, name = "Sheet1") {
  const sheets = [];
  let part = [];
  let title = null;
  const done = () => {
    const rows = parseCsv(part.join("\n").replace(/^\n+/, ""));
    if (rows.length || title != null) sheets.push({ name: title ?? name, rows });
    part = [];
  };
  for (const line of String(src ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const m = /^#\s*Sheet:\s*(.+?)[\s,]*$/i.exec(line);
    if (m) {
      done();
      title = m[1];
    } else part.push(line);
  }
  done();
  return sheets.length ? sheets : [{ name, rows: [] }];
}
