// Files the AIs make. The AIs in CrossTalk can't write files on the PC, so to share a picture, a 3D model or any file,
// an AI puts it in its answer as a block:
//
//   ```file:chart.svg
//   <svg ...>...</svg>
//   ```
//
// CrossTalk takes each block out of the message, saves it in its own files folder (never anywhere else) and attaches
// it to the message: an .svg is turned into a picture (a PNG, so nothing in the drawing can run in the window), .obj,
// .stl and .gltf become 3D models to turn around in the viewer, and anything else is a file to download.

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const MAX_OUTPUT = 2 * 1024 * 1024; // one file from an AI, up to 2 MB of text
export const MAX_OUTPUTS = 10; // files in one answer
export const MODELS = new Set([".obj", ".stl", ".gltf", ".glb"]);

const BLOCK = /```file:([^\n`]{1,120})\r?\n([\s\S]*?)\r?\n?```/g;

export const safeName = (name) =>
  String(name ?? "")
    .normalize("NFKD")
    .replace(/[^\w .-]+/g, "_")
    .replace(/^[ .]+|[ .]+$/g, "")
    .slice(-120) || "file";

// The message without its file blocks, and the files that were in it.
export function extractFiles(text) {
  const files = [];
  const rest = String(text ?? "").replace(BLOCK, (whole, name, content) => {
    if (files.length >= MAX_OUTPUTS || Buffer.byteLength(content) > MAX_OUTPUT) return whole; // (left in the message as it was)
    files.push({ name: safeName(name.trim()), content });
    return "";
  });
  return { text: rest.replace(/\n{3,}/g, "\n\n").trim(), files };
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
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, f.name), f.content); // (kept as written, to download)
      if (ext === ".svg") {
        const name = `${path.basename(f.name, ext)}.png`;
        const png = await svgToPng(f.content);
        fs.writeFileSync(path.join(dir, name), png);
        attachments.push({ id, kind: "picture", name, size: png.length, source: f.name, made: true });
      } else {
        attachments.push({ id, kind: MODELS.has(ext) ? "model" : "file", name: f.name, size: Buffer.byteLength(f.content), made: true });
      }
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      problems.push(`${f.name} couldn't be shown: ${String(err.message).split("\n")[0]}`);
    }
  }
  return { attachments, problems };
}
