// Reads the words out of a Word, Excel or PowerPoint file the owner attaches, so the window can show it and the AIs
// can read it (most of them can't open these files themselves). Only the text is read: nothing in the file runs.

import { unzip } from "./zip.mjs";

const MAX_TEXT = 2 * 1024 * 1024;
const MAX_ROWS = 5000; // (in one sheet)
const MAX_COLUMNS = 200;
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => (name ? NAMED[name] ?? all : String.fromCodePoint(Math.min(0x10ffff, parseInt(hex ?? dec, hex ? 16 : 10)))));
const attr = (tag, name) => decode(new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1] ?? "");

// Every tag and piece of text in order: on(name, attributes, closing), text(string). (What's in a Fallback is the same
// thing again, for older apps: it's skipped.)
function walk(xml, on, text) {
  let again = 0;
  for (const m of xml.matchAll(/<(\/?)([\w:.-]+)((?:"[^"<]*"|[^"<>])*?)(\/?)>|([^<]+)/g)) {
    if (m[2]?.endsWith(":Fallback")) again += m[4] ? 0 : m[1] ? -1 : 1;
    else if (again > 0) continue;
    else if (m[5] != null) text(decode(m[5]));
    else {
      on(m[2], m[3], m[1] === "/");
      if (m[4]) on(m[2], "", true);
    }
  }
}
const tableLines = (rows) => {
  const width = Math.min(MAX_COLUMNS, rows.reduce((n, r) => Math.max(n, r.length), 0));
  const line = (r) => `| ${[...r.slice(0, width), ...Array(Math.max(0, width - r.length)).fill("")].map((c) => c.replace(/\s*\n\s*/g, "<br>").replace(/\|/g, "\\|")).join(" | ")} |`;
  return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1, MAX_ROWS).map(line)].join("\n");
};

function docxText(files) {
  const xml = files.get("word/document.xml")?.().toString("utf8");
  if (!xml) throw new Error("there's no document in it");
  const out = [];
  const tables = []; // (the tables we're inside of: { rows, row, cell })
  const outer = []; // (the paragraphs we're inside of: a text box has paragraphs of its own, in the middle of another)
  let para = "";
  let before = "";
  let boxed = []; // (the words of this paragraph's text boxes, for after its own)
  let reading = false;
  walk(
    xml,
    (tag, attrs, closing) => {
      const t = tables.at(-1);
      if (tag === "w:t") reading = !closing;
      else if (tag === "w:p" && !closing) {
        outer.push({ para, before, boxed, depth: tables.length });
        para = before = "";
        boxed = [];
      } else if (tag === "w:p") {
        const was = outer.pop() ?? { para: "", before: "", boxed: [], depth: 0 };
        const inBox = outer.length && outer.at(-1).depth === was.depth;
        const words = [...(para.trim() ? [t || inBox ? para : before + para] : []), ...boxed];
        ({ para, before, boxed } = was);
        if (inBox) boxed.push(...words);
        else if (t) for (const w of words) t.cell += (t.cell ? "\n" : "") + w;
        else out.push(...words);
      } else if (tag === "w:pStyle" && !closing) {
        const style = attr(attrs, "w:val");
        const h = /^(?:heading|berschrift|titre|t[ií]tulo)\s*(\d)/i.exec(style);
        if (h) before = `${"#".repeat(Math.min(6, Number(h[1])))} `;
        else if (/^title$/i.test(style)) before = "# ";
        else if (/^list/i.test(style)) before ||= "- ";
      } else if (tag === "w:numPr" && !closing) before ||= "- ";
      else if (tag === "w:ilvl" && !closing && before === "- ") before = `${"  ".repeat(Math.min(5, Number(attr(attrs, "w:val")) || 0))}- `;
      else if (tag === "w:tab" && !closing && !/w:val/.test(attrs)) para += "\t";
      else if (tag === "w:br" && !closing) para += "\n";
      else if (tag === "w:tbl" && !closing) tables.push({ rows: [], row: [], cell: "" });
      else if (tag === "w:tbl") {
        const done = tables.pop();
        if (!done?.rows.length) return;
        if (tables.length) tables.at(-1).cell += done.rows.map((r) => r.join(" ")).join("\n");
        else out.push(tableLines(done.rows));
      } else if (t && tag === "w:tr" && closing) t.rows.push(t.row), (t.row = []);
      else if (t && tag === "w:tc" && closing) t.row.push(t.cell), (t.cell = "");
    },
    (s) => reading && (para += s),
  );
  // (the items of one list stay together, so it reads as one list)
  return out.reduce((all, p) => all + (all ? (/^\s*- /.test(p) && /^\s*- /.test(all.slice(all.lastIndexOf("\n") + 1)) ? "\n" : "\n\n") : "") + p, "");
}

