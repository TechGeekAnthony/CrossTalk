// CrossTalk's own settings (~/.crosstalk/settings.json), the ones the chat itself needs. The window's look (theme,
// text size, sidebar) and the microphone are kept by the window instead, and the desktop app's start-up settings by
// the desktop app.

import path from "node:path";
import { readJson, writeJson } from "./store.mjs";

export const DEFAULTS = {
  alerts: { on: true, at: 80 }, // tell the owner when an AI's plan passes this percent of a limit
  quiet: [], // AIs that answer only when @mentioned, in new rooms (each room keeps its own list)
  instructions: { all: "" }, // the owner's instructions for every AI, and for each one ("claude": "...")
  keepDays: 0, // delete messages older than this many days (0: keep everything)
  timeLimit: 20, // stop an AI that isn't done after this many minutes (0: never)
  notify: true, // a Windows notification when an AI answers while the owner isn't looking
  // how AI memory changes are handled: "unset" (ask on the first one), "ask" (ask every time), "auto" (save with Undo)
  memoryMode: "unset",
  shareActivity: true, // share what AIs are working on across non-private rooms
  updateTools: false, // update the AIs' own tools by itself (off: the owner clicks Update)
  // quick prompts: type / in the message box to put one in
  prompts: [
    { name: "review", text: "Review this carefully. Say what's right, what's wrong or missing, and what you'd change." },
    { name: "plan", text: "Make a step-by-step plan for this before anyone starts. List the open questions first." },
    { name: "explain", text: "Explain this simply, in plain words, with a short example." },
    { name: "summary", text: "Summarize where we are: what's decided, what's done, and what's still open." },
  ],
};
export const TIME_LIMITS = [10, 20, 30, 40, 50, 60, 0];
export const MEMORY_MODES = ["unset", "ask", "auto"];
export const MAX_PROMPTS = 50;
// (a name is one word, as it's typed after the /)
const cleanPrompts = (list) =>
  list
    .filter((p) => p && typeof p === "object")
    .map((p) => ({ name: String(p.name ?? "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{M}\p{N}_-]/gu, "").slice(0, 24), text: String(p.text ?? "").replace(/\r\n/g, "\n").trim().slice(0, 2000) }))
    .filter((p) => p.name && p.text)
    .slice(0, MAX_PROMPTS);

export function loadSettings(home, damaged) {
  const saved = readJson(path.join(home, "settings.json"), { damaged }) ?? {};
  return {
    alerts: { ...DEFAULTS.alerts, ...(saved.alerts ?? {}) },
    quiet: Array.isArray(saved.quiet) ? saved.quiet.filter((x) => typeof x === "string") : [],
    instructions: { ...DEFAULTS.instructions, ...(saved.instructions && typeof saved.instructions === "object" ? saved.instructions : {}) },
    keepDays: Number.isInteger(saved.keepDays) && saved.keepDays >= 0 ? saved.keepDays : 0,
    timeLimit: TIME_LIMITS.includes(saved.timeLimit) ? saved.timeLimit : DEFAULTS.timeLimit,
    notify: saved.notify !== false,
    memoryMode: MEMORY_MODES.includes(saved.memoryMode) ? saved.memoryMode : DEFAULTS.memoryMode,
    shareActivity: saved.shareActivity !== false,
    updateTools: saved.updateTools === true,
    prompts: Array.isArray(saved.prompts) ? cleanPrompts(saved.prompts) : structuredClone(DEFAULTS.prompts),
  };
}

// (the desktop app keeps "Check for updates automatically" in the same file: what's there besides these is kept)
export function saveSettings(home, settings) {
  const file = path.join(home, "settings.json");
  writeJson(file, { ...readJson(file), ...settings });
}

// A change from the window, checked: only known settings, sensible values.
export function applySettings(settings, change, agentIds) {
  const out = structuredClone(settings);
  if (change.alerts) {
    if (typeof change.alerts.on === "boolean") out.alerts.on = change.alerts.on;
    const at = Number(change.alerts.at);
    if (Number.isInteger(at) && at >= 10 && at <= 100) out.alerts.at = at;
  }
  if (Array.isArray(change.quiet)) out.quiet = [...new Set(change.quiet.map(String).filter((id) => agentIds.includes(id)))];
  if (change.instructions && typeof change.instructions === "object") {
    for (const [who, text] of Object.entries(change.instructions)) {
      if (who !== "all" && !agentIds.includes(who)) continue;
      out.instructions[who] = String(text ?? "").replace(/\r\n/g, "\n").slice(0, 4000);
    }
  }
  if (TIME_LIMITS.includes(change.timeLimit)) out.timeLimit = change.timeLimit;
  if (typeof change.notify === "boolean") out.notify = change.notify;
  if (MEMORY_MODES.includes(change.memoryMode)) out.memoryMode = change.memoryMode;
  if (typeof change.shareActivity === "boolean") out.shareActivity = change.shareActivity;
  if (typeof change.updateTools === "boolean") out.updateTools = change.updateTools;
  if (Array.isArray(change.prompts)) out.prompts = cleanPrompts(change.prompts);
  if (change.keepDays !== undefined) {
    const d = Number(change.keepDays);
    if (Number.isInteger(d) && d >= 0 && d <= 3650) out.keepDays = d;
  }
  return out;
}
