// Unified memory: one local shared brain for every AI in CrossTalk (Claude, Codex, Gemini and Grok).
//
// Notes for every room live in ~/.crosstalk/memory.json, organized into clear sections:
//   - "you"          About you (background, tools, working style)
//   - "preferences"  Your preferences (formatting, languages, conventions)
//   - "ais"          About the AIs (each AI's role, strengths, habits)
//   - "general"      Other facts shared across every room
//
// Each room also keeps its own notes in its chat.json, plus pending memory proposals, recent automatic-save undo
// records, and a small work log of what each AI recently did there.
//
// An AI proposes memory changes in its answer with a ```memory block:
//   ```memory
//   - [you] The owner works on Windows.
//   - [ais] Claude handles security reviews.
//   - [room] The server listens on 127.0.0.1 only.
//   ~ [room] Uses SQLite => Switched to Postgres
//   ! [preferences] Dark mode only
//   ```
// Bare lines without a [tag] go to this room's memory, matching earlier versions of CrossTalk.

import path from "node:path";
import { randomBytes } from "node:crypto";
import { readJson, writeJson } from "./store.mjs";

export const MAX_NOTE = 500; // characters in one note
export const MAX_NOTES = 100; // notes in one room
export const MAX_GLOBAL_NOTES = 200; // notes shared across every room
export const MAX_PENDING = 50; // waiting AI proposals kept in one room
export const MAX_UNDO = 20; // recent automatic changes kept for Undo in one room
export const MAX_MEMORY_CHARS = 16_000; // soft prompt budget so a large memory doesn't bloat every turn
const PER_ANSWER = 5; // memory changes one AI answer can propose

export const CATEGORIES = ["you", "preferences", "ais", "general"];
export const CATEGORY_LABELS = {
  you: "About you",
  preferences: "Your preferences",
  ais: "About the AIs",
  general: "General",
};

const BLOCK = /(`{3,})memory[ \t]*\r?\n([\s\S]*?)\r?\n?\1`*/g;
const ID_RE = /^#?([0-9a-f]{12})$/i;

// Plain single-line text: strips control characters and invisible direction marks that could disguise a note.
const tidy = (text, max = MAX_NOTE) =>
  String(text ?? "")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

export const cleanCategory = (cat) => (CATEGORIES.includes(cat) ? cat : "general");
export const categoryOf = (n) => cleanCategory(n?.category);

export function cleanNotes(list, limit = MAX_NOTES) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((n) => n && typeof n.text === "string" && typeof n.id === "string")
    .map((n) => {
      const cat = cleanCategory(n.category);
      const out = {
        id: n.id,
        text: tidy(n.text),
        at: Number(n.at) || Date.now(),
        by: typeof n.by === "string" ? n.by : "owner",
      };
      if (cat !== "general") out.category = cat;
      if (Number.isFinite(Number(n.updatedAt))) out.updatedAt = Number(n.updatedAt);
      if (typeof n.updatedBy === "string") out.updatedBy = n.updatedBy;
      return out;
    })
    .filter((n) => n.text)
    .slice(-limit);
}

export function note(text, by, category = "general") {
  const cat = cleanCategory(category);
  return {
    id: randomBytes(6).toString("hex"),
    text: tidy(text),
    at: Date.now(),
    by: typeof by === "string" ? by : "owner",
    ...(cat !== "general" ? { category: cat } : {}),
  };
}

// Adds notes to a list (skipping ones it already has) until it's full: a note that's there is never pushed out by a new
// one. Returns the ones added.
export function addNotes(list, texts, by, { limit = MAX_NOTES, category = "general" } = {}) {
  const have = new Set(list.map((n) => n.text.toLowerCase()));
  const added = [];
  for (const t of texts) {
    const n = note(t, by, category);
    if (!n.text || have.has(n.text.toLowerCase())) continue;
    if (list.length >= limit) break;
    have.add(n.text.toLowerCase());
    list.push(n);
    added.push(n);
  }
  return added;
}

const file = (home) => path.join(home, "memory.json");
export const loadMemory = (home, damaged) => cleanNotes(readJson(file(home), { damaged })?.notes, MAX_GLOBAL_NOTES);
export const saveMemory = (home, notes) => writeJson(file(home), { notes });

// ---------- parsing ```memory blocks ----------

