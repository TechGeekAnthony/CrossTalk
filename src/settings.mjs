// CrossTalk's own settings (~/.crosstalk/settings.json), the ones the chat itself needs. The window's look (theme,
// text size, sidebar) and the microphone are kept by the window instead, and the desktop app's start-up settings by
// the desktop app.

import fs from "node:fs";
import path from "node:path";

export const DEFAULTS = {
  alerts: { on: true, at: 80 }, // tell the owner when an AI's plan passes this percent of a limit
  quiet: [], // AIs that answer only when @mentioned, in new rooms (each room keeps its own list)
  instructions: { all: "" }, // the owner's instructions for every AI, and for each one ("claude": "...")
  keepDays: 0, // delete messages older than this many days (0: keep everything)
};

export function loadSettings(home) {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8"));
  } catch {}
  return {
    alerts: { ...DEFAULTS.alerts, ...(saved.alerts ?? {}) },
    quiet: Array.isArray(saved.quiet) ? saved.quiet.filter((x) => typeof x === "string") : [],
    instructions: { ...DEFAULTS.instructions, ...(saved.instructions && typeof saved.instructions === "object" ? saved.instructions : {}) },
    keepDays: Number.isInteger(saved.keepDays) && saved.keepDays >= 0 ? saved.keepDays : 0,
  };
}

// (the desktop app keeps "Check for updates automatically" in the same file: what's there besides these is kept)
export function saveSettings(home, settings) {
  const file = path.join(home, "settings.json");
  fs.mkdirSync(home, { recursive: true });
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...saved, ...settings }, null, 1));
  fs.renameSync(tmp, file);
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
  if (change.keepDays !== undefined) {
    const d = Number(change.keepDays);
    if (Number.isInteger(d) && d >= 0 && d <= 3650) out.keepDays = d;
  }
  return out;
}
