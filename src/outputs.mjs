// Files the AIs make. Their tools can't write files on the PC by themselves, so to share a picture, a 3D model, a
// document or any file, an AI puts it in its answer as a block:
//
//   ```file:chart.svg
//   <svg ...>...</svg>
//   ```
//
// CrossTalk takes each block out of the message, saves it in its own files folder (never anywhere else) and attaches
// it to the message: an .svg is turned into a picture (a PNG, so nothing in the drawing can run in the window); .pdf,
// .docx, .xlsx and .pptx are made from the Markdown or CSV in the block (see documents.mjs), which is kept next to
// them; a sound is played from the notes in the block (public/sound.js); a video is drawn by the code in the block, in the
// window (public/film.js); 3D models can be turned around in the viewer; anything else is kept as written.
//
// In a room where the owner lets the AIs write in its folder, ```save:notes/plan.md puts a file in that folder
// instead (see access.mjs, which checks where it may go).

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { MAKERS } from "./documents.mjs";
import { officeText, readable } from "./office.mjs";
import { makeWav } from "../public/sound.js";

export const MAX_OUTPUT = 2 * 1024 * 1024; // one file from an AI, up to 2 MB of text
export const MAX_OUTPUTS = 10; // files in one answer
export const MODELS = new Set([".obj", ".stl", ".gltf", ".glb", ".ply", ".dae", ".3mf"]);

// A file's name as CrossTalk stores it: letters and digits (of any language), spaces, dots, dashes and underscores only.
const plain = (name) => name.normalize("NFKC").replace(/[^\p{L}\p{N}\p{M}_ .-]+/gu, "_");
const trimmed = (name) => name.replace(/^[ .]+|[ .]+$/g, "");
export const safeName = (name) => trimmed([...trimmed(plain(String(name ?? "")))].slice(-120).join("")) || "file";
// (a name that can only be a file in the folder it's looked for in)
export const isStoredName = (name) => typeof name === "string" && !/^[ .]*$/.test(name) && plain(name) === name;

// The message without its file blocks, and the files that were in it: { name, content, save } (save: for the room's
// folder, its name still as the AI wrote it). A file can have code blocks of its own (a README, say): one that opens
// with a language, like ```js, belongs to the file until it closes; or the AI opens the file with more backticks.
export function extractFiles(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const files = [];
  const rest = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^(.*?)(`{3,})(file|save):([^\n`]{1,200})$/.exec(lines[i]);
    if (!open || files.length >= MAX_OUTPUTS) {
      rest.push(lines[i]);
      continue;
    }
    const ticks = open[2].length;
    const own = new RegExp(`^ {0,3}\`{${ticks},}\\s*$`);
    let inner = false;
    let end = -1;
    let after = "";
    let last = -1; // (the last bare fence: the end, if a code block inside was never closed)
    for (let j = i + 1; j < lines.length && end < 0; j++) {
      if (/^`{3,}(file|save):/.test(lines[j])) break;
      if (own.test(lines[j])) {
        last = j;
        if (inner) inner = false;
        else end = j;
      } else if (new RegExp(`^ {0,3}\`{${ticks},}[\\w+#.-]+\\s*$`).test(lines[j])) inner = true;
      else if (!inner && new RegExp(`^\`{${ticks}}[^\`]*$`).test(lines[j])) (end = j), (after = lines[j].slice(ticks)); // (more words right after it closes)
      else if (!inner && lines[j].endsWith("`".repeat(ticks)) && lines[j].split("`".repeat(ticks)).length === 2) (end = j), (after = null); // (closed at the end of its last line)
    }
    if (end < 0) end = last;
    const content = end < 0 ? "" : [...lines.slice(i + 1, end), ...(after === null ? [lines[end].slice(0, -ticks)] : [])].join("\n");
    if (end < 0 || Buffer.byteLength(content) > MAX_OUTPUT) {
      // (left in the message as it was)
      rest.push(...lines.slice(i, end < 0 ? i + 1 : end + 1));
      i = end < 0 ? i : end;
      continue;
    }
    const name = open[4].trim();
    files.push(open[3] === "save" ? { name, content, save: true } : { name: safeName(name), content });
    rest.push(`${open[1]}${after ?? ""}`);
    i = end;
  }
  return { text: rest.join("\n").replace(/\n{3,}/g, "\n\n").trim(), files };
}

let sharp = null; // (loaded the first time an AI draws something)
async function svgToPng(svg) {
  sharp ??= (await import("sharp")).default;
  // Drawn from the text alone: librsvg, which sharp uses, loads nothing the drawing points to outside it.
  return sharp(Buffer.from(svg), { density: 144 })
    .resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .png()
    .toBuffer();
}

