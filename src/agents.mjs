// The AIs CrossTalk can wake, and how it wakes each one.
//
// When an AI is @mentioned, CrossTalk starts that AI's own command-line tool in its "headless" mode (it answers once
// and exits, no window), signed in with the user's own account, so it costs nothing beyond the plan they already have.
// The message goes in on the tool's input (never on the command line, so nothing in a message can turn into a command)
// and the answer comes back as JSON. CrossTalk keeps each AI's session id, so the next time it's mentioned it carries on
// the same conversation instead of starting over.
//
// Talk-only, unless the owner picks otherwise: no AI CrossTalk wakes can run commands or edit files on this PC. Each
// can read the pictures and files the user attached and the folders they shared, so it can look at them.
//
// A room whose folder the owner lets the AIs read and write (see access.mjs): Claude and Codex may edit files in that
// folder, and only there, the same way as in their own copy below; `guard` also keeps Claude out of the files other
// programs run or trust. Gemini and Grok stay read-only, and CrossTalk saves the files they write.
//
// Writing code (a project room where the owner turned it on): an AI that can be kept to one folder gets its own copy of
// the project (a git worktree on its own branch, see coding.mjs) and may edit files there, and only there: `writable`.
// Tested 2026-12-17: Claude (edits allowed only under that folder; no commands) and Codex (its workspace-write sandbox:
// commands and edits only inside that folder, no internet) both refused changes outside it. Gemini's Antigravity can't
// limit writing to one folder (allowing one folder loses to denying the rest), and Grok couldn't be tested, so those two
// stay read-only and review.

import { followSteps } from "./steps.mjs";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardedRules } from "./access.mjs";
import { inWindows, onPath } from "./find.mjs";

const isWindows = process.platform === "win32";

// An error the AI's own tool reported (its words are worth showing as they are).
const toolError = (message) => Object.assign(new Error(message), { fromTool: true });

// Claude Code: `claude -p`, JSON out. CrossTalk picks the session id itself the first time (--session-id), then carries
// on with --resume. Its only tools are the three that read files (Read, Glob, Grep). --restricted keeps them inside
// CrossTalk's own folders and the shared folders (--add-dir) and ignores the user's own Claude Code settings;
// --permission-mode dontAsk turns down anything else without asking; --strict-mcp-config skips the user's MCP servers.
// Secret files Claude is never allowed to read, even inside a shared or project folder (keys, passwords, tokens).
// A folder in Claude Code's own way of writing it in a permission rule: //c/Users/… on Windows, //home/… elsewhere.
export const rulePath = (dir) => `//${path.resolve(dir).replace(/\\/g, "/").replace(/^([A-Za-z]):/, (m, d) => d.toLowerCase()).replace(/^\/+/, "")}`;
// (Codex can't be stopped this way; the window says so.)
export const SECRET_FILES = ["Read(**/.env)", "Read(**/.env.*)", "Read(**/*.pem)", "Read(**/*.key)", "Read(**/*.pfx)", "Read(**/*.p12)", "Read(**/*.kdbx)", "Read(**/id_rsa*)", "Read(**/id_dsa*)", "Read(**/id_ecdsa*)", "Read(**/id_ed25519*)", "Read(**/.ssh/**)", "Read(**/.aws/**)", "Read(**/.kube/**)", "Read(**/.gnupg/**)", "Read(**/.npmrc)", "Read(**/.netrc)", "Read(**/_netrc)", "Read(**/.pypirc)", "Read(**/.git-credentials)"];

