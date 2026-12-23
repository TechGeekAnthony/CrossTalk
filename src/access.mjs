// What the AIs may do in a room's folder, picked by the owner: "read" (look, change nothing), "write" (add files
// without reading what's there) or "both".
//
// Writing happens in one of two ways, and neither lets an AI's own tool change anything outside that folder:
//   - Claude and Codex can be kept to one folder by their own tools, so with "both" they edit files there themselves.
//   - Gemini's and Grok's tools can't be, so they stay read-only: they put the whole file in their answer as a
//     ```save:name block, and CrossTalk writes it, after checking here where it would go. With "write", every AI
//     works that way.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAKERS } from "./documents.mjs";
import { makeFile } from "./outputs.mjs";

//
// The owner picks one of these for every AI in the room, or one for each AI: `room.access`, unless `room.accessFor` has
// that AI's own. (With one for each, an AI that isn't in the list can only read.)
export const ACCESS = ["read", "write", "both"];
export const accessOf = (room, id) => room.accessFor?.[id] ?? room.access ?? "read";
// (what was saved or sent as each AI's own, with anything that isn't one left out)
export const cleanAccessFor = (given) => Object.fromEntries(Object.entries(given && typeof given === "object" && !Array.isArray(given) ? given : {}).filter(([id, a]) => /^[a-z][\w-]*$/.test(id) && id !== "constructor" && ACCESS.includes(a)));

export const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const low = (p) => (process.platform === "linux" ? p : p.toLowerCase());
export const inside = (dir, p) => low(p) === low(dir) || low(p).startsWith(low(dir.endsWith(path.sep) ? dir : dir + path.sep));

// Why the AIs can't be let write in this folder (null: they can): it holds far more than a project, or it's where
// Windows, the programs or CrossTalk itself live.
export function whyNotWritable(folder, crosstalkHome) {
  const dir = real(folder);
  if (dir.startsWith("\\\\")) return "that folder is on a network drive";
  if (path.dirname(dir) === dir) return "that's a whole drive";
  if (inside(dir, real(os.homedir()))) return "that folder holds your whole user folder";
  if (crosstalkHome && (inside(dir, real(crosstalkHome)) || inside(real(crosstalkHome), dir))) return "CrossTalk keeps its own files there";
  const system = [process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData].filter(Boolean);
  if (system.some((s) => inside(real(s), dir) || inside(dir, real(s)))) return "Windows or your programs live there";
  if ([process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean).some((s) => inside(dir, real(s)) || low(dir) === low(real(s)))) return "your programs keep their settings there";
  if ([".ssh", ".claude", ".codex", ".grok", ".gemini", ".antigravity"].some((d) => inside(path.join(real(os.homedir()), d), dir))) return "your keys or your AIs' own settings are there";
  return null;
}

// Files in a project that other programs run or trust (git's hooks, an editor's or an AI's settings), and the owner's
// secrets. CrossTalk never writes these for an AI, and Claude is refused them too.
const GUARDED_DIRS = [".git", ".claude", ".codex", ".gemini", ".grok", ".agents", ".antigravity", ".vscode", ".idea", ".husky", ".ssh"];
const GUARDED_FILES = /^(\.env(\..*)?|\.mcp\.json|\.npmrc|\.git-credentials|\.gitconfig|\.gitmodules|.*\.(pem|key|pfx|p12)|id_(rsa|dsa|ecdsa|ed25519).*)$/i;
export const guarded = (rel) => {
  const parts = rel.split(/[\\/]/);
  return parts.some((p) => GUARDED_DIRS.includes(p.toLowerCase())) || GUARDED_FILES.test(parts.at(-1));
};
// (the same, in Claude Code's way of writing a permission rule, for a folder written as //c/Users/…)
export const guardedRules = (root) =>
  [...GUARDED_DIRS.flatMap((d) => [`${d}/**`, `**/${d}/**`]), ...[".env", ".env.*", ".mcp.json", ".npmrc", ".gitmodules", "*.pem", "*.key"].flatMap((f) => [f, `**/${f}`])].flatMap((p) => [`Edit(${root}/${p})`, `Write(${root}/${p})`]);