function parseTag(raw) {
  const s = String(raw ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (["you", "about you", "owner", "user", "profile"].includes(s)) return { scope: "all", category: "you" };
  if (["pref", "prefs", "preference", "preferences", "your preferences", "style"].includes(s)) return { scope: "all", category: "preferences" };
  if (["ai", "ais", "about the ais", "team", "agents", "models"].includes(s)) return { scope: "all", category: "ais" };
  if (["all", "global", "every room", "for every room", "general", "shared"].includes(s)) return { scope: "all", category: "general" };
  if (["room", "this room", "for this room", "project", "here"].includes(s)) return { scope: "room", category: "general" };
  return null;
}

function parseHeading(line) {
  const m = /^(?:#{1,4}\s+(.+?)\s*#*|\s*([A-Za-z][A-Za-z ]{1,24})\s*:)\s*$/.exec(line.trim());
  if (!m) return null;
  const label = (m[1] ?? m[2]).replace(/\s*\([^)]*\)\s*$/, "");
  return parseTag(label);
}

// (some AIs put quotes around a whole note: they aren't part of it, and would hide its [tag])
function unquote(text) {
  const m = /^(?:"([^"]+)"|“([^“”]+)”|`([^`]+)`)$/.exec(text);
  return m ? (m[1] ?? m[2] ?? m[3]).trim() : text;
}

function parseMemoryLine(rawLine, current) {
  const trimmed = rawLine.trim();
  if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) return null;
  // Strip list markers (-, *, •, +, 1., 2))
  let body = trimmed.replace(/^(?:[-*•+]|\d{1,3}[.)])\s+/, "").trim();
  body = unquote(body);
  if (!body) return null;

  let op = "add";
  if (/^~\s*/.test(body)) {
    op = "update";
    body = body.slice(1).trim();
  } else if (/^(?:update|replace|change)\s*:\s*/i.test(body)) {
    op = "update";
    body = body.replace(/^(?:update|replace|change)\s*:\s*/i, "").trim();
  } else if (/^!\s*/.test(body)) {
    op = "remove";
    body = body.slice(1).trim();
  } else if (/^(?:forget|remove|delete)\s*:\s*/i.test(body)) {
    op = "remove";
    body = body.replace(/^(?:forget|remove|delete)\s*:\s*/i, "").trim();
  }

  let scope = current.explicit ? current.scope : op === "add" ? "room" : null;
  let category = current.explicit ? current.category : "general";
  let tagged = current.explicit;
  const tag = /^\[([^\]]{1,24})\]\s*/.exec(body);
  if (tag) {
    const mapped = parseTag(tag[1]);
    if (mapped) {
      scope = mapped.scope;
      category = mapped.category;
      tagged = true;
      body = body.slice(tag[0].length).trim();
    }
  }
  if (op !== "update") body = unquote(body);
  if (!body) return null;

  if (op === "update") {
    const arrow = /\s*(?:=>|->|→)\s*/.exec(body);
    if (!arrow) return null;
    const match = tidy(unquote(body.slice(0, arrow.index).trim()));
    let next = unquote(body.slice(arrow.index + arrow[0].length).trim());
    // (a [tag] in front of the new words says where the note belongs: it isn't part of it)
    const newTag = /^\[([^\]]{1,24})\]\s*/.exec(next);
    const mapped = newTag && parseTag(newTag[1]);
    if (mapped) {
      next = unquote(next.slice(newTag[0].length).trim());
      if (mapped.scope === "all") {
        category = mapped.category;
        if (scope !== "room") tagged = true;
      }
    }
    const text = tidy(next);
    if (!match || !text || match.toLowerCase() === text.toLowerCase()) return null;
    return { op: "update", scope, category: tagged ? (scope === "room" ? "general" : category) : null, match, text };
  }
  if (op === "remove") {
    const match = tidy(body);
    if (!match) return null;
    return { op: "remove", scope, match };
  }
  const text = tidy(body);
  if (!text) return null;
  return { op: "add", scope: scope ?? "room", category: (scope ?? "room") === "all" ? category : "general", text };
}

