// Plan limits: how much of each AI's plan has been used (the 5-hour limit and the weekly one), as each AI's own tool
// reports it. Reading them doesn't use any of the plan: no AI answers anything.
//
//   Claude   `claude -p` with "/usage" as the message: Claude Code answers it itself ("Current session: 56% used ...")
//   Codex    `codex app-server`, which its own apps use too: asked for the account's limits as they are now. (An older
//            Codex can't: then the "rate_limits" it wrote into its record of the last conversation)
//   Gemini   `agy usage --json`: how much of each limit is left
//   Grok     nothing CrossTalk can read: `grok usage` says to run /usage inside Grok's own app
//
// Each one: { windows: [{ name, used, resets }], at } or { error } / { unavailable }. `used` is a percent; `resets`
// is a time (ms) when the tool gives one, or its own words for it.

import os from "node:os";
import { codexTokenCount, killTree, letGo, runTool, startTool } from "./agents.mjs";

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

// Codex: primary is the 5-hour window and secondary the weekly one (window_minutes says which). Its app-server gives the
// same with other names.
export function parseCodexLimits(answer) {
  const plain = (w) => w && { used_percent: w.used_percent ?? w.usedPercent, window_minutes: w.window_minutes ?? w.windowDurationMins, resets_at: w.resets_at ?? w.resetsAt };
  const from = answer?.rate_limits ?? answer?.rateLimitsByLimitId?.codex ?? answer?.rateLimits;
  if (!from) return [];
  const r = { primary: plain(from.primary), secondary: plain(from.secondary) };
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

// Asks Codex's app-server one question: how much of the plan is used. No conversation starts, so no model runs. (Only the
// limits are taken from the answer.)
export function askCodexLimits(exe, { cwd, args = ["app-server"], timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = startTool(exe, args, { cwd, stdio: ["pipe", "pipe", "ignore"] });
    letGo(child);
    let rest = "";
    const done = (settle, value) => {
      clearTimeout(timer);
      killTree(child);
      settle(value);
    };
    const timer = setTimeout(() => done(reject, new Error("Codex took too long to answer.")), timeoutMs);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.on("error", () => {});
    child.on("error", (err) => done(reject, err));
    child.on("close", () => done(reject, new Error("Codex closed without an answer.")));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      const lines = (rest + d).split("\n");
      rest = lines.pop();
      if (rest.length > 1_000_000) return done(reject, new Error("Codex's answer didn't make sense."));
      for (const line of lines) {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m?.error && (m.id === 1 || m.id === 2)) return done(reject, new Error(String(m.error.message ?? "Codex couldn't say.")));
        if (m?.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        } else if (m?.id === 2) return done(resolve, parseCodexLimits(m.result));
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "crosstalk", title: "CrossTalk", version: "1" } } });
  });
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
      const now = await askCodexLimits(agent.exe, { cwd }).catch(() => []);
      const windows = now.length ? now : parseCodexLimits(codexTokenCount(thread));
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