// A conversation carried on from Claude Code (a project room) starts as a copy: --resume <its id> --fork-session, so
// the original conversation in Claude Code is never changed. Claude answers with the copy's new id.
export const claudeAdapter = {
  steps: "claude", // (how it says what it's doing: see steps.mjs)
  newSession: () => randomUUID(),
  args: ({ session, isNew, fork, readable = [], writable = null, guard = false, model, effort }) => [
    "-p",
    // (JSON lines as it goes, to show what it's doing; the last one is the answer)
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
    "--restricted",
    "--tools",
    writable ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep",
    "--permission-mode",
    "dontAsk",
    "--strict-mcp-config",
    // (writing code: editing allowed under its own copy of the project only; everything else stays refused)
    ...(writable ? ["--allowedTools", `Edit(${rulePath(writable)}/**)`, `Write(${rulePath(writable)}/**)`] : []),
    "--disallowedTools",
    ...SECRET_FILES,
    ...(writable ? [`Edit(${rulePath(writable)}/.git)`, `Write(${rulePath(writable)}/.git)`] : []),
    ...(writable && guard ? guardedRules(rulePath(writable)) : []),
    ...(readable.length ? ["--add-dir", ...readable] : []),
    ...(isNew ? ["--session-id", session] : fork ? ["--resume", session, "--fork-session"] : ["--resume", session]),
  ],
  parse(stdout) {
    const lines = stdout.trim().split(/\r?\n/).filter((l) => l.trim().startsWith("{")).reverse();
    const line = lines.find((l) => /"type"\s*:\s*"result"/.test(l)) ?? lines.find((l) => !/^\s*\{\s*"type"/.test(l));
    if (!line) throw new Error("Claude didn't send an answer CrossTalk could read.");
    const j = JSON.parse(line);
    if (j.is_error) throw toolError(String(j.result || j.subtype || "Claude reported an error."));
    return { text: String(j.result ?? ""), session: j.session_id, usage: claudeUsage(j) };
  },
};

// Token use: { in, out } for this run, or for the whole conversation on tools marked cumulativeUsage.
// { context, window } say how full the conversation is now (null where the tool doesn't say).
const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
// Both tools include thinking in output_tokens. A missing count leaves the last reading in place.
function runningUsage(u) {
  return {
    in: u.input_tokens == null ? null : n(u.input_tokens),
    out: u.output_tokens == null ? null : n(u.output_tokens),
    context: null, window: null,
  };
}
export function claudeUsage(j) {
  const u = j.usage ?? {};
  const read = (x) => n(x.input_tokens) + n(x.cache_read_input_tokens) + n(x.cache_creation_input_tokens);
  const last = Array.isArray(u.iterations) && u.iterations.length ? u.iterations.at(-1) : u;
  // (the main model is the one that read the most; Claude also uses a small one on the side)
  const main = Object.values(j.modelUsage ?? {}).sort((a, b) => n(b.inputTokens) + n(b.cacheReadInputTokens) + n(b.cacheCreationInputTokens) - (n(a.inputTokens) + n(a.cacheReadInputTokens) + n(a.cacheCreationInputTokens)))[0];
  return { in: read(u), out: n(u.output_tokens), context: read(last) + n(last.output_tokens) || null, window: n(main?.contextWindow) || null };
}

// Codex: `codex exec`, read-only sandbox, events as JSON lines (the session id is in "thread.started") and the final
// answer written to a file (-o). It runs in CrossTalk's own empty folder, which isn't a git project, hence
// --skip-git-repo-check. The trailing "-" means "read the message from the input". New pictures go along with
// --image so Codex sees them; other files and shared folders it reads by their location. Its read-only sandbox can't
// change anything, but unlike Claude's restricted mode it can read any file on the PC (tested 2026-12-13): Codex has
// no setting to limit what it reads, so the window says so next to Codex.
// What CrossTalk switches off in Codex for its own runs (the user's Codex app keeps its settings): controlling the
// browser or the computer and app connectors aren't for an AI in a chat. Codex also loads the plugins and helper
// servers (MCP servers) from its config.toml in every run; the Codex desktop app adds browser, Chrome and
// computer-use plugins and a JavaScript helper that crashed in the read-only sandbox ("the file reader failed to
// start"). So each one listed there is switched off too, as Claude's --strict-mcp-config does for Claude.
export const CODEX_OFF = ["browser_use", "browser_use_external", "in_app_browser", "computer_use", "apps"];
export function codexExtrasOff(home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  let config = "";
  try {
    config = fs.readFileSync(path.join(home, "config.toml"), "utf8");
  } catch {
    return [];
  }
  const off = [];
  for (const [, quote, name] of config.matchAll(/^\[mcp_servers\.("?)([\w@-]+)\1\]\s*$/gm)) off.push(`mcp_servers.${name}.enabled=false`);
  for (const [, quote, name] of config.matchAll(/^\[plugins\.("?)([\w@-]+)\1\]\s*$/gm)) off.push(`plugins.${name}.enabled=false`);
  return off.flatMap((setting) => ["-c", setting]);
}

// How full a Codex conversation is: Codex's own record of it (~/.codex/sessions/<date>/rollout-...-<id>.jsonl, the
// conversation only, never its sign-in) ends with a "token_count" line: the last step's size and the usable window.
const rollouts = new Map(); // conversation id → its file
export function codexContext(thread, home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  const info = codexTokenCount(thread, home);
  return info ? { context: n(info.info?.last_token_usage?.total_tokens) || null, window: n(info.info?.model_context_window) || null } : {};
}
// The last "token_count" line of a Codex conversation's record (the newest conversation's, without an id): how big
// its last step was, and the plan's limits as Codex last saw them.
export function codexTokenCount(thread = null, home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  try {
    let file = thread ? rollouts.get(thread) : null;
    if (!file || !fs.existsSync(file)) {
      file = null;
      const root = path.join(home, "sessions");
      const down = (dir) => fs.readdirSync(dir).filter((x) => /^\d+$/.test(x)).sort().reverse().map((x) => path.join(dir, x));
      outer: for (const y of down(root)) for (const m of down(y)) for (const d of down(m)) {
        const all = fs.readdirSync(d).filter((f) => f.startsWith("rollout-") && f.endsWith(".jsonl"));
        const hit = thread ? all.find((f) => f.endsWith(`-${thread}.jsonl`)) : all.sort().at(-1);
        if (hit) {
          file = path.join(d, hit);
          break outer;
        }
      }
      if (!file) return null;
      if (thread) rollouts.set(thread, file);
    }
    // (only the end of the file: a long conversation's record gets big)
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(size, 256 * 1024));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    const line = buf.toString("utf8").split("\n").reverse().find((l) => l.includes('"token_count"'));
    if (!line) return null;
    const j = JSON.parse(line);
    return j.payload ?? j;
  } catch {
    return null;
  }
}

// Its workspace-write sandbox also lets it write in the PC's temp folder, and wherever the user's own config.toml adds;
// in CrossTalk it's the one folder, with no internet, and nothing else.
export const CODEX_ONLY_HERE = ["exclude_tmpdir_env_var=true", "exclude_slash_tmp=true", "network_access=false", "writable_roots=[]"].map((s) => `sandbox_workspace_write.${s}`);

export const codexAdapter = {
  steps: "codex",
  cumulativeUsage: true,
  newSession: null, // Codex makes its own id; CrossTalk reads it from the first answer
  args: ({ session, outFile, pictures = [], model, effort, context, writable = null }) => {
    // (writing code: its sandbox lets it change only the folder it runs in, its own copy of the project)
    const sandbox = writable ? "workspace-write" : "read-only";
    const images = pictures.flatMap((p) => ["--image", p]);
    const off = [
      ...CODEX_OFF.flatMap((name) => ["--disable", name]),
      ...codexExtrasOff(),
      ...(model ? ["-m", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
      ...(Number.isInteger(context) && context > 0 ? ["-c", `model_context_window=${context}`] : []),
    ];
    // (and it's told which folder that is, so a carried-on conversation can't go back to another one)
    if (writable) off.push("-C", writable, ...CODEX_ONLY_HERE.flatMap((s) => ["-c", s]));
    return session
      ? ["exec", ...off, "--json", "--sandbox", sandbox, "-o", outFile, "resume", ...images, "--skip-git-repo-check", session, "-"]
      : ["exec", ...off, ...images, "--json", "--sandbox", sandbox, "--skip-git-repo-check", "-o", outFile, "-"];
  },
  parse(stdout, outText, session) {
    let thread = session ?? null;
    let last = null;
    let usage = null;
    let wrong = null; // (it also says "error" when it's only reconnecting, and then goes on)
    let done = false;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim().startsWith("{")) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === "thread.started" && e.thread_id) thread = e.thread_id;
      if (e.type === "item.completed" && e.item?.type === "agent_message" && e.item.text) last = e.item.text;
      if (e.type === "turn.completed" && e.usage) usage = runningUsage(e.usage);
      if (e.type === "turn.completed") done = true;
      if (e.type === "error" || e.type === "turn.failed") wrong = String(e.message ?? e.error?.message ?? "Codex reported an error.");
      if (e.type === "turn.failed") throw toolError(wrong);
    }
    if (wrong && !done) throw toolError(wrong);
    if (usage && thread) Object.assign(usage, codexContext(thread));
    return { text: String(outText ?? last ?? ""), session: thread, usage };
  },
};

// Grok (xAI's Grok Build, `grok`; since Nov 30, 2026 it's also what Cursor's command-line agent became): `grok` in
// headless mode, JSON out. Its headless mode doesn't read the message from its input, so CrossTalk writes the message
// to a file of its own and passes that (--prompt-file): still never on the command line. Talk-only: its only tools are
// the ones that read (--tools), and editing, commands, web and helper agents are refused outright (--disallowed-tools,
// --deny), with nothing to approve (--permission-mode dontAsk). CrossTalk picks the session id the first time
// (--session-id), then carries on with --resume.
export const GROK_TOOLS = ["read_file", "grep", "list_dir"];
// (every other tool Grok 1.0 has, by the names it reports, tested 2026-12-15: writing and editing, commands, the web
// and X, images and video, helper agents, scheduled tasks, other apps' tools, questions it can't ask in a chat, and
// sending feedback to xAI)
export const GROK_OFF = [
  "write", "search_replace", "run_terminal_command", "kill_command_or_subagent", "get_command_or_subagent_output",
  "web_search", "web_fetch", "open_page", "open_page_with_find", "x_user_search", "x_semantic_search", "x_keyword_search", "x_thread_fetch",
  "image_gen", "image_edit", "image_to_video", "reference_to_video", "spawn_subagent", "scheduler_create", "scheduler_delete",
  "scheduler_list", "monitor", "workflow", "search_tool", "use_tool", "todo_write", "ask_user_question", "send_feedback",
  "enter_plan_mode", "exit_plan_mode",
];
// (Grok adds up every step of a run; the conversation's size is about one step's worth, so: the average step)
export function grokUsage(j, home = path.join(os.homedir(), ".grok")) {
  const u = j.usage;
  if (!u) return null;
  const read = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
  const models = Object.entries(j.modelUsage ?? {});
  const calls = Math.max(1, models.reduce((t, [, m]) => t + n(m.modelCalls), 0));
  let window = null;
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8")).models ?? {};
    const id = models[0]?.[0] ?? "";
    const info = (cache[id] ?? cache[id.replace(/-build$/, "")] ?? Object.values(cache)[0])?.info;
    window = n(info?.context_window) || null;
  } catch {}
  return { in: read, out: n(u.output_tokens) + n(u.reasoning_tokens), context: Math.round(read / calls) + n(u.output_tokens) || null, window };
}

export const grokAdapter = {
  steps: "grok",
  newSession: () => randomUUID(),
  promptFile: true,
  // (no --add-dir: Grok 1.0 lists it but refuses to start with it, "a session works only in its cwd"; it reads
  // shared folders and attachments by their location instead, as Codex does)
  args: ({ session, isNew, fork, promptFile, model, effort }) => [
    "--prompt-file",
    promptFile,
    ...(model ? ["-m", model] : []),
    ...(effort ? ["--reasoning-effort", effort] : []),
    "--output-format",
    "streaming-json",
    "--tools",
    GROK_TOOLS.join(","),
    "--disallowed-tools",
    GROK_OFF.join(","),
    ...["Edit", "Write", "Bash", "WebFetch"].flatMap((rule) => ["--deny", rule]),
    "--permission-mode",
    "dontAsk",
    "--disable-web-search",
    "--no-subagents",
    "--no-memory",
    "--no-plan",
    ...(isNew ? ["--session-id", session] : fork ? ["--resume", session, "--fork-session"] : ["--resume", session]),
  ],
  parse(stdout) {
    // (as it goes: its answer in pieces, and an "end" line with the session and what it used. What it writes after using
    // a tool is a new paragraph, as in its own plain output)
    let said = "";
    let gap = false;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.startsWith('{"type"')) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === "tool_call") gap = Boolean(said);
      if (e.type === "text" && typeof e.data === "string") {
        said += (gap ? "\n\n" : "") + e.data;
        gap = false;
      }
      if (e.type === "end") {
        if (e.error) throw toolError(String(e.error.message ?? e.error));
        return { text: said, session: e.sessionId, usage: grokUsage(e) };
      }
    }
    // (Grok 1.0 prints its answer as one JSON object over several lines; the docs show one line per object)
    const whole = stdout.trim().slice(stdout.trim().indexOf("{"));
    let lines;
    try {
      lines = [JSON.stringify(JSON.parse(whole))];
    } catch {
      lines = stdout.trim().split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
    }
    for (const line of lines.reverse()) {
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      if (j.type === "error" || j.is_error === true) throw toolError(String(j.message ?? j.result ?? "Grok reported an error."));
      // (Grok 1.0 answers with result and session_id; its docs show text and sessionId)
      if (["result", "text", "session_id", "sessionId"].some((k) => k in j)) return { text: String(j.result ?? j.text ?? ""), session: j.session_id ?? j.sessionId, usage: grokUsage(j) };
    }
    throw new Error("Grok didn't send an answer CrossTalk could read.");
  },
};

// Gemini, through Google's Antigravity CLI (`agy`), which replaced the Gemini CLI for personal Google accounts on
// June 18, 2026. Its message goes in on the input as one JSON line (--input-format stream-json), never on the command
// line, and its answer comes back as JSON lines. Talk-only: deny rules (which win over everything, in every mode) for
// writing files, running commands and helper servers, given for this run only (--settings: the user's own Antigravity
// settings aren't changed); no slash commands or skills. Shared folders go in with --add-dir. Antigravity makes its own
// conversation id; CrossTalk reads it from the first answer and carries on with --conversation.
export const AGY_DENY = ["write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"];
export const agyAdapter = {
  steps: "gemini",
  cumulativeUsage: true,
  newSession: null,
  input: (prompt) => JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
  args: ({ session, readable = [], model }) => [
    ...(model ? ["--model", model] : []),
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--settings",
    JSON.stringify({ permissions: { deny: AGY_DENY } }),
    "--disable-slash-commands",
    "--sandbox",
    ...readable.flatMap((d) => ["--add-dir", d]),
    ...(session ? ["--conversation", session] : []),
  ],
  parse(stdout, _outText, session) {
    let result = null;
    let text = "";
    let id = session ?? null;
    let lastStep = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim().startsWith("{")) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.event === "init" && e.conversation_id) id = e.conversation_id;
      if (e.event === "step_update" && typeof e.text_delta === "string") text += e.text_delta;
      // (each step says its own size: the last one is how full the conversation is now)
      if (e.event === "step_update" && e.step_update?.usage) lastStep = e.step_update.usage;
      if (e.event === "result") result = e.result ?? e;
    }
    if (!result) throw new Error("Gemini didn't send an answer CrossTalk could read.");
    if (result.status && result.status !== "SUCCESS") throw toolError(String(result.error?.message ?? result.error ?? `Gemini stopped (${result.status}).`));
    const u = result.usage;
    const usage = u ? runningUsage(u) : null;
    // Gemini leaves cached reads out of both totals. Only the last step's reads belong in its context.
    if (usage?.in != null) usage.in += n(u.cache_read_tokens);
    if (usage && lastStep) {
      const total = n(lastStep.total_tokens) || n(lastStep.input_tokens) + n(lastStep.output_tokens);
      usage.context = total + n(lastStep.cache_read_tokens);
    }
    return { text: String(result.response ?? text), session: result.conversation_id ?? id, usage };
  },
};