// Structured extraction of all memory operations (add, update, remove) from ```memory blocks.
export function extractMemoryChanges(text) {
  const changes = [];
  const rest = String(text ?? "").replace(BLOCK, (whole, _ticks, body) => {
    let current = { scope: "room", category: "general", explicit: false };
    for (const line of body.split(/\r?\n/)) {
      const heading = parseHeading(line);
      if (heading) {
        current = { ...heading, explicit: true };
        continue;
      }
      if (changes.length >= PER_ANSWER) continue;
      const parsed = parseMemoryLine(line, current);
      if (parsed) changes.push(parsed);
    }
    return "";
  });
  return { text: rest.replace(/\n{3,}/g, "\n\n").trim(), changes };
}

// Backward-compatible extractor: returns the message without its memory blocks, and the plain text of added notes.
export function extractMemory(text) {
  const { text: rest, changes } = extractMemoryChanges(text);
  return { text: rest, notes: changes.filter((c) => c.op === "add").map((c) => c.text) };
}

// ---------- matching, resolving, applying and undoing memory changes ----------

// Finds one unambiguous note by exact id, exact text, or unique substring (at least 8 chars). Never guesses when
// multiple notes match, so an AI can never wipe or overwrite the wrong note.
export function findNote(all, room, match, scope = null) {
  const raw = tidy(match);
  if (!raw) return null;
  const targets = scope === "all" ? [["all", all]] : scope === "room" ? [["room", room]] : [["room", room], ["all", all]];
  const idMatch = ID_RE.exec(raw);
  if (idMatch) {
    const id = idMatch[1].toLowerCase();
    for (const [s, list] of targets) {
      const index = list.findIndex((n) => n.id.toLowerCase() === id);
      if (index >= 0) return { scope: s, list, index, note: list[index] };
    }
    return null;
  }
  const needle = raw.toLowerCase();
  for (const [s, list] of targets) {
    const index = list.findIndex((n) => n.text.toLowerCase() === needle);
    if (index >= 0) return { scope: s, list, index, note: list[index] };
  }
  if (needle.length >= 8) {
    const hits = [];
    for (const [s, list] of targets) {
      list.forEach((n, index) => {
        if (n.text.toLowerCase().includes(needle)) hits.push({ scope: s, list, index, note: n });
      });
    }
    if (hits.length === 1) return hits[0];
  }
  return null;
}

// Checks proposed changes against the current memory lists, dropping no-ops (duplicates or missing targets) and filling
// in exact target ids/texts so the owner sees precisely what would change before approving.
export function prepareMemoryChanges(all, room, changes) {
  const ready = [];
  const seenAdd = {
    all: new Set(all.map((n) => n.text.toLowerCase())),
    room: new Set(room.map((n) => n.text.toLowerCase())),
  };
  const touchedIds = new Set();
  for (const c of changes) {
    if (c.op === "add") {
      const scope = c.scope === "all" ? "all" : "room";
      const text = tidy(c.text);
      if (!text || seenAdd[scope].has(text.toLowerCase())) continue;
      seenAdd[scope].add(text.toLowerCase());
      ready.push({ op: "add", scope, category: scope === "all" ? cleanCategory(c.category) : "general", text });
    } else if (c.op === "update") {
      const hit = findNote(all, room, c.targetId ?? c.match, c.scope ?? null);
      const text = tidy(c.text);
      if (!hit || !text || touchedIds.has(hit.note.id)) continue;
      const nextCat = hit.scope === "all" ? cleanCategory(c.category ?? hit.note.category) : "general";
      if (hit.note.text.toLowerCase() === text.toLowerCase() && categoryOf(hit.note) === nextCat) continue;
      if (hit.note.text.toLowerCase() !== text.toLowerCase() && seenAdd[hit.scope].has(text.toLowerCase())) continue;
      touchedIds.add(hit.note.id);
      seenAdd[hit.scope].add(text.toLowerCase());
      ready.push({ op: "update", scope: hit.scope, category: nextCat, targetId: hit.note.id, previousText: hit.note.text, text });
    } else if (c.op === "remove") {
      const hit = findNote(all, room, c.targetId ?? c.match, c.scope ?? null);
      if (!hit || touchedIds.has(hit.note.id)) continue;
      touchedIds.add(hit.note.id);
      ready.push({ op: "remove", scope: hit.scope, targetId: hit.note.id, previousText: hit.note.text });
    }
  }
  return ready;
}

