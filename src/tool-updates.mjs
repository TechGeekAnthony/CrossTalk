// New versions of the AIs' own tools. An AI's newest models only show up once its tool is updated (Opus 5.6 came with
// Claude Code 2.1.354), and a tool that CrossTalk runs in the background doesn't always update itself. So CrossTalk looks
// for a new version when it opens and once a day, and starts the tool's own updater when the owner clicks Update, or by
// itself if they turned that on. The new version always comes from the AI's own company; CrossTalk never downloads or
// changes a tool itself.
//
// Where the newest version number comes from (as of 2026-12-30). Only that number is asked for; nothing is sent along:
//   Claude   where Claude Code's own installer gets it
//   Codex    npm, where OpenAI publishes it
//   Gemini   where Antigravity's own installer gets it
//   Grok     `grok update --check`

import { lastLines, runTool } from "./agents.mjs";

const ARCH = process.arch === "arm64" ? "arm64" : "amd64";
const NEWEST = {
  claude: "https://downloads.claude.ai/claude-code-releases/latest",
  codex: "https://registry.npmjs.org/@openai/codex/latest",
  gemini: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${process.platform === "win32" ? "windows" : process.platform}_${ARCH}.json`,
};
const NUMBER = /\b(\d{1,6})\.(\d{1,6})\.(\d{1,6})\b/;

// "2.1.353 (Claude Code)", "codex-cli 0.177.4" → "2.1.353", "0.177.4"
export const versionIn = (text) => String(text ?? "").match(NUMBER)?.[0] ?? null;
export function isNewer(a, b) {
  if (!a || !b) return false;
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i] > y[i];
}

// What a company's page says: the number itself, or JSON with a "version" in it.
export function newestIn(text) {
  const plain = String(text ?? "").trim();
  if (!plain.startsWith("{")) return plain.length < 40 ? versionIn(plain) : null;
  try {
    return versionIn(JSON.parse(plain).version);
  } catch {
    return null;
  }
}

export async function installedVersion(agent) {
  const { code, out } = await runTool(agent.exe, ["--version"], { timeoutMs: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  return code === 0 ? versionIn(out) : null;
}

// { current, newest } or null when it can't be told (offline, or a company moved its page): then nothing is offered.
export async function check(agent) {
  try {
    if (agent.id === "claude" && process.env.DISABLE_UPDATES) return null; // (turned off on this PC, by the owner or their company)
    if (agent.id === "grok") {
      const { out } = await runTool(agent.exe, ["update", "--check", "--json"], { timeoutMs: 30_000, stdio: ["ignore", "pipe", "pipe"] });
      const line = out.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
      const said = JSON.parse(line);
      const [current, newest] = [versionIn(said.currentVersion), versionIn(said.latestVersion)];
      return current && newest ? { current, newest } : null;
    }
    const from = NEWEST[agent.id];
    if (!from) return null;
    const [current, res] = await Promise.all([installedVersion(agent), fetch(from, { signal: AbortSignal.timeout(20_000) })]);
    const newest = res.ok ? newestIn(await res.text()) : null;
    return current && newest ? { current, newest } : null;
  } catch {
    return null;
  }
}

// Runs the tool's own updater. Resolves to the version that's there afterwards.
export async function update(agent) {
  const { code, out, late } = await runTool(agent.exe, agent.updateArgs, { timeoutMs: 15 * 60_000, stdio: ["ignore", "pipe", "pipe"] });
  if (late) throw new Error("it took longer than 15 minutes, so CrossTalk stopped it.");
  if (code !== 0) throw new Error(lastLines(out, 2).slice(0, 300) || `its updater stopped with exit code ${code}`);
  return installedVersion(agent);
}

export const toolUpdater = { check, update };

// Which tools have an update, and how far each one is. One is updated at a time, and only while that AI isn't working:
// `isBusy` says so, and what it's asked meanwhile waits for `held`.
export function createToolUpdates({ agents, updater = toolUpdater, isBusy, automatic, updated, changed }) {
  const list = new Map(); // AI → { current, newest, state: available | waiting | updating | updated | same | failed, error }
  const nothingNewer = new Map(); // AI → a version its own updater didn't offer (it can be set to wait for tested ones)
  const unknown = new Set(); // the AIs whose newest version couldn't be looked up last time
  let looking = null;
  let running = null; // { id, promise }
  const underWay = (id) => ["waiting", "updating"].includes(list.get(id)?.state);

  function look() {
    looking ??= Promise.all(
      agents.map(async (a) => {
        if (!a.exe || !a.updateArgs || underWay(a.id)) return;
        const found = await updater.check(a).catch(() => null);
        if (underWay(a.id)) return;
        if (!found) return unknown.add(a.id);
        unknown.delete(a.id);
        const was = list.get(a.id);
        if (!isNewer(found.newest, found.current) || nothingNewer.get(a.id) === found.newest) {
          if (was?.state === "available" || was?.state === "failed") list.delete(a.id);
        } else if (was?.state !== "failed" || was.newest !== found.newest) list.set(a.id, { ...found, state: "available", error: null });
      }),
    ).finally(() => {
      looking = null;
      if (automatic()) startAll();
      changed();
    });
    changed();
    return looking;
  }
  const startAll = () => start([...list].filter(([, u]) => u.state === "available").map(([id]) => id));
  function start(ids) {
    for (const id of ids) {
      const u = list.get(id);
      if (u?.state === "available" || u?.state === "failed") list.set(id, { ...u, state: "waiting", error: null });
    }
    changed();
    next();
  }
  function next() {
    if (running) return;
    const id = [...list].find(([id, u]) => u.state === "waiting" && !isBusy(id))?.[0];
    if (!id) return;
    const agent = agents.find((a) => a.id === id);
    const u = list.get(id);
    list.set(id, { ...u, state: "updating" });
    const promise = updater
      .update(agent)
      .then((now) => {
        if (isNewer(now, u.current)) return list.set(id, { ...u, current: now, state: "updated" });
        nothingNewer.set(id, u.newest);
        list.set(id, { ...u, state: "same" });
      })
      .catch((err) => list.set(id, { ...u, state: "failed", error: err.message }))
      .then(async () => {
        running = null;
        if (list.get(id).state === "updated") await updated(agent);
      })
      .catch(() => {})
      .finally(() => (changed(), next()));
    running = { id, promise };
    changed();
  }
  return {
    look,
    start,
    startAll,
    next,
    held: (id) => (running?.id === id ? running.promise : null),
    view: () => ({ looking: Boolean(looking), unknown: [...unknown], list: [...list].map(([id, u]) => ({ id, ...u })) }),
  };
}
