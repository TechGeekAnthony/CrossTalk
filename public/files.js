// Shows the files in the chat: a small preview of each under its message, and the whole file when it's opened. Text,
// documents and tables are drawn by CrossTalk as text, never as HTML. A web page an AI made runs only inside a closed
// frame (see /files/ in app.mjs, and pages.mjs for one in a room's folder): it can't reach CrossTalk, this PC or the internet.

import { parseCsv, parseMarkdown, parseSheets, parseSlides } from "./markdown.js";
export { pieces, sayable } from "./markdown.js"; // (for reading an answer aloud)

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const ending = (name) => /\.([^.]+)$/.exec(name ?? "")?.[1].toLowerCase() ?? "";
const TEXT = /^(txt|log|json|jsonl|xml|ya?ml|toml|ini|cfg|conf|env|m?js|cjs|jsx|tsx?|py|css|scss|less|java|c|cc|cpp|h|hpp|cs|go|rs|rb|php|swift|kt|lua|r|pl|sh|bash|ps1|psm1|bat|cmd|sql|graphql|proto|vue|svelte|tex|bib|srt|vtt|ics|vcf|diff|patch|gitignore|dockerfile|makefile|rtf|svg|mmd|gcode)$/;
const url = (a, name = a.name) => `/files/${a.id}/${encodeURIComponent(name)}`;

// How a file is shown: its way of showing, and the file that's read for it (a Word file is shown from its words).
export function showing(a) {
  if (!a?.id || a.film) return null; // (film: a video that isn't made yet)
  const end = ending(a.name);
  if (end === "pdf") return { as: "pdf", name: a.name, icon: "📕" };
  if (/^(docx?|docm)$/.test(end)) return a.source ? { as: "words", name: a.source, icon: "📘" } : null;
  if (/^(pptx?|pptm)$/.test(end)) return a.source ? { as: "slides", name: a.source, icon: "📙" } : null;
  if (/^(xlsx?|xlsm)$/.test(end)) return a.source ? { as: "sheets", name: a.source, icon: "📗" } : null;
  if (/^(md|markdown)$/.test(end)) return { as: "words", name: a.name, icon: "📝" };
  if (/^(csv|tsv)$/.test(end)) return { as: "sheets", name: a.name, icon: "📊" };
  if (/^html?$/.test(end)) return { as: "page", name: a.name, icon: "🌐" };
  if (/^(mp3|wav|ogg|oga|m4a|aac|flac|opus)$/.test(end)) return { as: "audio", name: a.name, icon: "🎵" };
  if (/^(mp4|webm|mov|m4v|ogv)$/.test(end)) return { as: "video", name: a.name, icon: "🎬" };
  if (TEXT.test(end)) return { as: "text", name: a.name, icon: "🧾" };
  return null;
}

const MAX_SHOWN = 600_000; // characters
async function read(a, name) {
  const res = await fetch(url(a, name));
  if (!res.ok) throw new Error("the file isn't there anymore");
  // (only its start, for a very big one)
  const reader = res.body.getReader();
  const words = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + words.decode(), cut: false };
    text += words.decode(value, { stream: true });
    if (text.length > MAX_SHOWN) {
      reader.cancel().catch(() => {});
      return { text: text.slice(0, MAX_SHOWN), cut: true };
    }
  }
}

// ---------- documents ----------