// A file's name inside a folder, in its parts. Throws with the reason when CrossTalk doesn't use a name like that.
export function partsOf(wide) {
  const parts = wide.split(/[\\/]+/);
  if (!wide || parts.length > 20 || wide.length > 200) throw new Error("that isn't a file name CrossTalk can use");
  if (path.isAbsolute(wide) || /^[A-Za-z]:/.test(wide) || parts.includes("..")) throw new Error("it's outside this room's folder");
  for (const p of parts) if (!p || p === "." || /[<>:"|?*\u0000-\u001f\u007f]|[ .]$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\.|$)/i.test(p)) throw new Error("Windows can't use that file name");
  if (guarded(wide)) throw new Error("that file is a secret, or one your programs run: change it yourself");
  return parts;
}

// Where a file an AI wants to save goes: always inside the folder. Throws with the reason when it can't go there.
export function placeFor(folder, name) {
  const asked = String(name ?? "").trim().replace(/^\.[\\/]/, "");
  const root = real(folder);
  const wide = process.platform === "win32" && path.isAbsolute(asked) && inside(root, path.resolve(asked)) ? path.relative(root, path.resolve(asked)) : asked; // (its full location, inside the folder: fine)
  const parts = partsOf(wide);
  // (a link inside the folder can point out of it: the nearest folder that exists has to really be inside)
  const wanted = path.join(root, ...parts);
  let at = path.dirname(wanted);
  while (!fs.existsSync(at) && at !== path.dirname(at)) at = path.dirname(at);
  const here = real(at);
  if (!inside(root, here)) throw new Error("it's outside this room's folder");
  let file = path.join(here, path.relative(at, wanted));
  const now = fs.lstatSync(file, { throwIfNoEntry: false });
  if (now && !now.isFile()) throw new Error("there's already a folder or a link with that name");
  if (now) file = real(file);
  // (from here on it goes by its name on the disk. Windows also knows .git as GIT~1, and README.md as readme.md)
  const rel = path.relative(root, file).split(path.sep).join("/");
  if (guarded(rel)) throw new Error("that file is a secret, or one your programs run: change it yourself");
  return { file, rel, exists: Boolean(now) };
}

// Was this file made or changed after `at`? (An AI that answers while others work may have read it before that.)
export function changedSince(file, at) {
  const s = fs.statSync(file, { throwIfNoEntry: false });
  return Boolean(s) && Math.floor(Math.max(s.mtimeMs, s.birthtimeMs)) > at;
}

// A hard link makes the finished file appear all at once. Some drives only allow a copy.
// Either way, a name taken at the last moment means we need another one.
function addNew(tmp, file) {
  try {
    fs.linkSync(tmp, file);
  } catch (err) {
    if (err.code === "EEXIST") return false;
    try {
      fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL);
    } catch (copyErr) {
      if (copyErr.code === "EEXIST") return false;
      throw copyErr;
    }
  }
  return true;
}

// A text file that takes the place of one there: an AI's block always has plain line endings, and none after its last
// line. Keep the file's own, so only what the AI changed is changed.
function likeBefore(text, file) {
  const was = fs.readFileSync(file);
  if (was.includes(0)) return text;
  const crlf = was.includes("\r\n") && !/(^|[^\r])\n/.test(was.toString("latin1"));
  const whole = was.at(-1) === 10 && text && !text.endsWith("\n") ? `${text}\n` : text;
  return crlf ? whole.replace(/\r?\n/g, "\r\n") : whole;
}

// Saves what an AI put in ```save: blocks. `mayReplace(rel, file)` says whether a file that's there already can be
// written over: true, false, or "changed" when someone else changed it while this AI was answering. If not, it's saved
// next to it as "name (2).ext", so nobody's work is lost. Returns { saved: [{ rel, replaced }], problems, aside }:
// aside are the ones saved next to a file that changed, { rel, as }.
export async function saveInFolder(files, folder, mayReplace = () => true, maySave = () => true) {
  const saved = [];
  const problems = [];
  const aside = [];
  // The owner can edit the first file while we're still making the next one.
  const signatures = new Map();
  const may = (to) => signatures.has(to.rel)
    ? signatures.get(to.rel) === signature(fs.statSync(to.file)) || "changed"
    : mayReplace(to.rel, to.file);
  for (const f of files) {
    if (!maySave()) break;
    try {
      const asked = placeFor(folder, f.name);
      const named = (base) => placeFor(folder, path.posix.join(path.posix.dirname(asked.rel), base));
      const { base, name, ext } = path.parse(asked.rel);
      const converted = MAKERS[ext.toLowerCase()]?.[1]; // (report.doc is made as report.docx)
      const before = converted && converted !== ext ? named(name + converted) : asked;
      const made = await makeFile(base, f.content);
      // Making a document takes time. Check the path, the file and the owner's permission again.
      let to = named(made.name);
      const end = path.extname(made.name);
      const wanted = to.rel;
      const existed = wanted === asked.rel ? asked.exists : before.exists;
      let changed = to.exists && (!existed || may(to) === "changed");
      let n = 2;
      const next = () => named(`${path.basename(made.name, end)} (${n++})${end}`);
      while (to.exists && (changed || may(to) !== true)) to = next();
      if (!maySave()) break;
      const asWritten = !made.source && made.data.equals(Buffer.from(f.content));
      const data = to.exists && asWritten ? likeBefore(f.content, to.file) : made.data;
      fs.mkdirSync(path.dirname(to.file), { recursive: true });
      // Only clean up a temporary file we created, even when the write fails halfway.
      const tmp = `${to.file}.${process.pid}.crosstalk`;
      const fd = fs.openSync(tmp, "wx");
      try {
        try {
          fs.writeFileSync(fd, data);
        } finally {
          fs.closeSync(fd);
        }
        if (to.exists) fs.renameSync(tmp, to.file);
        else while (!addNew(tmp, to.file)) {
          changed = true;
          do to = next(); while (to.exists);
        }
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      const written = fs.statSync(to.file, { throwIfNoEntry: false });
      signatures.set(to.rel, written ? signature(written) : null);
      saved.push({ rel: to.rel, replaced: to.exists });
      if (changed) aside.push({ rel: wanted, as: to.rel });
    } catch (err) {
      problems.push(`${String(f.name).slice(0, 120)} wasn't saved: ${err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES" ? "another program has it open, or it's read-only" : String(err.message).split("\n")[0]}.`);
    }
  }
  return { saved, problems, aside, signatures };
}
export const signature = (s) => `${s.size}|${s.mtimeMs}`;

// What's in the folder now: a Map of each file → its size and time, to see what an AI changed. (null: too many files
// to look through each time)
export const SKIP = new Set([".git", "node_modules", ".venv", "venv", "__pycache__"]);
export async function lookThrough(folder, limit = 20_000) {
  const files = new Map();
  const dirs = [""];
  while (dirs.length) {
    const rel = dirs.pop();
    const list = await fs.promises.readdir(path.join(folder, rel), { withFileTypes: true }).catch(() => []);
    for (const d of list) {
      const at = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) SKIP.has(d.name) || dirs.push(at);
      else if (d.isFile() && !d.name.endsWith(".crosstalk")) {
        if (files.size >= limit) return null;
        const s = await fs.promises.stat(path.join(folder, at)).catch(() => null);
        if (s) files.set(at, signature(s));
      }
    }
  }
  return files;
}

// What to tell the owner about the files an AI touched (null: none).
export function changeNote(name, folder, before, after, saved = []) {
  const added = new Set(saved.filter((f) => !f.replaced).map((f) => f.rel));
  const changed = new Set(saved.filter((f) => f.replaced).map((f) => f.rel));
  const removed = new Set();
  if (before && after) {
    for (const [f, was] of after) if (!before.has(f)) added.add(f), changed.delete(f);
      else if (before.get(f) !== was) changed.add(f);
    for (const f of before.keys()) if (!after.has(f)) removed.add(f);
  }
  const some = (set) => [...set].slice(0, 8).join(", ") + (set.size > 8 ? ` and ${set.size - 8} more` : "");
  const parts = [added.size && `added ${some(added)}`, changed.size && `changed ${some(changed)}`, removed.size && `deleted ${some(removed)}`].filter(Boolean);
  if (!parts.length) return null;
  const look = [...added, ...changed].filter(guarded);
  return `${name} ${parts.join("; ")} in ${path.basename(folder) || folder}.${look.length ? ` Look at ${look.slice(0, 5).join(", ")} before you use this folder in another program: files like that can change how it runs.` : ""}`;
}
