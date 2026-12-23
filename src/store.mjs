// CrossTalk's own files (the chats, the list of rooms, the settings): reading and writing them so nothing gets lost.
// Another program (a virus scanner, a backup, a sync app) can have a file open for a moment, so both are tried a few
// times. A file that's damaged is never written over: it's put aside under a new name, next to where it was.

import fs from "node:fs";
import path from "node:path";

const BUSY = new Set(["EPERM", "EBUSY", "EACCES", "EMFILE", "ENFILE"]);
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function patiently(job, tries = 6) {
  for (let n = 1; ; n++) {
    try {
      return job();
    } catch (err) {
      if (!BUSY.has(err.code) || n >= tries) throw err;
      wait(15 * n);
    }
  }
}

// What's in the file, or null when there's none yet (or it's damaged). `fits` says whether it's what belongs there. A
// file put aside is added to `damaged` ({ file, kept }), to tell the owner. Throws only when the file can't be read or
// moved: starting without it would write over it.
export function readJson(file, { fits = (x) => x && typeof x === "object" && !Array.isArray(x), damaged = [] } = {}) {
  let text;
  try {
    text = patiently(() => fs.readFileSync(file, "utf8"), 12);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err; // A locked file may be perfectly good. Leave it in place for the next start.
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {}
  if (data !== undefined && fits(data)) return data;
  const { dir, name, ext } = path.parse(file);
  const stamp = new Date().toISOString().slice(0, 19).replace("T", " ").replaceAll(":", "-");
  let kept = path.join(dir, `${name}.damaged ${stamp}${ext}`);
  for (let n = 2; fs.existsSync(kept); n++) kept = path.join(dir, `${name}.damaged ${stamp} (${n})${ext}`);
  patiently(() => fs.renameSync(file, kept), 12);
  damaged.push({ file, kept });
  return null;
}

// (written to a temporary file first and all the way onto the disk, then swapped in, so neither a crash nor a power cut
// can leave half a file behind)
export function writeJson(file, data, indent = 1) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, indent), { flush: true });
    patiently(() => fs.renameSync(tmp, file));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