export const AGENTS = [
  {
    id: "claude",
    name: "Claude",
    maker: "Anthropic",
    color: "#d97757",
    handles: ["claude code", "claude"],
    command: "claude",
    adapter: claudeAdapter,
    codes: true, // (can write code in its own copy of a project: see above)
    reads: "Can only read what you share",
    install: "irm https://claude.ai/install.ps1 | iex",
    login: 'claude auth login   (if "claude" isn\'t found: & "$env:USERPROFILE\\.local\\bin\\claude.exe" auth login)',
    // (its own installer puts it here, and CrossTalk looks here before the PATH change reaches it)
    knownPaths: () => [path.join(os.homedir(), ".local", "bin", isWindows ? "claude.exe" : "claude")],
    statusArgs: ["auth", "status"],
    // (asks how it's set up, to know which version "opus" is today: see models.mjs)
    modelArgs: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--restricted", "--strict-mcp-config", "--no-session-persistence"],
    signInArgs: ["auth", "login"],
    updateArgs: ["update"], // (its own updater: see tool-updates.mjs)
    installers: () =>
      isWindows
        ? [{ exe: inWindows("powershell.exe"), args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://claude.ai/install.ps1 | iex"] }]
        : [{ exe: "bash", args: ["-c", "curl -fsSL https://claude.ai/install.sh | bash"] }],
  },
  {
    id: "codex",
    name: "Codex",
    maker: "OpenAI",
    color: "#10a37f",
    handles: ["codex", "chatgpt", "gpt"],
    command: "codex",
    adapter: codexAdapter,
    codes: true,
    reads: "Can read files on this PC (never change them)",
    install: "npm.cmd install -g @openai/codex",
    login: "codex.cmd login",
    knownPaths: () =>
      isWindows
        ? [path.join(process.env.APPDATA ?? "", "npm", "codex.cmd"), path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WinGet", "Links", "codex.exe")]
        : ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"],
    statusArgs: ["login", "status"],
    signInArgs: ["login"],
    updateArgs: ["update"],
    // npm if Node.js is installed (the newest version), otherwise Windows' own installer (winget) or Homebrew
    installers: () => [
      { needs: "npm", args: ["install", "-g", "@openai/codex"] },
      ...(isWindows
        ? [{ needs: "winget", args: ["install", "--id", "OpenAI.Codex", "--exact", "--silent", "--accept-source-agreements", "--accept-package-agreements", "--disable-interactivity"] }]
        : [{ needs: "brew", args: ["install", "codex"] }]),
    ],
  },
  {
    id: "gemini",
    name: "Gemini",
    maker: "Google",
    color: "#4f8cf7",
    handles: ["gemini", "antigravity", "google"],
    command: "agy",
    adapter: agyAdapter,
    reads: "Can read files on this PC (never change them)",
    install: "irm https://antigravity.google/cli/install.ps1 -OutFile install.ps1; powershell -ExecutionPolicy Bypass -File .\\install.ps1; del install.ps1",
    login: "agy login",
    knownPaths: () =>
      isWindows
        ? [path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe"), path.join(process.env.LOCALAPPDATA ?? "", "Programs", "agy", "agy.exe"), path.join(os.homedir(), ".antigravity", "bin", "agy.exe"), path.join(os.homedir(), ".local", "bin", "agy.exe")]
        : [path.join(os.homedir(), ".local", "bin", "agy"), "/usr/local/bin/agy", "/opt/homebrew/bin/agy"],
    statusArgs: ["login", "--status"],
    modelArgs: ["models"],
    signInArgs: ["login"],
    updateArgs: ["update"],
    installers: () =>
      isWindows
        ? [{ exe: inWindows("powershell.exe"), args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "$f = Join-Path $env:TEMP 'agy-install.ps1'; irm https://antigravity.google/cli/install.ps1 -OutFile $f; powershell -NoProfile -ExecutionPolicy Bypass -File $f; Remove-Item $f"] }]
        : [{ exe: "bash", args: ["-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"] }],
  },
  {
    id: "grok",
    name: "Grok",
    maker: "xAI",
    color: "#b9bdc6",
    handles: ["grok", "grok build", "xai", "cursor"],
    command: "grok",
    adapter: grokAdapter,
    reads: "Can read files on this PC (never change them)",
    install: "irm https://x.ai/cli/install.ps1 | iex",
    login: "grok login",
    knownPaths: () => [path.join(process.env.GROK_HOME || path.join(os.homedir(), ".grok"), "bin", isWindows ? "grok.exe" : "grok")],
    // (Grok has no command that says whether you're signed in; its sign-in leaves auth.json in its folder)
    modelArgs: ["models"],
    signedInCheck: () => fs.existsSync(path.join(process.env.GROK_HOME || path.join(os.homedir(), ".grok"), "auth.json")),
    signInArgs: ["login"],
    updateArgs: ["update"],
    installers: () =>
      isWindows
        ? [
            { exe: inWindows("powershell.exe"), args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://x.ai/cli/install.ps1 | iex"] },
          ]
        : [{ exe: "bash", args: ["-c", "curl -fsSL https://x.ai/cli/install.sh | bash"] }],
  },
];

// Where a command is installed, or null: on the PATH first, then the places its installers put it (a tool installed
// while CrossTalk is running isn't on CrossTalk's PATH yet). On Windows a real .exe wins over an npm .cmd shim.
export async function findCommand(name, knownPaths = []) {
  // (looked up here, not with where.exe: that garbles a user folder with letters like é, ł or ж in its name)
  return onPath(isWindows ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]) ?? knownPaths.find((p) => p && fs.existsSync(p)) ?? null;
}

// The AIs, each with `exe` set to where its tool is (null when it isn't installed). CROSSTALK_<ID>_PATH points one at
// a tool somewhere else (CROSSTALK_CLAUDE_PATH=C:\...\claude.exe).
export async function detectAgents(list = AGENTS) {
  return Promise.all(
    list.map(async (a) => {
      if (!a.adapter) return { ...a, exe: null };
      const override = process.env[`CROSSTALK_${a.id.toUpperCase()}_PATH`];
      const exe = override && fs.existsSync(override) ? override : await findCommand(a.command, a.knownPaths?.() ?? []);
      // (the window waits for this: a tool that's slow to say, as when the PC just started, is asked its first question anyway)
      return { ...a, exe, signedIn: exe && (a.statusArgs || a.signedInCheck) ? await isSignedIn({ ...a, exe }, { timeoutMs: 8000, late: null }) : undefined };
    }),
  );
}

// The environment an AI starts with: CrossTalk's own, minus what would change how the tool behaves. Claude Code
// refuses to start inside another Claude Code session, and an ANTHROPIC_API_KEY would make it bill that key instead of
// the user's plan. Passwords and keys for other things (GitHub, a cloud) aren't an AI's business either: only the AI
// companies' own stay, as a tool may be set up with one.
const PASSWORD = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PAT|CREDENTIALS?|(API|ACCESS|PRIVATE|SECRET|ACCOUNT|AUTH)_?KEY)(_ID)?$/i;
const MAKERS_OWN = /^(CLAUDE|ANTHROPIC|OPENAI|CODEX|GOOGLE|GEMINI|ANTIGRAVITY|AGY|XAI|GROK)_/i;
export function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k === "ANTHROPIC_API_KEY" || (PASSWORD.test(k) && !MAKERS_OWN.test(k))) delete env[k];
  return env;
}

