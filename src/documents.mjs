// Real documents from what an AI writes. An AI in CrossTalk answers in text, so it can't make a PDF or a Word file
// itself: it writes Markdown (or CSV for a spreadsheet) under the name it wants, like report.pdf, and CrossTalk makes
// the file. Everything happens on this PC; nothing in the text can load anything from outside it.

import fs from "node:fs";
import path from "node:path";
import { inline, parseMarkdown, parseSheets, parseSlides, plainText } from "../public/markdown.js";
import { zip } from "./zip.mjs";

const MAX_PDF = 400 * 1024; // (text: hundreds of pages, and each page takes a moment to lay out)
const xml = (s) =>
  String(s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")
    .replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = (list) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target, out]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${xml(target)}"${out ? ' TargetMode="External"' : ""}/>`).join("")}</Relationships>`;
const types = (list) => `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${list.map(([part, type]) => `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join("")}</Types>`;

// ---------- PDF ----------

const FONTS = path.join(process.env.SystemRoot ?? "C:\\Windows", "Fonts");
let pdf = null; // (loaded the first time an AI makes one)
async function pdfTools() {
  if (pdf) return pdf;
  const pdfmake = (await import("pdfmake")).default;
  const fonts = { ...(await import("pdfmake/fonts/Roboto.js")).default };
  // (Roboto, which comes with CrossTalk, has no Chinese, Japanese, Korean, Arabic… letters, symbols or emoji: those
  // come from the fonts Windows has. One that's missing is left out, and Roboto's empty box shows instead.)
  const add = (name, file, bold = file, face = null) => {
    const at = (f) => (face ? [path.join(FONTS, f), face] : path.join(FONTS, f));
    if (!fs.existsSync(path.join(FONTS, file))) return;
    const b = fs.existsSync(path.join(FONTS, bold)) && !face ? bold : file;
    fonts[name] = { normal: at(file), bold: at(b), italics: at(file), bolditalics: at(b) };
  };
  add("Mono", "consola.ttf", "consolab.ttf");
  add("Symbols", "seguisym.ttf");
  add("More", "segoeui.ttf", "segoeuib.ttf");
  add("Thai", "LeelawUI.ttf");
  add("Korean", "malgun.ttf", "malgunbd.ttf");
  add("Chinese", "msyh.ttc", "msyh.ttc", "MicrosoftYaHei");
  add("Japanese", "YuGothM.ttc", "YuGothM.ttc", "YuGothic-Medium");
  pdfmake.setFonts(fonts);
  pdfmake.setUrlAccessPolicy(() => false);
  pdfmake.setLocalAccessPolicy((file) => Object.values(fonts).some((f) => Object.values(f).some((x) => path.resolve([x].flat()[0]) === path.resolve(file))));
  return (pdf = { pdfmake, fonts });
}
function fontFor(ch, fonts, japanese) {
  const want = /\p{Script=Hangul}/u.test(ch)
    ? "Korean"
    : /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch) || (japanese && /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u.test(ch))
      ? "Japanese"
      : /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u.test(ch)
        ? "Chinese"
        : /\p{Script=Thai}/u.test(ch)
          ? "Thai"
          : /[\u2190-\u2bff]|\p{Emoji_Presentation}|\p{Extended_Pictographic}/u.test(ch) && !/[\u0000-\u2122]/.test(ch)
            ? "Symbols" // (emoji in black: the colored ones can't go in a PDF this way)
            : /[\u0000-\u052f\u1e00-\u20bf\u2100-\u2122]/.test(ch)
              ? null
              : "More";
  return fonts[want] ? want : null;
}
export async function toPdf(src, title) {
  if (Buffer.byteLength(src) > MAX_PDF) throw new Error("it's too long for one PDF. Ask for it in parts.");
  const { pdfmake, fonts } = await pdfTools();
  try {
    return await pdfWith(pdfmake, fonts, src, title);
  } catch {
    return pdfWith(pdfmake, { Roboto: fonts.Roboto }, src, title); // (a Windows font that can't go in a PDF: without them)
  }
}
async function pdfWith(pdfmake, fonts, src, title) {
  const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(src);
  const pieces = (text, look) => {
    const out = [];
    for (const ch of text.replace(/[\ufe0e\ufe0f\u200d]/g, "")) {
      const font = fontFor(ch, fonts, japanese) ?? look.font ?? null;
      const last = out.at(-1);
      if (last && (last.f === font || /\s/.test(ch))) last.text += ch;
      else out.push({ f: font, text: ch });
    }
    return out.map(({ f, text: t }) => ({ ...look, text: t, ...(f ? { font: f } : {}) }));
  };
  const mono = fonts.Mono ? { font: "Mono" } : {};
  const text = (runs, look = {}) =>
    runs.flatMap((r) =>
      pieces(r.text, {
        ...look,
        ...(r.bold ? { bold: true } : {}),
        ...(r.italic ? { italics: true } : {}),
        ...(r.strike ? { decoration: "lineThrough" } : {}),
        ...(r.code ? { ...mono, background: "#eef0f4", fontSize: 9.5 } : {}),
        ...(r.link ? { link: r.link, color: "#2457c5", decoration: "underline" } : {}),
      }),
    );
  const SIZES = [22, 17, 14, 12, 11, 11];
  const list = (items, at = { i: 0 }, level = 0) => {
    const ordered = items[at.i].number != null;
    const rows = [];
    const start = items[at.i].number ?? 1;
    while (at.i < items.length && items[at.i].level >= level) {
      if (items[at.i].level > level) {
        rows.push({ ...list(items, at, items[at.i].level), listType: "none" });
        continue;
      }
      if ((items[at.i].number != null) !== ordered) break;
      rows.push({ text: text(items[at.i++].runs), margin: [0, 0, 0, 3] });
    }
    return ordered ? { ol: rows, start } : { ul: rows };
  };
  const content = parseMarkdown(src).flatMap((b, i) => {
    if (b.type === "heading") return { text: text(b.runs), fontSize: SIZES[b.level - 1], bold: true, color: "#1b2a4a", margin: [0, i ? 12 : 0, 0, 6], headlineLevel: 1 };
    if (b.type === "text") return { text: text(b.runs), margin: [0, 0, 0, 8] };
    if (b.type === "list") {
      const out = [];
      const at = { i: 0 };
      while (at.i < b.items.length) out.push({ ...list(b.items, at, b.items[at.i].level), margin: [0, 0, 0, 8] });
      return out;
    }
    if (b.type === "quote") return { table: { widths: ["*"], body: [[{ text: text(b.runs), color: "#555c6b", italics: true }]] }, layout: { hLineWidth: () => 0, vLineWidth: (n) => (n ? 0 : 3), vLineColor: () => "#b9c1d3", paddingLeft: () => 10 }, margin: [0, 2, 0, 10] };
    if (b.type === "code") return { table: { widths: ["*"], body: [[{ text: pieces(b.text.replace(/\t/g, "    ") || " ", mono), fontSize: 9, preserveLeadingSpaces: true }]] }, layout: { hLineWidth: () => 0, vLineWidth: () => 0, fillColor: () => "#f1f3f7", paddingLeft: () => 10, paddingRight: () => 10, paddingTop: () => 8, paddingBottom: () => 8 }, margin: [0, 2, 0, 10] };
    if (b.type === "rule") return { canvas: [{ type: "line", x1: 0, y1: 0, x2: 504, y2: 0, lineWidth: 0.7, lineColor: "#c5cbd8" }], margin: [0, 6, 0, 12] };
    const cell = (runs, n, look = {}) => ({ text: text(runs), alignment: b.align[n], ...look });
    return {
      table: { headerRows: 1, widths: b.head.map(() => "*"), body: [b.head.map((c, n) => cell(c, n, { bold: true, fillColor: "#e9edf6" })), ...b.rows.map((r) => r.map((c, n) => cell(c, n)))] },
      layout: { hLineWidth: () => 0.6, vLineWidth: () => 0.6, hLineColor: () => "#c5cbd8", vLineColor: () => "#c5cbd8", paddingLeft: () => 6, paddingRight: () => 6, paddingTop: () => 4, paddingBottom: () => 4 },
      fontSize: b.head.length > 6 ? 8 : 10,
      margin: [0, 2, 0, 12],
    };
  });
  return pdfmake
    .createPdf({
      info: { title, creator: "CrossTalk", producer: "CrossTalk" },
      pageSize: "LETTER",
      pageMargins: [54, 54, 54, 54],
      defaultStyle: { font: "Roboto", fontSize: 11, lineHeight: 1.25, color: "#1b1f27" },
      content: content.length ? content : [" "],
      footer: (page, pages) => (pages > 1 ? { text: `${page} / ${pages}`, alignment: "center", fontSize: 9, color: "#8b93a3", margin: [0, 16, 0, 0] } : null),
      pageBreakBefore: (node, about) => node.headlineLevel === 1 && Array.isArray(about?.followingNodesOnPage) && !about.followingNodesOnPage.length && about.nodesOnNextPage?.length > 0, // (no heading alone at the bottom of a page)
    })
    .getBuffer();
}

// ---------- Word ----------

export function toDocx(src, title) {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const links = [];
  const run = (r, more = "") => {
    const look = `${r.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : ""}${r.bold ? "<w:b/>" : ""}${r.italic ? "<w:i/>" : ""}${r.strike ? "<w:strike/>" : ""}${r.link ? '<w:color w:val="2457C5"/>' : ""}${more}${r.link ? '<w:u w:val="single"/>' : ""}${r.code ? '<w:shd w:val="clear" w:color="auto" w:fill="EEF0F4"/>' : ""}`;
    const words = r.text
      .split("\n")
      .map((line) => line.split("\t").map((t) => `<w:t xml:space="preserve">${xml(t)}</w:t>`).join("<w:tab/>"))
      .join("<w:br/>");
    const out = `<w:r>${look ? `<w:rPr>${look}</w:rPr>` : ""}${words}</w:r>`;
    if (!r.link) return out;
    links.push(r.link);
    return `<w:hyperlink r:id="link${links.length}">${out}</w:hyperlink>`;
  };
  const para = (runs, props = "", more = "") => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}${runs.map((r) => run(r, more)).join("")}</w:p>`;
  let lists = 1; // (1 is the bullets; every numbered list gets its own, so each starts where it should)
  const numbered = [];
  const body = parseMarkdown(src).map((b) => {
    if (b.type === "heading") return para(b.runs, `<w:pStyle w:val="Heading${b.level}"/>`);
    if (b.type === "text") return para(b.runs);
    if (b.type === "quote") return para(b.runs, '<w:pStyle w:val="Quote"/>');
    if (b.type === "rule") return '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="C5CBD8"/></w:pBdr></w:pPr></w:p>';
    if (b.type === "code") return para([{ text: b.text }], '<w:pStyle w:val="Code"/>');
    if (b.type === "list") {
      let own = null;
      return b.items
        .map((it) => {
          if (it.number != null && !own) numbered.push({ id: (own = ++lists), start: it.number, level: it.level });
          return para(it.runs, `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${it.level}"/><w:numId w:val="${it.number != null ? own : 1}"/></w:numPr>`);
        })
        .join("");
    }
    const wide = Math.floor(9360 / b.head.length);
    const cell = (runs, n, head) => `<w:tc><w:tcPr><w:tcW w:w="${wide}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="E9EDF6"/>' : ""}</w:tcPr>${para(head ? runs.map((r) => ({ ...r, bold: true })) : runs, `<w:spacing w:before="40" w:after="40"/><w:jc w:val="${b.align[n]}"/>`)}</w:tc>`;
    const row = (r, head) => `<w:tr>${head ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${r.map((c, n) => cell(c, n, head)).join("")}</w:tr>`;
    const line = (side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="C5CBD8"/>`;
    return `<w:tbl><w:tblPr><w:tblW w:w="${wide * b.head.length}" w:type="dxa"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(line).join("")}</w:tblBorders><w:tblCellMar><w:left w:w="110" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${b.head.map(() => `<w:gridCol w:w="${wide}"/>`).join("")}</w:tblGrid>${row(b.head, true)}${b.rows.map((r) => row(r)).join("")}</w:tbl><w:p/>`;
  });
  const levels = (format) =>
    [0, 1, 2, 3, 4, 5, 6, 7, 8]
      .map((l) => `<w:lvl w:ilvl="${l}"><w:start w:val="1"/><w:numFmt w:val="${format === "bullet" ? "bullet" : ["decimal", "lowerLetter", "lowerRoman"][l % 3]}"/><w:lvlText w:val="${format === "bullet" ? ["•", "◦", "▪"][l % 3] : `%${l + 1}.`}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + 360 * l}" w:hanging="360"/></w:pPr></w:lvl>`)
      .join("");
  const numbering = `${HEAD}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels("bullet")}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels("decimal")}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${numbered.map((l) => `<w:num w:numId="${l.id}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="${l.level}"><w:startOverride w:val="${Math.min(l.start, 32767)}"/></w:lvlOverride></w:num>`).join("")}</w:numbering>`;
  const style = (id, name, props, look, more = "") => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/>${more}<w:qFormat/><w:pPr>${props}</w:pPr><w:rPr>${look}</w:rPr></w:style>`;
  const styles = `${HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="271" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${[40, 32, 27, 24, 22, 22]
    .map((size, i) => style(`Heading${i + 1}`, `heading ${i + 1}`, `<w:keepNext/><w:spacing w:before="${i ? 240 : 120}" w:after="100"/><w:outlineLvl w:val="${i}"/>`, `<w:b/><w:color w:val="1B2A4A"/><w:sz w:val="${size}"/>`, '<w:next w:val="Normal"/>'))
    .join("")}${style("ListParagraph", "List Paragraph", '<w:spacing w:after="60"/><w:ind w:left="720"/>', "")}${style("Quote", "Quote", '<w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="B9C1D3"/></w:pBdr><w:ind w:left="240"/>', '<w:i/><w:color w:val="555C6B"/>')}${style("Code", "Code", '<w:shd w:val="clear" w:color="auto" w:fill="F1F3F7"/><w:spacing w:line="240" w:lineRule="auto"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="18"/>')}</w:styles>`;
  return zip({
    "[Content_Types].xml": types([["word/document.xml", "wordprocessingml.document.main"], ["word/styles.xml", "wordprocessingml.styles"], ["word/numbering.xml", "wordprocessingml.numbering"]]).replace("</Types>", '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'),
    "_rels/.rels": rels([["r1", "officeDocument", "word/document.xml"]]).replace("</Relationships>", `${CORE_REL}</Relationships>`),
    "docProps/core.xml": core(title),
    "word/document.xml": `${HEAD}<w:document ${W}><w:body>${body.join("")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    "word/styles.xml": styles,
    "word/numbering.xml": numbering,
    "word/_rels/document.xml.rels": rels([["r1", "styles", "styles.xml"], ["r2", "numbering", "numbering.xml"], ...links.map((l, i) => [`link${i + 1}`, "hyperlink", l, true])]),
  });
}
const CORE_REL = '<Relationship Id="core" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>';
const core = (title) => `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(title)}</dc:title><dc:creator>CrossTalk</dc:creator></cp:coreProperties>`;

// ---------- Excel ----------

const letters = (n) => (n >= 26 ? letters(Math.floor(n / 26) - 1) : "") + String.fromCharCode(65 + (n % 26));
// A formula only works out numbers and text inside the workbook: nothing that could reach the web, another file or a
// program, and nothing Excel would call damaged. Anything else is kept as plain text.
function safeFormula(f) {
  if (f.length > 2000 || /[|\[\]{}]|\\|\/\/|[\u0000-\u001f]/.test(f)) return false;
  const bare = f.replace(/"(?:[^"]|"")*"/g, "0").replace(/'(?:[^']|'')+'!/g, "S!");
  if (/["']/.test(bare) || /\b(WEBSERVICE|FILTERXML|ENCODEURL|IMAGE|HYPERLINK|IMPORT\w*|RTD|CALL|REGISTER(\.ID)?|EXEC|DDE\w*|CUBE\w+|STOCKHISTORY|PY|INDIRECT|LAMBDA|LET)\s*\(/i.test(bare)) return false;
  // (TODAY() or PI() is a value like any other)
  const sum = bare.replace(/\b[A-Z][A-Z0-9.]*\(\s*\)/gi, "(0)");
  let depth = 0;
  for (const c of bare) if ((c === "(" && ++depth > 60) || (c === ")" && --depth < 0)) return false;
  return depth === 0 && /^[\w\s.,:;$!()+\-*/^&<>=%]+$/.test(sum) && !/[+\-*/^&<>=,:(]\s*$/.test(sum) && !/\(\s*[,*/^&)]\s*\S|[*/^&]\s*[*/^&)]|\d\s+\d|\)\s*[\w(]/.test(sum.replace(/<>|<=|>=/g, "="));
}
export function toXlsx(src, title) {
  const sheets = parseSheets(src);
  const used = new Set();
  const names = sheets.map((s, i) => {
    const base = s.name.replace(/[\\/?*[\]:]/g, " ").replace(/^'+|'+$/g, "").trim().slice(0, 31) || `Sheet${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 27)} (${n})`;
    used.add(name.toLowerCase());
    return name;
  });
  const STYLE = { plain: 0, head: 1, money: 2, percent: 3, thousands: 4 };
  const cell = (v, r, c) => {
    const at = `${letters(c)}${r + 1}`;
    const words = (s = STYLE.plain) => `<c r="${at}" t="inlineStr"${s ? ` s="${s}"` : ""}><is><t xml:space="preserve">${xml(v.slice(0, 32_000))}</t></is></c>`;
    if (!v) return "";
    if (r === 0) return words(STYLE.head);
    if (/^=.+/.test(v) && safeFormula(v.slice(1))) return `<c r="${at}"><f>${xml(v.slice(1))}</f></c>`;
    const m = /^([-(])?(\$)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(%)?(\))?$/.exec(v);
    // (a number; not an id or a phone number that starts with 0, or one too long for Excel to keep exactly)
    if (m && Boolean(m[6]) === (m[1] === "(") && !/^0\d/.test(m[3]) && m[3].replace(/,/g, "").length + (m[4]?.length ?? 0) <= 15) {
      const x = Number(m[3].replace(/,/g, "") + (m[4] ?? "")) * (m[1] ? -1 : 1);
      const s = m[2] ? STYLE.money : m[5] ? STYLE.percent : m[3].includes(",") ? STYLE.thousands : STYLE.plain;
      return `<c r="${at}"${s ? ` s="${s}"` : ""}><v>${m[5] ? Number((x / 100).toPrecision(15)) : x}</v></c>`;
    }
    return words();
  };
  const sheet = ({ rows }) => {
    const wide = Math.min(16_384, rows.reduce((n, r) => Math.max(n, r.length), 1));
    const cols = Array.from({ length: wide }, (_, c) => Math.min(60, Math.max(9, ...rows.slice(0, 500).map((r) => (/^=/.test(r[c] ?? "") ? 10 : Math.max(0, ...String(r[c] ?? "").split("\n").map((l) => l.length)))).map((l) => l + 2))));
    return `${HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0">${rows.length > 1 ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ""}</sheetView></sheetViews><cols>${cols.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols><sheetData>${rows.slice(0, 1_048_576).map((r, i) => `<row r="${i + 1}">${r.slice(0, wide).map((v, c) => cell(v, i, c)).join("")}</row>`).join("")}</sheetData></worksheet>`;
  };
  return zip({
    "[Content_Types].xml": types([["xl/workbook.xml", "spreadsheetml.sheet.main"], ["xl/styles.xml", "spreadsheetml.styles"], ...sheets.map((_, i) => [`xl/worksheets/sheet${i + 1}.xml`, "spreadsheetml.worksheet"])]).replace("</Types>", '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'),
    "_rels/.rels": rels([["r1", "officeDocument", "xl/workbook.xml"]]).replace("</Relationships>", `${CORE_REL}</Relationships>`),
    "docProps/core.xml": core(title),
    "xl/workbook.xml": `${HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets>${names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="r${i + 1}"/>`).join("")}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`,
    "xl/_rels/workbook.xml.rels": rels([...sheets.map((_, i) => [`r${i + 1}`, "worksheet", `worksheets/sheet${i + 1}.xml`]), ["styles", "styles", "styles.xml"]]),
    "xl/styles.xml": `${HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE9EDF6"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`,
    ...Object.fromEntries(sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheet(s)])),
  });
}