// Applies memory changes to `all` and `room` in place, returning what happened and an undo record.
export function applyMemoryChanges(all, room, changes, by) {
  const added = [];
  const updated = [];
  const removed = [];
  const full = { all: false, room: false };
  const steps = [];
  const now = Date.now();
  const actor = typeof by === "string" ? by : "owner";

  for (const c of changes) {
    if (c.op === "add") {
      const scope = c.scope === "all" ? "all" : "room";
      const list = scope === "all" ? all : room;
      const limit = scope === "all" ? MAX_GLOBAL_NOTES : MAX_NOTES;
      const text = tidy(c.text);
      if (!text) continue;
      if (list.some((n) => n.text.toLowerCase() === text.toLowerCase())) continue;
      if (list.length >= limit) {
        full[scope] = true;
        continue;
      }
      const created = note(text, actor, scope === "all" ? c.category : "general");
      list.push(created);
      added.push({ scope, note: created });
      steps.push({ op: "add", scope, note: structuredClone(created) });
    } else if (c.op === "update") {
      const hit = findNote(all, room, c.targetId ?? c.match, c.scope ?? null);
      const text = tidy(c.text);
      if (!hit || !text) continue;
      const nextCat = hit.scope === "all" ? cleanCategory(c.category ?? hit.note.category) : "general";
      if (hit.note.text.toLowerCase() === text.toLowerCase() && categoryOf(hit.note) === nextCat) continue;
      if (hit.note.text.toLowerCase() !== text.toLowerCase() && hit.list.some((n) => n.id !== hit.note.id && n.text.toLowerCase() === text.toLowerCase())) continue;
      const before = structuredClone(hit.note);
      hit.note.text = text;
      if (hit.scope === "all" && nextCat !== "general") hit.note.category = nextCat;
      else delete hit.note.category;
      hit.note.updatedAt = now;
      hit.note.updatedBy = actor;
      const after = structuredClone(hit.note);
      updated.push({ scope: hit.scope, before, after });
      steps.push({ op: "update", scope: hit.scope, before, after });
    } else if (c.op === "remove") {
      const hit = findNote(all, room, c.targetId ?? c.match, c.scope ?? null);
      if (!hit) continue;
      const [gone] = hit.list.splice(hit.index, 1);
      removed.push({ scope: hit.scope, note: gone });
      steps.push({ op: "remove", scope: hit.scope, note: structuredClone(gone) });
    }
  }

  const undo = steps.length ? { id: randomBytes(6).toString("hex"), at: now, by: actor, steps } : null;
  return { added, updated, removed, full, undo };
}

// Reverts an earlier undo record without overwriting any newer manual edits.
export function undoMemoryChange(all, room, entry) {
  if (!entry || !Array.isArray(entry.steps)) return { reverted: 0, touchedAll: false, touchedRoom: false };
  let reverted = 0;
  let touchedAll = false;
  let touchedRoom = false;
  for (const step of [...entry.steps].reverse()) {
    const list = step.scope === "all" ? all : room;
    const limit = step.scope === "all" ? MAX_GLOBAL_NOTES : MAX_NOTES;
    const mark = () => {
      reverted++;
      if (step.scope === "all") touchedAll = true;
      else touchedRoom = true;
    };
    if (step.op === "add" && step.note?.id) {
      const i = list.findIndex((n) => n.id === step.note.id && n.text === step.note.text);
      if (i >= 0) (list.splice(i, 1), mark());
    } else if (step.op === "update" && step.before?.id && step.after) {
      const i = list.findIndex((n) => n.id === step.before.id && n.text === step.after.text);
      if (i >= 0) ((list[i] = structuredClone(step.before)), mark());
    } else if (step.op === "remove" && step.note?.text) {
      if (list.length < limit && !list.some((n) => n.id === step.note.id || n.text.toLowerCase() === step.note.text.toLowerCase())) {
        list.push(structuredClone(step.note));
        mark();
      }
    }
  }
  return { reverted, touchedAll, touchedRoom };
}

// ---------- pending proposals, undo history, and room work log ----------