function pptxText(files) {
  const number = (n) => Number(/(\d+)\.xml$/.exec(n)[1]);
  let names = [...files.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => number(a) - number(b));
  if (!names.length) throw new Error("there are no slides in it");
  // (the order they're shown in, which can differ from their numbers)
  try {
    const to = relations(files, "ppt/_rels/presentation.xml.rels");
    const order = [...files.get("ppt/presentation.xml")().toString("utf8").matchAll(/<p:sldId\s([^>]*)>/g)].map((m) => `ppt/${to[attr(m[1], "\\w+:id")]}`);
    if (order.length === names.length && order.every((n) => files.has(n))) names = order;
  } catch {}
  return names
    .map((name) => {
      const lines = [];
      let title = false;
      let reading = false;
      let para = "";
      let rows = null;
      let cell = null;
      walk(
        files.get(name)().toString("utf8"),
        (tag, attrs, closing) => {
          if (tag === "a:t") reading = !closing;
          else if (tag === "p:sp" && !closing) title = false;
          else if (tag === "p:ph" && !closing && /^(title|ctrTitle)$/.test(attr(attrs, "type"))) title = true;
          else if (tag === "a:p" && !closing) para = "";
          else if (tag === "a:br" && !closing) para += " ";
          else if (tag === "a:p") {
            if (cell != null) cell += (cell && para ? "\n" : "") + para;
            else if (para.trim() && title) lines.unshift(`# ${para.trim()}`, "");
            else if (para.trim()) lines.push(`- ${para.trim()}`);
            para = "";
          } else if (tag === "a:tbl") {
            if (closing && rows?.length) lines.push("", tableLines(rows), "");
            rows = closing ? null : [];
          } else if (tag === "a:tr" && !closing) rows?.push([]);
          else if (tag === "a:tc") {
            if (closing) rows?.at(-1)?.push(cell ?? "");
            cell = closing ? null : "";
          }
        },
        (s) => reading && (para += s),
      );
      return lines.join("\n").trim() || "(a slide without words)";
    })
    .join("\n\n---\n\n");
}