// ---------- PowerPoint ----------

const NS = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;
const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const place = (x, y, w, h) => `<a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/>`;
const LEFT = 640_080;
const WIDE = 10_911_840;
export function toPptx(src, title) {
  let slides = parseSlides(src);
  if (!slides.length) slides = [{ title: inline(title), blocks: [] }];
  const made = slides.map((s) => {
    const links = [];
    const run = (r, size, more = {}) => {
      let link = "";
      if (r.link) {
        links.push(r.link);
        link = `<a:hlinkClick r:id="link${links.length}"/>`;
      }
      const look = `<a:rPr lang="en-US" sz="${size}"${r.bold || more.bold ? ' b="1"' : ""}${r.italic ? ' i="1"' : ""}${r.strike ? ' strike="sngStrike"' : ""} dirty="0">${more.color ? `<a:solidFill><a:srgbClr val="${more.color}"/></a:solidFill>` : ""}${r.code ? '<a:latin typeface="Consolas"/>' : ""}${link}</a:rPr>`;
      return r.text.split("\n").map((t) => (t ? `<a:r>${look}<a:t>${xml(t)}</a:t></a:r>` : "")).join("<a:br/>");
    };
    const opening = s.title.length && s.blocks.length <= 1 && (!s.blocks.length || s.blocks[0].type === "text") && s === slides[0];
    // (long slides get smaller letters, so the text stays on the slide)
    const lines = s.blocks.reduce((n, b) => n + (b.type === "list" ? b.items.reduce((m, it) => m + Math.ceil((plainText(it.runs).length + 1) / 75), 0) : b.type === "table" ? (b.rows.length + 1) * 1.3 : b.type === "code" ? b.text.split("\n").length : Math.ceil(plainText(b.runs).length / 80) + 0.4), 0);
    const size = opening ? 2400 : lines <= 9 ? 2000 : lines <= 12 ? 1700 : lines <= 16 ? 1400 : lines <= 22 ? 1100 : 900;
    const paras = [];
    const tables = [];
    for (const b of s.blocks) {
      if (b.type === "table") tables.push(b);
      else if (b.type === "list")
        for (const it of b.items) paras.push(`<a:p><a:pPr marL="${285_750 + 342_900 * it.level}" indent="-285750"><a:spcAft><a:spcPts val="500"/></a:spcAft>${it.number != null ? `<a:buFont typeface="+mj-lt"/><a:buAutoNum type="arabicPeriod"${it.number > 1 ? ` startAt="${Math.min(it.number, 32767)}"` : ""}/>` : '<a:buFont typeface="Arial"/><a:buChar char="•"/>'}</a:pPr>${it.runs.map((r) => run(r, size)).join("")}</a:p>`);
      else if (b.type === "code") for (const l of b.text.split("\n")) paras.push(`<a:p><a:pPr marL="0" indent="0"><a:buNone/></a:pPr>${run({ text: l.replace(/\t/g, "    ") || " ", code: true }, Math.round(size * 0.8))}</a:p>`);
      else paras.push(`<a:p><a:pPr marL="0" indent="0"${opening ? ' algn="ctr"' : ""}><a:spcAft><a:spcPts val="700"/></a:spcAft><a:buNone/></a:pPr>${b.runs.map((r) => run(r, b.type === "heading" ? size + 200 : size, b.type === "heading" ? { bold: true, color: "1B2A4A" } : b.type === "quote" ? { color: "555C6B" } : opening ? { color: "555C6B" } : {})).join("")}</a:p>`);
    }
    let id = 2;
    const box = (name, kind, at, text, anchor, fit) => `<p:sp><p:nvSpPr><p:cNvPr id="${id++}" name="${name}"/><p:cNvSpPr>${kind ? '<a:spLocks noGrp="1"/>' : ""}</p:cNvSpPr><p:nvPr>${kind}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm>${at}</a:xfrm>${kind ? "" : '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/>'}</p:spPr><p:txBody><a:bodyPr wrap="square" anchor="${anchor}">${fit ? "<a:normAutofit/>" : ""}</a:bodyPr><a:lstStyle/>${text}</p:txBody></p:sp>`;
    const shapes = [];
    if (s.title.length) shapes.push(box("Title", '<p:ph type="title"/>', opening ? place(LEFT, 2_100_000, WIDE, 1_300_000) : place(LEFT, 420_000, WIDE, 900_000), `<a:p><a:pPr${opening ? ' algn="ctr"' : ""}/>${s.title.map((r) => run(r, opening ? 4400 : plainText(s.title).length > 55 ? 2600 : 3200, { bold: true, color: "1B2A4A" })).join("")}</a:p>`, opening ? "b" : "ctr", true));
    const top = opening ? 3_500_000 : s.title.length ? 1_450_000 : 500_000;
    const room = 6_858_000 - top - 400_000;
    const textPart = paras.length ? (tables.length ? Math.min(Math.round(room * 0.6), Math.round((paras.length + 0.6) * size * 127 * 1.7)) : room) : 0;
    if (paras.length) shapes.push(box("Text", "", place(LEFT, top, WIDE, textPart), paras.join(""), "t", true));
    let y = top + textPart;
    for (const t of tables) {
      const w = Math.floor(WIDE / t.head.length);
      const tall = 370_000;
      const small = Math.min(size, t.rows.length > 9 ? 1100 : 1400);
      const tcell = (runs, n, head) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="${{ left: "l", center: "ctr", right: "r" }[t.align[n]]}"/>${runs.map((r) => run(r, small, head ? { bold: true } : {})).join("")}</a:p></a:txBody><a:tcPr>${["lnL", "lnR", "lnT", "lnB"].map((l) => `<a:${l} w="6350"><a:solidFill><a:srgbClr val="C5CBD8"/></a:solidFill></a:${l}>`).join("")}${head ? '<a:solidFill><a:srgbClr val="E9EDF6"/></a:solidFill>' : "<a:noFill/>"}</a:tcPr></a:tc>`;
      const row = (r, head) => `<a:tr h="${tall}">${r.map((c, n) => tcell(c, n, head)).join("")}</a:tr>`;
      shapes.push(`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id++}" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm>${place(LEFT, y, w * t.head.length, tall * (t.rows.length + 1))}</p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${t.head.map(() => `<a:gridCol w="${w}"/>`).join("")}</a:tblGrid>${row(t.head, true)}${t.rows.map((r) => row(r)).join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`);
      y += tall * (t.rows.length + 1) + 200_000;
    }
    return { links, xml: `${HEAD}<p:sld ${NS}><p:cSld><p:spTree>${GROUP}${shapes.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>` };
  });
  const titleShape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm>${place(LEFT, 420_000, WIDE, 900_000)}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Title</a:t></a:r></a:p></p:txBody></p:sp>`;
  const colors = { dk1: "1B1F27", lt1: "FFFFFF", dk2: "1B2A4A", lt2: "E9EDF6", accent1: "4F5FE0", accent2: "1F8F55", accent3: "D97757", accent4: "A37500", accent5: "2457C5", accent6: "8B93A3", hlink: "2457C5", folHlink: "5D6575" };
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const level = (n, size) => `<a:lvl${n}pPr marL="${(n - 1) * 342_900}" algn="l"><a:defRPr sz="${size}"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl${n}pPr>`;
  return zip({
    "[Content_Types].xml": types([["ppt/presentation.xml", "presentationml.presentation.main"], ["ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster"], ["ppt/slideLayouts/slideLayout1.xml", "presentationml.slideLayout"], ["ppt/theme/theme1.xml", "theme"], ...made.map((_, i) => [`ppt/slides/slide${i + 1}.xml`, "presentationml.slide"])]).replace("</Types>", '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'),
    "_rels/.rels": rels([["r1", "officeDocument", "ppt/presentation.xml"]]).replace("</Relationships>", `${CORE_REL}</Relationships>`),
    "docProps/core.xml": core(title),
    "ppt/presentation.xml": `${HEAD}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="master"/></p:sldMasterIdLst><p:sldIdLst>${made.map((_, i) => `<p:sldId id="${256 + i}" r:id="r${i + 1}"/>`).join("")}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": rels([["master", "slideMaster", "slideMasters/slideMaster1.xml"], ["theme", "theme", "theme/theme1.xml"], ...made.map((_, i) => [`r${i + 1}`, "slide", `slides/slide${i + 1}.xml`])]),
    "ppt/slideMasters/slideMaster1.xml": `${HEAD}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${GROUP}${titleShape}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="r1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle>${level(1, 3200)}</p:titleStyle><p:bodyStyle>${[1, 2, 3, 4, 5].map((n) => level(n, 2000)).join("")}</p:bodyStyle><p:otherStyle>${level(1, 1800)}</p:otherStyle></p:txStyles></p:sldMaster>`,
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": rels([["r1", "slideLayout", "../slideLayouts/slideLayout1.xml"], ["r2", "theme", "../theme/theme1.xml"]]),
    "ppt/slideLayouts/slideLayout1.xml": `${HEAD}<p:sldLayout ${NS} type="titleOnly" preserve="1"><p:cSld name="Title and text"><p:spTree>${GROUP}${titleShape}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": rels([["r1", "slideMaster", "../slideMasters/slideMaster1.xml"]]),
    "ppt/theme/theme1.xml": `${HEAD}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="CrossTalk"><a:themeElements><a:clrScheme name="CrossTalk">${Object.entries(colors).map(([k, v]) => `<a:${k}><a:srgbClr val="${v}"/></a:${k}>`).join("")}</a:clrScheme><a:fontScheme name="CrossTalk"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="CrossTalk"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${`<a:ln w="9525">${fill}</a:ln>`.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
    ...Object.fromEntries(made.flatMap((s, i) => [
      [`ppt/slides/slide${i + 1}.xml`, s.xml],
      [`ppt/slides/_rels/slide${i + 1}.xml.rels`, rels([["layout", "slideLayout", "../slideLayouts/slideLayout1.xml"], ...s.links.map((l, n) => [`link${n + 1}`, "hyperlink", l, true])])],
    ])),
  });
}

// What CrossTalk makes from text, by the file's ending: [maker, the ending it gets, the ending its text is kept under]
export const MAKERS = {
  ".pdf": [toPdf, ".pdf", ".md"],
  ".docx": [toDocx, ".docx", ".md"],
  ".doc": [toDocx, ".docx", ".md"],
  ".xlsx": [toXlsx, ".xlsx", ".csv"],
  ".xls": [toXlsx, ".xlsx", ".csv"],
  ".pptx": [toPptx, ".pptx", ".md"],
  ".ppt": [toPptx, ".pptx", ".md"],
};
