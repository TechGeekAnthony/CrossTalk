// The picture the owner chose for each AI, shown instead of its letter. The window makes a small square PNG of what they
// picked; it's kept in ~/.crosstalk/pictures/<AI>.png and goes along in a backup.

import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 400_000;
const MAX_SIDE = 512;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// (only a real, small PNG: a restored backup can come from someone else)
export function isPicture(bytes) {
  if (bytes.length < 45 || bytes.length > MAX_BYTES || !bytes.subarray(0, 8).equals(PNG) || bytes.toString("latin1", 12, 16) !== "IHDR") return false;
  const [w, h] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  return w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE;
}

export function createPictures(home, ids) {
  const dir = path.join(home, "pictures");
  const fileOf = (id) => path.join(dir, `${id}.png`);
  const versions = new Map(); // AI → when its picture changed (part of its address, so the window shows the new one)
  function load() {
    versions.clear();
    for (const id of ids) {
      const s = fs.lstatSync(fileOf(id), { throwIfNoEntry: false });
      if (s?.isFile() && read(id)) versions.set(id, Math.round(s.mtimeMs));
    }
  }
  function read(id) {
    try {
      if (!ids.includes(id) || fs.statSync(fileOf(id)).size > MAX_BYTES) return null;
      const bytes = fs.readFileSync(fileOf(id));
      return isPicture(bytes) ? bytes : null;
    } catch {
      return null;
    }
  }
  // (null puts the letter back)
  function set(id, base64) {
    if (!ids.includes(id)) throw new Error("That AI isn't here.");
    if (base64 === null) {
      fs.rmSync(fileOf(id), { force: true });
      return versions.delete(id);
    }
    const bytes = Buffer.from(String(base64), "base64");
    if (!isPicture(bytes)) throw new Error("CrossTalk couldn't use that picture. Try another one.");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fileOf(id), bytes);
    versions.set(id, Math.max(Date.now(), (versions.get(id) ?? 0) + 1));
  }
  load();
  return { load, read, set, url: (id) => (versions.has(id) ? `/api/agent-picture/${id}?v=${versions.get(id)}` : null) };
}