// Files that are bytes, not text: an AI can only give a (small) one in base64.
const START = { ".png": /^\x89PNG/, ".jpg": /^\xff\xd8\xff/, ".jpeg": /^\xff\xd8\xff/, ".gif": /^GIF8/, ".webp": /^RIFF[\s\S]{4}WEBP/, ".mp3": /^(ID3|\xff[\xe0-\xff])/, ".wav": /^RIFF[\s\S]{4}WAVE/, ".ogg": /^OggS/, ".m4a": /^[\s\S]{4}ftyp/, ".mp4": /^[\s\S]{4}ftyp/, ".webm": /^\x1aE\xdf\xa3/, ".zip": /^PK/, ".3mf": /^PK/, ".glb": /^glTF/ };
const PICTURES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const SOUNDS = new Set([".wav", ".mp3", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".flac"]);
const VIDEOS = new Set([".mp4", ".m4v", ".mov", ".webm"]);
// (a video written as code: the window draws it, so its .mp4 comes a little later)
const isFilm = (name, content) => VIDEOS.has(path.extname(name).toLowerCase()) && !fromBase64(content);
export const isMp4 = (data) => START[".mp4"].test(data.toString("latin1", 0, 16));
function fromBase64(content) {
  const s = content.trim().replace(/^data:[\w/+.-]*;base64,/, "").replace(/\s+/g, "");
  return s.length > 15 && /^[A-Za-z0-9+/]+={0,2}$/.test(s) ? Buffer.from(s, "base64") : null;
}

// What an AI wrote → the real file: { name, data, source } (source: { name, text } when the file was made from text)
export async function makeFile(name, content) {
  const ext = path.extname(name).toLowerCase();
  const base = path.basename(name, path.extname(name)) || "file";
  if (MAKERS[ext] && !/^\s*%PDF-/.test(content)) {
    const bytes = fromBase64(content);
    if (bytes && (ext === ".pdf" ? /^%PDF-/ : /^PK/).test(bytes.toString("latin1", 0, 8))) return { name, data: bytes };
    const [make, end, from] = MAKERS[ext];
    return { name: `${base}${end}`, data: await make(content, base), source: { name: `${base}${from}`, text: content } };
  }
  if (SOUNDS.has(ext) && !fromBase64(content)) return { name: `${base}.wav`, data: Buffer.from(await makeWav(content)), source: { name: `${base}.txt`, text: content } };
  if (isFilm(name, content)) throw new Error("a video can only be made in the chat (with file:), not saved in the folder");
  if (START[ext]) {
    if (ext === ".png" && /^\s*(<\?xml|<!--|<svg)/i.test(content)) return { name, data: await svgToPng(content), source: { name: `${base}.svg`, text: content } };
    const bytes = fromBase64(content);
    if (bytes && START[ext].test(bytes.toString("latin1", 0, 16))) return { name, data: bytes };
    throw new Error(PICTURES.has(ext) ? "an AI here can draw a picture only as SVG" : `an AI here can't make a ${ext} file`);
  }
  return { name, data: Buffer.from(content) };
}

// Saves the files in filesDir (one new folder each) and returns their attachments, plus a note for each one that
// couldn't be saved.
export async function saveOutputs(files, filesDir) {
  const attachments = [];
  const problems = [];
  for (const f of files) {
    const id = randomBytes(6).toString("hex");
    const dir = path.join(filesDir, id);
    const ext = path.extname(f.name).toLowerCase();
    try {
      if (isFilm(f.name, f.content)) {
        const base = path.basename(f.name, path.extname(f.name)) || "video";
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${base}.js`), f.content);
        attachments.push({ id, kind: "file", name: `${base}.mp4`, size: 0, source: `${base}.js`, made: true, film: "waiting" });
        continue;
      }
      // (a drawing: the picture shows, and the drawing itself is kept as written, to download)
      const made = ext === ".svg" ? { name: `${path.basename(f.name, path.extname(f.name))}.png`, data: await svgToPng(f.content), source: { name: f.name, text: f.content } } : await makeFile(f.name, f.content);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, made.name), made.data);
      if (made.source) fs.writeFileSync(path.join(dir, made.source.name), made.source.text);
      const end = path.extname(made.name).toLowerCase();
      attachments.push({ id, kind: PICTURES.has(end) ? "picture" : MODELS.has(end) ? "model" : "file", name: made.name, size: made.data.length, ...(made.source ? { source: made.source.name } : {}), made: true });
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      problems.push(`${f.name} couldn't be made: ${String(err.message).split("\n")[0]}`);
    }
  }
  return { attachments, problems };
}

// A Word, Excel or PowerPoint file the owner attached: its words, saved next to it, for the window to show and the AIs
// to read. Returns that file's name (null: not one of those, or it can't be read).
export function readUpload(file) {
  const ext = path.extname(file).toLowerCase();
  if (!readable(ext)) return null;
  try {
    const { text, ext: end } = officeText(fs.readFileSync(file), ext);
    const name = `${path.basename(file)}${end}`;
    fs.writeFileSync(path.join(path.dirname(file), name), text);
    return name;
  } catch {
    return null;
  }
}