// An npm .cmd shim on Windows can only start through cmd.exe, which joins the arguments into one line. CrossTalk only
// ever passes its own fixed flags, session ids and a temp file path there, so each is checked and quoted; a message
// never goes on that line.
// Inside double quotes cmd.exe leaves everything alone but a quote, % (variables), ! (when delayed expansion is on) and
// line breaks, so those are refused; anything else, like a user folder with an accent, an apostrophe or brackets in
// its name, is fine. (A trailing \ would escape the closing quote for the program that reads the line.)
function cmdQuote(a) {
  if (/["%!\x00-\x1f]|\\$/.test(a)) throw new Error(`CrossTalk won't pass "${a}" to cmd.exe.`);
  return `"${a}"`;
}

export function killTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (isWindows) execFile(inWindows("taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
  else child.kill("SIGTERM");
}

// A program the tool started (a dev server, say) can keep the tool's output open after the tool itself is done. What the
// tool wrote is all there by then, so CrossTalk lets go of it soon after, and the answer isn't held up.
export const letGo = (child) =>
  child.on("exit", () => {
    const timer = setTimeout(() => (child.stdout?.destroy(), child.stderr?.destroy()), 2000);
    child.on("close", () => clearTimeout(timer));
  });

// Did a tool say the conversation it was asked to carry on isn't there (cleared, or kept on another PC)?
export const lostConversation = (message) => !/\bsso\b/i.test(message) && /\b(conversation|session|thread|rollout)\b.{0,80}\bnot found\b|\bno (saved )?(conversation|session|rollout) found\b/i.test(message);

// Did a tool say its sign-in is missing, or ran out? (Its status command can still say it's signed in then.)
export const signInEnded = (message) =>
  /\bnot (logged|signed) in\b(?! to (an? |the )?mcp)|please run \/login|\b(log|sign) ?in again\b|access token could not be refreshed|oauth (token|session) (has )?(been )?(expired|revoked)|failed to authenticate[.:]|\brun .?(grok|agy|codex|claude auth) login\b/i.test(message);

export const lastLines = (s, n = 4) => s.trim().split(/\r?\n/).filter((l) => l.trim()).slice(-n).join(" ").slice(0, 600);

// npm's .cmd only starts the program next to it (a script with Node.js, or an .exe), so CrossTalk starts that one itself.
// cmd.exe would look for "node" in the folder the AI works in first, where a downloaded project can have its own, and it
// can't take the long line a folder deep on the disk needs. Null for any other .cmd.
function behindShim(exe) {
  try {
    const text = fs.readFileSync(exe, "utf8");
    const at = path.dirname(exe);
    const script = text.match(/"%_prog%"\s+"%dp0%\\([^"%]+\.[cm]?js)"\s+%\*/)?.[1];
    const program = script ? null : text.match(/(?:^|&)\s*"%dp0%\\([^"%]+\.exe)"\s+%\*/m)?.[1];
    const file = path.join(at, script ?? program);
    if (!fs.existsSync(file)) return null;
    if (program) return [file];
    const node = [path.join(at, "node.exe"), onPath(["node.exe"])].find((f) => f && fs.existsSync(f));
    return node ? [node, file] : null;
  } catch {
    return null;
  }
}

// Start one of the AIs' tools (or an installer). An .exe starts directly; a .cmd goes through cmd.exe, unless it's npm's.
export function startTool(exe, args, options = {}) {
  const isCmd = isWindows && /\.(cmd|bat)$/i.test(exe);
  const direct = isCmd && behindShim(exe);
  if (direct) return spawn(direct[0], [...direct.slice(1), ...args], { env: cleanEnv(), windowsHide: true, ...options });
  const viaCmd = isCmd;
  const opts = { env: { ...cleanEnv(), ...(viaCmd ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}) }, windowsHide: true, ...options };
  // (the whole line is built here, each part checked and quoted, rather than handing Node arguments to join unquoted)
  return viaCmd ? spawn([`"${exe}"`, ...args.map(cmdQuote)].join(" "), { ...opts, shell: true }) : spawn(exe, args, opts);
}

