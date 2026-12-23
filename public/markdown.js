// Reads the text an AI writes for a document (Markdown) or a spreadsheet (CSV) into plain data. The window uses it to
// show the file, and CrossTalk uses the same to make the real PDF, Word, PowerPoint or Excel file, so what's shown is
// what's in the file. Nothing here makes HTML: every piece of text stays text.

const LINK = /^(https?:\/\/|mailto:)/i;
// A Windows path stays as it's written: to Markdown, a backslash before a sign only says "show this sign", which would
// turn C:\Users\me\.claude into C:\Users\me.claude. (From a drive, a server, %NAME%, ~ or a dot; or any word with a
// backslash before a letter.)
const PATH = /(?<![\w\\])(?:[A-Za-z]:|%\w+%|~|\.\.?|\\)\\[^\s`"<>|]*|(?<![^\s("'[=])[^\s\\`"<>|*()[\]]{0,200}(?:\\[^\sA-Za-z0-9`"<>|][^\s\\`"<>|]{0,200}){0,20}\\[A-Za-z0-9][^\s`"<>|]*/g;

// One line of text → runs: [{ text, bold, italic, code, strike, link, file }] (file: where a link to a file, not to a
// web page, goes; it's on the last of the link's words)
export function inline(s, style = {}) {
  const runs = [];
  const put = (text, more = {}) => text && runs.push({ text, ...style, ...more });
  const RULES = [
    [/(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (m) => put(m[2].replace(/^ (.+) $/, "$1"), { code: true })],
    [
      /!?\[([^\]\n]*)\]\((?:<([^<>\n]+)>|((?:[^()\s<>]|\([^()\s]*\))+))(?:\s+"[^"]*")?\)/g,
      (m) => {
        const to = m[2] ?? m[3];
        const words = inline(m[1] || to, { ...style, ...(LINK.test(to) ? { link: to } : {}) });
        if (m[1] && words.length && !LINK.test(to) && !to.startsWith("#")) words.at(-1).file = to.replaceAll("%20", " ");
        runs.push(...words);
      },
    ],
    [/\*\*(?=\*?[^\s*])([\s\S]*?\S)\*\*(?!\*)|(?<!\w)__(?=_?[^\s_])([\s\S]*?\S)__(?!\w)/g, (m) => runs.push(...inline(m[1] ?? m[2], { ...style, bold: true }))],
    [/~~(?=\S)([\s\S]*?\S)~~/g, (m) => runs.push(...inline(m[1], { ...style, strike: true }))],
    [/(?<![\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])|(?<!\w)_(?=[^\s_])([^_]*?[^\s_])_(?!\w)/g, (m) => runs.push(...inline(m[1] ?? m[2], { ...style, italic: true }))],
    [/\bhttps?:\/\/(?:\([^\s<>()]*\)|[^\s<>()])*(?:\([^\s<>()]*\)|[^\s<>().,;:!?'"])/g, (m) => put(m[0], { link: m[0] })],
    [PATH, (m) => put(m[0])],
    [/\\([\\`*_{}[\]()#+\-!|~>]|\.(?!\w))/g, (m) => put(m[1])],
    [/<br\s*\/?>/gi, () => put("\n")],
  ];
  // (links inside a link's own text stay text)
  const rules = style.link ? RULES.filter((_, i) => i !== 1 && i !== 5) : RULES;
  const text = String(s ?? "");
  // (where each rule comes up next, only looked up again once we're past it: a long paste can have thousands of links)
  const next = rules.map(() => ({ at: -1 }));
  for (let at = 0; at < text.length; ) {
    let first = null;
    rules.forEach(([re, take], n) => {
      if (next[n].at < at) {
        re.lastIndex = at;
        const m = re.exec(text);
        next[n] = { m, take, at: m ? m.index : Infinity };
      }
      if (next[n].m && (!first || next[n].at < first.at)) first = next[n];
    });
    put(text.slice(at, first?.at));
    if (!first) break;
    first.take(first.m);
    at = first.at + first.m[0].length;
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
// (however far in: a list often has code under one of its points. ```code``` on one line is just code in a sentence)
const FENCE = /^(\s*)(`{3,}(?=[^`]*$)|~{3,})\s*([\w+#.-]*)(.*)$/;
// In a chat, people type code right behind their words ("Look at this:```js") and go on right behind the code. This puts
// those marks on a line of their own, if the ones after them still pair up: if not, they're only part of the text.
function ownLines(lines) {
  const marks = lines.map((l) => /^(?!\s*>)([^`]*)(`{3,})([^`]*)$/.exec(l)); // (a quote keeps its code)
  let open = ""; // (the mark that started the code we're in)
  return lines.flatMap((line, i) => {
    if (!marks[i]) return line;
    const [, before, mark, after] = marks[i];
    const alone = !before.trim();
    const later = () => marks.filter((m, n) => n > i && m?.[2].length >= mark.length);
    if (open) {
      if (mark.length < open.length || !/^(\s|$)/.test(after) || ((!alone || after.trim()) && later().length % 2)) return line;
      open = "";
      return [...(alone ? [before + mark] : [before, mark]), ...(after.trim() ? [after.trim()] : [])];
    }
    if (!alone && !(/^[\w+#.-]*\s*$/.test(after) && later().length % 2)) return line;
    open = mark;
    if (alone) return line;
    const [, margin] = later()[0]; // (as far in as where it ends)
    return [before, `${margin.trim() ? "" : margin}${mark}${after}`];
  });
}
const ITEM = /^(\s*)(?:([-*+•])|(\d{1,9})[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const tableRule = (line) => /^[\s|:-]+$/.test(line ?? "") && TABLE_RULE.test(line);
const RULE = /^ {0,3}([-*_])\s*(?:\1\s*){2,}$/;

// Markdown → blocks: heading { level, runs }, text { runs }, quote { runs }, list { items: [{ level, number, runs }] },
// code { lang, text }, table { head, rows, align } (cells are runs), and rule.
export function parseMarkdown(src, { chat = false } = {}) {
  const text = String(src ?? "").replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
  const lines = chat ? ownLines(text.split("\n")) : text.replace(/^---\n(?:[\w-]+:.*\n)+---\n/, "").split("\n");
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
      const [, pad, mark, lang, more] = fence;
      // (in a chat, code can start right behind the fence)
      const body = chat && more.trim() ? [lang + more] : [];
      i++;
      const end = new RegExp(`^\\s{0,${pad.length + 3}}${mark[0]}{${mark.length},}\\s*$`);
      const margin = new RegExp(`^\\s{0,${pad.length}}`);
      while (i < lines.length && !end.test(lines[i])) body.push(lines[i++].replace(margin, ""));
      i++;
      blocks.push({ type: "code", lang, text: body.join("\n") });
      continue;
    }
    const head = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (head) {
      // (the # signs some people also put at the end aren't part of it)
      const words = head[2].trimEnd();
      let end = words.length;
      while (words[end - 1] === "#") end--;
      const closed = end < words.length && (!end || /\s/.test(words[end - 1]));
      blocks.push({ type: "heading", level: head[1].length, runs: inline(closed ? words.slice(0, end).trimEnd() : words) });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && tableRule(lines[i + 1]) && lines[i + 1].includes("-")) {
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
    while (i < lines.length && lines[i].trim() && !(body.length && (FENCE.test(lines[i]) || /^ {0,3}#{1,6}\s/.test(lines[i]) || RULE.test(lines[i]) || /^ {0,3}>/.test(lines[i]) || ITEM.test(lines[i]) || (lines[i].includes("|") && tableRule(lines[i + 1] ?? "") && lines[i + 1].includes("-"))))) body.push(lines[i++].trimEnd());
    // (a chat keeps the spaces in front: people paste code as it is)
    blocks.push({ type: "text", runs: inline((chat ? body : body.map((l) => l.trimStart())).join("\n")) });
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

// ---------- reading aloud ----------

// (what's worth hearing: code and links are named, not read out)
export const sayable = (s) =>
  s
    .replace(/```[\s\S]*?(```|$)/g, " (code) ")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/https?:\/\/\S+/g, " (a link) ")
    .replace(/^(?=.*-)[ \t|:-]+$/gm, " ") // (a line, and the one under a table's headings)
    // (a heading, a point in a list, or words before an empty line: a stop at the end, even without a full stop)
    .replace(/^([ \t]*(?:#{1,6}|[-*+•]|\d{1,9}[.)])[ \t].*[^\s.!?:;,…])[ \t]*$|([^\s.!?:;,…|])[ \t]*(?=\n[ \t]*(?:\n|[-*+•][ \t]|\d{1,9}[.)][ \t]|#))/gm, "$1$2.")
    .replace(/^[ \t]*\|[ \t]*(.*?)[ \t]*\|[ \t]*$/gm, "$1.") // (a table's row, said like a sentence)
    .replace(/(?:[ \t]*\|)+[ \t]*/g, ", ")
    .replace(/[*_#>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
// (long answers in pieces of a sentence or so: some voices stop partway through a very long one)
export function pieces(s) {
  const out = [];
  // (a sentence longer than that: at a comma, or else between two words)
  const parts = (s.match(/[^.!?¡¿]+[.!?]*\s*/g) ?? [s]).flatMap((one) => one.match(/.{1,200}[,;:]\s+(?=.{20})|.{1,219}(?:\s+|$)|\S{220}/gs) ?? [one]);
  for (const sentence of parts) {
    if (out.length && (out.at(-1) + sentence).length < 220) out[out.length - 1] += sentence;
    else out.push(sentence);
  }
  return out.filter((x) => x.trim());
}