function relations(files, name) {
  const to = {};
  for (const m of files.get(name)?.().toString("utf8").matchAll(/<(?:\w+:)?Relationship\s([^>]*)>/g) ?? []) to[attr(m[1], "Id")] = attr(m[1], "Target").replace(/^\//, "");
  return to;
}
const column = (ref) => [...(/^[A-Z]+/.exec(ref)?.[0] ?? "")].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
const csvCell = (s) => (/[",\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s);

function xlsxText(files) {
  const book = files.get("xl/workbook.xml")?.().toString("utf8");
  if (!book) throw new Error("there's no workbook in it");
  const to = relations(files, "xl/_rels/workbook.xml.rels");
  const shared = [];
  let reading = false;
  let sounds = false; // (how a Japanese word is said, written next to it: not part of the words)
  const bare = (tag) => tag.replace(/^\w+:/, ""); // (some programs write every tag with a prefix, like <x:row>)
  walk(
    files.get("xl/sharedStrings.xml")?.().toString("utf8") ?? "",
    (full, _, closing) => {
      const tag = bare(full);
      if (tag === "si" && !closing) shared.push("");
      else if (tag === "rPh") sounds = !closing;
      else if (tag === "t") reading = !closing && !sounds;
    },
    (s) => reading && (shared[shared.length - 1] += s),
  );
  // (which cell styles are dates: Excel keeps those as a count of days)
  const styles = files.get("xl/styles.xml")?.().toString("utf8") ?? "";
  const custom = new Map([...styles.matchAll(/<(?:\w+:)?numFmt\s([^>]*)>/g)].map((m) => [attr(m[1], "numFmtId"), attr(m[1], "formatCode")]));
  const dates = [...(/<(?:\w+:)?cellXfs[\s\S]*?<\/(?:\w+:)?cellXfs>/.exec(styles)?.[0] ?? "").matchAll(/<(?:\w+:)?xf\s([^>]*)>/g)].map((m) => {
    const id = attr(m[1], "numFmtId");
    return (Number(id) >= 14 && Number(id) <= 22) || /[ymdh]/i.test((custom.get(id) ?? "").replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""));
  });
  const day0 = /date1904="(1|true)"/.test(book) ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const dateText = (n) => {
    if (n < 0 || n >= 2_958_466) return String(n); // (Excel's dates end with the year 9999)
    const iso = new Date(day0 + Math.round(n * 86_400) * 1000).toISOString();
    return n < 1 ? iso.slice(11, 16) : n % 1 ? iso.slice(0, 16).replace("T", " ") : iso.slice(0, 10);
  };
  const out = [];
  for (const m of book.matchAll(/<(?:\w+:)?sheet\s([^>]*)>/g)) {
    const target = to[attr(m[1], "\\w+:id")] ?? "";
    const xml = files.get(target.startsWith("xl/") ? target : `xl/${target}`)?.().toString("utf8");
    if (!xml) continue;
    const rows = [];
    let cell = null;
    let formula = false;
    walk(
      xml,
      (full, attrs, closing) => {
        const tag = bare(full);
        if (tag === "row" && !closing) {
          const at = Math.min(Number(attr(attrs, "r")) || rows.length + 1, MAX_ROWS + 1);
          while (rows.length < at) rows.push([]);
        } else if (tag === "c" && !closing) cell = { at: attr(attrs, "r") ? column(attr(attrs, "r")) : rows.at(-1)?.length ?? 0, type: attr(attrs, "t"), date: dates[Number(attr(attrs, "s") || 0)], text: "", formula: "" };
        else if (tag === "c") {
          let v = cell.text;
          if (!v && cell.formula) v = `=${cell.formula}`; // (not worked out yet: Excel does that when it opens the file)
          else if (cell.type === "s") v = shared[Number(v)] ?? "";
          else if (cell.type === "b") v = v === "1" ? "TRUE" : "FALSE";
          else if (!cell.type || cell.type === "n") v = cell.date && v !== "" && Number.isFinite(Number(v)) ? dateText(Number(v)) : /\.\d{12,}/.test(v) ? String(Number(Number(v).toPrecision(12))) : v;
          const row = rows.at(-1);
          if (v && row && rows.length <= MAX_ROWS && cell.at < MAX_COLUMNS) {
            while (row.length < cell.at) row.push("");
            row[cell.at] = v;
          }
          cell = null;
        } else if (tag === "rPh") sounds = !closing;
        else if (tag === "v" || tag === "t") reading = !closing && !sounds;
        else if (tag === "f") formula = !closing;
      },
      (s) => cell && (reading ? (cell.text += s) : formula && (cell.formula += s)),
    );
    const cut = rows.length > MAX_ROWS;
    if (cut) rows.length = MAX_ROWS;
    while (rows.length && !rows.at(-1).length) rows.pop();
    out.push(`# Sheet: ${attr(m[1], "name")}\n${rows.map((r) => r.map(csvCell).join(",")).join("\n")}${cut ? `\n(only the first ${MAX_ROWS} rows)` : ""}`);
  }
  return out.join("\n\n");
}

const READERS = { ".docx": [docxText, ".md"], ".pptx": [pptxText, ".md"], ".xlsx": [xlsxText, ".csv"], ".xlsm": [xlsxText, ".csv"], ".docm": [docxText, ".md"], ".pptm": [pptxText, ".md"] };
export const readable = (ext) => Boolean(READERS[ext]);

// The file's bytes and its ending → { text, ext }: Markdown for a document or slides, CSV for a spreadsheet.
export function officeText(buf, ext) {
  const [read, kind] = READERS[ext];
  return { text: read(unzip(buf)).slice(0, MAX_TEXT), ext: kind };
}