export function cleanPending(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => p && typeof p.id === "string" && typeof p.from === "string" && Array.isArray(p.ops) && p.ops.length)
    .map((p) => ({
      id: p.id,
      messageId: typeof p.messageId === "string" ? p.messageId : null,
      from: p.from,
      at: Number(p.at) || Date.now(),
      ops: p.ops
        .filter((o) => o && ["add", "update", "remove"].includes(o.op))
        .slice(0, PER_ANSWER)
        .map((o) => ({
          op: o.op,
          scope: o.scope === "all" ? "all" : "room",
          category: o.scope === "all" ? cleanCategory(o.category) : "general",
          ...(o.targetId ? { targetId: String(o.targetId) } : {}),
          ...(o.previousText ? { previousText: tidy(o.previousText) } : {}),
          ...(o.text ? { text: tidy(o.text) } : {}),
        })),
    }))
    .filter((p) => p.ops.length)
    .slice(-MAX_PENDING);
}

// (a chat can come from a backup: what Undo puts back is checked like any other note)
export function cleanUndo(list) {
  if (!Array.isArray(list)) return [];
  const clean = (n) => cleanNotes([n])[0];
  return list
    .filter((u) => u && typeof u.id === "string" && Array.isArray(u.steps))
    .map((u) => ({
      id: u.id,
      at: Number(u.at) || Date.now(),
      by: typeof u.by === "string" ? u.by : "owner",
      steps: u.steps.slice(0, PER_ANSWER).flatMap((s) => {
        const scope = s?.scope === "all" ? "all" : "room";
        if (s?.op === "update") {
          const [before, after] = [clean(s.before), clean(s.after)];
          return before && after ? [{ op: "update", scope, before, after }] : [];
        }
        const note = ["add", "remove"].includes(s?.op) && clean(s.note);
        return note ? [{ op: s.op, scope, note }] : [];
      }),
    }))
    .filter((u) => u.steps.length)
    .slice(-MAX_UNDO);
}

