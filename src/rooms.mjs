// Rooms: separate chats, each with its own history, its own AI conversations and (if it's a project room) its own
// project folder. They're saved in ~/.crosstalk: the list in rooms.json, each room's chat in rooms/<id>/chat.json.
// "General" always exists; the single chat from before rooms existed becomes General.

import fs from "node:fs";
import path from "node:path";
import { cleanAccessFor } from "./access.mjs";
import { cleanNotes, cleanPending, cleanUndo, cleanWorkLog } from "./memory.mjs";
import { readJson, writeJson } from "./store.mjs";

const META = ["id", "name", "folder", "createdAt", "claudeFrom"];
const okId = (id) => typeof id === "string" && /^[\w-]+$/.test(id);
const metaOf = (r) => Object.fromEntries(META.map((k) => [k, r[k] ?? null]));

// With no list of rooms (or a damaged one), the rooms are found again by their chats. Each chat says which room it is;
// one from before they did gets a name of its own.
function findRooms(dir) {
  const found = [];
  for (const id of fs.readdirSync(dir)) {
    const file = path.join(dir, id, "chat.json");
    if (!okId(id) || !fs.existsSync(file)) continue;
    let about = null;
    try {
      about = JSON.parse(fs.readFileSync(file, "utf8")).about;
    } catch {}
    const name = typeof about?.name === "string" && about.name ? about.name : id === "general" ? "General" : `Found room ${found.length + 1}`;
    found.push({ ...metaOf(about ?? {}), id, name, createdAt: Number(about?.createdAt) || fs.statSync(file).birthtimeMs });
  }
  return found.sort((a, b) => (b.id === "general") - (a.id === "general") || a.createdAt - b.createdAt);
}

// (`damaged` gets the files that couldn't be read and were put aside: see store.mjs)
export function loadRooms(home, damaged = []) {
  const dir = path.join(home, "rooms");
  fs.mkdirSync(dir, { recursive: true });
  const before = path.join(home, "chat.json"); // (the chat from before rooms)
  const general = path.join(dir, "general", "chat.json");
  if (fs.existsSync(before) && !fs.existsSync(general)) {
    fs.mkdirSync(path.dirname(general), { recursive: true });
    fs.renameSync(before, general);
  }
  const list = (readJson(path.join(home, "rooms.json"), { fits: Array.isArray, damaged }) ?? findRooms(dir)).filter((r) => okId(r?.id));
  if (!list.some((r) => r.id === "general")) list.unshift({ id: "general", name: "General", folder: null, createdAt: Date.now() });
  return list.map((meta) => {
    const data = readJson(path.join(dir, meta.id, "chat.json"), { damaged }) ?? {};
    return {
      ...metaOf(meta),
      messages: Array.isArray(data.messages) ? data.messages : [],
      sessions: data.sessions && typeof data.sessions === "object" ? data.sessions : {}, // agent id → { session, seen, fork }
      shared: Array.isArray(data.shared) ? data.shared.filter((p) => typeof p === "string") : [],
      // (agent id → { model, effort, label }: this room's models; null for a room from before rooms had their own)
      choices: data.choices && typeof data.choices === "object" ? data.choices : null,
      // (agent id → { in, out, runs, context, window }: tokens used in this room, and how full its conversation is)
      usage: data.usage && typeof data.usage === "object" ? data.usage : {},
      // (AIs muted here: they don't hear the chat at all; AIs that answer only when @mentioned; the owner's
      // instructions for this room)
      muted: Array.isArray(data.muted) ? data.muted.filter((x) => typeof x === "string") : [],
      quiet: Array.isArray(data.quiet) ? data.quiet.filter((x) => typeof x === "string") : null,
      instructions: typeof data.instructions === "string" ? data.instructions : "",
      // (this room's memory: notes every AI here gets, pending AI proposals, undo history, and work log; see memory.mjs)
      memory: cleanNotes(data.memory),
      memoryPending: cleanPending(data.memoryPending),
      memoryUndo: cleanUndo(data.memoryUndo),
      workLog: cleanWorkLog(data.workLog),
      private: data.private === true,
      // (writing code: on or off, and each AI's own copy of the project, see coding.mjs)
      coding: data.coding === true,
      // (what the AIs may do in the room's folder, and the files they added there with "write", see access.mjs)
      access: ["write", "both"].includes(data.access) ? data.access : "read",
      accessFor: cleanAccessFor(data.accessFor), // (agent id → its own, when the owner picked one for each AI)
      made: Array.isArray(data.made) ? data.made.filter((x) => typeof x === "string") : [],
      // (each of those files' size and time as CrossTalk saved it: one the owner changed since is the owner's)
      madeAs: data.madeAs && typeof data.madeAs === "object" ? data.madeAs : {},
      // (teamwork: plan shared jobs first, and quick looks at each other's messages; and Claude and Codex working in the
      // folder at the same time instead of taking turns. New rooms start with teamwork on; rooms from before that keep
      // what they had; see app.mjs)
      team: data.team === true,
      sameTime: data.sameTime === true,
      // (the messages the owner pinned: their ids, in the order they were pinned)
      pins: Array.isArray(data.pins) ? data.pins.filter((x) => typeof x === "string") : [],
      worktrees: data.worktrees && typeof data.worktrees === "object" ? data.worktrees : {},
    };
  });
}

export const saveRoom = (home, room) => writeJson(path.join(home, "rooms", room.id, "chat.json"), { about: metaOf(room), messages: room.messages, sessions: room.sessions, shared: room.shared, choices: room.choices ?? {}, usage: room.usage ?? {}, muted: room.muted ?? [], quiet: room.quiet ?? [], instructions: room.instructions ?? "", memory: room.memory ?? [], memoryPending: room.memoryPending ?? [], memoryUndo: room.memoryUndo ?? [], workLog: room.workLog ?? {}, private: Boolean(room.private), coding: Boolean(room.coding), access: room.access ?? "read", accessFor: room.accessFor ?? {}, made: room.made ?? [], madeAs: room.madeAs ?? {}, pins: room.pins ?? [], team: Boolean(room.team), sameTime: Boolean(room.sameTime), worktrees: room.worktrees ?? {} });
export const saveRoomList = (home, rooms) => writeJson(path.join(home, "rooms.json"), rooms.map(metaOf));
// (keepCode: everything but the AIs' copies of the project, when work in one couldn't be saved)
export function removeRoom(home, id, { keepCode = false } = {}) {
  const dir = path.join(home, "rooms", id);
  const remove = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  const code = path.join(dir, "code");
  // Files set aside after a re-clone have no branch in the current project.
  const copies = fs.lstatSync(code, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(code) : [];
  const recovered = (name) => /-before(?:-\d+)?$/.test(name);
  const hasRecovery = copies.some(recovered);
  if (!keepCode && !hasRecovery) return remove(dir);
  if (!keepCode) for (const name of copies) if (!recovered(name)) remove(path.join(code, name));
  for (const f of fs.readdirSync(dir)) if (f !== "code") remove(path.join(dir, f));
  if (hasRecovery) return code;
}
