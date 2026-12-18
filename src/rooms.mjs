// Rooms: separate chats, each with its own history, its own AI conversations and (if it's a project room) its own
// project folder. They're saved in ~/.crosstalk: the list in rooms.json, each room's chat in rooms/<id>/chat.json.
// "General" always exists; the single chat from before rooms existed becomes General.

import fs from "node:fs";
import path from "node:path";
import { cleanAccessFor } from "./access.mjs";
import { cleanNotes } from "./memory.mjs";

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};

// (written to a temporary file first, then swapped in, so a crash mid-write can't leave half a chat behind)
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

const META = ["id", "name", "folder", "createdAt", "claudeFrom"];

export function loadRooms(home) {
  const dir = path.join(home, "rooms");
  fs.mkdirSync(dir, { recursive: true });
  const before = path.join(home, "chat.json"); // (the chat from before rooms)
  const general = path.join(dir, "general", "chat.json");
  if (fs.existsSync(before) && !fs.existsSync(general)) {
    fs.mkdirSync(path.dirname(general), { recursive: true });
    fs.renameSync(before, general);
  }
  const list = readJson(path.join(home, "rooms.json"), []).filter((r) => r && typeof r.id === "string" && /^[\w-]+$/.test(r.id));
  if (!list.some((r) => r.id === "general")) list.unshift({ id: "general", name: "General", folder: null, createdAt: Date.now() });
  return list.map((meta) => {
    const data = readJson(path.join(dir, meta.id, "chat.json"), {});
    return {
      ...Object.fromEntries(META.map((k) => [k, meta[k] ?? null])),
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
      // (this room's memory: notes every AI here gets, see memory.mjs)
      memory: cleanNotes(data.memory),
      // (writing code: on or off, and each AI's own copy of the project, see coding.mjs)
      coding: data.coding === true,
      // (what the AIs may do in the room's folder, and the files they added there with "write", see access.mjs)
      access: ["write", "both"].includes(data.access) ? data.access : "read",
      accessFor: cleanAccessFor(data.accessFor), // (agent id → its own, when the owner picked one for each AI)
      made: Array.isArray(data.made) ? data.made.filter((x) => typeof x === "string") : [],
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

export const saveRoom = (home, room) => writeJson(path.join(home, "rooms", room.id, "chat.json"), { messages: room.messages, sessions: room.sessions, shared: room.shared, choices: room.choices ?? {}, usage: room.usage ?? {}, muted: room.muted ?? [], quiet: room.quiet ?? [], instructions: room.instructions ?? "", memory: room.memory ?? [], coding: Boolean(room.coding), access: room.access ?? "read", accessFor: room.accessFor ?? {}, made: room.made ?? [], pins: room.pins ?? [], team: Boolean(room.team), sameTime: Boolean(room.sameTime), worktrees: room.worktrees ?? {} });
export const saveRoomList = (home, rooms) => writeJson(path.join(home, "rooms.json"), rooms.map((r) => Object.fromEntries(META.map((k) => [k, r[k] ?? null]))));
export const removeRoom = (home, id) => fs.rmSync(path.join(home, "rooms", id), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
