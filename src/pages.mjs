// Web pages in a room's folder, opened inside CrossTalk together with the files they use: scripts, styles, pictures,
// sounds and 3D models. An AI made them, so they aren't trusted. A page runs in a closed frame with no origin of its own,
// and its rules let it load only from its own address here, which leads to that one folder and nothing else.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { guarded, inside, lookThrough, placeFor, real } from "./access.mjs";

export const isPage = (name) => /\.html?$/i.test(name);

// What a page can load. (Anything else in the folder stays closed to it, and so do secrets: see `guarded`.)
const KINDS = {
  "text/html; charset=utf-8": "html htm",
  "text/css; charset=utf-8": "css",
  "text/javascript; charset=utf-8": "js mjs",
  "application/json; charset=utf-8": "json map webmanifest",
  "text/plain; charset=utf-8": "txt md csv tsv xml glsl vert frag wgsl obj mtl",
  "image/svg+xml": "svg",
  "image/png": "png",
  "image/jpeg": "jpg jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
  "font/woff": "woff",
  "font/woff2": "woff2",
  "font/ttf": "ttf",
  "font/otf": "otf",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg oga opus",
  "audio/mp4": "m4a",
  "video/mp4": "mp4 m4v",
  "video/webm": "webm",
  "application/wasm": "wasm",
  "model/gltf+json": "gltf",
  "model/gltf-binary": "glb",
  "application/octet-stream": "bin stl ply dae fbx 3mf hdr exr ktx2 basis drc",
};
const TYPES = new Map(Object.entries(KINDS).flatMap(([type, ends]) => ends.split(" ").map((e) => [`.${e}`, type])));

// (sealed: the desktop app keeps pages off the internet altogether (electron/main.mjs). In an ordinary browser a page
// could still get words out through a call between browsers, so there it can't read other files as data)
const rules = (own, sealed) =>
  [
    "sandbox allow-scripts allow-pointer-lock",
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' data: blob: ${own}`,
    `style-src 'unsafe-inline' ${own}`,
    `img-src data: blob: ${own}`,
    `media-src data: blob: ${own}`,
    `font-src data: ${own}`,
    `connect-src data: blob:${sealed ? ` ${own}` : ""}`,
    `worker-src blob: ${own}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ");

// Does it ask for files from the internet? (They don't load here, so the window can say why it may look empty.)
const ONLINE = /<(?:script|link|img)\b[^>]*\b(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\/|\bfrom\s*["']https?:\/\/|\bimport\s*\(?\s*["']https?:\/\/|"\s*:\s*"https?:\/\/[^"]+\.m?js|@import\s+(?:url\()?["']?https?:\/\//i;

const MAX_OPEN = 20; // pages with an address at the same time: the oldest one's stops working

export function createPages({ sealed = false } = {}) {
  const roots = new Map(); // a page's secret address → the folder it can load from
  return {
    // A page gets an address nobody can guess, for as long as CrossTalk runs.
    open(root, file) {
      const key = randomBytes(16).toString("hex");
      roots.set(key, real(root));
      if (roots.size > MAX_OPEN) roots.delete(roots.keys().next().value);
      const rel = path.relative(real(root), file).split(path.sep);
      return { page: `/page/${key}/${rel.map(encodeURIComponent).join("/")}`, name: rel.join("/"), online: ONLINE.test(fs.readFileSync(file, "utf8").slice(0, 2_000_000)) };
    },
    // What's at this address, for a page that's open (null: nothing it may have).
    find(pathname, host) {
      const [, key, asked] = /^\/page\/([0-9a-f]{32})\/(.*)$/.exec(pathname) ?? [];
      const root = roots.get(key);
      if (!root) return null;
      try {
        const name = decodeURIComponent(asked);
        const { file, exists } = placeFor(root, !name || name.endsWith("/") ? `${name}index.html` : name);
        const type = TYPES.get(path.extname(file).toLowerCase());
        if (!exists || !type) return null;
        return {
          file,
          parts: /^(audio|video)\//.test(type),
          headers: {
            "Content-Type": type,
            "Content-Security-Policy": rules(`http://${host}/page/${key}/`, sealed),
            "Access-Control-Allow-Origin": "null", // (modules, fonts and models: a frame with no origin asks as "null")
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Cache-Control": "no-store", // (an AI may change it any moment)
          },
        };
      } catch {
        return null; // (outside the folder, a secret, or not a name)
      }
    },
  };
}

// The web pages in a folder, newest first (for the Files panel).
export async function pagesIn(folder, most = 12) {
  const all = (await lookThrough(folder).catch(() => null)) ?? new Map();
  return [...all]
    .filter(([rel]) => isPage(rel) && !guarded(rel))
    .map(([name, s]) => ({ name, size: Number(s.split("|")[0]), at: Number(s.split("|")[1]) }))
    .sort((a, b) => b.at - a.at)
    .slice(0, most);
}

// The folder a page may load from: the project it's in, or only the page's own folder when it's in a shared one (that can
// be a much bigger one, like Documents).
export const rootFor = (projects, file) => projects.map(real).find((p) => inside(p, file)) ?? path.dirname(file);
