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
import { install, locate } from "./connect.mjs";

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

// Runs the tool's own updater. Resolves to the version that's there afterwards. (`onStart` gets the way to stop it.)
export async function update(agent, { onStart } = {}) {
  const { code, out, late } = await runTool(agent.exe, agent.updateArgs, { timeoutMs: 15 * 60_000, onStart, stdio: ["ignore", "pipe", "pipe"] });
  if (late) throw new Error("it took longer than 15 minutes, so CrossTalk stopped it.");
  if (code !== 0) throw new Error(lastLines(out, 2).slice(0, 300) || `its updater stopped with exit code ${code}`);
  return installedVersion(agent);
}

// An updater that was stopped halfway can leave a tool that doesn't start, so it can't update itself either: the company's
// own installer puts it back.
export async function repair(agent, { onStart } = {}) {
  await install(agent, { onStart });
  agent.exe = (await locate(agent)) ?? agent.exe;
  return installedVersion(agent);
}

export const toolUpdater = { check, update, repair, version: installedVersion };

// Which tools have an update, and how far each one is. One is updated at a time, and only while that AI isn't working:
// `isBusy` says so, and what it's asked meanwhile waits for `held`. A download can get stuck on a bad connection while the
// company's server is fine: after `slowAfter` the owner is told, and can cancel it or start it again on a new connection.
export function createToolUpdates({ agents, updater = toolUpdater, isBusy, automatic, updated, changed, slowAfter = 2 * 60_000 }) {
  const list = new Map(); // AI → { current, newest, state: available | waiting | updating | updated | same | failed, error }
  const nothingNewer = new Map(); // AI → a version its own updater didn't offer (it can be set to wait for tested ones)
  const cancelled = new Map(); // AI → the version the owner cancelled (not started again by itself)
  const unknown = new Set(); // the AIs whose newest version couldn't be looked up last time
  let looking = null;
  let running = null; // { id, promise, stop, asked: "cancel" | "retry", slow }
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
      if (automatic()) start([...list].filter(([id, u]) => u.state === "available" && cancelled.get(id) !== u.newest).map(([id]) => id));
      changed();
    });
    changed();
    return looking;
  }
  const startAll = () => start([...list].filter(([, u]) => u.state === "available").map(([id]) => id));
  function start(ids) {
    for (const id of ids) {
      const u = list.get(id);
      if (u?.state !== "available" && u?.state !== "failed") continue;
      cancelled.delete(id);
      list.set(id, { ...u, state: "waiting", error: null });
    }
    changed();
    next();
  }
  // The owner stops one, or starts the one under way again. (Stopping it takes a moment: `next` does the rest.)
  function stop(id, asked) {
    const u = list.get(id);
    if (running?.id === id) {
      if (running.asked) return;
      running.asked = asked;
      running.stop?.();
    } else if (asked === "cancel" && u?.state === "waiting") {
      cancelled.set(id, u.newest);
      list.set(id, { ...u, state: "available" });
    }
    changed();
  }
  function next(first = null) {
    if (running) return;
    const waiting = [...list].filter(([id, u]) => u.state === "waiting" && !isBusy(id)).map(([id]) => id);
    const id = waiting.includes(first) ? first : waiting[0];
    if (!id) return;
    const agent = agents.find((a) => a.id === id);
    const u = list.get(id);
    const run = { id, stop: null, asked: null, slow: false };
    running = run;
    list.set(id, { ...u, state: "updating" });
    const timer = setTimeout(() => ((run.slow = true), changed()), slowAfter);
    timer.unref?.();
    const onStart = (stop) => {
      run.stop = stop;
      if (run.asked) stop();
    };
    run.promise = (u.broken ? updater.repair(agent, { onStart }) : updater.update(agent, { onStart }))
      .then((now) => ({ now }), async (err) => ({ err, now: updater.version ? await updater.version(agent).catch(() => null) : undefined }))
      .then(async ({ err, now }) => {
        clearTimeout(timer);
        running = null;
        if (isNewer(now, u.current)) {
          list.set(id, { ...u, current: now, state: "updated", broken: false }); // (also when it was done just before it was stopped)
          await updated(agent);
        } else if (now === null) list.set(id, { ...u, state: "failed", broken: true, error: "The update didn't finish, so its tool doesn't start right now. Try again installs it fresh." });
        else if (run.asked === "retry") list.set(id, { ...u, state: "waiting", broken: false });
        else if (run.asked === "cancel") {
          cancelled.set(id, u.newest);
          list.set(id, { ...u, state: "available", broken: false });
        } else if (err) list.set(id, { ...u, state: "failed", error: err.message });
        else {
          nothingNewer.set(id, u.newest);
          list.set(id, { ...u, state: "same", broken: false });
        }
      })
      .catch(() => {})
      .finally(() => (changed(), next(run.asked === "retry" ? id : null)));
    changed();
  }
  return {
    look,
    start,
    startAll,
    stop,
    next,
    held: (id) => (running?.id === id ? running.promise : null),
    view: () => ({ looking: Boolean(looking), unknown: [...unknown], list: [...list].map(([id, u]) => ({ id, ...u, ...(running?.id === id ? { slow: running.slow, stopping: Boolean(running.asked) } : {}) })) }),
  };
}
