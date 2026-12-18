// Memory: short notes every AI gets, so what was decided once doesn't need saying again in each new conversation (or
// after a compact). Notes for every room are kept in ~/.crosstalk/memory.json; a room's own notes are kept with its chat.
// The owner adds and removes them in the Project settings panel, and an AI saves one when the owner asks it to remember
// something, with a block in its answer:
//
//   ```memory
//   The owner wants answers in Spanish.
//   ```
//
// (one note per line). The AIs get the notes as background, like the owner's instructions, and again when they change.

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const MAX_NOTE = 500; // characters in one note
export const MAX_NOTES = 100; // notes in one place (every room, or one room)
const PER_ANSWER = 5; // notes one AI answer can save

const BLOCK = /```memory[ \t]*\r?\n([\s\S]*?)\r?\n?```/g;

const tidy = (text) => String(text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NOTE);

export function cleanNotes(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((n) => n && typeof n.text === "string" && typeof n.id === "string")
    .map((n) => ({ id: n.id, text: tidy(n.text), at: Number(n.at) || Date.now(), by: typeof n.by === "string" ? n.by : "owner" }))
    .filter((n) => n.text)
    .slice(-MAX_NOTES);
}

export const note = (text, by) => ({ id: randomBytes(6).toString("hex"), text: tidy(text), at: Date.now(), by });

// Adds notes to a list (skipping ones it already has), keeping the newest MAX_NOTES. Returns the ones added.
export function addNotes(list, texts, by) {
  const have = new Set(list.map((n) => n.text.toLowerCase()));
  const added = [];
  for (const t of texts) {
    const n = note(t, by);
    if (!n.text || have.has(n.text.toLowerCase())) continue;
    have.add(n.text.toLowerCase());
    list.push(n);
    added.push(n);
  }
  if (list.length > MAX_NOTES) list.splice(0, list.length - MAX_NOTES);
  return added;
}

const file = (home) => path.join(home, "memory.json");
export function loadMemory(home) {
  try {
    return cleanNotes(JSON.parse(fs.readFileSync(file(home), "utf8")).notes);
  } catch {
    return [];
  }
}
export function saveMemory(home, notes) {
  fs.mkdirSync(home, { recursive: true });
  const tmp = `${file(home)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ notes }, null, 1));
  fs.renameSync(tmp, file(home));
}

// An AI's answer without its memory blocks, and the notes that were in them.
export function extractMemory(text) {
  const notes = [];
  const rest = String(text ?? "").replace(BLOCK, (whole, body) => {
    for (const line of body.split(/\r?\n/)) {
      const t = tidy(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, ""));
      if (t && notes.length < PER_ANSWER) notes.push(t);
    }
    return "";
  });
  return { text: rest.replace(/\n{3,}/g, "\n\n").trim(), notes };
}

// What an AI is told: the notes for every room, then this room's.
export function memoryText(all, room) {
  const lines = [...all.map((n) => `- ${n.text}`), ...(room.length ? [...(all.length ? ["For this room:"] : []), ...room.map((n) => `- ${n.text}`)] : [])];
  return lines.join("\n");
}
