// Plan limits: how much of each AI's plan has been used (the 5-hour limit and the weekly one), as each AI's own tool
// reports it. Reading them doesn't use any of the plan: no AI answers anything.
//
//   Claude   `claude -p` with "/usage" as the message: Claude Code answers it itself ("Current session: 56% used ...")
//   Codex    the "rate_limits" Codex writes into its own record of a conversation after each answer
//   Gemini   `agy usage --json`: how much of each limit is left
//   Grok     nothing CrossTalk can read: `grok usage` says to run /usage inside Grok's own app
//
// Each one: { windows: [{ name, used, resets }], at } or { error } / { unavailable }. `used` is a percent; `resets`
// is a time (ms) when the tool gives one, or its own words for it.

import os from "node:os";
import { codexTokenCount, runTool } from "./agents.mjs";

const pct = (x) => Math.max(0, Math.min(100, Math.round(Number(x))));

// "Current session: 56% used · 58m of 5h · resets Dec 16, 5:20pm (America/Chicago)"
export function parseClaudeUsage(text) {
  const windows = [];
  const line = (label, name) => {
    const m = String(text).match(new RegExp(`${label}[^\\n:]*:\\s*(\\d+(?:\\.\\d+)?)%\\s*used([^\\n]*)`, "i"));
    if (!m) return;
    const resets = m[2].match(/resets\s+([^\n(]+?)\s*(?:\(|$)/i)?.[1]?.trim() ?? null;
    windows.push({ name, used: pct(m[1]), resets });
  };
  line("Current session", "5-hour");
  line("Current week", "Week");
  return windows;
}

// Codex: primary is the 5-hour window and secondary the weekly one (window_minutes says which).
export function parseCodexLimits(tokenCount) {
  const r = tokenCount?.rate_limits;
  if (!r) return [];
  const name = (w) => (w.window_minutes >= 7 * 24 * 60 ? "Week" : w.window_minutes ? `${Math.round(w.window_minutes / 60)}-hour` : "Limit");
  return [r.primary, r.secondary].filter((w) => w && Number.isFinite(Number(w.used_percent))).map((w) => ({ name: name(w), used: pct(w.used_percent), resets: w.resets_at ? w.resets_at * 1000 : null }));
}

// "Gemini Models<tab>Weekly Limit Remaining<tab>94%<tab>2026-12-22T19:26:09Z": only the Gemini models' limits.
export function parseAgyUsage(text) {
  const windows = [];
  for (const line of String(text).split(/\r?\n/)) {
    const [group, label, left, resets] = line.split("\t").map((x) => x?.trim());
    if (!/^gemini/i.test(group ?? "") || !/remaining/i.test(label ?? "")) continue;
    const n = parseFloat(left);
    if (!Number.isFinite(n)) continue;
    const time = Date.parse(resets ?? "");
    windows.push({ name: /week/i.test(label) ? "Week" : /five|5/i.test(label) ? "5-hour" : label.replace(/\s*remaining/i, ""), used: pct(100 - n), resets: Number.isFinite(time) ? time : null });
  }
  return windows.sort((a, b) => (a.name === "5-hour" ? -1 : b.name === "5-hour" ? 1 : 0));
}

export async function readLimits(agent, { cwd = os.homedir(), thread = null } = {}) {
  const at = Date.now();
  try {
    if (agent.id === "claude") {
      const { out } = await runTool(agent.exe, ["-p", "--output-format", "json"], { input: "/usage", cwd, timeoutMs: 60_000 });
      const line = out.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
      const windows = parseClaudeUsage(line ? JSON.parse(line).result : out);
      return windows.length ? { windows, at } : { error: "Claude Code didn't say how much of the plan is used.", at };
    }
    if (agent.id === "codex") {
      const windows = parseCodexLimits(codexTokenCount(thread));
      return windows.length ? { windows, at } : { error: "Codex hasn't reported its limits yet. They show after Codex answers something.", at };
    }
    if (agent.id === "gemini") {
      const { out } = await runTool(agent.exe, ["usage", "--json"], { cwd, timeoutMs: 60_000 });
      const start = out.indexOf("{");
      const text = start >= 0 ? (JSON.parse(out.slice(start)).response ?? out) : out;
      const windows = parseAgyUsage(text);
      return windows.length ? { windows, at } : { error: "Antigravity didn't say how much of the plan is used.", at };
    }
    if (agent.id === "grok") return { unavailable: "Grok's tool can't report plan usage to other apps yet: open Grok and type /usage to see it there.", at };
    return { unavailable: "Not available for this AI.", at };
  } catch (err) {
    return { error: `Couldn't check: ${err.message}`, at };
  }
}