export function workSummary(text) {
  const plain = String(text ?? "")
    .replace(/(`{3,})[\s\S]*?\1`*/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_>`~]+/g, " ");
  const clean = tidy(plain, 180);
  return clean.length === 180 ? `${clean.slice(0, 179)}…` : clean;
}

export function cleanWorkLog(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [id, entry] of Object.entries(obj)) {
    if (!/^[a-z][\w-]*$/.test(id) || ["constructor", "prototype", "__proto__"].includes(id) || !entry || typeof entry !== "object") continue;
    const summary = tidy(entry.summary ?? "", 200);
    const files = Array.isArray(entry.files) ? entry.files.filter((f) => typeof f === "string" && f).map((f) => tidy(f, 120)).slice(0, 8) : [];
    const branch = typeof entry.branch === "string" && /^[\w./-]{1,120}$/.test(entry.branch) ? entry.branch : null;
    if (!summary && !files.length && !branch) continue;
    out[id] = {
      at: Number(entry.at) || Date.now(),
      messageId: typeof entry.messageId === "string" ? entry.messageId : null,
      ...(Array.isArray(entry.muted) && entry.muted.length ? { muted: entry.muted.filter((x) => typeof x === "string") } : {}),
      ...(entry.private === true ? { private: true } : {}),
      summary,
      files,
      ...(branch ? { branch } : {}),
    };
  }
  return out;
}

// ---------- formatting memory for prompts ----------

function keywords(text) {
  return new Set(
    String(text ?? "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3),
  );
}

// What an AI is told: global notes (grouped by section when categorized, plain lines when only general notes exist so
// simple memories stay compact), then this room's notes. If a very large memory passes `maxChars`, core sections
// ("you", "preferences", "ais") and this room's notes come first, and general notes are picked by relevance and recency.
export function memoryText(all, room, { query = "", maxChars = MAX_MEMORY_CHARS } = {}) {
  const global = Array.isArray(all) ? all : [];
  const local = Array.isArray(room) ? room : [];
  if (!global.length && !local.length) return "";

  const hasSections = global.some((n) => categoryOf(n) !== "general");
  const byCat = Object.fromEntries(CATEGORIES.map((c) => [c, []]));
  for (const n of global) byCat[categoryOf(n)].push(n);

  const build = (generalList) => {
    const lines = [];
    if (!hasSections) {
      for (const n of generalList) lines.push(`- ${n.text}`);
    } else {
      for (const c of CATEGORIES) {
        const items = c === "general" ? generalList : byCat[c];
        if (!items.length) continue;
        lines.push(`${CATEGORY_LABELS[c]}:`);
        for (const n of items) lines.push(`- ${n.text}`);
      }
    }
    if (local.length) {
      if (lines.length) lines.push("For this room:");
      for (const n of local) lines.push(`- ${n.text}`);
    }
    return lines.join("\n");
  };

  const full = build(byCat.general);
  if (full.length <= maxChars || byCat.general.length <= 1) return full;

  // Over budget: keep core sections and room notes intact, then rank general notes by keyword match and recency.
  const words = keywords(query);
  const scored = byCat.general.map((n, index) => {
    let score = 0;
    if (words.size) {
      const lower = n.text.toLowerCase();
      for (const w of words) if (lower.includes(w)) score += 1;
    }
    return { n, score, index };
  });
  scored.sort((a, b) => b.score - a.score || b.n.at - a.n.at || b.index - a.index);

  const kept = [];
  for (const { n } of scored) {
    const trial = build([...kept, n]);
    if (trial.length > maxChars - 80 && kept.length) continue;
    kept.push(n);
  }
  const keptSet = new Set(kept);
  const ordered = byCat.general.filter((n) => keptSet.has(n));
  const omitted = byCat.general.length - ordered.length;
  const text = build(ordered);
  return omitted > 0 ? `${text}\n(${omitted} older general note${omitted === 1 ? "" : "s"} not shown here)` : text;
}

// ---------- importing & exporting memories (plain text / Markdown) ----------

export function importMemoryText(raw, { defaultScope = "all", defaultCategory = "general" } = {}) {
  const scope0 = defaultScope === "room" ? "room" : "all";
  const cat0 = scope0 === "all" ? cleanCategory(defaultCategory) : "general";
  let current = { scope: scope0, category: cat0 };
  const items = [];
  const seen = new Set();
  let inCode = false;

  for (const line of String(raw ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const t = line.trim();
    if (/^`{3,}/.test(t)) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !t || /^[-*_]{3,}$/.test(t) || t.startsWith(">")) continue;
    // Skip CrossTalk's own export header/metadata lines
    if (/^#\s*CrossTalk\b/i.test(t) || /^Exported \d{4}-\d{2}-\d{2} from CrossTalk\b/i.test(t) || t === "(No memory notes yet.)") continue;
    const heading = parseHeading(t);
    if (heading) {
      current = defaultScope === "room" ? { scope: "room", category: "general" } : heading;
      continue;
    }
    if (/^#{1,6}\s+/.test(t)) continue; // unrecognized markdown heading
    let body = t.replace(/^(?:[-*•+]|\d{1,3}[.)])\s+/, "").trim();
    let scope = current.scope;
    let category = current.category;
    const tag = /^\[([^\]]{1,24})\]\s*/.exec(body);
    if (tag) {
      const mapped = parseTag(tag[1]);
      if (mapped) {
        scope = mapped.scope;
        category = mapped.category;
        body = body.slice(tag[0].length).trim();
      }
    }
    const text = tidy(body);
    if (!text) continue;
    const key = `${scope}|${text.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ scope, category: scope === "all" ? cleanCategory(category) : "general", text });
    if (items.length >= MAX_GLOBAL_NOTES + MAX_NOTES) break;
  }
  return items;
}

export function exportMemoryMarkdown({ all = [], room = [], roomName = null, version = null } = {}) {
  const lines = [
    "# CrossTalk Unified Memory",
    "",
    `Exported ${new Date().toISOString().slice(0, 10)} from CrossTalk${version ? ` ${version}` : ""}.`,
    "",
    "> Shared notes that CrossTalk gives to Claude, Codex, Gemini and Grok. You can edit this file, paste it into another AI app, or import it back into CrossTalk.",
  ];
  const byCat = Object.fromEntries(CATEGORIES.map((c) => [c, []]));
  for (const n of all) byCat[categoryOf(n)].push(n);
  for (const c of CATEGORIES) {
    if (!byCat[c].length) continue;
    lines.push("", `## ${CATEGORY_LABELS[c]}`, "");
    for (const n of byCat[c]) lines.push(`- ${n.text}`);
  }
  if (room.length) {
    lines.push("", `## This room${roomName ? ` (${roomName})` : ""}`, "");
    for (const n of room) lines.push(`- ${n.text}`);
  }
  if (!all.length && !room.length) lines.push("", "(No memory notes yet.)");
  lines.push("");
  return lines.join("\n");
}