function addRuns(box, runs, chat) {
  for (const r of runs) {
    let at = box;
    const wrap = (tag) => ((at = at.appendChild(el(tag))), at);
    if (r.link) Object.assign(wrap("a"), { href: r.link, target: "_blank", rel: "noopener noreferrer", title: r.link });
    if (r.bold) wrap("strong");
    if (r.italic) wrap("em");
    if (r.strike) wrap("s");
    if (r.code) wrap("code");
    if (chat && !r.link) {
      // (a link to a file shows where it goes, so nothing is hidden and a click can find the file)
      const named = r.file?.endsWith(r.text) || r.file?.replace(/(:\d+)+$|#L\d.*$/, "").endsWith(r.text);
      const file = (spot) => (chat.code(spot, r.file), spot);
      if (named) r.code ? file(at) : at.append(file(el("span")));
      else if (r.code) chat.code(at, r.text);
      else at.append(...chat.words(r.text));
      if (r.file && !named) box.append(" (", file(el("span")), ")");
    } else {
      r.text.split("\n").forEach((line, i) => {
        if (i) at.append(el("br"));
        at.append(document.createTextNode(line));
      });
    }
  }
  return box;
}
function listOf(items, at, level, chat) {
  const numbered = items[at.i].number != null;
  const box = el(numbered ? "ol" : "ul");
  if (numbered) box.start = items[at.i].number;
  while (at.i < items.length && items[at.i].level >= level) {
    if (items[at.i].level > level) (box.lastChild ?? box.appendChild(el("li"))).append(listOf(items, at, items[at.i].level, chat));
    else if ((items[at.i].number != null) !== numbered) break;
    else box.append(addRuns(el("li"), items[at.i++].runs, chat));
  }
  return box;
}
// The same safe elements as a document, with the chat's own mentions and file links.
export function drawChat(text, chat) {
  return drawBlocks(parseMarkdown(text, { chat: true }), chat);
}
export function drawBlocks(blocks, chat) {
  const box = el("div", chat ? "text doc-text" : "doc-text");
  for (const b of blocks) {
    if (b.type === "heading") box.append(addRuns(el(`h${b.level}`), b.runs, chat));
    else if (b.type === "text") box.append(addRuns(el("p"), b.runs, chat));
    else if (b.type === "quote") box.append(addRuns(el("blockquote"), b.runs, chat));
    else if (b.type === "code") box.append(el("pre", null, b.text));
    else if (b.type === "rule") box.append(el("hr"));
    else if (b.type === "list") {
      const at = { i: 0 };
      while (at.i < b.items.length) box.append(listOf(b.items, at, b.items[at.i].level, chat));
    } else if (b.type === "table") {
      const row = (cells, tag) => {
        const tr = el("tr");
        cells.forEach((c, n) => {
          const cell = addRuns(el(tag), c, chat);
          cell.style.textAlign = b.align[n];
          tr.append(cell);
        });
        return tr;
      };
      const table = el("table");
      const head = el("thead");
      const body = el("tbody");
      head.append(row(b.head, "th"));
      for (const r of b.rows) body.append(row(r, "td"));
      table.append(head, body);
      if (chat) {
        const frame = el("div", "chat-table");
        frame.append(table);
        box.append(frame);
      } else box.append(table);
    }
  }
  return box;
}
function drawSlides(text) {
  const box = el("div", "doc-slides");
  for (const s of parseSlides(text)) {
    const slide = el("section", "doc-slide");
    if (s.title.length) slide.append(addRuns(el("h2"), s.title));
    slide.append(drawBlocks(s.blocks));
    box.append(slide);
  }
  return box;
}

const ROWS = 1000;
const COLUMNS = 60;
const letter = (n) => (n >= 26 ? letter(Math.floor(n / 26) - 1) : "") + String.fromCharCode(65 + (n % 26));
function drawRows(rows, { limit = ROWS, letters = false } = {}) {
  const wide = Math.min(COLUMNS, rows.reduce((n, r) => Math.max(n, r.length), 0));
  const table = el("table", "doc-sheet");
  if (letters) {
    const tr = el("tr", "doc-letters");
    tr.append(el("th"));
    for (let c = 0; c < wide; c++) tr.append(el("th", null, letter(c)));
    table.append(tr);
  }
  rows.slice(0, limit).forEach((r, i) => {
    const tr = el("tr", i ? null : "doc-first");
    if (letters) tr.append(el("th", "doc-number", String(i + 1)));
    for (let c = 0; c < wide; c++) tr.append(el("td", /^[-($]*[\d,]+(\.\d+)?[%)]*$/.test(r[c] ?? "") ? "doc-num" : null, r[c] ?? ""));
    table.append(tr);
  });
  return table;
}
const sheetsIn = (a, text) => (ending(a.name) === "tsv" ? [{ name: "Sheet1", rows: parseCsv(text, "\t") }] : parseSheets(text));

// ---------- PDF ----------

let pdfjs = null;
async function openPdf(a) {
  if (!pdfjs) {
    pdfjs = await import("/vendor/pdfjs/build/pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/build/pdf.worker.min.mjs";
  }
  return pdfjs.getDocument({ url: url(a), cMapUrl: "/vendor/pdfjs/cmaps/", cMapPacked: true, standardFontDataUrl: "/vendor/pdfjs/standard_fonts/", wasmUrl: "/vendor/pdfjs/wasm/", useWasm: false, isEvalSupported: false, enableXfa: false, disableRange: true, disableStream: true, stopAtErrors: false }).promise;
}
async function drawPage(page, canvas, width) {
  const scale = (width / page.getViewport({ scale: 1 }).width) * Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale });
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  await page.render({ canvas, viewport }).promise;
}

// ---------- the small preview under a message ----------

const WIDTH = 300; // (the preview's, as in style.css)
export async function preview(a) {
  const how = showing(a);
  if (how.as === "audio" || how.as === "video") {
    const player = el(how.as);
    player.controls = true;
    player.preload = "metadata";
    player.src = url(a);
    return player;
  }
  if (how.as === "pdf") {
    const pdf = await openPdf(a);
    const canvas = el("canvas");
    await drawPage(await pdf.getPage(1), canvas, WIDTH);
    const pages = pdf.numPages;
    pdf.loadingTask?.destroy?.();
    return Object.assign(canvas, { note: `${pages} page${pages === 1 ? "" : "s"}` });
  }
  if (how.as === "page") return el("div", "doc-page-mark", "🌐");
  const { text } = await read(a, how.name);
  if (how.as === "words") return drawBlocks(parseMarkdown(text.slice(0, 4000)).slice(0, 14));
  if (how.as === "slides") {
    const box = drawSlides(text);
    const count = box.children.length;
    box.replaceChildren(...[...box.children].slice(0, 1));
    return Object.assign(box, { note: `${count} slide${count === 1 ? "" : "s"}` });
  }
  if (how.as === "sheets") {
    const sheets = sheetsIn(a, text);
    return Object.assign(drawRows(sheets[0].rows.map((r) => r.slice(0, 8)), { limit: 9 }), { note: sheets.length > 1 ? `${sheets.length} sheets` : `${sheets[0].rows.length} row${sheets[0].rows.length === 1 ? "" : "s"}` });
  }
  return el("pre", null, text.slice(0, 1500));
}