// Run a tool to the end: { code, out } (its output and errors together), stopping it after timeoutMs.
// (`late`: it was stopped. `onStart` gets a way to stop it sooner.)
export function runTool(exe, args, { timeoutMs = 60_000, input = null, onStart, ...options } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = startTool(exe, args, options);
    } catch (err) {
      return reject(err);
    }
    letGo(child);
    onStart?.(() => killTree(child));
    let out = "";
    let late = false;
    const take = (d) => {
      if (out.length < 200_000) out += d;
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    if (input !== null) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
    const timer = setTimeout(() => {
      late = true;
      killTree(child);
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, late });
    });
  });
}

// Is the user signed in to this AI's tool? (Both tools answer with exit code 0 when they are.)
// (`late`: the answer when it takes longer than timeoutMs to say.)
export async function isSignedIn(agent, { timeoutMs = 30_000, late = false } = {}) {
  if (agent.signedInCheck) return agent.signedInCheck();
  try {
    const r = await runTool(agent.exe, agent.statusArgs, { timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
    if (r.late) return late;
    const { code, out } = r;
    if (code !== 0) return false;
    const json = out.trim().startsWith("{") ? JSON.parse(out) : null;
    return json ? json.loggedIn === true : !/not logged in/i.test(out);
  } catch {
    return false;
  }
}

// Wake one AI: send it the prompt, wait for its answer. Resolves to { text, session }. (`timeoutMs`: when to stop it, or
// a function that says so, as the owner can change it meanwhile; 0 is never. `onSign`: it printed something.)
export function runAgent(agent, prompt, { cwd, session, fork = false, timeoutMs = 5 * 60_000, onKill, onSteps, onEdited, onSign, pictures = [], readable = [], writable = null, guard = false, model = null, effort = null, context = null } = {}) {
  const isNew = !session;
  if (isNew && agent.adapter.newSession) session = agent.adapter.newSession();
  const outFile = path.join(os.tmpdir(), `crosstalk-${randomBytes(6).toString("hex")}.txt`);
  // (a tool that takes its message from a file gets one only it and CrossTalk use, removed when it's done)
  const promptFile = agent.adapter.promptFile ? path.join(os.tmpdir(), `crosstalk-${randomBytes(6).toString("hex")}-message.txt`) : null;
  if (promptFile) fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
  if (writable && !agent.codes) throw new Error(`${agent.name} can't write code in CrossTalk.`);
  const args = agent.adapter.args({ session, isNew, fork, outFile, promptFile, pictures, readable, writable, guard, model, effort, context });

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = startTool(agent.exe, args, { cwd });
    } catch (err) {
      if (promptFile) fs.rmSync(promptFile, { force: true });
      return reject(err);
    }
    letGo(child);
    let out = "";
    let err = "";
    // (line by line: the ones that only say what it's doing are passed on and not kept; see steps.mjs)
    const follow = followSteps(agent.adapter.steps, { cwd, onChange: onSteps, onEdited });
    let part = "";
    const take = (line) => {
      let e = null;
      if (line.startsWith("{")) {
        try {
          e = JSON.parse(line);
        } catch {}
      }
      if (e && !follow.line(e)) return;
      if (out.length < 40_000_000) out += `${line}\n`;
    };
    child.stdout.setEncoding("utf8"); // (a letter split over two pieces stays whole)
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      const lines = (part + d).split("\n");
      part = lines.pop();
      lines.forEach(take);
      onSign?.();
    });
    child.stderr.on("data", (d) => {
      if (err.length < 100_000) err += d;
    });
    onKill?.(() => killTree(child));
    let began = Date.now();
    let looked = began;
    let timer = null;
    const watch = () => {
      // (it looks every 2 seconds: a long gap is the PC asleep, which isn't time the AI had)
      const gap = Date.now() - looked;
      if (gap > 60_000) began += gap;
      looked = Date.now();
      const max = typeof timeoutMs === "function" ? timeoutMs() : timeoutMs;
      const left = max ? began + max - Date.now() : Infinity;
      if (left > 0) return void (timer = setTimeout(watch, Math.min(left, 2000)));
      killTree(child);
      reject(Object.assign(new Error(`no answer after ${Math.round(max / 60000)} minutes, so CrossTalk stopped it.`), { late: true }));
    };
    watch();
    child.on("error", (e) => {
      clearTimeout(timer);
      if (promptFile) fs.rmSync(promptFile, { force: true });
      reject(e.code === "ENOENT" ? new Error(`CrossTalk couldn't find ${agent.name}'s tool at ${agent.exe}.`) : e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (promptFile) fs.rmSync(promptFile, { force: true });
      if (part) take(part);
      let outText = null;
      try {
        outText = fs.readFileSync(outFile, "utf8");
        fs.rmSync(outFile, { force: true });
      } catch {}
      let parsed;
      let parseErr;
      try {
        parsed = agent.adapter.parse(out, outText, session);
      } catch (e) {
        parseErr = e;
      }
      if (code === 0 && parsed) return resolve(parsed);
      if (parseErr?.fromTool) return reject(parseErr);
      // (a tool's "warning:" lines aren't why it stopped; the line after them is)
      const why = lastLines(err.split(/\r?\n/).filter((l) => !/^\s*warning:/i.test(l)).join("\n"));
      reject(new Error(why || parseErr?.message || `it stopped unexpectedly (exit code ${code}).`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(promptFile ? "" : agent.adapter.input ? agent.adapter.input(prompt) : prompt);
  });
}