// ---------- the whole file ----------

// The closed frame a web page runs in. (allow-pointer-lock: to look around with the mouse in a 3D page. Esc lets go)
export function pageFrame(name, src) {
  const frame = el("iframe", "doc-frame");
  frame.setAttribute("sandbox", "allow-scripts allow-pointer-lock");
  frame.referrerPolicy = "no-referrer";
  frame.title = name;
  frame.src = src;
  frame.onload = () => frame.focus(); // (so its keys work right away)
  return frame;
}

// Shows it in `host`, and says what there is to say about it with note(text). Resolves to a function that closes it.
// (sealed: the desktop app keeps web pages off the internet altogether: see electron/main.mjs)
export async function openFile(a, host, note, { sealed = false } = {}) {
  const how = showing(a);
  host.replaceChildren();
  const page = el("div", "doc-view");
  let stop = () => {};
  if (how.as === "audio" || how.as === "video") {
    const player = el(how.as);
    player.controls = true;
    player.src = url(a);
    page.classList.add("doc-media");
    page.append(player);
    stop = () => player.pause();
    note("");
  } else if (how.as === "page") {
    host.append(pageFrame(a.name, `${url(a)}?page=1`));
    note(sealed ? "Runs closed off: it can't reach the internet or your files" : "Runs closed off: it can't reach your files or your chats");
    return () => host.replaceChildren();
  } else if (how.as === "pdf") {
    const pdf = await openPdf(a);
    const width = Math.min(900, Math.max(280, (host.clientWidth || 900) - 48));
    const waiting = new Map();
    const watch = new IntersectionObserver(
      (seen) => {
        for (const s of seen) {
          const n = waiting.get(s.target);
          if (!s.isIntersecting || !n) continue;
          waiting.delete(s.target);
          watch.unobserve(s.target);
          pdf.getPage(n).then((p) => {
            const own = p.getViewport({ scale: 1 }); // (a page can have its own shape)
            s.target.style.aspectRatio = `${own.width} / ${own.height}`;
            return drawPage(p, s.target, width);
          }).catch(() => {});
        }
      },
      { root: host.parentElement, rootMargin: "800px" },
    );
    const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
    for (let n = 1; n <= pdf.numPages; n++) {
      const canvas = el("canvas", "doc-pdf");
      canvas.style.width = `${width}px`;
      canvas.style.aspectRatio = `${first.width} / ${first.height}`;
      waiting.set(canvas, n);
      page.append(canvas);
      watch.observe(canvas);
    }
    note(`${pdf.numPages} page${pdf.numPages === 1 ? "" : "s"}`);
    stop = () => (watch.disconnect(), pdf.loadingTask?.destroy?.());
  } else {
    const { text, cut } = await read(a, how.name);
    const more = cut ? "Only the start is shown: download it for all of it" : "";
    if (how.as === "words") page.append(drawBlocks(parseMarkdown(text)));
    else if (how.as === "slides") page.append(drawSlides(text));
    else if (how.as === "text") page.append(el("pre", "doc-code", text));
    else {
      const sheets = sheetsIn(a, text);
      const tabs = el("div", "doc-tabs");
      const body = el("div", "doc-sheets");
      const show = (i) => {
        [...tabs.children].forEach((t, n) => t.classList.toggle("on", n === i));
        body.replaceChildren(drawRows(sheets[i].rows, { letters: true }));
        const { rows } = sheets[i];
        const many = rows.length > ROWS ? `The first ${ROWS} of ${rows.length} rows` : `${rows.length} row${rows.length === 1 ? "" : "s"}`;
        note([many, rows.some((r) => r.some((c) => /^=/.test(c))) && a.source && "Excel works out the formulas when you open it", more].filter(Boolean).join(" · "));
      };
      sheets.forEach((s, i) => {
        const t = el("button", null, s.name);
        t.type = "button";
        t.onclick = () => show(i);
        tabs.append(t);
      });
      page.classList.add("doc-wide");
      if (sheets.length > 1) page.append(tabs);
      page.append(body);
      show(0);
    }
    if (how.as !== "sheets") note(more || (a.source && how.as !== "text" ? "The words in it: download it to see it as it looks in its own app" : ""));
  }
  host.append(page);
  host.parentElement.scrollTop = 0;
  return () => {
    stop();
    host.replaceChildren();
  };
}
