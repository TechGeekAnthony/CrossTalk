// CrossTalk's checks: who a message @mentions, waking AIs (with stand-in AIs, see fake-agent.mjs), the hand-off limit,
// errors, pausing, and that only CrossTalk's own window can write.
//   npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { findMentions } from "../src/mentions.mjs";
import { cleanUp } from "../src/voice.mjs";
import { choiceLabel, forgetModels, listModels, parseAgyModels, parseClaudeModels, parseGrokModels, runChoice, validChoice } from "../src/models.mjs";
import { askCodexLimits, parseAgyUsage, parseClaudeUsage, parseCodexLimits } from "../src/limits.mjs";
import { isNewer, newestIn, toolUpdater, versionIn } from "../src/tool-updates.mjs";
import { nextCheck } from "../electron/update-times.mjs";
import { createApp } from "../src/app.mjs";
import { NATURAL_VOICES, wav } from "../src/speech.mjs";
import { applyMemoryChanges, exportMemoryMarkdown, extractMemory, extractMemoryChanges, findNote, importMemoryText, memoryText, undoMemoryChange } from "../src/memory.mjs";
import { outOfUsage, outText } from "../src/usage.mjs";
import { callNames, createListener, saysGoodbye } from "../public/listen.js";
import { fileDiff, git, githubUrl, programsIn, remoteInfo, repoInfo } from "../src/git.mjs";
import { ensureWorktree } from "../src/coding.mjs";
import { execFileSync, spawn } from "node:child_process";
import { accessOf, changeNote, cleanAccessFor, guarded, placeFor, real, saveInFolder, whyNotWritable } from "../src/access.mjs";
import { createPages, pagesIn } from "../src/pages.mjs";
import { choicesText, extractAsk } from "../src/ask.mjs";
import { followSteps } from "../src/steps.mjs";
import { extractFiles, makeFile } from "../src/outputs.mjs";
import { officeText } from "../src/office.mjs";
import { makeWav, parseSound, renderSound } from "../public/sound.js";
import { toMp4 } from "../public/mp4.js";
import { shapeOf } from "../public/film.js";
import { parseMarkdown, parseSheets, pieces, plainText, sayable } from "../public/markdown.js";
import { zip } from "../src/zip.mjs";
import { AGENTS, claudeAdapter, cleanEnv, codexAdapter, findCommand, isSignedIn, grokAdapter, agyAdapter, runAgent, runTool, signInEnded } from "../src/agents.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent.mjs");

test("@mentions: names, other names, @everyone, and not email addresses", () => {
  const ids = (t) => findMentions(t, AGENTS);
  assert.deepEqual(ids("@Claude what do you think?"), ["claude"]);
  assert.deepEqual(ids("hey @chatgpt and @CLAUDE CODE"), ["claude", "codex"]);
  assert.deepEqual(ids("@Gemini, @Grok."), ["gemini", "grok"]);
  assert.deepEqual(ids("@everyone hello"), ["claude", "codex", "gemini", "grok"]);
  assert.deepEqual(ids("mail me at me@claude.com"), []);
  assert.deepEqual(ids("@Claudette is not Claude"), []);
});

test("Codex's answer: session id from its events, text from its answer file", () => {
  const events = [
    JSON.stringify({ type: "thread.started", thread_id: "abc-123" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "from events" } }),
  ].join("\n");
  assert.deepEqual(codexAdapter.parse(events, "from file\n", null), { text: "from file\n", session: "abc-123", usage: null });
  assert.equal(codexAdapter.parse(events, null, null).text, "from events");
  const resume = codexAdapter.args({ session: "abc-123", outFile: "x.txt", pictures: ["a.png"] });
  assert.deepEqual([resume.indexOf("resume") > 0, resume.slice(-2)], [true, ["abc-123", "-"]]);
  assert.deepEqual(resume.slice(resume.indexOf("resume") + 1, resume.indexOf("resume") + 3), ["--image", "a.png"]);
});

test("Claude's answer: an error it reports is shown as it is", () => {
  assert.equal(claudeAdapter.parse('{"result":"hi","session_id":"s1"}').text, "hi");
  assert.throws(() => claudeAdapter.parse('{"is_error":true,"result":"Credit balance is too low"}'), /Credit balance/);
});

// ---------- the whole chat, with stand-in AIs ----------

function fakeAgents(mode) {
  // (the stand-ins are Claude and Codex; Gemini and Grok are set up only in the tests that give them a mode)
  return AGENTS.map((a) =>
    a.adapter && (["claude", "codex"].includes(a.id) || mode?.[a.id])
      ? {
          ...a,
          exe: process.execPath,
          modelArgs: null, // (so Claude's models have no version, except in the test about that)
          adapter: { ...claudeAdapter, args: ({ session, isNew, fork, model, effort }) => [FAKE, a.name, typeof mode === "object" ? mode[a.id] : mode, isNew ? "new" : fork ? "fork" : "resume", session, model ?? "-", effort ?? "-"] },
        }
      : { ...a, exe: null },
  );
}

async function start(mode, options = {}) {
  const home = options.home ?? fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  const agents = options.agents ?? fakeAgents(mode);
  // (plan limits: a stand-in, so the tests never run the real tools)
  const app = createApp({ home, limitsReader: async () => ({ unavailable: "test", at: Date.now() }), toolUpdater: { check: async () => null }, ...options, agents });
  const port = await app.listen(0);
  const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  const secret = page.match(/name="crosstalk-secret" content="([0-9a-f]+)"/)[1];
  const send = (text, extra = {}) =>
    fetch(`http://127.0.0.1:${port}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": secret, ...extra },
      body: JSON.stringify({ text }),
    });
  // (the tests talk in the General room unless they say otherwise; state() shows that room's messages and folders)
  const state = async (room = "general") => {
    const s = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
    const r = s.rooms.find((x) => x.id === room);
    return { ...s, messages: r?.messages ?? [], shared: r?.shared ?? [], activity: r?.activity ?? {} };
  };
  const until = async (check, ms = 8000, room = "general") => {
    const end = Date.now() + ms;
    for (;;) {
      const s = await state(room);
      if (check(s)) return s;
      if (Date.now() > end) throw new Error(`timed out; messages: ${JSON.stringify(s.messages.map((m) => [m.from, m.text]))}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const stop = async () => {
    await app.close();
    if (!options.keepHome) fs.rmSync(home, { recursive: true, force: true });
  };
  const post = (route, body) =>
    fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": secret },
      body: JSON.stringify(body),
    });
  return { port, secret, send, post, state, until, stop, home };
}

test("Local AI is a coming-soon note below Grok, separate from the available AIs", async () => {
  const t = await start("echo");
  try {
    const page = await (await fetch(`http://127.0.0.1:${t.port}/`)).text();
    const note = page.match(/<ul id="agents"[^>]*><\/ul>\s*(.*?)<div id="shared-box"/s)?.[1] ?? "";
    assert.match(note, /Local AI.*Coming soon/s);
    assert.doesNotMatch(note, /<button|<a\b|tabindex|onclick/);
    assert.deepEqual((await t.state()).agents.map((a) => a.id), ["claude", "codex", "gemini", "grok"]);
  } finally {
    await t.stop();
  }
});

test("Midnight keeps room actions, AI controls and the composer reachable from their own panels", async () => {
  const t = await start("echo");
  try {
    const page = await (await fetch(`http://127.0.0.1:${t.port}/`)).text();
    const ids = [...page.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, "each control has one target");
    for (const [id, controls] of Object.entries({
      navigation: ["search", "new-room", "projects", "rooms", "files-button", "pins-button", "settings", "support", "follow-x"],
      people: ["agents", "shared-box", "recent-files", "compact-all", "pause"],
      "room-actions": ["room-rules", "project-button", "export", "delete-room"],
      composer: ["text", "attach", "mention-toggle", "chips", "mic", "call", "send"],
    })) {
      const section = page.match(new RegExp(`<(aside|form|nav) id="${id}"[^>]*>(.*?)</\\1>`, "s"))?.[2];
      for (const name of controls) assert.ok(section?.includes(`id="${name}"`), `${name} in ${id}`);
      if (id !== "composer") assert.ok(page.includes(`aria-controls="${id}"`), `toggle for ${id}`);
    }
    assert.match(page, /Settings<\/button>\s*<a id="support"[^>]*href="https:\/\/buymeacoffee\.com\/techgeekanthony"/);
    assert.match(page, /<button id="feedback"[^>]*>(?:(?!<button)[\s\S])*<\/button>\s*<button type="button" id="team-switch"/); // (in plain sight, not in the menu)
    assert.match(page, /Support The Project<\/span><\/a>\s*<a id="follow-x"[^>]*href="https:\/\/x\.com\/CrossTalkAI" target="_blank" rel="noopener noreferrer"[^>]*><svg class="x-logo"/);
  } finally {
    await t.stop();
  }
});

test("Memory and work board controls are reachable in the sidebar, project panel and Settings", async () => {
  const t = await start("echo");
  try {
    const page = await (await fetch(`http://127.0.0.1:${t.port}/`)).text();
    for (const [id, controls] of [
      ["people", ["open-memory", "open-board", "memory-badge"]],
      ["project-panel", ["manage-memory", "project-board"]],
      ["settings-dialog", ["memory-mode", "share-activity"]],
      ["team-dialog", ["team-notes", "team-review", "team-board", "team-content"]],
    ]) {
      const part = page.match(new RegExp(`<(aside|dialog) id="${id}"[^>]*>(.*?)</\\1>`, "s"))?.[2];
      for (const key of controls) assert.ok(part?.includes(`id="${key}"`), `${key} in ${id}`);
    }
    assert.match(page, /data-tab="memory"/);
    assert.match(page, /data-pane="memory"/);
  } finally {
    await t.stop();
  }
});

test("Review saves only selected suggestions, preserves their original indices and checks for newer edits", () => {
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const ui = {};
  runInNewContext(source.slice(source.indexOf("function reviewDecision("), source.indexOf("function reviewSuggestion(")), ui);
  const proposal = { id: "p", ops: [
    { op: "add" },
    { op: "update", scope: "room", targetId: "x", previousText: "old" },
    { op: "remove", scope: "all", targetId: "y", previousText: "forget" },
    { op: "add" },
  ] };
  const r = { id: "r", memory: [{ id: "x", text: "old" }] };
  const notes = [{ id: "y", text: "forget" }];
  const choices = [null, { text: "updated" }, {}, { text: "added", scope: "all", category: "you" }];
  const build = () => ui.reviewDecision(r, notes, proposal, choices, "ask");
  assert.deepEqual(JSON.parse(JSON.stringify(build())), {
    room: "r", id: "p", mode: "ask", decision: "approve", selected: [1, 2, 3],
    overrides: { 1: choices[1], 3: choices[3] },
  });
  r.memory[0].text = "edited later";
  assert.throws(build, /changed/);
  choices[1] = null;
  notes.length = 0;
  assert.throws(build, /changed/);
  choices.fill(null);
  assert.throws(build, /Select/);
});

test("Work board only includes recent activity from other sharing rooms when both sides allow it", () => {
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const ui = {};
  runInNewContext(source.slice(source.indexOf("function sharedWork("), source.indexOf("function boardToggle(")), ui);
  const recent = { at: Date.now(), summary: "drafted" };
  const r = { id: "here", workLog: { claude: recent } };
  const other = { id: "there", name: "Other", muted: ["grok"], workLog: { codex: recent, grok: recent, gemini: { at: 1 } } };
  const rooms = [r, other, { ...other, id: "hidden", private: true }];
  assert.equal(ui.sharedWork(r, rooms, true).length, 1);
  assert.equal(ui.sharedWork(r, rooms, true)[0].agent, "codex");
  assert.equal(ui.sharedWork(r, rooms, false).length, 0);
  assert.equal(ui.sharedWork({ ...r, private: true }, rooms, true).length, 0);
});

test("Recent files follows the room, skips folders and opens the newest copy of each attachment", () => {
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const files = [], opened = [], section = {};
  const list = { replaceChildren: () => (files.length = 0), append: (item) => files.push(item) };
  const ui = {
    $: (id) => (id === "recent-list" ? list : section),
    el: () => ({ append() {} }), smallTeam: { matches: false },
    viewers: { showing: () => true }, openDoc: (a) => opened.push(a.name),
    openModel: (a) => opened.push(a.name), showInChat: (m) => opened.push([m.room, m.message]),
  };
  runInNewContext(source.slice(source.indexOf("function drawRecent("), source.indexOf("function drawRooms(")), ui);
  const picture = { id: "p", kind: "picture", name: "sky.png" };
  ui.drawRecent({ id: "harbor", messages: [
    { id: "first", attachments: [picture, { id: "a", kind: "file", name: "old.txt" }] },
    { id: "second", attachments: [{ id: "b", kind: "model", name: "train.obj" }] },
    { id: "last", attachments: [{ kind: "folder" }, picture, { id: "c", kind: "file", name: "map.html" }] },
  ] });
  assert.deepEqual(files.map((f) => f.title), ["sky.png", "map.html", "train.obj"]);
  files.forEach((f) => f.onclick());
  assert.deepEqual(opened, [["harbor", "last"], "map.html", "train.obj"]);
  ui.drawRecent({ id: "other", messages: [] });
  assert.equal(files.length, 0);
  assert.equal(section.hidden, true);
});

test("the header Teamwork switch only changes the current room and recovers if saving fails", async () => {
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const button = {}, errors = [], requests = [];
  let current = { id: "a", team: true };
  const ui = {
    $: () => button, room: () => current, showError: (e) => errors.push(e),
    call: async (url, body) => {
      requests.push([url, { ...body }]);
      if (body.room === "b") throw Error("Could not save");
    },
  };
  runInNewContext(source.slice(source.indexOf('$("team-switch").onclick'), source.indexOf("function disclosure(")), ui);
  const first = button.onclick();
  assert.ok(button.disabled);
  current = { id: "b", team: false };
  await first;
  await button.onclick();
  assert.deepEqual(requests, [
    ["/api/room-team", { room: "a", team: false }],
    ["/api/room-team", { room: "b", team: true }],
  ]);
  assert.deepEqual(errors, ["Could not save"]);
  assert.equal(button.disabled, false);
});

test("closing finishes even while a browser keeps an idle connection open", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  const app = createApp({ home, agents: fakeAgents("echo"), limitsReader: async () => ({ unavailable: "test", at: Date.now() }), toolUpdater: { check: async () => null } });
  const port = await app.listen(0);
  // (like the desktop app's browser: one request, then the connection is kept open, idle)
  const agent = new http.Agent({ keepAlive: true });
  await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port, path: "/api/state", agent }, (res) => res.resume().on("end", resolve)).on("error", reject));
  try {
    const closed = await Promise.race([app.close().then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
    assert.equal(closed, true, "close() waited on the idle connection");
  } finally {
    agent.destroy();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("desktop settings: the close button setting is saved, and Quit CrossTalk asks the app to quit", async () => {
  let saved = { startWithWindows: true, startMinimized: false, closeMinimizes: true, installed: true };
  let quits = 0;
  const desktop = { state: () => saved, set: (c) => (saved = { ...saved, ...c }), quit: () => quits++ };
  const t = await start("echo", { desktop });
  try {
    assert.equal((await t.state()).desktop.closeMinimizes, true);
    assert.equal((await t.post("/api/desktop", { closeMinimizes: false })).status, 200);
    assert.equal((await t.state()).desktop.closeMinimizes, false);
    assert.equal((await t.post("/api/quit", {})).status, 200);
    assert.equal(quits, 1);
  } finally {
    await t.stop();
  }
  // (npm start has no desktop app to quit)
  const plain = await start("echo");
  try {
    assert.equal((await plain.post("/api/quit", {})).status, 400);
  } finally {
    await plain.stop();
  }
});

test("changing a setting keeps the desktop app's update choice in the same file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ autoUpdate: false }));
  const t = await start("echo", { home });
  try {
    assert.equal((await t.post("/api/settings", { alerts: { at: 60 } })).status, 200);
    const saved = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8"));
    assert.equal(saved.autoUpdate, false);
    assert.equal(saved.alerts.at, 60);
  } finally {
    await t.stop();
  }
});

test("natural voices: a WAV file comes back for what's read, and the voices are listed", async () => {
  // (a stand-in for Kokoro: the real one downloads a model)
  const asked = [];
  const speech = {
    state: () => ({ status: "ready", progress: 100, error: null, device: "cpu" }),
    load: async () => {},
    speak: async (text, voice, speed) => (asked.push([text, voice, speed]), wav(new Float32Array([0, 0.5, -0.5, 1]), 24000)),
  };
  const t = await start("echo", { speech });
  try {
    const s = await t.state();
    assert.equal(s.speech.voices[0].id, "af_heart");
    assert.ok(s.speech.voices.every((v) => /^[ab][fm]_/.test(v.id)), "English voices only");
    const res = await t.post("/api/speak", { text: "Hello there.", voice: "bf_emma", speed: 1.15 });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "audio/wav");
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.readUInt32LE(24), 24000);
    assert.equal(bytes.length, 44 + 4 * 2);
    assert.equal(bytes.readInt16LE(44 + 3 * 2), 32767);
    assert.deepEqual(asked, [["Hello there.", "bf_emma", 1.15]]);
    // (only the CrossTalk window can ask)
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/api/speak`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);
  } finally {
    await t.stop();
  }
  assert.equal(NATURAL_VOICES.length, new Set(NATURAL_VOICES.map((v) => v.id)).size);
});

test("an @mentioned AI answers in the chat, and carries on the same session next time", async () => {
  const t = await start("echo");
  try {
    assert.equal((await t.send("@Claude hello there")).status, 200);
    let s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.equal(s.messages.at(-1).text, "Claude heard: [Owner] @Claude hello there");
    assert.equal(s.messages.filter((m) => m.from === "codex").length, 0, "Codex wasn't mentioned, so it stays quiet");

    await t.send("and @Claude again");
    s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    assert.equal(s.messages.at(-1).text, "Claude heard: [Owner] and @Claude again");
    const saved = JSON.parse(fs.readFileSync(path.join(t.home, "rooms", "general", "chat.json"), "utf8"));
    assert.match(saved.sessions.claude.session, /^[0-9a-f-]{36}$/);
  } finally {
    await t.stop();
  }
});

test("AIs can wake each other, but only 3 times in a row before CrossTalk waits for the owner", async () => {
  const t = await start("pingpong");
  try {
    await t.send("@Claude start");
    const s = await t.until((s) => s.messages.some((m) => m.from === "system"));
    await new Promise((r) => setTimeout(r, 400)); // (nothing more should come)
    const after = await t.state();
    const ai = after.messages.filter((m) => m.from === "claude" || m.from === "codex");
    assert.deepEqual(ai.map((m) => m.from), ["claude", "codex", "claude"]);
    assert.match(s.messages.at(-1).text, /3 times in a row/);
    assert.equal(after.messages.length, s.messages.length);
  } finally {
    await t.stop();
  }
});

test("an AI that's already answering isn't woken again by another AI's @mention", async () => {
  const t = await start({ claude: "nudge", codex: "slow" });
  try {
    await t.send("@Claude and @Codex, hello");
    await t.until((s) => s.messages.some((m) => m.from === "codex"));
    await new Promise((r) => setTimeout(r, 900)); // (time for a second Codex answer, if one were coming)
    const s = await t.state();
    assert.equal(s.messages.filter((m) => m.from === "codex").length, 1, JSON.stringify(s.messages.map((m) => [m.from, m.text])));
    assert.equal(s.messages.filter((m) => m.from === "claude").length, 1);

    // ...but once it's done, another AI's @mention wakes it as usual.
    await t.send("@Claude say it again");
    await t.until((s) => s.messages.filter((m) => m.from === "codex").length === 2);
  } finally {
    await t.stop();
  }
});

test("an AI that fails shows why, and one that isn't set up says so", async () => {
  const t = await start({ claude: "fail", codex: "echo" });
  try {
    await t.send("@Claude and @Grok, hi");
    const s = await t.until((s) => s.messages.filter((m) => m.from === "system").length === 2);
    const notes = s.messages.filter((m) => m.from === "system").map((m) => m.text).join("\n");
    assert.match(notes, /Claude couldn't answer: The network went away/);
    assert.match(notes, /Grok isn't set up on this PC yet\. Click Connect next to Grok to add it\./);
    assert.equal(s.activity.claude, "error");
  } finally {
    await t.stop();
  }
});

test("while paused, @mentions don't wake anyone", async () => {
  const t = await start("echo");
  try {
    const pause = await fetch(`http://127.0.0.1:${t.port}/api/pause`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": t.secret },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pause.status, 200);
    await t.send("@Claude are you there?");
    await new Promise((r) => setTimeout(r, 500));
    const s = await t.state();
    assert.equal(s.paused, true);
    assert.deepEqual(s.messages.map((m) => m.from), ["owner"]);
  } finally {
    await t.stop();
  }
});

test("pause and resume cancels a turn still starting and its waiting teammate", async (test) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-starting-"));
  const agents = fakeAgents("save");
  const started = [];
  for (const a of agents.filter((a) => a.exe)) {
    const args = a.adapter.args;
    a.adapter.args = (options) => (started.push(a.id), args(options));
  }
  // Hold the folder scan before CrossTalk has a running tool it can stop.
  let release;
  const read = fs.promises.readdir;
  test.mock.method(fs.promises, "readdir", async (p, options) => {
    if (p === dir && !release) await new Promise((resolve) => (release = resolve));
    return read(p, options);
  });
  const t = await start(null, { agents, pickFolder: async () => dir });
  try {
    const { path: folder } = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { folder, access: "both", team: false })).json();
    await t.post("/api/send", { room, text: "@Claude @Codex go" });
    await t.until((s) => release && s.activity.codex === "waiting", 5000, room);
    await t.post("/api/pause", { paused: true });
    await t.post("/api/pause", { paused: false });
    release();
    await quietFor(300);
    assert.deepEqual(started, []);
    assert.deepEqual(fs.readdirSync(dir), []);
    await t.post("/api/send", { room, text: "@Codex new job" });
    await t.until((s) => s.messages.some((m) => m.from === "codex"), 5000, room);
    assert.deepEqual(started, ["codex"]);
  } finally {
    release?.();
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("pause and resume discards a late answer, its files, a queued compact and follow-up", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-paused-"));
  const agents = fakeAgents("echo");
  let finish;
  let replies = 0;
  agents[0].adapter.parse = (...args) => {
    const out = claudeAdapter.parse(...args);
    if (++replies !== 2) return out;
    return new Promise((resolve) => (finish = () => resolve({ ...out, text: "Late\n```save:late.txt\nlate\n```" })));
  };
  const t = await start(null, { agents, pickFolder: async () => dir });
  try {
    const { path: folder } = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { folder, access: "both", team: false })).json();
    const send = (text) => t.post("/api/send", { room, text: "@Claude " + text });
    await send("hello");
    await t.until((s) => s.messages.some((m) => m.from === "claude"), 5000, room);
    await send("save it");
    await t.until(() => finish, 5000, room);
    assert.equal((await t.post("/api/compact", { room, id: "claude" })).status, 200);
    await send("more");
    await t.post("/api/pause", { paused: true });
    await t.post("/api/pause", { paused: false });
    finish();
    await quietFor(500);
    assert.equal(fs.existsSync(path.join(dir, "late.txt")), false);
    assert.equal(replies, 2);
    assert.equal((await t.state(room)).messages.at(-1).text, "@Claude more");
    await send("new job");
    await t.until((s) => s.messages.some((m) => m.from === "claude" && m.text.includes("new job")), 5000, room);
    assert.equal(replies, 3);
  } finally {
    finish?.();
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("only CrossTalk's own window can write: no secret, another website, or another address is turned away", async () => {
  const t = await start("echo");
  try {
    assert.equal((await t.send("hi", { "X-Crosstalk-Secret": "wrong" })).status, 403);
    assert.equal((await t.send("hi", { Origin: "https://evil.example" })).status, 403);
    const viaOtherName = await new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: t.port, path: "/api/state", headers: { Host: `evil.example:${t.port}` } }, (res) => resolve(res.statusCode));
      req.end();
    });
    assert.equal(viaOtherName, 403);
    assert.equal((await t.state()).messages.length, 0);
    assert.equal((await t.send("x".repeat(9000))).status, 400);
  } finally {
    await t.stop();
  }
});

// ---------- Connect ----------

test("a sign-in check reads the tool's answer (signed in, or not)", async () => {
  assert.equal(await isSignedIn({ exe: process.execPath, statusArgs: [FAKE, "Claude", "status-in"] }), true);
  assert.equal(await isSignedIn({ exe: process.execPath, statusArgs: [FAKE, "Claude", "status-out"] }), false);
  assert.equal(await isSignedIn({ exe: path.join(os.tmpdir(), "no-such-tool.exe"), statusArgs: [] }), false);
});

test("Connect installs a missing AI, has the user sign in, and then it's ready", async () => {
  const agents = fakeAgents("echo");
  const claude = agents.find((a) => a.id === "claude");
  const realExe = claude.exe;
  claude.exe = null; // (not installed yet)
  let signedIn = false;
  const steps = [];
  const connector = {
    install: async (a) => steps.push(`install ${a.id}`),
    locate: async () => realExe,
    signedIn: async () => signedIn,
    signIn: async () => {
      steps.push("sign in");
      signedIn = true;
    },
  };
  const t = await start(null, { agents, connector });
  try {
    assert.equal((await t.state()).agents.find((a) => a.id === "claude").status, "missing");
    await t.send("@Claude hi");
    let s = await t.until((s) => s.messages.some((m) => m.from === "system"));
    assert.match(s.messages.at(-1).text, /Click Connect next to Claude/);

    assert.equal((await t.post("/api/connect", { id: "claude" })).status, 200);
    s = await t.until((s) => s.agents.find((a) => a.id === "claude").status === "ready");
    assert.deepEqual(steps, ["install claude", "sign in"]);

    await t.send("@Claude are you there now?");
    s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.match(s.messages.at(-1).text, /Claude heard/);
  } finally {
    await t.stop();
  }
});

test("when connecting fails, the window shows why (and a Try again)", async () => {
  const agents = fakeAgents("echo");
  agents.find((a) => a.id === "codex").exe = null;
  const connector = {
    install: async () => {
      throw new Error("there's no way to install it on this PC yet");
    },
    locate: async () => null,
    signedIn: async () => false,
    signIn: async () => {},
  };
  const t = await start(null, { agents, connector });
  try {
    await t.post("/api/connect", { id: "codex" });
    const s = await t.until((s) => s.agents.find((a) => a.id === "codex").error);
    const codex = s.agents.find((a) => a.id === "codex");
    assert.match(codex.error, /Couldn't connect Codex: there's no way to install it/);
    assert.equal(codex.status, "missing");
    assert.equal((await t.post("/api/connect", { id: "nobody" })).status, 400, "an AI CrossTalk doesn't know can't be connected");
  } finally {
    await t.stop();
  }
});

test("an AI that's signed out asks for Connect instead of failing", async () => {
  const agents = fakeAgents("echo");
  agents.find((a) => a.id === "claude").signedIn = false;
  const t = await start(null, { agents });
  try {
    assert.equal((await t.state()).agents.find((a) => a.id === "claude").status, "signin");
    await t.send("@Claude hello");
    const s = await t.until((s) => s.messages.some((m) => m.from === "system"));
    assert.match(s.messages.at(-1).text, /Claude isn't signed in/);
  } finally {
    await t.stop();
  }
});

// ---------- pictures, files and folders ----------

test("a picture attached in the window is sent with the message, shown, and handed to the AI", async () => {
  const t = await start("echo");
  try {
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const up = await fetch(`http://127.0.0.1:${t.port}/api/upload`, {
      method: "POST",
      headers: { "X-Crosstalk-Secret": t.secret, "X-File-Name": encodeURIComponent("my cat?.png") },
      body: png,
    });
    assert.equal(up.status, 200);
    const meta = await up.json();
    assert.deepEqual([meta.kind, meta.name, meta.size], ["picture", "my cat_.png", 8]);

    assert.equal((await t.post("/api/send", { text: "@Claude look", attachments: [{ id: meta.id }] })).status, 200);
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.equal(s.messages[0].attachments[0].id, meta.id);
    assert.match(s.messages.at(-1).text, /Attached picture: my cat_\.png \(8 bytes\) at .*my cat_\.png\]$/);

    const file = await fetch(`http://127.0.0.1:${t.port}/files/${meta.id}/${encodeURIComponent(meta.name)}`);
    assert.equal(file.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/files/${meta.id}/other.png`)).status, 404);
    assert.equal((await t.post("/api/send", { text: "again", attachments: [{ id: meta.id }] })).status, 400, "an attachment is sent once");
  } finally {
    await t.stop();
  }
});

test("a message checks every attachment before sending and includes files after the twentieth", async () => {
  const t = await start("echo");
  try {
    const attachments = [];
    for (let n = 1; n <= 21; n++) {
      const up = await fetch(`http://127.0.0.1:${t.port}/api/upload`, {
        method: "POST", headers: { "X-Crosstalk-Secret": t.secret, "X-File-Name": `part-${n}.txt` }, body: "sample",
      });
      assert.equal(up.status, 200);
      attachments.push({ id: (await up.json()).id });
    }
    const send = (files) => t.post("/api/send", { text: "@Claude read these", attachments: files });
    const bad = await send([...attachments, { id: "missing" }]);
    if (bad.ok) await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.equal(bad.status, 400);
    assert.equal((await t.state()).messages.length, 0);
    assert.equal((await send(attachments)).status, 200);
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.deepEqual(s.messages[0].attachments.map((a) => a.id), attachments.map((a) => a.id));
    assert.match(s.messages.at(-1).text, /Attached file: part-21.txt/);
  } finally {
    await t.stop();
  }
});

async function uploadText(t, name) {
  const res = await fetch(`http://127.0.0.1:${t.port}/api/upload`, {
    method: "POST", headers: { "X-Crosstalk-Secret": t.secret, "X-File-Name": name }, body: name,
  });
  assert.equal(res.status, 200);
  return res.json();
}

test("restoring a backup keeps unsent attachments available without backing them up", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-unsent-"));
  let pick = dir;
  const t = await start("echo", { pickFolder: async () => pick });
  try {
    const base = `http://127.0.0.1:${t.port}`;
    const send = (file) => t.post("/api/send", { text: "@Claude read this", attachments: [{ id: file.id }] });
    const saved = (home, a) => path.join(home, "files", a.id, a.name);
    const kept = await uploadText(t, "kept.txt");
    await send(kept);
    await t.until((s) => s.messages.some((m) => m.from === "claude"));
    pick = (await (await t.post("/api/backup", {})).json()).saved;
    const later = await uploadText(t, "later.txt");
    await send(later);
    await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    const pending = await uploadText(t, "pending.txt");
    const { restored, safety } = await (await t.post("/api/restore", {})).json();
    assert.ok(restored);
    assert.ok(!fs.existsSync(saved(safety, pending)));
    assert.ok(fs.existsSync(saved(t.home, kept)) && !fs.existsSync(saved(t.home, later)));
    assert.equal((await send(pending)).status, 200);
    const s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    assert.match(s.messages.at(-1).text, /Attached file: pending.txt/);
    const download = await fetch(`${base}/files/${pending.id}/${pending.name}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "pending.txt");
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing upload on disk blocks the whole send and leaves other attachments ready", async () => {
  const t = await start(null, { agents: [] });
  try {
    const good = await uploadText(t, "good.txt");
    const gone = await uploadText(t, "gone.txt");
    fs.unlinkSync(path.join(t.home, "files", gone.id, gone.name));
    const res = await t.post("/api/send", { attachments: [good, gone] });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Attach it again/);
    assert.deepEqual((await t.state()).messages, []);
    assert.equal((await t.post("/api/send", { attachments: [good] })).status, 200);
  } finally {
    await t.stop();
  }
});

test("files that aren't pictures only download (an SVG or web page can't run in the window)", async () => {
  const t = await start("echo");
  try {
    const up = await (
      await fetch(`http://127.0.0.1:${t.port}/api/upload`, { method: "POST", headers: { "X-Crosstalk-Secret": t.secret, "X-File-Name": "x.svg" }, body: "<svg onload=alert(1)>" })
    ).json();
    assert.equal(up.kind, "file");
    const res = await fetch(`http://127.0.0.1:${t.port}/files/${up.id}/x.svg`);
    assert.equal(res.headers.get("content-type"), "application/octet-stream");
    assert.match(res.headers.get("content-disposition"), /^attachment/);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/api/upload`, { method: "POST", headers: { "X-File-Name": "a.txt" }, body: "hi" })).status, 403, "needs the window's secret");
  } finally {
    await t.stop();
  }
});

test("a folder picked in the folder picker is shared until the owner stops sharing it", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-shared-"));
  const t = await start("echo", { pickFolder: async () => folder });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    assert.equal(picked.path, path.resolve(folder));
    assert.equal((await t.post("/api/send", { text: "", attachments: [{ kind: "folder", path: "C:\\Windows" }] })).status, 400, "only a picked folder can be shared");

    await t.post("/api/send", { text: "@Claude see this folder", attachments: [{ kind: "folder", path: picked.path }] });
    let s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.deepEqual(s.shared.map((f) => f.path), [picked.path]);
    assert.match(s.messages.at(-1).text, /Shared folder: /);

    await t.post("/api/unshare", { path: picked.path });
    s = await t.state();
    assert.deepEqual(s.shared, []);
    assert.match(s.messages.at(-1).text, /Stopped sharing/);
  } finally {
    await t.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("closing the folder picker without choosing shares nothing", async () => {
  const t = await start("echo", { pickFolder: async () => null });
  try {
    assert.deepEqual(await (await t.post("/api/pick-folder", {})).json(), { cancelled: true });
  } finally {
    await t.stop();
  }
});

// ---------- dictation ----------

test("dictation: a recording goes to Whisper with the window's language, and the words come back", async () => {
  const heard = [];
  const voice = {
    state: () => ({ status: "ready", progress: 100 }),
    load: async () => {},
    transcribe: async (samples, language) => {
      heard.push([samples.length, samples[1], language]);
      return "Hello there.";
    },
  };
  const t = await start("echo", { voice });
  try {
    const samples = new Float32Array([0, 0.5, -0.25]);
    const res = await fetch(`http://127.0.0.1:${t.port}/api/transcribe?lang=es`, {
      method: "POST",
      headers: { "X-Crosstalk-Secret": t.secret },
      body: Buffer.from(samples.buffer),
    });
    assert.deepEqual(await res.json(), { text: "Hello there." });
    assert.deepEqual(heard, [[3, 0.5, "es"]]);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/api/transcribe`, { method: "POST", body: "x" })).status, 403, "needs the window's secret");
    assert.equal((await t.state()).voice.status, "ready");
  } finally {
    await t.stop();
  }
});

test("dictation: Whisper's well-known 'heard in silence' phrases are dropped, real words kept", () => {
  assert.equal(cleanUp(" Thank you. "), "");
  assert.equal(cleanUp("Thanks for watching!"), "");
  assert.equal(cleanUp("you"), "");
  assert.equal(cleanUp("Thank you, Claude, that fixed it."), "Thank you, Claude, that fixed it.");
});

// ---------- rooms ----------

test("the chat from before rooms becomes the General room", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  fs.writeFileSync(path.join(home, "chat.json"), JSON.stringify({ messages: [{ id: "a1", from: "owner", text: "an old message", at: 1, hop: 0 }], sessions: {}, shared: [] }));
  const t = await start("echo", { home });
  try {
    const s = await t.state();
    assert.deepEqual(s.rooms.map((r) => r.name), ["General"]);
    assert.equal(s.messages[0].text, "an old message");
    assert.equal(fs.existsSync(path.join(home, "chat.json")), false);
  } finally {
    await t.stop();
  }
});

test("a project room: its own chat, the AIs work inside its folder and Claude gets its CLAUDE.md", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-project-"));
  fs.writeFileSync(path.join(folder, "CLAUDE.md"), "Always say BANANA.");
  const t = await start({ claude: "echo", codex: "where" }, { pickFolder: async () => folder });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    assert.equal((await t.post("/api/rooms/create", { name: "", folder: "C:\\Windows" })).status, 400, "only a picked folder");
    const { id } = await (await t.post("/api/rooms/create", { name: "", folder: picked.path })).json();
    let s = await t.state(id);
    const room = s.rooms.find((r) => r.id === id);
    assert.equal(room.name, path.basename(folder));
    assert.match(room.messages[0].text, /Project room for/);

    await t.post("/api/send", { room: id, text: "@Claude and @Codex hi" });
    s = await t.until((s) => s.messages.filter((m) => m.from !== "owner" && m.from !== "system").length === 2, 8000, id);
    assert.match(s.messages.find((m) => m.from === "claude").text, /\[rules\]$/);
    assert.equal(fs.realpathSync(s.messages.find((m) => m.from === "codex").text.slice(5)), fs.realpathSync(folder));
    assert.equal((await t.state()).messages.length, 0, "General stays empty");
  } finally {
    await t.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("a project room can carry on a Claude Code conversation (as a copy), and Claude catches the others up", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-project-"));
  const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-claude-"));
  const conv = "11111111-2222-3333-4444-555555555555";
  const projectDir = path.join(claudeDir, "projects", path.resolve(folder).replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${conv}.jsonl`), [JSON.stringify({ type: "user", message: { content: "<command>x</command>" } }), JSON.stringify({ type: "user", message: { content: "Build the stock market" } })].join("\n"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  const t = await start("echo", { pickFolder: async () => folder });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { conversations } = await (await t.post("/api/claude-history", { folder: picked.path })).json();
    assert.deepEqual(conversations.map((c) => [c.id, c.title]), [[conv, "Build the stock market"]]);

    const { id } = await (await t.post("/api/rooms/create", { name: "Town", folder: picked.path, claudeSession: conv })).json();
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude"), 8000, id);
    assert.match(s.rooms.find((r) => r.id === id).claudeFrom, /Build the stock market/);
    assert.match(s.messages.find((m) => m.from === "claude").text, /\[catch-up\]/);
    const saved = JSON.parse(fs.readFileSync(path.join(t.home, "rooms", id, "chat.json"), "utf8"));
    assert.equal(saved.sessions.claude.session, `${conv}-copy`, "the room carries on with the copy, never the original");
  } finally {
    await t.stop();
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(claudeDir, { recursive: true, force: true });
  }
});

test("a room can be deleted (only CrossTalk's copy of its chat), but General can't", async () => {
  const t = await start("echo");
  try {
    const { id } = await (await t.post("/api/rooms/create", { name: "Scratch" })).json();
    assert.equal(fs.existsSync(path.join(t.home, "rooms", id, "chat.json")), true);
    assert.equal((await t.post("/api/rooms/delete", { room: "general" })).status, 400);
    assert.equal((await t.post("/api/rooms/delete", { room: id })).status, 200);
    const s = await t.state();
    assert.deepEqual(s.rooms.map((r) => r.id), ["general"]);
    assert.equal(fs.existsSync(path.join(t.home, "rooms", id)), false);
  } finally {
    await t.stop();
  }
});

test("deleting a room removes just its own attachments, including AI documents and their sources", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-room-files-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-project-"));
  const file = (id, name, extra) => {
    fs.mkdirSync(path.join(home, "files", id), { recursive: true });
    fs.writeFileSync(path.join(home, "files", id, name), name);
    return { id, name, kind: "file", ...extra };
  };
  const shared = file("111111111111", "shared.txt");
  const owner = file("222222222222", "mine.txt");
  const made = file("333333333333", "plan.pdf", { made: true, source: "plan.md" });
  file(made.id, made.source);
  fs.writeFileSync(path.join(folder, owner.name), "original");
  fs.writeFileSync(path.join(home, "rooms.json"), JSON.stringify([{ id: "general", name: "General" }, { id: "other", name: "Other", folder }]));
  for (const [id, attachments] of [["general", [shared]], ["other", [shared, owner, made, { kind: "folder", path: folder }]]]) {
    const dir = path.join(home, "rooms", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "chat.json"), JSON.stringify({ messages: [{ id: "m", from: "owner", text: "files", attachments }] }));
  }
  const t = await start(null, { home, agents: [], pickFolder: async () => folder });
  try {
    assert.equal((await t.post("/api/rooms/delete", { room: "other" })).status, 200);
    assert.deepEqual(fs.readdirSync(path.join(home, "files")), [shared.id]);
    assert.equal(fs.readFileSync(path.join(folder, owner.name), "utf8"), "original");
    // An old version left this copy behind. Don't back it up, or delete an unknown file.
    const orphan = file("444444444444", "old.txt");
    const { saved } = await (await t.post("/api/backup", {})).json();
    assert.deepEqual(fs.readdirSync(path.join(saved, "files")), [shared.id]);
    assert.ok(fs.existsSync(path.join(home, "files", orphan.id, orphan.name)));
  } finally {
    await t.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

// ---------- settings and updates ----------

test("Settings shows the version, and update checks go to the installed app's updater (none with npm start)", async () => {
  const calls = [];
  const fakeUpdates = { state: () => ({ available: true, auto: calls.at(-1)?.[1] ?? true, status: "idle" }), check: () => calls.push(["check"]), setAuto: (on) => calls.push(["auto", on]), install: () => calls.push(["install"]) };
  const t = await start("echo", { updates: fakeUpdates, version: "9.9.9" });
  try {
    let s = await t.state();
    assert.equal(s.version, "9.9.9");
    assert.equal(s.updates.auto, true);
    await t.post("/api/updates", { action: "auto", on: false });
    await t.post("/api/updates", { action: "check" });
    await t.post("/api/updates", { action: "install" });
    assert.deepEqual(calls, [["auto", false], ["check"], ["install"]]);
  } finally {
    await t.stop();
  }
  const plain = await start("echo");
  try {
    const s = await plain.state();
    assert.equal(s.updates, null);
    assert.match(s.version, /^\d+\.\d+\.\d+$/);
    assert.equal((await plain.post("/api/updates", { action: "check" })).status, 400);
  } finally {
    await plain.stop();
  }
});

// ---------- exporting a chat ----------

test("a room exports as a transcript for another AI, a web page, or a JSON backup", async () => {
  const t = await start("echo");
  try {
    await t.send("@Claude hi <script>alert(1)</script>");
    await t.until((s) => s.messages.some((m) => m.from === "claude"));
    const get = async (format) => {
      const res = await t.post("/api/export", { room: "general", format });
      return { res, text: await res.text() };
    };
    const md = await get("md");
    assert.match(md.res.headers.get("content-disposition"), /attachment; filename="CrossTalk - General - \d{4}-\d\d-\d\d\.md"/);
    assert.match(md.text, /^# CrossTalk chat: General/);
    assert.match(md.text, /For the AI reading this/);
    assert.match(md.text, /\*\*You\*\* · .*\n\n@Claude hi/);
    assert.match(md.text, /\*\*Claude\*\* · /);
    const html = await get("html");
    assert.match(html.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html.text, /<script>alert/);
    const json = JSON.parse((await get("json")).text);
    assert.equal(json.app, "CrossTalk");
    assert.equal(json.messages[0].text, "@Claude hi <script>alert(1)</script>");
    assert.equal((await get("exe")).res.status, 400);
  } finally {
    await t.stop();
  }
});

// ---------- sounds and videos the AIs make ----------

test("notes an AI writes become a real .wav, and a mistake in them says where", async () => {
  const song = parseSound("tempo 60\npiano vol 50: C4:1 -:1 [E4 G4]:1/2\n---\nsine x2: 300>900:.5");
  assert.equal(song.seconds, 3.5);
  assert.deepEqual(song.notes.map((n) => [n.at, n.long, Math.round(n.from), Math.round(n.to)]), [[0, 1, 262, 262], [2, 0.5, 330, 330], [2, 0.5, 392, 392], [2.5, 0.5, 300, 900], [3, 0.5, 300, 900]]);
  const { left, right } = await renderSound(song, { rate: 8000, long: 2 });
  assert.equal(left.length, 16_000);
  const peak = Math.max(...left.map(Math.abs), ...right.map(Math.abs));
  assert.ok(peak > 0.5 && peak <= 0.9, String(peak));
  const wav = Buffer.from(await makeWav("drums: kick:1 snare:1"));
  assert.equal(wav.toString("latin1", 0, 4) + wav.toString("latin1", 8, 12), "RIFFWAVE");
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  for (const [notes, said] of [["", /no notes/], ["tempo 90\nkazoo: C4:1", /line 2 .*kazoo/], ["piano: H4:1", /line 1 .*H4/], ["piano x200: C4:400", /longer than 3 minutes/], ["piano x200: " + "C4:.01 ".repeat(200), /too many notes/]]) assert.throws(() => parseSound(notes), said);
});

test("a video's size and length stay within what CrossTalk makes, and its .mp4 says where every picture is", () => {
  assert.deepEqual(shapeOf({}), { width: 1280, height: 720, fps: 30, seconds: 8 });
  assert.deepEqual(shapeOf({ width: 99999, height: 99999, fps: 1000, seconds: 9999 }), { width: 1440, height: 1440, fps: 60, seconds: 60 });
  assert.deepEqual(shapeOf({ width: 721, height: NaN, fps: 24, seconds: -1 }), { width: 722, height: 720, fps: 24, seconds: 0.5 });
  const pictures = ["first", "second!", "3rd"].map((s, i) => ({ data: new TextEncoder().encode(s), long: 1000, key: !i }));
  const mp4 = Buffer.from(toMp4([{ video: { width: 64, height: 64, about: Uint8Array.of(1, 2, 3) }, clock: 30_000, samples: pictures }, { sound: { rate: 48_000, bitrate: 1, about: Uint8Array.of(17, 144) }, clock: 48_000, samples: [{ data: new TextEncoder().encode("snd"), long: 1024 }] }]));
  // (every box ends where the next one starts, to the end of the file)
  const names = [];
  for (let at = 0; at < mp4.length; at += mp4.readUInt32BE(at)) names.push(mp4.toString("latin1", at + 4, at + 8));
  assert.deepEqual(names, ["ftyp", "moov", "mdat"]);
  const stco = mp4.indexOf("stco");
  assert.deepEqual(pictures.map((p, i) => mp4.toString("latin1", mp4.readUInt32BE(stco + 12 + i * 4), mp4.readUInt32BE(stco + 12 + i * 4) + p.data.length)), ["first", "second!", "3rd"]);
});

test("an AI's video waits for the window to make it; a window can't put anything else in its place", async () => {
  const t = await start("film");
  try {
    await t.send("@Claude make a film");
    const s = await t.until((s) => s.messages.some((m) => m.from === "system" && /bad\.wav couldn't be made: line 1/.test(m.text)));
    const [film, tune] = s.messages.find((m) => m.from === "claude").attachments;
    assert.deepEqual([film.name, film.source, film.film, film.size], ["party.mp4", "party.js", "waiting", 0]);
    assert.deepEqual([tune.kind, tune.name, tune.source], ["file", "tune.wav", "tune.txt"]);
    const files = async () => (await (await fetch(`http://127.0.0.1:${t.port}/api/files`)).json()).files.map((f) => f.name);
    assert.deepEqual(await files(), ["tune.wav"]);
    // (the frame it's drawn in is closed off from CrossTalk and the internet)
    const frame = await fetch(`http://127.0.0.1:${t.port}/film.html`);
    const rules = frame.headers.get("content-security-policy");
    assert.match(rules, /^sandbox allow-scripts; default-src 'none'/);
    assert.doesNotMatch(rules, /connect-src|allow-same-origin|http/);

    const say = (action, by, more) => t.post("/api/film", { id: film.id, action, by, ...more });
    const made = (by, data, key = t.secret) => fetch(`http://127.0.0.1:${t.port}/api/film-made?${new URLSearchParams({ id: film.id, by, silent: "" })}`, { method: "POST", headers: { "X-Crosstalk-Secret": key }, body: data });
    const mp4 = Buffer.from("\0\0\0\x18ftypisom and the rest", "latin1");
    assert.equal((await made("one", mp4)).status, 409); // (it never said it was making it)
    assert.equal((await say("start", "one")).status, 200);
    assert.equal((await say("start", "two")).status, 409);
    assert.equal((await say("failed", "two", { why: "no" })).status, 409);
    assert.equal((await made("one", mp4, "wrong")).status, 403);
    assert.equal((await made("one", "<h1>not a video</h1>")).status, 400);
    await say("failed", "one", { why: "its code has\na mistake" });
    let a = (await t.state()).messages.find((m) => m.from === "claude").attachments[0];
    assert.deepEqual([a.film, a.why], ["failed", "its code has a mistake"]);
    assert.ok((await t.state()).messages.some((m) => m.from === "system" && m.text === "From Claude: party.mp4 couldn't be made: its code has a mistake"));
    await say("retry");
    await say("start", "two");
    assert.equal((await made("two", mp4)).status, 200);
    a = (await t.state()).messages.find((m) => m.from === "claude").attachments[0];
    assert.deepEqual([a.film, a.size, a.tries], [undefined, mp4.length, undefined]);
    assert.deepEqual((await files()).sort(), ["party.mp4", "tune.wav"]);
    const played = await fetch(`http://127.0.0.1:${t.port}/files/${film.id}/party.mp4`, { headers: { Range: "bytes=4-7" } });
    assert.deepEqual([played.status, played.headers.get("content-type"), await played.text()], [206, "video/mp4", "ftyp"]);
  } finally {
    await t.stop();
  }
});

test("a video that stops the window each time isn't tried forever", async () => {
  const t = await start("film");
  try {
    await t.send("@Claude make a film");
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    const { id } = s.messages.find((m) => m.from === "claude").attachments[0];
    for (const want of [true, true, true, false]) assert.equal((await (await t.post("/api/film", { id, action: "start", by: "one" })).json()).ok, want);
    assert.equal((await t.state()).messages.find((m) => m.from === "claude").attachments[0].film, "failed");
  } finally {
    await t.stop();
  }
});

test("every AI is told how to make a sound or a video: at the start, and again when asked for one", async () => {
  const t = await start("plays");
  try {
    const used = async (text, n) => {
      await t.send(text);
      const s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === n);
      return s.messages.filter((m) => m.from === "claude").at(-1).text;
    };
    assert.match(await used("@Claude hi", 1), /told how/);
    assert.match(await used("@Claude sounds good", 2), /not told/);
    assert.match(await used("@Claude now a video", 3), /told how/);
  } finally {
    await t.stop();
  }
});

// ---------- files the AIs make ----------

test("an AI's file blocks become a picture, a 3D model and a file; the Files list shows them", async () => {
  const t = await start("draw");
  try {
    await t.send("@Claude draw something");
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    const reply = s.messages.find((m) => m.from === "claude");
    assert.equal(reply.text, "Here you go.\n\nThat's all.");
    const [pic, model, file] = reply.attachments;
    assert.deepEqual([pic.kind, pic.name, pic.source], ["picture", "sun.png", "sun.svg"]);
    assert.deepEqual([model.kind, model.name], ["model", "cube.obj"]);
    assert.deepEqual([file.kind, file.name], ["file", "_.._evil name_.csv"]);
    // (saved only inside CrossTalk's files folder)
    for (const a of reply.attachments) assert.ok(fs.existsSync(path.join(t.home, "files", a.id, a.name)));
    const png = await fetch(`http://127.0.0.1:${t.port}/files/${pic.id}/sun.png`);
    assert.equal(png.headers.get("content-type"), "image/png");
    assert.deepEqual([...new Uint8Array(await png.arrayBuffer()).slice(1, 4)], [80, 78, 71]); // "PNG"
    const svg = await fetch(`http://127.0.0.1:${t.port}/files/${pic.id}/sun.svg`);
    assert.match(svg.headers.get("content-disposition"), /^attachment/);
    assert.ok(s.messages.some((m) => m.from === "system" && /broken\.svg couldn't be made/.test(m.text)));

    const { files } = await (await fetch(`http://127.0.0.1:${t.port}/api/files`)).json();
    assert.deepEqual(files.map((f) => [f.name, f.from, f.room]).slice(0, 3), [["sun.png", "claude", "general"], ["cube.obj", "claude", "general"], ["_.._evil name_.csv", "claude", "general"]]);

    const three = await fetch(`http://127.0.0.1:${t.port}/vendor/three/examples/jsm/loaders/OBJLoader.js`);
    assert.match(await three.text(), /from '\/vendor\/three\/build\/three\.module\.js'/);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/vendor/three/../package.json`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/vendor/three/build/three.cjs`)).status, 404);
  } finally {
    await t.stop();
  }
});

// ---------- messages for the whole room ----------

test("a message with no @mention goes to every AI; one with nothing to add stays quiet", async () => {
  const t = await start("quiet");
  try {
    await t.send("what do you all think?");
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude") && !Object.keys(s.activity).length);
    await new Promise((r) => setTimeout(r, 300));
    const after = await t.state();
    assert.deepEqual(after.messages.map((m) => m.from), ["owner", "claude"]); // (Codex's PASS isn't shown)
    assert.deepEqual(after.messages[0].passed, ["codex"]); // (the window says it had nothing to add)
    await t.send("@Codex and you?");
    const later = await t.until((s) => s.messages.some((m) => m.from === "codex"));
    assert.deepEqual(later.messages[0].passed, ["codex"], "an answer to a later message doesn't change that");
    assert.equal(later.messages.find((m) => m.text === "@Codex and you?").passed, undefined);
    assert.match(after.messages[1].text, /Claude heard: \[Owner\] what do you all think\?/);
  } finally {
    await t.stop();
  }
});

test("when the owner greets everyone, every AI is told to answer", async () => {
  const agents = scripted("claude", 'say(/greets everyone[^\\n]*always answer/.test(prompt) ? "told to" : "not told")');
  const t = await start(null, { agents });
  try {
    await t.send("Hi everyone");
    assert.equal((await done(t, "general")).messages.find((m) => m.from === "claude").text, "told to");
  } finally {
    await t.stop();
  }
});

test("an @mention is for that AI only", async () => {
  const t = await start("echo");
  try {
    await t.send("@Codex just you");
    await t.until((s) => s.messages.some((m) => m.from === "codex"));
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual((await t.state()).messages.map((m) => m.from), ["owner", "codex"]);
  } finally {
    await t.stop();
  }
});

// ---------- Gemini (Antigravity) and Grok ----------

test("Grok gets the message from a file, never on the command line, and only tools that read", async () => {
  const args = grokAdapter.args({ session: "11111111-2222-3333-4444-555555555555", isNew: true, promptFile: "C:\\tmp\\m.txt" });
  assert.deepEqual(args.slice(0, 2), ["--prompt-file", "C:\\tmp\\m.txt"]);
  assert.equal(args[args.indexOf("--tools") + 1], "read_file,grep,list_dir");
  for (const off of ["write", "search_replace", "run_terminal_command", "web_fetch", "send_feedback"]) assert.ok(args[args.indexOf("--disallowed-tools") + 1].split(",").includes(off));
  assert.deepEqual(args.filter((x, i) => args[i - 1] === "--deny"), ["Edit", "Write", "Bash", "WebFetch"]);
  assert.ok(!args.includes("--yolo") && !args.includes("--always-approve"));
  assert.ok(!grokAdapter.args({ session: "a", isNew: true, promptFile: "f", readable: ["C:\\x"] }).includes("--add-dir"));
  assert.deepEqual(args.slice(-2), ["--session-id", "11111111-2222-3333-4444-555555555555"]);
  assert.deepEqual(grokAdapter.args({ session: "abc", isNew: false, promptFile: "f" }).slice(-2), ["--resume", "abc"]);
  assert.deepEqual(grokAdapter.parse('{"text":"Hi there","stopReason":"end_turn","sessionId":"s-1","requestId":"r"}\n'), { text: "Hi there", session: "s-1", usage: null });
  assert.deepEqual(grokAdapter.parse('{\n  "type": "result",\n  "is_error": false,\n  "result": "Hello",\n  "session_id": "s-3"\n}\n'), { text: "Hello", session: "s-3", usage: null });
  assert.throws(() => grokAdapter.parse('{"type":"error","message":"Couldn\'t start session: not signed in"}'), /not signed in/);

  // (the message file holds the message while Grok runs, and is gone after)
  const seen = path.join(os.tmpdir(), `crosstalk-test-seen-${Date.now()}.txt`);
  const reader = path.join(os.tmpdir(), `crosstalk-test-reader-${Date.now()}.mjs`);
  fs.writeFileSync(reader, `import fs from "node:fs"; const f = process.argv[process.argv.indexOf("--prompt-file") + 1]; fs.writeFileSync(${JSON.stringify(seen)}, f + "\\n" + fs.readFileSync(f, "utf8")); console.log(JSON.stringify({ text: "ok", sessionId: "s-2" }));`);
  const fake = { name: "Grok", exe: process.execPath, adapter: { ...grokAdapter, args: (o) => [reader, ...grokAdapter.args(o)] } };
  const out = await runAgent(fake, "hello & goodbye \"quoted\"");
  const [file, body] = fs.readFileSync(seen, "utf8").split("\n");
  assert.deepEqual(out, { text: "ok", session: "s-2", usage: null });
  assert.equal(body, 'hello & goodbye "quoted"');
  assert.ok(!fs.existsSync(file));
  fs.rmSync(seen, { force: true });
  fs.rmSync(reader, { force: true });
});

test("Gemini gets the message on its input as JSON, with writing, commands and helper servers denied", () => {
  const args = agyAdapter.args({ readable: ["C:\\proj"] });
  assert.deepEqual(args.slice(0, 4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]), { permissions: { deny: ["write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] } });
  assert.deepEqual(args.slice(-2), ["--add-dir", "C:\\proj"]);
  assert.ok(!args.some((a) => /dangerously|auto/.test(a)));
  assert.deepEqual(agyAdapter.args({ session: "c-9" }).slice(-2), ["--conversation", "c-9"]);
  assert.deepEqual(JSON.parse(agyAdapter.input("hi")), { event: "user", message: { content: "hi" } });
  const stream = [
    '{"event":"init","conversation_id":"c-1"}',
    '{"event":"step_update","text_delta":"Hel"}',
    '{"event":"step_update","text_delta":"lo"}',
    '{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"Hello"}}',
  ].join("\n");
  assert.deepEqual(agyAdapter.parse(stream), { text: "Hello", session: "c-1", usage: null });
  assert.throws(() => agyAdapter.parse('{"event":"result","result":{"status":"ERROR","error":"authentication required"}}'), /authentication required/);
});

test("every message tells an AI which AIs are connected right now", async () => {
  const t = await start("roster");
  try {
    await t.send("@Claude who's here?");
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    const said = s.messages.find((m) => m.from === "claude").text;
    assert.match(said, /^AIs in this room right now: you \(Claude\), Codex\. Any AI not listed can't answer right now/);
    assert.doesNotMatch(said, /Grok|Gemini/);
  } finally {
    await t.stop();
  }
});

// ---------- each AI's model and effort ----------

test("Gemini and Grok offer only their own models, and always name one", async () => {
  const agy = parseAgyModels("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n");
  assert.deepEqual(agy.map((m) => [m.id, m.name, m.efforts]), [["gemini-4-neon", "Gemini 4 Neon", ["low", "high"]]]);
  const grok = parseGrokModels("You are logged in with grok.com.\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6\n  - claude-opus-5-5\n");
  assert.deepEqual(grok.map((m) => m.id), ["grok-4.7", "grok-4.6"]);
  // (nothing picked: still a Gemini / Grok model, never the tool's own choice)
  assert.deepEqual(await runChoice({ id: "gemini" }, {}, agy), { model: "gemini-4-neon-high", effort: null });
  assert.deepEqual(await runChoice({ id: "gemini" }, { model: "gemini-4-neon", effort: "low" }, agy), { model: "gemini-4-neon-low", effort: null });
  assert.deepEqual(await runChoice({ id: "grok" }, null, grok), { model: "grok-4.7", effort: null });
  assert.deepEqual(await runChoice({ id: "grok" }, { model: "grok-4.6", effort: "xhigh" }, grok), { model: "grok-4.6", effort: "xhigh" });
  assert.deepEqual(await runChoice({ id: "grok" }, { model: "claude-opus-5-5" }, grok), { model: "grok-4.7", effort: null });
  assert.equal(validChoice(grok, { model: "claude-opus-5-5" }), false);
  assert.equal(validChoice(grok, { model: "grok-4.6", effort: "ultra" }), false);
  assert.equal(validChoice(grok, { effort: "high" }), true);
});

// (Claude Code's own answer, cut short: which models it has now)
const claudeSays = (models) => `${JSON.stringify({ type: "system" })}\n${JSON.stringify({ type: "control_response", response: { response: { models, account: {} } } })}\n`;
const claudeHas = (version, efforts = ["low", "medium", "high"]) => [FAKE, "Claude", "say", claudeSays(["opus", "sonnet"].map((id) => ({ value: id, resolvedModel: `claude-${id}-${version}`, supportedEffortLevels: efforts })))];

test("models show their version, and Claude's follow the one Claude Code uses now", async () => {
  // (an older Claude Code doesn't say what "sonnet" is)
  const now = parseClaudeModels(claudeSays([
    { value: "default", resolvedModel: "claude-opus-5-6" },
    { value: "opus", resolvedModel: "claude-opus-5-6", supportedEffortLevels: ["low", "high", "--bad"] },
    { value: "fable", resolvedModel: "claude-fable-6", supportedEffortLevels: [] },
    { value: "sonnet", displayName: "Sonnet" },
    { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" },
  ]));
  assert.deepEqual(now.map((m) => [m.id, m.name]), [["opus", "Opus 5.6"], ["fable", "Fable 6"], ["sonnet", "Sonnet"], ["haiku", "Haiku 4.5"]]);
  // (no levels is an answer too; not saying anything about them isn't, unless it does for the others)
  assert.deepEqual(now.map((m) => m.efforts.length), [2, 0, 5, 5]);
  assert.deepEqual(parseClaudeModels(claudeSays([{ value: "opus", supportsEffort: true, supportedEffortLevels: ["low"] }, { value: "haiku", resolvedModel: "claude-haiku-4-5" }])).map((m) => m.efforts.length), [1, 5, 5, 0]);
  for (const nothing of ["error: unknown option\n{broken", claudeSays([]), claudeSays([{ value: "something-new", resolvedModel: "claude-something-1" }]), claudeSays("no")]) assert.deepEqual(parseClaudeModels(nothing), []);
  // (Antigravity leaves the version out of some names)
  assert.deepEqual(parseAgyModels("gemini-4-neon-high\tGemini Neon (High)\ngemini-helium-low\tGemini Helium (Low)\n").map((m) => m.name), ["Gemini 4 Neon", "Gemini Helium"]);

  const agents = fakeAgents("echo");
  const claude = agents.find((a) => a.id === "claude");
  claude.modelArgs = claudeHas("5-5");
  forgetModels("claude");
  const t = await start("echo", { agents });
  const live = new AbortController();
  try {
    const names = async () => (await (await t.post("/api/models", { id: "claude", room: "general" })).json()).models.map((m) => m.name);
    const label = async () => (await (await fetch(`http://127.0.0.1:${t.port}/api/state`)).json()).rooms[0].choices.claude;
    assert.deepEqual(await names(), ["Opus 5.5", "Fable", "Sonnet 5.5", "Haiku"]);
    await t.post("/api/agent-choice", { id: "claude", room: "general", model: "opus", effort: "high" });
    assert.equal(await label(), "Opus 5.5 · High");
    // Claude Code updates itself: the same pick is the newer Opus. Opening the list is enough for every open window to
    // hear about it, without picking it again.
    let heard = "";
    const events = await fetch(`http://127.0.0.1:${t.port}/api/events`, { signal: live.signal });
    (async () => {
      for await (const part of events.body.pipeThrough(new TextDecoderStream())) heard += part;
    })().catch(() => {});
    claude.modelArgs = claudeHas("5-6");
    assert.deepEqual(await names(), ["Opus 5.5", "Fable", "Sonnet 5.5", "Haiku"]); // (looked up a moment ago)
    (await listModels(claude)).at -= 11 * 60_000;
    assert.deepEqual(await names(), ["Opus 5.6", "Fable", "Sonnet 5.6", "Haiku"]);
    for (let i = 0; i < 60 && !heard.includes("Opus 5.6 · High"); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(heard, /Opus 5\.6 · High/);
    // It can't say this time, or says nothing to go by: the list stays as it was.
    for (const args of [[FAKE, "Claude", "fail"], [FAKE, "Claude", "say", claudeSays([])]]) {
      claude.modelArgs = args;
      await listModels(claude, { maxAge: 0 });
      assert.equal(await label(), "Opus 5.6 · High");
    }
    // Asked for twice at once, it's looked up once.
    claude.modelArgs = claudeHas("5-7");
    const [one, two] = await Promise.all([listModels(claude, { maxAge: 0 }), listModels(claude, { maxAge: 0 })]);
    assert.equal(one, two);
    assert.equal(one.models[0].name, "Opus 5.7");
  } finally {
    live.abort();
    await t.stop();
    forgetModels("claude");
  }
});

test("a model or effort that isn't offered anymore: the owner is told, and what's shown is what's used", async () => {
  const agents = fakeAgents({ claude: "model", codex: "model", gemini: "model" });
  const [claude, gemini] = ["claude", "gemini"].map((id) => agents.find((a) => a.id === id));
  claude.modelArgs = claudeHas("5-5", ["low", "high", "max"]);
  gemini.modelArgs = [FAKE, "Gemini", "say", "gemini-4-neon-high\tGemini Neon (High)\n"];
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-codex-"));
  const codexHas = (...models) => fs.writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify({ models: models.map(([slug, visibility]) => ({ slug, display_name: slug.toUpperCase(), visibility, supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], context_window: 272000, max_context_window: 872000 })) }));
  codexHas(["gpt-7", "list"], ["gpt-6", "list"]);
  const all = ["claude", "codex", "gemini"];
  all.forEach(forgetModels);
  const t = await start(null, { agents });
  try {
    await withEnv({ CODEX_HOME: codexHome }, async () => {
      const labels = async () => (await (await fetch(`http://127.0.0.1:${t.port}/api/state`)).json()).rooms[0].choices;
      const answers = async (n, text) => {
        await t.send(text);
        const s = await t.until((s) => all.every((id) => s.messages.filter((m) => m.from === id).length === n));
        return { said: all.map((id) => s.messages.filter((m) => m.from === id).at(-1).text), told: s.messages.filter((m) => m.from === "system").map((m) => m.text) };
      };
      const ask = "@Claude @Codex @Gemini which model?";
      for (const [id, pick] of [["claude", { model: "opus", effort: "max" }], ["codex", { model: "gpt-6", effort: "high", context: 872000 }], ["gemini", { model: "gemini-4-neon", effort: "high" }]]) assert.equal((await t.post("/api/agent-choice", { id, room: "general", ...pick })).status, 200, id);
      assert.deepEqual(await labels(), { claude: "Opus 5.5 · Max", codex: "GPT-6 · High · 872K context", gemini: "Gemini 4 Neon · High" });
      let now = await answers(1, ask);
      assert.deepEqual(now, { said: ["model=opus effort=max", "model=gpt-6 effort=high", "model=gemini-4-neon-high effort=-"], told: [] });
      // Codex stops offering a model: it isn't in the list for others, but where it was picked it stays.
      const again = (id) => listModels(agents.find((a) => a.id === id), { maxAge: 0 });
      const offered = async (id, room) => (await (await t.post("/api/models", { id, room })).json()).models.map((m) => m.id);
      codexHas(["gpt-7", "list"], ["gpt-6", "hide"]);
      await again("codex");
      assert.deepEqual([await offered("codex", "general"), await offered("codex")], [["gpt-7", "gpt-6"], ["gpt-7"]]);
      assert.equal((await t.post("/api/agent-choice", { id: "codex", model: "gpt-6" })).status, 400);
      // All three lose what was picked.
      claude.modelArgs = claudeHas("5-6", ["low", "high"]);
      gemini.modelArgs = [FAKE, "Gemini", "say", "gemini-5-star-low\tGemini Star (Low)\n"];
      codexHas(["gpt-7", "list"]);
      for (const id of all) await again(id);
      assert.deepEqual(await labels(), { claude: "Opus 5.6", codex: "High · 872K context", gemini: "Gemini 5 Star" });
      now = await answers(2, ask);
      assert.deepEqual(now.said, ["model=opus effort=-", "model=- effort=high", "model=gemini-5-star-low effort=-"]);
      assert.deepEqual(now.told.sort(), [
        "Codex doesn't offer GPT-6 anymore, so it answers with its default model here. Click Codex in the AI panel to pick something else.",
        "Gemini doesn't offer Gemini 4 Neon anymore, so it answers with Gemini 5 Star here, with the usual effort. Click Gemini in the AI panel to pick something else.",
        "Opus 5.6 doesn't have the Max effort, so Claude answers with its usual effort here. Click Claude in the AI panel to pick something else.",
      ]);
      // (told once, not with every answer; and the pick is back by itself when it's offered again)
      assert.equal((await answers(3, ask)).told.length, 3);
      claude.modelArgs = claudeHas("5-6", ["low", "high", "max"]);
      await again("claude");
      assert.equal((await labels()).claude, "Opus 5.6 · Max");
      now = await answers(4, ask);
      assert.deepEqual([now.said[0], now.told.length], ["model=opus effort=max", 3]);
    });
  } finally {
    await t.stop();
    all.forEach(forgetModels);
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
  assert.equal(choiceLabel("claude", { model: "opus", label: "Opus 5.6 · Max" }), "Opus 5.6 · Max"); // (no list yet: as it was picked)
});

test("a model and effort picked for an AI go to its tool on every run, per room, and new rooms start with the defaults", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  const t = await start("model", { home });
  try {
    const { models } = await (await t.post("/api/models", { id: "claude" })).json();
    assert.deepEqual(models.map((m) => m.id), ["opus", "fable", "sonnet", "haiku"]);
    // (Fable is paid with usage credits, and says where to buy them; the others don't)
    assert.match(models.find((m) => m.id === "fable").credits.buy, /Buy usage credits in Claude first.*CrossTalk can't buy them/);
    assert.deepEqual(models.filter((m) => m.credits).map((m) => m.id), ["fable"]);
    assert.equal((await t.post("/api/agent-choice", { id: "claude", model: "gpt-6" })).status, 400);
    assert.equal((await t.post("/api/agent-choice", { id: "claude", model: "sonnet", effort: "turbo" })).status, 400);
    assert.equal((await t.post("/api/agent-choice", { id: "claude", room: "nope", model: "sonnet" })).status, 400);
    const label = async (room) => (await (await fetch(`http://127.0.0.1:${t.port}/api/state`)).json()).rooms.find((r) => r.id === room).choices.claude ?? null;
    // In one room: only that room changes.
    assert.equal((await t.post("/api/agent-choice", { id: "claude", room: "general", model: "sonnet", effort: "high" })).status, 200);
    assert.equal(await label("general"), "Sonnet · High");
    assert.equal((await t.state()).agents.find((a) => a.id === "claude").defaultChoice, null);
    await t.send("@Claude which model?");
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.equal(s.messages.find((m) => m.from === "claude").text, "model=sonnet effort=high");
    // The default (Settings): new rooms start with it, rooms that exist keep their own.
    assert.equal((await t.post("/api/agent-choice", { id: "claude", model: "haiku", effort: "low" })).status, 200);
    assert.equal((await t.state()).agents.find((a) => a.id === "claude").defaultChoice, "Haiku · Low");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "agents.json"), "utf8")).claude, { model: "haiku", effort: "low", label: "Haiku · Low" });
    assert.equal(await label("general"), "Sonnet · High");
    const { id } = await (await t.post("/api/rooms/create", { name: "Fresh" })).json();
    assert.equal(await label(id), "Haiku · Low");
    assert.deepEqual((await (await t.post("/api/models", { id: "claude", room: id })).json()).choice, { model: "haiku", effort: "low", label: "Haiku · Low" });
    await t.post("/api/send", { room: id, text: "@Claude which model?" });
    const f = await t.until((s) => s.messages.some((m) => m.from === "claude"), 8000, id);
    assert.equal(f.messages.find((m) => m.from === "claude").text, "model=haiku effort=low");
    // (and a room's pick is remembered after a restart, in its chat file)
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "rooms", "general", "chat.json"), "utf8")).choices.claude.label, "Sonnet · High");
    // (back to the tool's own default, in one room)
    await t.post("/api/agent-choice", { id: "claude", room: id });
    assert.equal(await label(id), null);
  } finally {
    await t.stop();
  }
});

test("each room counts the tokens its AIs use and how full their conversations are; compacting starts them over from a summary", async () => {
  const t = await start("echo");
  try {
    const usage = async () => (await (await fetch(`http://127.0.0.1:${t.port}/api/state`)).json()).rooms.find((r) => r.id === "general");
    assert.equal((await t.post("/api/compact", { room: "general", id: "claude" })).status, 400, "nothing to compact yet");
    await t.send("@Claude hello there");
    await t.until((s) => s.messages.some((m) => m.from === "claude"));
    let g = await usage();
    assert.equal(g.usage.claude.runs, 1);
    assert.equal(g.usage.claude.out, 7);
    assert.ok(g.usage.claude.in > 100 && g.usage.claude.context === g.usage.claude.in + 7);
    assert.equal(g.usage.claude.window, 200000);
    assert.deepEqual(g.compactable, ["claude"]);
    // compact: the summary is asked for in the same conversation, then the next message starts a new one with it
    const first = (await t.state()).messages.length;
    assert.deepEqual((await (await t.post("/api/compact", { room: "general" })).json()).compacting, ["claude"]);
    await t.until((s) => s.messages.some((m) => m.from === "system" && /Claude's conversation here was compacted \(it was about \d+K? tokens\)/.test(m.text)));
    g = await usage();
    assert.equal(g.usage.claude.runs, 2);
    assert.ok(g.usage.claude.context < 20, "about the summary's size now");
    assert.deepEqual(g.compactable, [], "nothing to compact until it talks again");
    await t.send("@Claude still there?");
    const s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    assert.equal(s.messages.filter((m) => m.from === "claude").at(-1).text, "Claude heard: [Owner] @Claude still there? [summary]");
    assert.ok(s.messages.length > first);
    const saved = JSON.parse(fs.readFileSync(path.join(t.home, "rooms", "general", "chat.json"), "utf8"));
    assert.equal(saved.usage.claude.runs, 3);
    assert.equal(saved.sessions.claude.summary, undefined, "the summary is in its new conversation now");
  } finally {
    await t.stop();
  }
});

// Feed the real parsers a sequence of conversation totals from stand-ins.
function tokenAgent(id, reports) {
  const agent = AGENTS.find((a) => a.id === id);
  const args = ({ session }) => {
    const report = reports.shift();
    const [input, output, text = "done", thread = session ?? "fake-first"] = Array.isArray(report) ? report : [];
    const usage = report.usage ?? (input === null ? undefined : { input_tokens: input, output_tokens: output });
    const events = id === "codex" ? [
      { type: "thread.started", thread_id: thread },
      { type: "item.completed", item: { type: "agent_message", text } },
      { type: "turn.completed", usage },
    ] : [
      { event: "init", conversation_id: thread },
      { event: "step_update", step_update: { usage: report.step ?? { total_tokens: 73 } } },
      { event: "result", result: { status: "SUCCESS", response: text, usage } },
    ];
    return ["-e", "process.stdin.resume();console.log(process.argv[1])", events.map((e) => JSON.stringify(e)).join("\n")];
  };
  return { ...agent, exe: process.execPath, adapter: { ...agent.adapter, args } };
}

for (const id of ["codex", "gemini"]) {
  test(id + " counts only new tokens across replies, a restart and a compact", async () => {
    const agents = [tokenAgent(id, [
      [100, 10], [145, 16], [170, 20, "PASS"], [190, 23], [210, 25, "summary"],
      [300, 40, "new conversation", "fake-second"], [325, 44],
    ])];
    let t = await start(null, { agents, keepHome: true });
    const usage = (s) => s.rooms.find((r) => r.id === "general").usage[id];
    const check = async (runs, input, output) => {
      await t.send("continue");
      const u = usage(await t.until((s) => usage(s)?.runs === runs));
      assert.deepEqual([u.in, u.out], [input, output]);
      if (id === "gemini") assert.equal(u.context, 73);
    };
    try {
      await check(1, 100, 10);
      await check(2, 145, 16);
      await check(3, 170, 20);
      await t.stop();
      t = await start(null, { agents, home: t.home, keepHome: true });
      assert.equal(usage(await t.state()).runs, 3, "a silent reply is saved too");
      await check(4, 190, 23);
      await t.post("/api/compact", { room: "general", id });
      const compact = usage(await t.until((s) => usage(s)?.runs === 5));
      assert.deepEqual([compact.in, compact.out, compact.context], [210, 25, 2]);
      await check(6, 510, 65);
      await check(7, 535, 69);
    } finally {
      await t.stop();
      fs.rmSync(t.home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}

test("running token totals stay separate by room and handle repeated, missing and reset reports", async () => {
  const agents = [tokenAgent("codex", [
    [100, 20], [250, 50], [100, 20], [null, null], [115, 23], [8, 2], [104, 25, "changed", "fake-other"],
  ])];
  const t = await start(null, { agents });
  try {
    const { id } = await (await t.post("/api/rooms/create", { name: "Other", team: false })).json();
    const check = async (room, answers, input, output) => {
      await t.post("/api/send", { room, text: "continue" });
      const s = await t.until((s) => s.messages.filter((m) => m.from === "codex").length === answers, 5000, room);
      const u = s.rooms.find((r) => r.id === room).usage.codex;
      assert.deepEqual([u.in, u.out], [input, output]);
    };
    await check("general", 1, 100, 20);
    await check(id, 1, 250, 50);
    await check("general", 2, 100, 20);
    await check("general", 3, 100, 20);
    await check("general", 4, 115, 23);
    await check("general", 5, 123, 25);
    await check("general", 6, 227, 50);
  } finally {
    await t.stop();
  }
});

test("an incomplete report doesn't make the next answer count old tokens again", async () => {
  const agents = ["codex", "gemini"].map((id) => tokenAgent(id, [
    [100, 20], [105], [undefined, 22], [110, 25],
  ]));
  const t = await start(null, { agents });
  try {
    for (const [runs, input, output] of [[1, 100, 20], [2, 105, 20], [3, 105, 22], [4, 110, 25]]) {
      await t.send("continue");
      const s = await t.until((s) => agents.every((a) => s.rooms[0].usage[a.id]?.runs === runs));
      for (const a of agents) {
        const u = s.rooms[0].usage[a.id];
        assert.deepEqual([u.in, u.out], [input, output], a.id);
      }
    }
  } finally {
    await t.stop();
  }
});

test("older rooms keep their saved token counts without adding an entire running total again", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-old-tokens-"));
  fs.writeFileSync(path.join(home, "chat.json"), JSON.stringify({
    sessions: { codex: { session: "fake-first", seen: 0 } },
    usage: { codex: { in: 400, out: 60, runs: 3, context: null, window: null } },
  }));
  const t = await start(null, { home, agents: [tokenAgent("codex", [[205, 30], [240, 33]])] });
  try {
    for (const [runs, input, output] of [[4, 400, 60], [5, 435, 63]]) {
      await t.send("continue");
      const s = await t.until((s) => s.rooms[0].usage.codex.runs === runs);
      const u = s.rooms[0].usage.codex;
      assert.deepEqual([u.in, u.out], [input, output]);
    }
  } finally {
    await t.stop();
  }
});

test("Codex and Gemini already include thinking in their output counts", () => {
  // Reports from Codex CLI 0.177.4 and Antigravity 1.6.1.
  const codex = codexAdapter.parse(JSON.stringify({
    type: "turn.completed", usage: { input_tokens: 12920, output_tokens: 44, reasoning_output_tokens: 37 },
  }), "hi").usage;
  const gemini = agyAdapter.parse(JSON.stringify({
    event: "result", result: { response: "hi", usage: { input_tokens: 12527, output_tokens: 22, thinking_tokens: 20, total_tokens: 12549 } },
  })).usage;
  assert.deepEqual([codex.out, gemini.out], [44, 22]);
  assert.deepEqual([codex.in + codex.out, gemini.in + gemini.out], [12964, 12549]);
  // A breakdown alone isn't a new reading of the output counter.
  assert.equal(codexAdapter.parse('{"type":"turn.completed","usage":{"reasoning_output_tokens":37}}', "hi").usage.out, null);
  assert.equal(agyAdapter.parse('{"event":"result","result":{"usage":{"thinking_tokens":20}}}').usage.out, null);
});

test("Gemini includes cache reads in room input, saved totals and the last step's context", async () => {
  const first = { input_tokens: 12527, output_tokens: 22, thinking_tokens: 20, total_tokens: 12549 };
  const second = { input_tokens: 14955, output_tokens: 44, cache_read_tokens: 10331 };
  const step = { input_tokens: 2428, output_tokens: 22, cache_read_tokens: 10331, total_tokens: 2450 };
  const agents = [tokenAgent("gemini", [
    { usage: first, step: first },
    { usage: second, step },
    { usage: second, step: { ...step, total_tokens: undefined } },
  ])];
  const t = await start(null, { agents });
  try {
    // The final report covers both answers. The context comes from the last step alone.
    for (const [runs, input, output, context] of [[1, 12527, 22, 12549], [2, 25286, 44, 12781], [3, 25286, 44, 12781]]) {
      await t.send("continue");
      const s = await t.until((s) => s.rooms[0].usage.gemini?.runs === runs);
      const u = s.rooms[0].usage.gemini;
      assert.deepEqual([u.in, u.out, u.context], [input, output, context]);
      const saved = JSON.parse(fs.readFileSync(path.join(t.home, "rooms", "general", "chat.json"), "utf8"));
      assert.deepEqual(saved.sessions.gemini.tokenTotals, { in: input, out: output });
    }
  } finally {
    await t.stop();
  }
});

test("Gemini keeps the last step's cache separate from the conversation's cache", () => {
  const step = { input_tokens: 2428, output_tokens: 22, total_tokens: 2450 };
  const result = { input_tokens: 14955, output_tokens: 44, cache_read_tokens: 10331 };
  const { usage } = agyAdapter.parse([
    JSON.stringify({ event: "step_update", step_update: { usage: step } }),
    JSON.stringify({ event: "result", result: { response: "hi", usage: result } }),
  ].join("\n"));
  assert.deepEqual(usage, { in: 25286, out: 44, context: 2450, window: null });
});

test("token use and context are read from each tool's own answer", () => {
  const claude = claudeAdapter.parse(JSON.stringify({ result: "hi", session_id: "s", usage: { input_tokens: 2, cache_read_input_tokens: 3000, cache_creation_input_tokens: 1000, output_tokens: 4, iterations: [{ input_tokens: 1, cache_read_input_tokens: 10, output_tokens: 1 }, { input_tokens: 2, cache_read_input_tokens: 3000, cache_creation_input_tokens: 1000, output_tokens: 4 }] }, modelUsage: { small: { inputTokens: 50, contextWindow: 200000 }, big: { inputTokens: 2, cacheReadInputTokens: 3000, contextWindow: 1000000 } } }));
  assert.deepEqual(claude.usage, { in: 4002, out: 4, context: 4006, window: 1000000 });
  const codex = codexAdapter.parse(['{"type":"thread.started","thread_id":"no-such-thread"}', '{"type":"turn.completed","usage":{"input_tokens":11504,"cached_input_tokens":9728,"output_tokens":5,"reasoning_output_tokens":2}}'].join("\n"), "hi");
  assert.deepEqual(codex.usage, { in: 11504, out: 5, context: null, window: null });
  const grok = grokAdapter.parse(JSON.stringify({ result: "hi", session_id: "s", usage: { input_tokens: 5000, cache_read_input_tokens: 3000, output_tokens: 30, reasoning_tokens: 10 }, modelUsage: { "grok-4.7": { modelCalls: 2 } } }));
  assert.deepEqual([grok.usage.in, grok.usage.out, grok.usage.context], [8000, 40, 4030]);
  const gemini = agyAdapter.parse(['{"event":"init","conversation_id":"c"}', '{"event":"step_update","step_update":{"usage":{"input_tokens":900,"output_tokens":10,"total_tokens":910}}}', '{"event":"result","result":{"status":"SUCCESS","response":"hi","usage":{"input_tokens":1800,"output_tokens":20,"thinking_tokens":5}}}'].join("\n"));
  assert.deepEqual(gemini.usage, { in: 1800, out: 20, context: 910, window: null });
});

test("Codex can be set to its larger context window", async () => {
  has(codexAdapter.args({ outFile: "o", model: "gpt-6-sol", context: 872000 }), "-c", "model_context_window=872000");
  assert.ok(!codexAdapter.args({ outFile: "o" }).join(" ").includes("model_context_window"));
  const models = [{ id: "a", efforts: ["low"], contexts: [272000, 872000] }, { id: "b", efforts: ["low"], contexts: [500000] }];
  assert.equal(validChoice(models, { model: "a", context: 872000 }), true);
  assert.equal(validChoice(models, { model: "a", context: 999999 }), false);
  assert.equal(validChoice(models, { model: "b", context: 500000 }), false, "only one size: nothing to choose");
  assert.deepEqual(await runChoice({ id: "codex" }, { model: "a", context: 872000 }, models), { model: "a", effort: null, context: 872000 });
  assert.deepEqual(await runChoice({ id: "codex" }, { model: "b", context: 872000 }, models), { model: "b", effort: null, context: null });
  assert.deepEqual(await runChoice({ id: "claude" }, { model: "opus", context: 872000 }), { model: "opus", effort: null, context: null });
});
const has = (args, ...want) => assert.ok(args.join(" ").includes(want.join(" ")), `${want.join(" ")} in ${args.join(" ")}`);

test("a muted AI doesn't hear the room; unmuted, it carries on from then; quiet AIs answer only when @mentioned", async () => {
  const t = await start("echo");
  try {
    const general = async () => (await (await fetch(`http://127.0.0.1:${t.port}/api/state`)).json()).rooms.find((r) => r.id === "general");
    await t.post("/api/room-agent", { room: "general", id: "codex", muted: true });
    assert.deepEqual((await general()).muted, ["codex"]);
    await t.send("hello everyone");
    await t.until((s) => s.messages.some((m) => m.from === "claude"));
    await t.send("@Codex are you there?");
    let s = await t.until((s) => s.messages.some((m) => m.from === "system" && /Codex is muted in this room/.test(m.text)));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!s.messages.some((m) => m.from === "codex"), "a muted AI never answers");
    await t.post("/api/room-agent", { room: "general", id: "codex", muted: false });
    await t.send("@Codex now?");
    s = await t.until((s) => s.messages.some((m) => m.from === "codex"));
    const codex = s.messages.find((m) => m.from === "codex").text;
    assert.equal(codex, "Codex heard: [Owner] @Codex now?");
    // quiet: a message without an @ doesn't wake it, an @mention does
    await t.post("/api/room-agent", { room: "general", id: "claude", quiet: true });
    const before = (await t.state()).messages.filter((m) => m.from === "claude").length;
    await t.send("anyone?");
    await t.until((s) => s.messages.filter((m) => m.from === "codex").length === 2);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await t.state()).messages.filter((m) => m.from === "claude").length, before);
    // new rooms start with the default list from Settings
    await t.post("/api/settings", { quiet: ["codex", "nobody"] });
    const { id } = await (await t.post("/api/rooms/create", { name: "Quiet" })).json();
    const fresh = (await (await fetch(`http://127.0.0.1:${t.port}/api/state`)).json()).rooms.find((r) => r.id === id);
    assert.deepEqual(fresh.quiet, ["codex"]);
  } finally {
    await t.stop();
  }
});

test("the owner's instructions reach the AIs: for everyone, for one AI, for a room, and again when they change", async () => {
  const t = await start("rules");
  try {
    await t.post("/api/settings", { instructions: { all: "Be brief.", claude: "You are the reviewer.", codex: "You write the plan.", nobody: "x" } });
    await t.post("/api/room-instructions", { room: "general", text: "This room is about the garden." });
    const s = await (await fetch(`http://127.0.0.1:${t.port}/api/state`)).json();
    assert.equal(s.settings.instructions.nobody, undefined);
    await t.send("@Claude hi");
    let c = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.equal(c.messages.find((m) => m.from === "claude").text, "rules: For every AI here: Be brief. | For you (Claude): You are the reviewer. | For this room: This room is about the garden.");
    // (the next message doesn't repeat them; a change is sent once)
    await t.send("@Claude again");
    c = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    assert.equal(c.messages.filter((m) => m.from === "claude")[1].text, "rules: none");
    await t.post("/api/settings", { instructions: { claude: "You are the planner." } });
    await t.send("@Claude and now");
    c = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 3);
    assert.match(c.messages.filter((m) => m.from === "claude")[2].text, /^rules: changed: .*For you \(Claude\): You are the planner\./);
  } finally {
    await t.stop();
  }
});

async function longChat() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-long-"));
  const then = Date.now() - 60_000;
  const messages = Array.from({ length: 650 }, (_, i) => ({
    id: String(i).padStart(12, "0"), from: "owner", at: then + i, text: `garden idea ${i}`,
  }));
  fs.writeFileSync(path.join(home, "chat.json"), JSON.stringify({ messages, pins: [messages[10].id] }));
  return start(null, { home, agents: [] });
}

test("a busy room can't crowd newer matches from other rooms out of search", async () => {
  const t = await longChat();
  try {
    const { id } = await (await t.post("/api/rooms/create", { name: "New garden" })).json();
    await t.post("/api/send", { room: id, text: "garden idea today" });
    const { results } = await (await t.post("/api/search", { q: "garden idea" })).json();
    assert.equal(results.length, 200);
    assert.equal(results[0].room, id);
    assert.equal(results[1].text, "garden idea 649");
    assert.equal(results.at(-1).text, "garden idea 451");
  } finally {
    await t.stop();
  }
});

test("old search hits and pins open their part of the chat, with pages on either side", async () => {
  const t = await longChat();
  try {
    const general = async () => (await t.state()).rooms.find((r) => r.id === "general");
    const r = await general();
    const hit = (await (await t.post("/api/search", { q: "garden idea 220" })).json()).results[0];
    assert.equal(hit.recent, false);
    const page = async (id, side) => {
      const res = await t.post("/api/history", { room: r.id, id, side });
      assert.equal(res.status, 200);
      return res.json();
    };
    const around = await page(hit.id);
    assert.equal(around.messages.length, 100);
    assert.equal(around.messages[50].text, hit.text);
    const earlier = await page(around.messages[0].id, "before");
    const later = await page(around.messages.at(-1).id, "after");
    assert.equal(earlier.messages.at(-1).text, "garden idea 169");
    assert.equal(later.messages[0].text, "garden idea 270");
    const first = await page(r.pins[0].id);
    assert.equal(first.start, 0);
    assert.equal(first.messages[10].id, r.pins[0].id);
    assert.equal(r.messageCount, 650);
    assert.equal((await general()).messages.length, 300, "the live chat stays small");
    const { id } = await (await t.post("/api/rooms/create", { name: "Elsewhere" })).json();
    assert.equal((await t.post("/api/history", { room: id, id: hit.id })).status, 404);
    assert.equal((await t.post("/api/history", { room: r.id, id: "gone" })).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/api/history`, { method: "POST", body: "{}" })).status, 403);
  } finally {
    await t.stop();
  }
});

test("search finds messages in every room, newest first", async () => {
  const t = await start("echo");
  try {
    await t.send("@Claude the blue heron landed");
    await t.until((s) => s.messages.some((m) => m.from === "claude"));
    const { id } = await (await t.post("/api/rooms/create", { name: "Birds" })).json();
    await t.post("/api/send", { room: id, text: "@Codex another Heron sighting, blue again" });
    await t.until((s) => s.messages.some((m) => m.from === "codex"), 8000, id);
    const { results } = await (await t.post("/api/search", { q: "blue HERON" })).json();
    assert.deepEqual(results.map((r) => [r.roomName, r.from]), [["Birds", "codex"], ["Birds", "owner"], ["General", "claude"], ["General", "owner"]]);
    assert.ok(results.every((r) => r.recent && r.id));
    assert.deepEqual((await (await t.post("/api/search", { q: "   " })).json()).results, []);
  } finally {
    await t.stop();
  }
});

test("backups made in quick succession each keep their own chat, including before a restore", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-backups-"));
  let pick = out;
  const t = await start(null, { agents: [], pickFolder: async () => pick });
  try {
    const chat = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "rooms", "general", "chat.json"), "utf8")).messages;
    const backups = [];
    for (const text of ["first", "second", "third"]) {
      await t.send(text);
      backups.push((await (await t.post("/api/backup", {})).json()).saved);
    }
    assert.equal(new Set(backups).size, 3);
    assert.deepEqual(backups.map((dir) => chat(dir).at(-1).text), ["first", "second", "third"]);
    const safety = [];
    for (pick of backups) safety.push((await (await t.post("/api/restore", {})).json()).safety);
    assert.deepEqual(safety.map((dir) => chat(dir).at(-1).text), ["third", "first", "second"]);
  } finally {
    await t.stop();
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("old messages can be deleted, keeping each AI's place; a backup restores everything", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-backup-"));
  let pickTo = out;
  const t = await start("echo", { home, pickFolder: async () => pickTo });
  try {
    await t.send("@Claude first");
    await t.until((s) => s.messages.some((m) => m.from === "claude"));
    // back up, then change things, then restore
    const { saved } = await (await t.post("/api/backup", {})).json();
    assert.ok(fs.existsSync(path.join(saved, "crosstalk-backup.json")) && fs.existsSync(path.join(saved, "rooms", "general", "chat.json")));
    await t.send("@Claude second");
    await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    pickTo = home; // (not a backup)
    assert.equal((await t.post("/api/restore", {})).status, 400);
    pickTo = saved;
    const r = await (await t.post("/api/restore", {})).json();
    assert.ok(r.restored && fs.existsSync(r.safety));
    let s = await t.state();
    assert.equal(s.messages.filter((m) => m.from === "claude").length, 1, "back to how it was");
    // old messages: a backup whose first two messages are a year old, restored, then "older than 30 days" deleted
    const old = path.join(saved, "rooms", "general", "chat.json");
    const data = JSON.parse(fs.readFileSync(old, "utf8"));
    assert.equal(data.sessions.claude.seen, 1);
    data.messages[0].at = data.messages[1].at = Date.now() - 365 * 86400_000;
    fs.writeFileSync(old, JSON.stringify(data));
    await t.post("/api/restore", {});
    assert.equal((await (await t.post("/api/delete-old", { days: 30 })).json()).removed, 2);
    s = await t.state();
    assert.equal(s.messages.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "rooms", "general", "chat.json"), "utf8")).sessions.claude.seen, 0, "its place moves back with the chat");
  } finally {
    await t.stop();
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("plan limits are read from each tool's own report", () => {
  assert.deepEqual(parseClaudeUsage("You are currently using your subscription\n\nCurrent session: 56% used · 58m of 5h · resets Dec 16, 5:20pm (America/Chicago)\nCurrent week (all models): 11% used · day 1 of 7 · resets Dec 23, 11am (America/Chicago)\n"), [
    { name: "5-hour", used: 56, resets: "Dec 16, 5:20pm" },
    { name: "Week", used: 11, resets: "Dec 23, 11am" },
  ]);
  assert.deepEqual(parseCodexLimits({ rate_limits: { primary: { used_percent: 12.4, window_minutes: 300, resets_at: 100 }, secondary: { used_percent: 3, window_minutes: 10080, resets_at: 200 } } }), [
    { name: "5-hour", used: 12, resets: 100000 },
    { name: "Week", used: 3, resets: 200000 },
  ]);
  assert.deepEqual(parseAgyUsage("Gemini Models\tWeekly Limit Remaining\t94%\t2026-12-22T19:26:09Z\nGemini Models\tFive Hour Limit Remaining\t88%\t2026-12-16T23:36:59Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\n"), [
    { name: "5-hour", used: 12, resets: Date.parse("2026-12-16T23:36:59Z") },
    { name: "Week", used: 6, resets: Date.parse("2026-12-22T19:26:09Z") },
  ]);
});

test("Codex is asked for its limits as they are now, without starting a conversation", async () => {
  // (a stand-in for `codex app-server`: it answers in its order, and only what was asked)
  const codex = (answer) => ["-e", `const asked=[];require("readline").createInterface({input:process.stdin}).on("line",(l)=>{const m=JSON.parse(l);asked.push(m.method);
    if(m.id===1){console.log("not json");console.log(JSON.stringify({id:1,result:{}}));console.log(JSON.stringify({method:"account/updated",params:{}}))}
    if(m.id===2)${answer}})`];
  const ask = (answer, more) => askCodexLimits(process.execPath, { args: codex(answer), ...more });
  const good = `console.log(JSON.stringify(asked.join()==="initialize,initialized,account/rateLimits/read"?{id:2,result:{accountId:"x",rateLimits:{primary:{usedPercent:100,windowDurationMins:300,resetsAt:100},secondary:{usedPercent:31,windowDurationMins:10080,resetsAt:200}}}}:{id:2,error:{message:asked.join()}}))`;
  assert.deepEqual(await ask(good), [
    { name: "5-hour", used: 100, resets: 100000 },
    { name: "Week", used: 31, resets: 200000 },
  ]);
  await assert.rejects(ask(`console.log(JSON.stringify({id:2,error:{message:"not signed in"}}))`), /not signed in/);
  await assert.rejects(ask("process.exit(1)"), /without an answer/);
  await assert.rejects(ask("0", { timeoutMs: 1500 }), /too long/);
  assert.deepEqual(parseCodexLimits({ rate_limits: { primary: null, secondary: null } }), []); // (what it writes in its record once it's out)
});

test("plan limits are checked again when the owner comes back, and right away when an AI runs out", async () => {
  let asked = [];
  const t = await start({ claude: "echo", codex: "spent" }, { limitsReader: async (a) => (asked.push(a.id), { windows: [{ name: "5-hour", used: 100, resets: null }], at: Date.now() - (a.id === "codex" ? 30_000 : 0) }) });
  try {
    await t.post("/api/limits", {});
    assert.deepEqual(asked.sort(), ["claude", "codex"]);
    asked = [];
    await t.post("/api/limits", { quiet: true }); // (just checked)
    assert.deepEqual(asked, []);
    await t.send("@Codex hi");
    await t.until((s) => s.agents.find((a) => a.id === "codex").out && s.messages.some((m) => m.from === "claude") && !s.activity.claude);
    assert.equal(asked[0], "codex");
    const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    const cut = app.slice(app.indexOf("const limitsNow ="), app.indexOf("const limitBar ="));
    const now = runInNewContext(`${cut};limitsNow("codex")`, { state: { limits: { codex: { windows: [{ name: "5-hour", used: 100, resets: 5 }, { name: "Week", used: 31, resets: 9e15 }] } } }, Date });
    assert.deepEqual(now.map((w) => w.used), [0, 31]); // (its 5 hours are over: it starts from 0 again)
  } finally {
    await t.stop();
  }
});

test("each tool gets its model and effort in its own words", () => {
  const has = (args, ...want) => assert.ok(args.join(" ").includes(want.join(" ")), `${want.join(" ")} in ${args.join(" ")}`);
  has(claudeAdapter.args({ session: "s", isNew: true, model: "opus", effort: "max" }), "--model", "opus", "--effort", "max");
  has(codexAdapter.args({ outFile: "o", model: "gpt-6-sol", effort: "ultra" }), "-m", "gpt-6-sol", "-c", "model_reasoning_effort=ultra");
  has(codexAdapter.args({ session: "t", outFile: "o", model: "gpt-6-sol" }).slice(0, codexAdapter.args({ session: "t", outFile: "o", model: "gpt-6-sol" }).indexOf("resume")), "-m", "gpt-6-sol");
  has(grokAdapter.args({ session: "s", isNew: true, promptFile: "f", model: "grok-4.6", effort: "low" }), "-m", "grok-4.6", "--reasoning-effort", "low");
  has(agyAdapter.args({ model: "gemini-4-neon-low" }), "--model", "gemini-4-neon-low");
  assert.ok(!claudeAdapter.args({ session: "s", isNew: true }).includes("--model"));
});

test("memory: notes from the owner and from an AI reach every AI, once, and again when they change", async () => {
  const t = await start("memory");
  try {
    assert.deepEqual(extractMemory("Sure.\n```memory\n- one\n2. two\n\n```\nDone."), { text: "Sure.\n\nDone.", notes: ["one", "two"] });
    await t.post("/api/settings", { memoryMode: "auto" });
    await t.post("/api/memory", { scope: "all", action: "add", text: "The owner's name is Sam." });
    await t.post("/api/memory", { room: "general", action: "add", text: "We use tabs." });
    await t.send("@Claude hi");
    let c = await t.until((s) => s.messages.some((m) => m.from === "claude"));
    assert.equal(c.messages.find((m) => m.from === "claude").text, "memory: - The owner's name is Sam. | For this room: | - We use tabs.");
    await t.send("@Claude again");
    c = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    assert.equal(c.messages.filter((m) => m.from === "claude")[1].text, "memory: none");
    // (Codex saves one: the block is taken out of its answer, and the owner is told)
    await t.send("@Codex remember the deadline is Friday");
    c = await t.until((s) => s.messages.some((m) => m.from === "system" && /Codex saved/.test(m.text)));
    assert.equal(c.messages.find((m) => m.from === "codex").text, "Noted.");
    const s = await (await fetch(`http://127.0.0.1:${t.port}/api/state`)).json();
    const notes = s.rooms.find((r) => r.id === "general").memory;
    assert.deepEqual(notes.map((n) => [n.text, n.by]), [["We use tabs.", "owner"], ["the deadline is Friday", "codex"]]);
    // (Claude is told about the change; Codex, which saved it, isn't told again)
    await t.send("@Claude and now");
    c = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 3);
    assert.match(c.messages.filter((m) => m.from === "claude")[2].text, /^memory: changed: .*the deadline is Friday/);
    await t.send("@Codex next");
    c = await t.until((s) => s.messages.filter((m) => m.from === "codex").length === 2);
    assert.equal(c.messages.filter((m) => m.from === "codex")[1].text, "memory: none");
    // (removing every note: they're told once)
    for (const n of notes) await t.post("/api/memory", { room: "general", action: "remove", id: n.id });
    await t.post("/api/memory", { scope: "all", action: "remove", id: s.memory[0].id });
    await t.send("@Claude last");
    c = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 4);
    assert.equal(c.messages.filter((m) => m.from === "claude")[3].text, "memory: removed");
    assert.equal((await t.post("/api/memory", { room: "general", action: "remove", id: "nope" })).status, 400);
  } finally {
    await t.stop();
  }
});

test("the Project panel: changes, a file's diff, commit, branches and GitHub link, only in the room's own folder", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-repo-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\nTWO\nthree\n");
  fs.writeFileSync(path.join(repo, "[new].txt"), "x\n");
  fs.writeFileSync(path.join(repo, ".env"), "KEY=1\n");
  const t = await start("echo", { pickFolder: async () => repo });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Code", folder: picked.path })).json();
    const p = async (route, body = {}) => {
      const res = await t.post(`/api/project${route}`, { room: id, ...body });
      return res.ok ? res.json() : { status: res.status, error: await res.text() };
    };
    const { info } = await p("");
    assert.equal(info.branch, "main");
    assert.deepEqual(info.files.map((f) => [f.path, f.kind, f.add, f.del]).sort(), [[".env", "new", 1, 0], ["[new].txt", "new", 1, 0], ["a.txt", "modified", 2, 1]]);
    const d = await p("/diff", { file: "a.txt" });
    assert.match(d.text, /^-two$/m);
    assert.match(d.text, /^\+three$/m);
    assert.equal((await p("/diff", { file: "../outside.txt" })).status, 400);
    // (a commit takes only the ticked files, even one whose name looks like a pattern)
    assert.equal((await p("/commit", { message: "", files: ["a.txt"] })).status, 400);
    const done = await p("/commit", { message: "Change a", files: ["a.txt", "[new].txt"] });
    assert.deepEqual(done.info.files.map((f) => f.path), [".env"]);
    assert.equal(git("log", "-1", "--format=%s").trim(), "Change a");
    // (branches)
    assert.equal((await p("/switch", { branch: "-f", create: true })).status, 400);
    assert.equal((await p("/switch", { branch: "fix/one", create: true })).info.branch, "fix/one");
    assert.deepEqual((await p("/branches")).branches.sort(), ["fix/one", "main"]);
    assert.equal((await p("/switch", { branch: "main" })).info.branch, "main");
    assert.equal((await p("/switch", { branch: "nope" })).status, 400);
    // (GitHub: only a GitHub link; never a password in what's shown)
    assert.equal((await p("/link", { url: "https://example.com/a/b" })).status, 400);
    assert.equal((await p("/link", { url: "someone/project" })).info.remote.github, "someone/project");
    assert.equal(git("remote", "get-url", "origin").trim(), "https://github.com/someone/project.git");
    assert.equal(remoteInfo("https://me:secret@github.com/a/b.git").url, "https://github.com/a/b.git");
    assert.equal(githubUrl("git@github.com:a/b.git"), "git@github.com:a/b.git");
    // (a folder that isn't the room's is never used; a room with no folder has nothing to show)
    assert.equal((await p("", { folder: os.tmpdir() })).folder, picked.path);
    assert.deepEqual(await (await t.post("/api/project", { room: "general" })).json(), { folders: [] });
  } finally {
    await t.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("an AI switched to another model is told once, on its next message in that room", async () => {
  const t = await start("echo");
  try {
    await t.send("@Claude one");
    await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 1);
    await t.post("/api/agent-choice", { id: "claude", room: "general", model: "haiku", effort: "low" });
    await t.send("@Claude two");
    let s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    assert.match(s.messages.filter((m) => m.from === "claude")[1].text, /\[switched to Haiku \(from Claude's default model\)\]$/);
    // (only once; an effort change alone isn't a switch)
    await t.post("/api/agent-choice", { id: "claude", room: "general", model: "haiku", effort: "high" });
    await t.send("@Claude three");
    s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 3);
    assert.doesNotMatch(s.messages.filter((m) => m.from === "claude")[2].text, /switched/);
    await t.post("/api/agent-choice", { id: "claude", room: "general", model: "opus" });
    await t.send("@Claude four");
    s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 4);
    assert.match(s.messages.filter((m) => m.from === "claude")[3].text, /\[switched to Opus \(from Haiku\)\]$/);
  } finally {
    await t.stop();
  }
});

test("writing code: each AI edits only its own copy on its own branch; the owner merges and updates", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-code-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "readme.md"), "hi\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  const t = await start("code", { pickFolder: async () => repo });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Build", folder: picked.path })).json();
    await t.post("/api/room-team", { room: id, team: false }); // (no quick looks: each answer here is counted)
    const p = async (route, body = {}) => {
      const res = await t.post(`/api/project${route}`, { room: id, ...body });
      return res.ok ? res.json() : { status: res.status, error: await res.text() };
    };
    // (off at first: an AI works in the owner's folder and is read-only, as always)
    assert.equal((await p("")).coding.on, false);
    assert.equal((await p("/merge", { agent: "claude" })).status, 400);
    assert.equal((await p("/coding", { on: true })).coding.on, true);
    await t.post("/api/send", { room: id, text: "@Claude @Codex build it" });
    let s = await t.until((s) => s.messages.filter((m) => /saved its work on crosstalk\//.test(m.text)).length === 2, 15000, id);
    const said = (who) => s.messages.filter((m) => m.from === who).at(-1).text;
    assert.equal(said("claude"), "I added a file. folder=code/claude [coding]");
    assert.equal(said("codex"), "I added a file. folder=code/codex [coding]");
    // (the owner's folder is untouched; each AI's file is only on its own branch)
    assert.equal(fs.existsSync(path.join(repo, "claude-was-here.txt")), false);
    assert.equal(git("show", "crosstalk/claude:claude-was-here.txt").replace(/\r\n/g, "\n"), "Claude was here\n");
    assert.match(git("log", "-1", "--format=%an|%s", "crosstalk/codex"), /^Codex \(CrossTalk\)\|Codex: I added a file/);
    let info = await p("");
    const ai = (who) => info.coding.ais.find((a) => a.id === who);
    assert.deepEqual(ai("claude").work.files.map((f) => f.path), ["claude-was-here.txt"]);
    assert.equal(ai("claude").work.ahead, 1);
    assert.match((await p("/ai-diff", { agent: "claude", file: "claude-was-here.txt" })).text, /^\+Claude was here$/m);
    // (merging is the owner's click: Claude's work reaches main, Codex's doesn't)
    await p("/merge", { agent: "claude" });
    assert.equal(fs.readFileSync(path.join(repo, "claude-was-here.txt"), "utf8").replace(/\r\n/g, "\n"), "Claude was here\n");
    assert.equal(fs.existsSync(path.join(repo, "codex-was-here.txt")), false);
    assert.match(git("log", "-1", "--format=%s"), /^Merge Claude's work \(crosstalk\/claude\)/);
    // (Codex gets it only when the owner updates its copy)
    info = await p("");
    assert.equal(ai("codex").work.behind, 2); // (Claude's commit and the merge)
    await p("/update", { agent: "codex" });
    info = await p("");
    assert.equal(ai("codex").work.behind, 0);
    assert.equal(git("show", "crosstalk/codex:claude-was-here.txt").replace(/\r\n/g, "\n"), "Claude was here\n");
    // (what they may do in the owner's folder can be changed meanwhile, and the chat says it's for later)
    await t.post("/api/room-access", { room: id, access: "both" });
    assert.match((await t.state(id)).messages.at(-1).text, /when writing code is off: The AIs here can read, add and change .* Writing code is on now, so they can only read that folder, and Claude and Codex edit their own copies/);
    await t.post("/api/room-access", { room: id, access: "read" });
    // (turned off: back to the owner's folder, read-only, and told so)
    await p("/coding", { on: false });
    await t.post("/api/send", { room: id, text: "@Claude still there?" });
    s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2, 15000, id);
    assert.match(said("claude"), new RegExp(`folder=${path.basename(path.dirname(repo))}/${path.basename(repo)}`));
  } finally {
    await t.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("restored rooms reopen their own coding branches in any order", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-branches-"));
  const repo = path.join(dir, "project");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "first"], { cwd: repo });
  let pick = repo;
  const agents = fakeAgents("echo");
  const run = `const fs = require("node:fs");
    const prompt = fs.readFileSync(0, "utf8");
    const label = prompt.match(/write job ([AB])/);
    if (label) fs.writeFileSync("job.txt", label[1]);
    const result = fs.existsSync("job.txt") ? fs.readFileSync("job.txt", "utf8") : "empty";
    console.log(JSON.stringify({ type: "result", result, session_id: "test" }));`;
  agents.find((a) => a.id === "codex").adapter.args = () => ["-e", run];
  const t = await start(null, { agents, pickFolder: async () => pick });
  try {
    const make = async (name) => {
      const { id: room } = await (await t.post("/api/rooms/create", { name, folder: repo, team: false })).json();
      assert.equal((await t.post("/api/project/coding", { room, on: true })).status, 200);
      return room;
    };
    const ask = async (room, text) => {
      const before = (await t.state(room)).messages.length;
      await t.post("/api/send", { room, text: "@Codex " + text });
      const s = await t.until((s) => s.messages.slice(before).some((m) => m.from === "codex"), 15000, room);
      return s.messages.findLast((m) => m.from === "codex").text;
    };
    await t.post("/api/pick-folder", {});
    const a = await make("A");
    const b = await make("B");
    assert.equal(await ask(a, "write job A"), "A");
    assert.equal(await ask(b, "write job B"), "B");
    pick = dir;
    pick = (await (await t.post("/api/backup", {})).json()).saved;
    assert.equal((await t.post("/api/restore", {})).status, 200);
    assert.equal(await ask(b, "read job"), "B");
    const c = await make("C");
    assert.equal(await ask(c, "read job"), "empty");
    assert.equal(await ask(a, "read job"), "A");
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("an AI finds its own work again after an older backup, or after its copy was removed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-found-"));
  const repo = path.join(dir, "project");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "first");
  let pick = repo;
  const agents = fakeAgents("echo");
  const run = `const fs = require("node:fs");
    const label = fs.readFileSync(0, "utf8").match(/write job ([AB])/);
    if (label) fs.writeFileSync("job.txt", label[1]);
    console.log(JSON.stringify({ type: "result", result: fs.existsSync("job.txt") ? fs.readFileSync("job.txt", "utf8") : "empty", session_id: "test" }));`;
  agents.find((a) => a.id === "codex").adapter.args = () => ["-e", run];
  const t = await start(null, { agents, pickFolder: async () => pick, keepHome: true });
  try {
    const make = async (name) => (await (await t.post("/api/rooms/create", { name, folder: repo, team: false })).json()).id;
    const coding = async (room) => assert.equal((await t.post("/api/project/coding", { room, on: true })).status, 200);
    const ask = async (room, text) => {
      const before = (await t.state(room)).messages.length;
      await t.post("/api/send", { room, text: "@Codex " + text });
      const s = await t.until((s) => s.messages.slice(before).some((m) => m.from === "codex") && !Object.keys(s.activity).length, 15000, room);
      assert.ok(!s.messages.some((m) => m.text.includes("Couldn't make")), s.messages.map((m) => m.text).join("\n"));
      return s.messages.findLast((m) => m.from === "codex").text;
    };
    await t.post("/api/pick-folder", {});
    const [a, b] = [await make("A"), await make("B")];
    pick = dir;
    pick = (await (await t.post("/api/backup", {})).json()).saved; // (from before either room had writing code on)
    for (const [room, job] of [[a, "A"], [b, "B"]]) {
      await coding(room);
      assert.equal(await ask(room, `write job ${job}`), job);
    }
    // (removing a copy keeps its branch, and the AI goes on with it: also with the one without a room's id in its name)
    for (const [room, job] of [[a, "A"], [b, "B"], [a, "A"]]) {
      assert.equal((await t.post("/api/project/remove-copy", { room, agent: "codex" })).status, 200);
      assert.equal(await ask(room, "read job"), job);
    }
    // (work that isn't on a branch yet stays where it is when a backup is restored)
    const copy = (room) => path.join(t.home, "rooms", room, "code", "codex");
    fs.writeFileSync(path.join(copy(a), "draft.txt"), "not saved yet");
    assert.equal((await t.post("/api/restore", {})).status, 200);
    assert.equal(fs.readFileSync(path.join(copy(a), "draft.txt"), "utf8"), "not saved yet");
    // (and an AI whose copy is gone as well opens its branch again)
    fs.rmSync(copy(b), { recursive: true, force: true });
    for (const [room, job] of [[a, "A"], [b, "B"]]) {
      await coding(room);
      assert.equal(await ask(room, "read job"), job);
    }
    assert.deepEqual(git("branch", "--format=%(refname:short)").trim().split("\n").map((x) => x.trim()).sort(), ["crosstalk/codex", `crosstalk/codex-${b.slice(0, 6)}`, "main"].sort());
    // (a new room never gets another room's work)
    fs.rmSync(copy(a), { recursive: true, force: true });
    const c = await make("C");
    await coding(c);
    assert.equal(await ask(c, "read job"), "empty");
  } finally {
    await t.stop();
    for (const d of [dir, t.home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("starts even when it deletes old messages at start-up", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  const t = await start("echo", { home, keepHome: true });
  await t.send("@Claude hi");
  await t.until((s) => s.messages.some((m) => m.from === "claude"));
  await t.post("/api/settings", { keepDays: 30 });
  await t.stop();
  // (the messages are now two months old: CrossTalk deletes them as it starts, and the AI that answered still has its
  // conversation there, which is what used to stop CrossTalk from starting)
  const file = path.join(home, "rooms", "general", "chat.json");
  const chat = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const m of chat.messages) m.at -= 60 * 24 * 3600_000;
  fs.writeFileSync(file, JSON.stringify(chat));
  const t2 = await start("echo", { home });
  try {
    assert.equal((await t2.state()).messages.length, 0);
  } finally {
    await t2.stop();
  }
});

test("a folder change never catches an AI up on muted messages, even after another answer, a restart and a compact", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-mute-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "first"], { cwd: repo });
  const mode = { claude: "echo", codex: "chat" };
  let t = await start(mode, { pickFolder: async () => repo, keepHome: true });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { name: "Build", folder: picked.path })).json();
    await t.post("/api/room-team", { room, team: false });
    const ask = async (id, text) => {
      await t.post("/api/send", { room, text: `@${id} ${text}` });
      const s = await t.until((s) => s.messages.some((m) => m.from === id && m.text.includes(text)), 15000, room);
      return s.messages.findLast((m) => m.from === id).text;
    };
    const skip = async (text) => {
      await t.post("/api/room-agent", { room, id: "codex", muted: true });
      await ask("claude", text);
      await t.post("/api/room-agent", { room, id: "codex", muted: false });
    };
    await ask("codex", "hello");
    await skip("private one");
    await ask("codex", "visible again");
    await t.stop();
    t = await start(mode, { home: t.home, keepHome: true });
    assert.equal((await t.post("/api/project/coding", { room, on: true })).status, 200);
    const moved = await ask("codex", "in your copy");
    assert.match(moved, /visible again/);
    assert.doesNotMatch(moved, /private/);
    await skip("private two");
    mode.codex = "echo"; // (the chat stand-in only repeats messages, and a compact has none)
    await t.post("/api/compact", { room, id: "codex" });
    await t.until((s) => s.messages.some((m) => /Codex's conversation here was compacted/.test(m.text)), 8000, room);
    mode.codex = "chat";
    assert.doesNotMatch(await ask("codex", "after compact"), /private/);
    assert.equal((await t.post("/api/project/coding", { room, on: false })).status, 200);
    const back = await ask("codex", "back again");
    assert.match(back, /after compact/);
    assert.doesNotMatch(back, /private/);
  } finally {
    await t.stop();
    fs.rmSync(t.home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a reply finishing during mute can't undo a later unmute", async () => {
  const agents = fakeAgents("chat");
  const adapter = agents.find((a) => a.id === "codex").adapter;
  // Hold the first result after the tool exits, when stopping the process is too late.
  let finish;
  adapter.parse = (...args) => {
    adapter.parse = claudeAdapter.parse;
    const out = adapter.parse(...args);
    return new Promise((resolve) => (finish = () => resolve(out)));
  };
  const t = await start(null, { agents });
  try {
    await t.send("@Codex first");
    await t.until(() => finish);
    await t.post("/api/room-agent", { room: "general", id: "codex", muted: true });
    await t.send("@Claude private");
    await t.until((s) => s.messages.some((m) => m.from === "claude"));
    await t.post("/api/room-agent", { room: "general", id: "codex", muted: false });
    finish();
    await t.send("@Codex next");
    const s = await t.until((s) => s.messages.some((m) => m.from === "codex" && m.text.includes("next")));
    const replies = s.messages.filter((m) => m.from === "codex");
    assert.doesNotMatch(replies.at(-1).text, /private/);
    assert.equal(replies.length, 1);
  } finally {
    finish?.();
    await t.stop();
  }
});

test("quotes skip only the muted parts of a chat across a restart, deletion and a compact", async () => {
  const mode = { claude: "echo", codex: "chat" };
  let t = await start(mode, { keepHome: true });
  const room = "general";
  const mute = (muted) => t.post("/api/room-agent", { room, id: "codex", muted });
  const say = async (text) => {
    await t.send(text);
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude" && m.text.includes(text)));
    return s.messages.find((m) => m.from === "owner" && m.text === text).id;
  };
  const reply = async (id, text) => {
    await t.post("/api/send", { room, text: `@Codex ${text}`, replyTo: { id } });
    const s = await t.until((s) => s.messages.some((m) => m.from === "codex" && m.text.includes(text)));
    return s.messages.findLast((m) => m.from === "codex").text;
  };
  try {
    await say("@Claude old");
    await t.send("@Codex original");
    const s = await t.until((s) => s.messages.some((m) => m.from === "codex"));
    const own = s.messages.find((m) => m.from === "codex").id;
    const before = await say("@Claude before");
    await mute(true);
    const hidden = await say("@Claude first secret");
    await mute(false);
    const between = await say("@Claude between");
    await mute(true);
    const later = await say("@Claude second secret");
    await t.stop();
    const file = path.join(t.home, "rooms", room, "chat.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const m of data.messages.slice(0, 2)) m.at -= 60 * 86400_000;
    fs.writeFileSync(file, JSON.stringify(data));
    t = await start(mode, { home: t.home, keepHome: true });
    assert.equal((await (await t.post("/api/delete-old", { days: 30 })).json()).removed, 2);
    await mute(false);
    mode.codex = "echo";
    await t.post("/api/compact", { room, id: "codex" });
    await t.until((s) => s.messages.some((m) => /Codex's conversation here was compacted/.test(m.text)));
    mode.codex = "chat";
    assert.match(await reply(own, "do this"), /replying to this message from you: .*original/s);
    assert.match(await reply(before, "do that"), /replying to this message from Owner: .*before/);
    assert.match(await reply(between, "and this"), /replying to this message from Owner: .*between/);
    assert.doesNotMatch(await reply(hidden, "one"), /secret|replying to/);
    assert.doesNotMatch(await reply(later, "two"), /secret|replying to/);
  } finally {
    await t.stop();
    fs.rmSync(t.home, { recursive: true, force: true });
  }
});

test("old chat quotes keep their mute history when the originals are deleted", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-history-"));
  const old = Date.now() - 60 * 86400_000;
  const messages = [
    { id: "a", from: "owner", text: "visible", at: old },
    { id: "b", from: "system", text: "Codex is muted in this room: it doesn't hear the chat until it's unmuted.", at: old },
    { id: "c", from: "owner", text: "private", at: old },
    { id: "d", from: "system", text: "Codex is back: it hears the chat again from here on.", at: old },
  ];
  for (const { id, from, text } of [messages[0], messages[2]]) {
    messages.push({ id: id + "2", from, text: "see this", at: Date.now(), replyTo: { id, from, text } });
  }
  fs.writeFileSync(path.join(home, "chat.json"), JSON.stringify({ messages, sessions: { codex: { floor: 3 } } }));
  const t = await start("chat", { home });
  try {
    await t.post("/api/delete-old", { days: 30 });
    await t.send("@Codex now");
    const s = await t.until((s) => s.messages.some((m) => m.from === "codex"));
    assert.match(s.messages.at(-1).text, /visible/);
    assert.doesNotMatch(s.messages.at(-1).text, /private/);
  } finally {
    await t.stop();
  }
});

test("a preview of work that started before muting is still visible after unmuting", async () => {
  const agents = fakeAgents({ claude: "slow", codex: "chat" });
  let prompt;
  agents.find((a) => a.id === "codex").adapter.input = (text) => (prompt = text);
  const t = await start(null, { agents });
  try {
    await t.send("@Claude visible task");
    await t.until((s) => s.activity.claude === "thinking");
    for (const muted of [true, false, true, false]) await t.post("/api/room-agent", { room: "general", id: "codex", muted });
    await t.send("@Codex here");
    await t.until((s) => !s.activity.claude && s.messages.some((m) => m.from === "codex"));
    assert.match(prompt, /At work right now,.*Claude .*visible task/);
  } finally {
    await t.stop();
  }
});

test("muted messages stay out of quotes and previews of another AI's work", async () => {
  const agents = fakeAgents({ claude: "slow", codex: "chat" });
  let prompt;
  agents.find((a) => a.id === "codex").adapter.input = (text) => (prompt = text);
  const t = await start(null, { agents });
  try {
    await t.post("/api/room-agent", { room: "general", id: "codex", muted: true });
    await t.send("@Claude private");
    const s = await t.until((s) => s.activity.claude === "thinking");
    const id = s.messages.find((m) => m.from === "owner").id;
    await t.post("/api/room-agent", { room: "general", id: "codex", muted: false });
    await t.post("/api/send", { room: "general", text: "@Codex here", replyTo: { id } });
    await t.until((s) => !s.activity.claude && s.messages.some((m) => m.from === "codex"));
    assert.match(prompt, /Codex here/);
    assert.doesNotMatch(prompt, /private/);
  } finally {
    await t.stop();
  }
});

test("muting an AI while it answers stops it quietly", async () => {
  const t = await start("long");
  try {
    await t.send("@Claude take your time");
    await t.until((s) => s.activity.claude === "thinking");
    assert.equal((await t.post("/api/room-agent", { room: "general", id: "claude", muted: true })).status, 200);
    const s = await t.until((s) => s.activity.claude !== "thinking", 8000);
    assert.equal(s.activity.claude, undefined);
    assert.ok(!s.messages.some((m) => /couldn't answer/.test(m.text)), "no error message");
    assert.ok(!s.messages.some((m) => m.from === "claude"), "no answer");
  } finally {
    await t.stop();
  }
});

test("deleting a room while an AI answers in it deletes it for good", async () => {
  const t = await start("long");
  try {
    const { id } = await (await t.post("/api/rooms/create", { name: "Short-lived" })).json();
    await t.post("/api/send", { room: id, text: "@Claude take your time" });
    await t.until((s) => s.activity.claude === "thinking", 8000, id);
    assert.equal((await t.post("/api/rooms/delete", { room: id })).status, 200);
    await new Promise((r) => setTimeout(r, 1500)); // (anything the stopped answer would still do)
    assert.equal(fs.existsSync(path.join(t.home, "rooms", id)), false);
    assert.ok(!(await t.state()).rooms.some((r) => r.id === id));
  } finally {
    await t.stop();
  }
});

// ---------- out of usage, replies, pins, quick prompts, hands-free ----------

test("out of usage: each tool's own words are told apart from other errors", () => {
  assert.deepEqual(outOfUsage('Internal error: { "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted", "http_status": 402 }'), { kind: "credits", resets: null });
  assert.deepEqual(outOfUsage("You've hit your limit · resets 3pm (America/Chicago)"), { kind: "limit", resets: "3pm" });
  assert.deepEqual(outOfUsage("You've hit your usage limit. Upgrade to Pro, or try again in 2 hours 5 minutes."), { kind: "limit", resets: "in 2 hours 5 minutes" });
  assert.equal(outOfUsage("Claude AI usage limit reached|1765990800").kind, "limit");
  assert.equal(outOfUsage("Individual quota reached. Resets in 3h12m.").resets, "in 3h12m");
  assert.equal(outOfUsage("Credit balance is too low").kind, "credits");
  for (const limit of [
    "You have exhausted your quota on this model.",
    "You've reached your weekly quota limit. Resets in 3 hours.",
    "Quota limit reached",
    "You've reached your free Grok Build usage limit for now. Upgrade for more.",
    "You hit your spend cap set in your workspace.",
    "Your org is out of usage · ask your admin",
    "You've hit your org's monthly usage limit",
    "You’ve hit your org’s monthly spend limit",
    "API error (status 429 Too Many Requests): You hit your free usage limit.",
  ]) assert.equal(outOfUsage(limit)?.kind, "limit", limit);
  assert.equal(outOfUsage("You've exhausted your capacity on this model. Your quota will reset after 3h12m.").resets, "in 3h12m");
  for (const other of ["You've reached your rate limit. Try again in 20s.", "The network went away.", "no answer after 10 minutes, so CrossTalk stopped it.", "API Error: 529 Overloaded", "429 Too Many Requests: rate limit reached, requests per minute", "Claude isn't signed in. Please run /login", "The model is at capacity right now. Quota exceeded for requests per minute.", ""]) assert.equal(outOfUsage(other), null, other);
  assert.match(outText("Grok", { kind: "credits", resets: null }), /^Grok's usage balance ran out\. Top it up in Grok's own app\./);
});

test("out of usage: said once, not asked again in any room, until Try again", async () => {
  const mode = { claude: "spent", codex: "slow" };
  const app = await start(mode);
  try {
    await app.send("@Claude hello");
    let s = await app.until((s) => s.agents[0].out);
    assert.equal(s.messages.filter((m) => /Claude's usage balance ran out/.test(m.text)).length, 1);
    assert.ok(!s.messages.some((m) => /402|couldn't answer/.test(m.text)));
    assert.equal(s.activity.claude, undefined);
    s = await app.until((s) => s.messages.some((m) => m.from === "codex") && !s.activity.codex); // (asks who carries on)

    // (a message for everyone: Codex answers, Claude is left alone without a word)
    const before = s.messages.length;
    await app.send("hello all");
    s = await app.until((s) => s.messages.slice(before).some((m) => m.from === "codex"));
    assert.deepEqual(s.messages.slice(before).map((m) => m.from), ["owner", "codex"]);

    // (called by name, here and in another room: told, not asked)
    const { id } = await (await app.post("/api/rooms/create", { name: "Other" })).json();
    await app.post("/api/send", { room: id, text: "@Claude are you there?" });
    s = await app.until((s) => s.messages.some((m) => /Claude is out of usage/.test(m.text)), 8000, id);
    assert.equal(s.activity.claude, undefined);

    // (Try again: it answers what it missed in that room)
    mode.claude = "slow";
    assert.equal((await app.post("/api/agent-retry", { id: "claude", room: id })).status, 200);
    s = await app.until((s) => s.messages.some((m) => m.from === "claude"), 8000, id);
    assert.equal(s.agents[0].out, null);
  } finally {
    await app.stop();
  }
});

test("out of usage: one other AI asks the owner who carries on, and only then does anyone start", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-out-"));
  const told = path.join(dir, "told.txt");
  const mode = { claude: "spent", codex: "ask", gemini: "ask", grok: "ask" };
  const used = { claude: 100, codex: 70, gemini: 5 };
  process.env.CROSSTALK_FAKE_TOLD = told;
  const app = await start(mode, { limitsReader: async (a) => (used[a.id] == null ? { unavailable: "no", at: Date.now() } : { windows: [{ name: "5-hour", used: used[a.id], resets: Date.now() + 3_600_000 }], at: Date.now() }) });
  const from = (s, id) => s.messages.filter((m) => m.from === id);
  try {
    await app.post("/api/limits", {});
    await app.send("@Claude build the login page");
    let s = await app.until((s) => from(s, "gemini").length === 1 && !s.activity.gemini);
    // (the one with the most usage left, alone, with buttons for the owner)
    assert.deepEqual(from(s, "codex").concat(from(s, "grok")), []);
    assert.equal(from(s, "gemini")[0].ask.options.length >= 2, true);
    const asked = fs.readFileSync(told, "utf8");
    assert.match(asked, /Claude just ran out of usage \(it resets [^)]+\), so it stopped before it finished what it was asked: "@Claude build the login page"/);
    assert.match(asked, /you: 5% of its 5-hour limit used/);
    assert.match(asked, /Codex: 70% of its 5-hour limit used/);
    assert.match(asked, /Grok: not known/);
    assert.match(asked, /Claude \([^)]*out of usage, resets /);

    // (a choice reaches the AI that asked, in a normal turn)
    await app.post("/api/answer", { room: "general", id: from(s, "gemini")[0].id, option: 0 });
    s = await app.until((s) => from(s, "gemini").length === 2);
    assert.doesNotMatch(fs.readFileSync(told, "utf8").split("=====").at(-1).split("--- End ---")[1], /just ran out of usage/);

    // (a message for the whole room went to every AI anyway: nobody has to take over)
    mode.gemini = "spent";
    mode.codex = mode.grok = "slow";
    await app.send("hello all");
    s = await app.until((s) => s.agents.find((a) => a.id === "gemini").out && from(s, "codex").length === 1 && from(s, "grok").length === 1);
    await new Promise((r) => setTimeout(r, 600));
    s = await app.state();
    assert.equal(from(s, "codex").length + from(s, "grok").length, 2);
  } finally {
    delete process.env.CROSSTALK_FAKE_TOLD;
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("out of usage: the next AI is asked when the first is out too, and none is once the owner has moved on", async () => {
  const mode = { claude: "spent", codex: "spent", gemini: "slow" };
  let wait = 0;
  const app = await start(mode, { limitsReader: async (a) => (await new Promise((r) => setTimeout(r, wait)), { windows: [{ name: "Week", used: a.id === "codex" ? 1 : 20, resets: null }], at: Date.now() - 60_000 }) });
  try {
    await app.post("/api/limits", {});
    await app.send("@Claude fix the bug");
    let s = await app.until((s) => s.messages.some((m) => m.from === "gemini"));
    assert.ok(s.agents.find((a) => a.id === "codex").out);
    assert.equal(s.messages.filter((m) => m.from === "gemini").length, 1);

    // (the owner writes to Gemini while CrossTalk is still looking at the limits: that's the one answer)
    mode.claude = "slow";
    await app.post("/api/agent-retry", { id: "claude", room: "general" });
    await app.until((s) => s.messages.some((m) => m.from === "claude") && !s.activity.claude);
    mode.claude = "spent";
    wait = 900;
    await app.send("@Claude and the other bug");
    await app.until((s) => s.agents[0].out);
    await app.send("@Gemini you do it");
    await new Promise((r) => setTimeout(r, 1800));
    s = await app.state();
    assert.equal(s.messages.filter((m) => m.from === "gemini").length, 2);
  } finally {
    await app.stop();
  }
});

test("out of usage: Try again also answers another AI that asked", async () => {
  const mode = { claude: "spent", codex: "nudge" };
  const app = await start(mode);
  try {
    await app.send("@Codex who should do this?");
    await app.until((s) => s.agents[0].out && s.messages.some((m) => m.from === "codex"));
    mode.claude = "slow";
    await app.post("/api/agent-retry", { id: "claude", room: "general" });
    const s = await app.until((s) => s.messages.some((m) => m.from === "claude"));
    // (still counted as a hand-off between AIs)
    assert.equal(s.messages.find((m) => m.from === "claude").hop, 2);
  } finally {
    await app.stop();
  }
});

test("out of usage: when nobody is left to answer, the owner is told", async () => {
  const app = await start("spent");
  try {
    await app.send("hello");
    await app.until((s) => s.agents[0].out && s.agents[1].out);
    await app.send("anyone?");
    const s = await app.until((s) => s.messages.some((m) => /Claude and Codex are out of usage/.test(m.text)));
    assert.equal(s.messages.filter((m) => /ran out/.test(m.text)).length, 2);
  } finally {
    await app.stop();
  }
});

test("replies: the AI gets the message (or the part) the reply is about, and by voice it's told so", async () => {
  const app = await start({ claude: "chat", codex: "chat" });
  try {
    await app.send("@Claude the sky is blue and the sea is green");
    let s = await app.until((s) => s.messages.some((m) => m.from === "claude"));
    const first = s.messages.find((m) => m.from === "owner").id;
    await app.post("/api/send", { room: "general", text: "@Codex is this right?", replyTo: { id: first, part: "the sea is green" }, voice: true });
    s = await app.until((s) => s.messages.some((m) => m.from === "codex"));
    const asked = s.messages.find((m) => m.text === "@Codex is this right?");
    assert.deepEqual(asked.replyTo, { id: first, from: "owner", text: "the sea is green" });
    assert.equal(asked.voice, true);
    const got = s.messages.find((m) => m.from === "codex").text;
    assert.match(got, /replying to this message from [^"]*: "the sea is green"/);
    assert.match(got, /said out loud, hands-free/);
    // (its own message: "you"; a message that isn't there: sent without it)
    const answer = s.messages.find((m) => m.from === "claude");
    await app.post("/api/send", { room: "general", text: "@Claude sure?", replyTo: { id: answer.id } });
    s = await app.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
    assert.match(s.messages.filter((m) => m.from === "claude")[1].text, /replying to this message from you: /);
    await app.post("/api/send", { room: "general", text: "@Claude ok", replyTo: { id: "nope" } });
    s = await app.until((s) => s.messages.filter((m) => m.from === "claude").length === 3);
    assert.equal(s.messages.find((m) => m.text === "@Claude ok").replyTo, undefined);
    const md = await (await app.post("/api/export", { room: "general", format: "md" })).text();
    assert.match(md, /> Replying to [^\n]*the sea is green/);
  } finally {
    await app.stop();
  }
});

test("replies: a long message goes in full to an AI that isn't getting the message itself", async () => {
  const app = await start({ claude: "slow", codex: "chat" });
  try {
    const long = `${"word ".repeat(700)}the end of it`;
    await app.send(`@Claude ${long}`);
    let s = await app.until((s) => s.messages.some((m) => m.from === "claude"));
    const id = s.messages.find((m) => m.from === "owner").id;
    // (Codex gets the message and the reply together: quoted by its start)
    await app.post("/api/send", { room: "general", text: "@Codex one", replyTo: { id } });
    s = await app.until((s) => s.messages.some((m) => m.from === "codex"));
    assert.ok(s.messages.find((m) => m.text === "@Codex one").replyTo.text.length < 1600);
    assert.equal(s.messages.find((m) => m.from === "codex").text.split("the end of it").length - 1, 2); // (the message, and Claude's answer)
    // (then it's not among the new ones anymore: all of it)
    await app.post("/api/send", { room: "general", text: "@Codex two", replyTo: { id } });
    s = await app.until((s) => s.messages.filter((m) => m.from === "codex").length === 2);
    assert.match(s.messages.filter((m) => m.from === "codex")[1].text, /the end of it"\)/);
  } finally {
    await app.stop();
  }
});

test("pins: kept with the room, only for messages that are there, and gone when their message is", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  let app = await start("slow", { home, keepHome: true });
  try {
    await app.send("@Claude remember the plan");
    let s = await app.until((s) => s.messages.some((m) => m.from === "claude"));
    const [mine, answer] = [s.messages.find((m) => m.from === "owner").id, s.messages.find((m) => m.from === "claude").id];
    const pins = (s) => s.rooms.find((r) => r.id === "general").pins;
    assert.equal((await app.post("/api/pin", { room: "general", id: "nope", on: true })).status, 400);
    for (const id of [mine, answer, mine]) assert.equal((await app.post("/api/pin", { room: "general", id, on: true })).status, 200);
    s = await app.state();
    assert.deepEqual(pins(s).map((p) => [p.id, p.from, p.recent]), [[mine, "owner", true], [answer, "claude", true]]);
    assert.equal(pins(s)[0].text, "@Claude remember the plan");
    await app.stop();

    // (after a restart; then its message is deleted as too old)
    const file = path.join(home, "rooms", "general", "chat.json");
    const chat = JSON.parse(fs.readFileSync(file, "utf8"));
    chat.messages.find((m) => m.id === mine).at = Date.now() - 40 * 24 * 3600_000;
    for (const m of chat.messages.slice(0, chat.messages.findIndex((m) => m.id === mine))) m.at = Date.now() - 41 * 24 * 3600_000;
    fs.writeFileSync(file, JSON.stringify(chat));
    app = await start("slow", { home, keepHome: true });
    assert.equal(pins(await app.state()).length, 2);
    await app.post("/api/delete-old", { days: 30 });
    assert.deepEqual(pins(await app.state()).map((p) => p.id), [answer]);
    await app.post("/api/pin", { room: "general", id: answer, on: false });
    assert.deepEqual(pins(await app.state()), []);
  } finally {
    await app.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("quick prompts and notifications: starting set, names as they're typed, kept in settings", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  let app = await start("slow", { home, keepHome: true });
  try {
    let { settings } = await app.state();
    assert.ok(settings.prompts.some((p) => p.name === "review"));
    assert.equal(settings.notify, true);
    await app.post("/api/settings", { notify: false, prompts: [{ name: " Explain Simply! ", text: "Explain it simply." }, { name: "", text: "no name" }, { name: "empty", text: "  " }, null] });
    await app.stop();
    app = await start("slow", { home, keepHome: true });
    ({ settings } = await app.state());
    assert.deepEqual(settings.prompts, [{ name: "explain-simply", text: "Explain it simply." }]);
    assert.equal(settings.notify, false);
    await app.post("/api/settings", { prompts: [] });
    assert.deepEqual((await app.state()).settings.prompts, []);
  } finally {
    await app.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("hands-free: hears when the talking starts and stops, and not a quiet or noisy room", () => {
  // (a voice: loud and changing; a room: a steady low noise)
  const sound = (seconds, loud) => Float32Array.from({ length: Math.round(seconds * 16000) }, (_, i) => Math.sin(i * 0.21) * loud * (loud > 0.05 ? 0.6 + 0.4 * Math.sin(i / 900) : 1));
  const feed = (parts, options = {}) => {
    const said = [];
    const l = createListener({ ...options, onSpeech: (s) => said.push(s.length / 16000) });
    for (const p of parts) for (let i = 0; i < p.length; i += 128) l.push(p.subarray(i, i + 128));
    return said;
  };
  assert.deepEqual(feed([sound(20, 0.002)]), []);
  assert.deepEqual(feed([sound(20, 0.012)]), []);
  // (two things said, with a short breath inside the first one)
  const two = feed([sound(1, 0.003), sound(1.5, 0.2), sound(0.6, 0.003), sound(1, 0.2), sound(2, 0.003), sound(1, 0.2), sound(2, 0.003)]);
  assert.equal(two.length, 2);
  assert.ok(two[0] > 3 && two[0] < 5.5, `first: ${two[0]}s`);
  assert.ok(two[1] > 1 && two[1] < 3.2, `second: ${two[1]}s`);
  // (a click is nothing; a shorter pause splits sooner)
  assert.deepEqual(feed([sound(1, 0.003), sound(0.06, 0.5), sound(3, 0.003)]), []);
  assert.equal(feed([sound(1, 0.003), sound(1, 0.2), sound(1.1, 0.003), sound(1, 0.2), sound(2, 0.003)], { pause: 0.9 }).length, 2);
  // (a fan switched on: not a voice that never stops, and what's said over it is still heard)
  const hum = (a, b) => a.map((x, i) => x + b[i]);
  assert.deepEqual(feed([sound(60, 0.003), sound(120, 0.03)]).filter((s) => s > 5), []);
  const over = feed([sound(30, 0.003), sound(20, 0.02), hum(sound(2, 0.3), sound(2, 0.02)), sound(10, 0.02)]);
  assert.ok(over.length >= 1 && over.at(-1) > 2 && over.at(-1) < 5, `over a fan: ${over}`);
  // (it never grows without end)
  assert.equal(feed([sound(12, 0.2)], { longest: 5 }).length, 2);
});

test("hands-free: a name called at the start is an @mention; a name talked about isn't", () => {
  const heard = (t) => callNames(t, AGENTS);
  assert.equal(heard("Claude, what do you think?"), "@Claude, what do you think?");
  assert.equal(heard("Hey Codex can you check that?"), "Hey @Codex can you check that?");
  assert.equal(heard("Claude and Gemini, compare these."), "@Claude and @Gemini, compare these.");
  assert.equal(heard("Claude, Codex, and Grok: go."), "@Claude, @Codex, and @Grok: go.");
  assert.equal(heard("Chat GPT, write the plan."), "@Codex, write the plan.");
  assert.equal(heard("Everyone, say hi."), "@everyone, say hi.");
  assert.equal(heard("Okay, Claude, go on."), "Okay, @Claude, go on.");
  for (const same of ["Okay, Claude said the plan is fine. Codex, do you agree?", "Okay Gemini is wrong, so what do we do?", "Okay, everyone agrees with that, right?", "Claude said it was fine.", "I think Claude, or maybe Codex, is right.", "What's the plan?", "Gemini's answer was better.", "Hey Claude's answer was wrong"]) assert.equal(heard(same), same);
  assert.deepEqual(findMentions(heard("Claude, what did @Codex say?"), AGENTS), ["claude", "codex"]);
  assert.ok(saysGoodbye("End the call.") && saysGoodbye("hang up") && !saysGoodbye("How do I end the call in my app?"));
});

// ---------- documents, and what the AIs can do in a room's folder ----------

test("a file block can have code blocks of its own", () => {
  const { text, files } = extractFiles("Hi\n```file:a.md\n# A\n```js\nx\n```\nafter\n```\nmid\n````file:b.md\n```\nplain\n```\n````\n```save:src/c.txt\nc```\nend\n```file:d.txt\nnever closed");
  assert.deepEqual(files, [{ name: "a.md", content: "# A\n```js\nx\n```\nafter" }, { name: "b.md", content: "```\nplain\n```" }, { name: "src/c.txt", content: "c", save: true }]);
  assert.equal(text, "Hi\n\nmid\n\nend\n```file:d.txt\nnever closed");
});

test("chat formatting keeps code, pipes and every word in a plan", () => {
  const blocks = parseMarkdown([
    "---", "Owner: keep this", "---", "",
    "| AI | Work | Files |", "|---|---|---|",
    "| Claude | **Roof** \\| porch | `roof.ply` |",
    "| Codex | `a | b` | `street.js` |",
    "| Grok | Villa | Extra | Keep this too |",
  ].join("\n"), { chat: true });
  const table = blocks.find((b) => b.type === "table");
  assert.deepEqual(table.rows[1].map(plainText), ["Codex", "a | b", "street.js"]);
  assert.equal(plainText(table.rows[0][1]), "Roof | porch");
  assert.ok(table.rows[0][1][0].bold);
  assert.match(JSON.stringify(blocks), /Keep this too/);
  assert.match(JSON.stringify(blocks), /Owner: keep this/);
});

test("chat formatting draws a plan as safe text, including file names and mentions", async (t) => {
  const { drawChat } = await import("../public/files.js");
  // Enough of the window to inspect the actual elements without opening a browser.
  const made = [];
  const node = (tag) => {
    const children = [];
    const e = {
      tag, style: {}, children,
      append(...items) { children.push(...items); },
      appendChild(item) { children.push(item); return item; },
      get lastChild() { return children.at(-1); },
      get textContent() { return children.map((c) => c.textContent ?? c).join(""); },
      set textContent(value) { children.splice(0, children.length, value); },
    };
    made.push(e);
    return e;
  };
  globalThis.document = { createElement: node, createTextNode: (s) => s };
  t.after(() => { delete globalThis.document; });
  const textOf = (tag) => made.filter((e) => e.tag === tag).map((e) => e.textContent);
  const message = [
    "### Plan", "", "| AI | Only touches |", "|---|---|", "| @Claude | `house.ply` |",
    "", "**How the parts fit together:**", "- **Keep `street.js`.**", "- *Review* this", "  1. Check it.",
    "", "> A note", "", "```js", "**literal** @Claude", "```", "",
    "<img onerror=bad> [unsafe](javascript:bad) ![picture](https://example.org/image.png)",
  ].join("\n");
  const box = drawChat(message, {
    words: (s) => [s.replace("@Claude", "MENTION")],
    code: (spot, name) => { spot.textContent = "FILE " + name; return spot; },
  });
  assert.deepEqual(textOf("h3"), ["Plan"]);
  assert.deepEqual(textOf("th"), ["AI", "Only touches"]);
  assert.deepEqual(textOf("td"), ["MENTION", "FILE house.ply"]);
  assert.match(textOf("strong").join(""), /How the parts fit together:Keep FILE street\.js\./);
  assert.deepEqual(textOf("em"), ["Review"]);
  assert.equal(textOf("ul").length, 1);
  assert.deepEqual(textOf("ol"), ["Check it."]);
  assert.deepEqual(textOf("blockquote"), ["A note"]);
  assert.deepEqual(textOf("pre"), ["**literal** @Claude"]);
  assert.match(box.textContent, /<img onerror=bad>/);
  assert.ok(!made.some((e) => e.tag === "img" || e.tag === "script" || e.href?.startsWith("javascript:")));
});

// What a message looks like as text: `code` in ‹›, code blocks in [], one line for each block.
const asText = (text) => {
  const words = (runs) => runs.map((r) => (r.code ? `‹${r.text}›` : r.text)).join("");
  return parseMarkdown(text, { chat: true })
    .map((b) => (b.type === "code" ? `[${b.text}]` : b.type === "list" ? b.items.map((i) => words(i.runs)).join("\n") : b.type === "table" ? [b.head, ...b.rows].map((r) => r.map(words).join("|")).join("\n") : words(b.runs ?? [])))
    .join("\n");
};

test("chat formatting leaves Windows paths exactly as written", () => {
  for (const said of [
    String.raw`It's in C:\Users\me\.claude\settings.json now`,
    String.raw`Saved to C:\Projects\_old\house_v2.ply, (D:\a\.b) and "E:\-x\y"`,
    String.raw`Delete C:\temp\*.log and D:\a\*.tmp`,
    String.raw`Look in \\server\_share\plans, %USERPROFILE%\.grok\bin, ~\.crosstalk and ..\_lib\a.js`,
    String.raw`C:\Program Files\.tools\x.exe and src\_lib\a.js`,
    String.raw`Use \d+\.\d+ to find a number`,
  ]) assert.equal(asText(said), said);
  // (bold around a path still works, and a backslash still turns formatting off)
  const [bold] = parseMarkdown(String.raw`**C:\Users\me\.claude** is it`, { chat: true })[0].runs;
  assert.deepEqual([bold.text, bold.bold], [String.raw`C:\Users\me\.claude`, true]);
  assert.equal(asText(String.raw`Use \*stars\* and snake\_case. 1\. not a list`), "Use *stars* and snake_case. 1. not a list");
});

test("chat formatting keeps code in a list, pasted code and every word around a code fence", () => {
  const code = "if (a) {\n  b();\n}";
  const inList = (pad) => `1. Do this:\n\n${pad}\`\`\`js\n${code.split("\n").map((l) => pad + l).join("\n")}\n${pad}\`\`\`\n\n2. Then that`;
  for (const pad of ["", "  ", "   ", "    ", "        ", "\t"]) assert.equal(asText(inList(pad)), `Do this:\n[${code}]\nThen that`);
  const pasted = "def f(x):\n    if x:\n        return x * 2";
  assert.equal(asText(pasted), pasted);
  assert.equal(asText("```npm test``` runs the tests"), "‹npm test› runs the tests");
  assert.equal(asText("```const a = 1;\nconst b = 2;\n```"), "[const a = 1;\nconst b = 2;]");
  assert.equal(asText("````md\n```js\nx\n```\n````"), "[```js\nx\n```]");
  // (typed by hand: right behind the words, and with more words right behind the code)
  assert.equal(asText("What's wrong here?```js\nlet a = 1;\n  b();\n```\nThanks"), "What's wrong here?\n[let a = 1;\n  b();]\nThanks");
  assert.equal(asText("```\nlet a = 1;\nb();``` thanks\n\n```js\nc\n```"), "[let a = 1;\nb();]\nthanks\n[c]");
  assert.equal(asText("- Here:```js\n  a {\n    b\n  }\n  ```\n- Then that"), "Here:\n[a {\n  b\n}]\nThen that");
  assert.equal(asText("Type ``` to start code"), "Type ``` to start code");
  assert.equal(asText("Code starts and ends with ```\n\n```js\na\n```"), "Code starts and ends with ```\n[a]");
  assert.equal(asText("```js\na(); // ends with ```\nb();\n```\nDone"), "[a(); // ends with ```\nb();]\nDone");
  assert.equal(asText("## Using C#\n\n### Closed ###"), "Using C#\nClosed");
  assert.equal(asText("Name: ______ Password: ********"), "Name: ______ Password: ********");
  const [both] = parseMarkdown("***both***", { chat: true })[0].runs;
  assert.deepEqual(both, { text: "both", bold: true, italic: true });
});

test("chat formatting never loses a word, whatever an AI writes", () => {
  const bits = ["word", "**bold**", "*it*", "***both***", "`code`", "```js\nlet a = 1;\n```", "```one line```", "    ```\n    x y\n    ```", "- item", "  - deeper", "1. first", "> said", "## Head #", "| a | b |\n|---|---|\n| c | d | e |", "[site](https://a.b/c_(d))", "[app.js](src/app.js)", String.raw`C:\a\.b\*.c`, "__init__", "a_b_c", "~~gone~~", "---", "\n", "\n\n", "   ", "\t", "***", "```", "~~~", "|", "\\", "[", "](", "x < y", "<br>", "# ", "#"];
  let n = 7;
  const next = (max) => (n = (n * 48271) % 2147483647) % max;
  const all = (text) => parseMarkdown(text, { chat: true }).flatMap((b) => (b.type === "code" ? [b.lang, b.text] : b.type === "list" ? b.items.flatMap((i) => [i.number, ...i.runs.flatMap((r) => [r.text, r.link, r.file])]) : b.type === "table" ? [b.head, ...b.rows].flat(2).flatMap((r) => [r.text, r.link, r.file]) : (b.runs ?? []).flatMap((r) => [r.text, r.link, r.file]))).join(" ");
  for (let i = 0; i < 4000; i++) {
    const text = Array.from({ length: 1 + next(9) }, () => bits[next(bits.length)] + ["", " ", "\n", "\n\n"][next(4)]).join("");
    const shown = all(text);
    const lost = (text.replace(/<br>/g, " ").match(/[A-Za-z0-9]+/g) ?? []).filter((w) => !shown.includes(w));
    assert.deepEqual(lost, [], `lost from ${JSON.stringify(text)}`);
  }
});

test("chat formatting stays quick with a long paste", () => {
  const pastes = { links: "[a](https://x.y/z) ", paths: "C:\\Users\\me\\.git\\a_b.js\n", bold: "**a** b ", code: "`a` b " };
  for (const [what, bit] of Object.entries(pastes)) {
    const from = performance.now();
    parseMarkdown(bit.repeat(5000), { chat: true });
    const took = performance.now() - from;
    assert.ok(took < 1000, `5,000 ${what}: ${Math.round(took)} ms`);
  }
});

test("reading aloud: a table is said row by row, without its lines", () => {
  assert.equal(sayable("The plan:\n\n| AI | Work |\n|---|:---:|\n| Claude | **Roof** |\n| Codex | `street.js` |\n\n---\n\n10:30 - 11:00, a || b"), "The plan: AI, Work. Claude, Roof . Codex, street.js. 10:30 - 11:00, a, b");
});

test("chat formatting shows where a link to a file goes, and keeps web links whole", async (t) => {
  const { drawChat } = await import("../public/files.js");
  const node = (tag) => {
    const children = [];
    return { tag, style: {}, children, append: (...x) => void children.push(...x), appendChild: (x) => (children.push(x), x), get lastChild() { return children.at(-1); }, get textContent() { return children.map((c) => c.textContent ?? c).join(""); }, set textContent(v) { children.splice(0, children.length, v); } };
  };
  globalThis.document = { createElement: node, createTextNode: (s) => s };
  t.after(() => { delete globalThis.document; });
  const chat = { words: (s) => [s], code: (spot, name) => { spot.textContent = `‹${name}›`; } };
  const shown = (text) => drawChat(text, chat).textContent;
  assert.equal(shown("Open [app.js](src/app.js)"), "Open ‹src/app.js›");
  assert.equal(shown("Open [`app.js`](src/app.js)"), "Open ‹src/app.js›");
  assert.equal(shown("Read [the **plan**](docs/plan.md) first"), "Read the plan (‹docs/plan.md›) first");
  assert.equal(shown("See [app.js](<C:/My work/src/app.js:42>)"), "See ‹C:/My work/src/app.js:42›");
  assert.equal(shown("See [roof plan.md](roof%20plan.md)"), "See ‹roof plan.md›");
  assert.equal(shown("See [Setup](#setup)"), "See Setup");
  assert.equal(shown("[x](javascript:alert(1))"), "x (‹javascript:alert(1)›)");
  const links = (text) => parseMarkdown(text, { chat: true })[0].runs.filter((r) => r.link).map((r) => r.link);
  assert.deepEqual(links("[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) and https://en.wikipedia.org/wiki/Foo_(bar)."), ["https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"]);
  assert.deepEqual(links("(see https://example.com/a)"), ["https://example.com/a"]);
  // (a made document shows a link's words only, as before)
  assert.equal(plainText(parseMarkdown("[app.js](src/app.js)")[0].runs), "app.js");
});

test("documents: Markdown and CSV become real files, with the same words in them", async () => {
  const md = "# Plan\n\nDig, **then** plant & <water>.\n\n1. One\n2. Two\n\n| A | B |\n|---|--:|\n| x | 1 |";
  const pdf = await makeFile("plan.pdf", `${md}\n\nEspañol 你好 안녕 😀`);
  assert.equal(pdf.data.toString("latin1", 0, 5), "%PDF-");
  assert.deepEqual([pdf.name, pdf.source.name], ["plan.pdf", "plan.md"]);
  const doc = await makeFile("plan.doc", md);
  assert.equal(doc.name, "plan.docx");
  assert.match(officeText(doc.data, ".docx").text, /^# Plan\n\nDig, then plant & <water>\.\n\n- One\n- Two\n\n\| A \| B \|\n\| --- \| --- \|\n\| x \| 1 \|$/);
  const book = await makeFile("b.xlsx", '# Sheet: One\nItem,Price,Id\n"Roses, red",$12.50,007\nSum,=SUM(B2:B2),\nBad,"=WEBSERVICE(""http://x"")",=cmd|\' /C calc\'!A0\n# Sheet: Two\nHi');
  assert.deepEqual(parseSheets(officeText(book.data, ".xlsx").text).map((s) => [s.name, s.rows]), [["One", [["Item", "Price", "Id"], ["Roses, red", "12.5", "007"], ["Sum", "=SUM(B2:B2)"], ["Bad", '=WEBSERVICE("http://x")', "=cmd|' /C calc'!A0"]]], ["Two", [["Hi"]]]]);
  // (only the safe formula is one; the others stay words)
  const { unzip } = await import("../src/zip.mjs");
  assert.equal(unzip(book.data).get("xl/worksheets/sheet1.xml")().toString().match(/<f>/g).length, 1);
  const deck = await makeFile("d.pptx", "# Garden\n\nSpring\n\n---\n\n## Why\n\n- Fun");
  assert.equal(officeText(deck.data, ".pptx").text, "# Garden\n\n- Spring\n\n---\n\n# Why\n\n- Fun");
  await assert.rejects(makeFile("photo.jpg", "not a photo"), /only as SVG/);
  assert.throws(() => officeText(Buffer.from("not a zip file at all, just words"), ".docx"));
  // (text stays text: no link but a web or mail address)
  assert.deepEqual(parseMarkdown("[x](javascript:alert(1)) [y](https://a.b)")[0].runs.filter((r) => r.link).map((r) => r.link), ["https://a.b"]);
  assert.equal(plainText(parseMarkdown("a_b_c and 2*3*4")[0].runs), "a_b_c and 2*3*4");
});

test("documents from an AI are attached, shown closed off, and their words go to the other AIs", async () => {
  const t = await start({ claude: "docs", codex: "chat" });
  try {
    await t.send("@Claude make me everything");
    const s = await t.until((s) => s.messages.some((m) => /photo\.jpg/.test(m.text)));
    const reply = s.messages.find((m) => m.from === "claude");
    assert.equal(reply.text, "All yours.");
    assert.deepEqual(reply.attachments.map((a) => [a.name, a.source ?? null]), [["plan.pdf", "plan.md"], ["letter.docx", "letter.md"], ["budget.xlsx", "budget.csv"], ["deck.pptx", "deck.md"], ["game.html", null], ["notes.md", null]]);
    const at = (name) => `http://127.0.0.1:${t.port}/files/${reply.attachments.find((a) => a.name === name || a.source === name).id}/${name}`;
    assert.match(await (await fetch(at("notes.md"))).text(), /let x = 1;\n```\n\nThe end\.$/);
    assert.equal(await (await fetch(at("letter.md"))).text(), "# Letter\n\n- one\n- two");
    // (a web page is a download, unless it's opened in its closed-off frame)
    assert.match((await fetch(at("game.html"))).headers.get("content-disposition"), /^attachment/);
    const page = await fetch(`${at("game.html")}?page=1`);
    assert.match(page.headers.get("content-type"), /^text\/html/);
    const rules = page.headers.get("content-security-policy");
    assert.match(rules, /^sandbox allow-scripts; default-src 'none'/);
    assert.doesNotMatch(rules, /allow-same-origin|connect-src|https?:/);
    assert.match((await fetch(`${at("notes.md")}?page=1`)).headers.get("content-disposition"), /^attachment/);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/vendor/pdfjs/build/pdf.min.mjs`)).status, 200);
    for (const no of ["package.json", "build/../package.json", "wasm/..%2fpackage.json"]) assert.equal((await fetch(`http://127.0.0.1:${t.port}/vendor/pdfjs/${no}`)).status, 404);
    await t.send("@Codex what's in it?");
    const c = await t.until((s) => s.messages.some((m) => m.from === "codex"));
    assert.match(c.messages.find((m) => m.from === "codex").text, /plan\.pdf \([^)]*\) at [^\]]*plan\.pdf; its text is at [^\]]*plan\.md\]/);
  } finally {
    await t.stop();
  }
});

test("attaching: a Word file's words are read, and sound can be played from the middle", async () => {
  const t = await start("chat");
  try {
    const up = async (name, data) => (await fetch(`http://127.0.0.1:${t.port}/api/upload`, { method: "POST", headers: { "X-Crosstalk-Secret": t.secret, "X-File-Name": encodeURIComponent(name) }, body: data })).json();
    const doc = await up("letter.docx", (await makeFile("letter.docx", "# Hello\n\nFrom me.")).data);
    assert.equal(doc.source, "letter.docx.md");
    assert.equal(await (await fetch(`http://127.0.0.1:${t.port}/files/${doc.id}/letter.docx.md`)).text(), "# Hello\n\nFrom me.");
    assert.equal((await up("broken.docx", "not a Word file")).source, undefined);
    const song = await up("a.mp3", "0123456789");
    const part = await fetch(`http://127.0.0.1:${t.port}/files/${song.id}/a.mp3`, { headers: { Range: "bytes=4-6" } });
    assert.deepEqual([part.status, part.headers.get("content-range"), part.headers.get("content-type"), await part.text()], [206, "bytes 4-6/10", "audio/mpeg", "456"]);
  } finally {
    await t.stop();
  }
});

test("a room's folder: files from the AIs can only go inside it, and never where programs look", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-folder-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-outside-"));
  try {
    assert.equal(placeFor(dir, "./a/b.txt").rel, "a/b.txt");
    for (const bad of ["../x.txt", "a/../../x.txt", "C:\\Windows\\x.txt", "C:x.txt", "/etc/x", "\\\\pc\\share\\x", "", "nul", "con.txt", "x.txt:hidden", "x. ", ".git/hooks/pre-commit", "sub/.GIT/config", ".claude/settings.json", ".vscode/tasks.json", ".env", "deep/.env.local", "id_rsa", ".mcp.json"]) assert.throws(() => placeFor(dir, bad), undefined, bad);
    fs.symlinkSync(out, path.join(dir, "link"), "junction");
    assert.throws(() => placeFor(dir, "link/x.txt"), /outside/);
    assert.throws(() => placeFor(dir, "link/new/x.txt"), /outside/);
    assert.ok(!guarded("src/app.js") && guarded("a/.husky/pre-push"));
    // (not a whole drive, the user's folder, Windows, or CrossTalk's own)
    const home = path.join(out, "home");
    fs.mkdirSync(home);
    assert.equal(whyNotWritable(dir, home), null);
    for (const no of [path.parse(dir).root, os.homedir(), path.dirname(os.homedir()), path.join(os.homedir(), ".claude"), home, out]) assert.ok(whyNotWritable(no, home), no);
    // (a file that was there before isn't replaced when it can't be read)
    fs.writeFileSync(path.join(dir, "mine.txt"), "the owner's");
    const { saved } = await saveInFolder([{ name: "mine.txt", content: "new" }, { name: "new.txt", content: "1" }, { name: "r.pdf", content: "# R" }], dir, () => false);
    assert.deepEqual(saved, [{ rel: "mine (2).txt", replaced: false }, { rel: "new.txt", replaced: false }, { rel: "r.pdf", replaced: false }]);
    assert.equal(fs.readFileSync(path.join(dir, "mine.txt"), "utf8"), "the owner's");
    assert.equal(fs.readFileSync(path.join(dir, "r.pdf"), "latin1").slice(0, 5), "%PDF-");
    assert.equal(changeNote("Claude", "C:\\x\\site", new Map([["a", "1"], ["b", "1"]]), new Map([["a", "2"], ["c", "1"]])), "Claude added c; changed a; deleted b in site.");
    assert.equal(changeNote("Claude", dir, new Map(), new Map()), null);
    assert.match(changeNote("Codex", dir, new Map(), new Map([[".claude/settings.json", "1"]])), /Look at \.claude\/settings\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("a room's folder: Claude may edit only there when the owner allows it, and never its settings", () => {
  const args = claudeAdapter.args({ session: "s", isNew: true, readable: ["C:\\x"], writable: "C:\\x\\site", guard: true });
  assert.deepEqual(args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools")), ["Edit(//c/x/site/**)", "Write(//c/x/site/**)"]);
  const no = args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--add-dir"));
  for (const rule of ["Read(**/.env)", "Edit(//c/x/site/.git/**)", "Write(//c/x/site/.claude/**)", "Edit(//c/x/site/**/.env)"]) assert.ok(no.includes(rule), rule);
  assert.ok(!claudeAdapter.args({ session: "s", isNew: true }).includes("--allowedTools"));
  // (Codex: its sandbox on that folder alone, not the temp folder or any its own settings add, and no internet)
  const codex = codexAdapter.args({ session: null, outFile: "x", writable: "C:\\x\\site" });
  assert.equal(codex[codex.indexOf("--sandbox") + 1], "workspace-write");
  assert.equal(codex[codex.indexOf("-C") + 1], "C:\\x\\site");
  for (const s of ["exclude_tmpdir_env_var=true", "exclude_slash_tmp=true", "network_access=false", "writable_roots=[]"]) assert.ok(codex.includes(`sandbox_workspace_write.${s}`), s);
});

test("a room's folder: read only, read and write, and write only", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-work-"));
  const base = path.basename(dir);
  const t = await start({ claude: "code", codex: "save" }, { pickFolder: async () => dir });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const make = async (access) => (await (await t.post("/api/rooms/create", { name: access, folder: picked.path, access })).json()).id;
    const say = (room, text) => t.post("/api/send", { room, text });
    const notes = (s) => s.messages.filter((m) => m.from === "system").map((m) => m.text);

    // read only: a file an AI wants to save isn't saved, and the owner is told
    const look = await make("read");
    await say(look, "@Codex save it");
    let s = await t.until((s) => notes(s).some((n) => /wasn't saved/.test(n)), 8000, look);
    assert.ok(notes(s).some((n) => /can't write in this room's folder/.test(n)));
    assert.deepEqual(fs.readdirSync(dir), []);

    // read and write: Claude writes there itself, Codex's save blocks are checked and saved, and each is told
    const both = await make("both");
    s = await t.state(both);
    assert.equal(s.rooms.find((r) => r.id === both).access, "both");
    await say(both, "@Claude @Codex write it");
    s = await t.until((s) => notes(s).some((n) => /^Codex added/.test(n)) && notes(s).some((n) => /^Claude added/.test(n)), 12000, both);
    assert.match(s.messages.find((m) => m.from === "claude").text, new RegExp(`folder=[^/]*/${base}`));
    assert.ok(notes(s).includes(`Claude added claude-was-here.txt in ${base}.`));
    assert.ok(notes(s).includes(`Codex added notes/plan.md, mine.txt in ${base}.`));
    assert.ok(notes(s).some((n) => /outside\.txt wasn't saved: it's outside/.test(n)) && notes(s).some((n) => /pre-commit wasn't saved/.test(n)));
    assert.equal(fs.existsSync(path.join(path.dirname(dir), "outside.txt")), false);

    // write only: they don't work in the folder, and a file that was there stays as it was
    fs.writeFileSync(path.join(dir, "mine.txt"), "the owner's");
    assert.equal((await t.post("/api/room-access", { room: both, access: "nonsense" })).status, 400);
    assert.equal((await t.post("/api/room-access", { room: "general", access: "both" })).status, 400);
    const add = await make("write");
    await say(add, "@Claude @Codex add it");
    s = await t.until((s) => notes(s).some((n) => /^Codex added/.test(n)) && s.messages.some((m) => m.from === "claude"), 12000, add);
    assert.doesNotMatch(s.messages.find((m) => m.from === "claude").text, new RegExp(base));
    assert.ok(notes(s).includes(`Codex added notes/plan (2).md, mine (2).txt in ${base}.`));
    assert.equal(fs.readFileSync(path.join(dir, "mine.txt"), "utf8"), "the owner's");
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("where they can write, Claude and Codex take turns and see each other's answers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-turns-"));
  const t = await start({ claude: "slow", codex: "chat" }, { pickFolder: async () => dir });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Turns", folder: picked.path, access: "both" })).json();
    await t.post("/api/send", { room: id, text: "@Claude @Codex go" });
    let s = await t.until((s) => s.messages.some((m) => m.from === "codex"), 10000, id);
    assert.match(s.messages.find((m) => m.from === "codex").text, /\[Claude \(AI\)\] Claude heard/);
    assert.deepEqual(s.activity, {});
    // (changed later, the next answers follow the new choice)
    assert.equal((await t.post("/api/room-access", { room: id, access: "read" })).status, 200);
    s = await t.state(id);
    assert.equal(s.rooms.find((r) => r.id === id).access, "read");
    assert.match(s.messages.at(-1).text, /You changed what the AIs can do/);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a room's folder: each AI can have its own permission", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-each-"));
  const base = path.basename(dir);
  const t = await start({ claude: "save", codex: "save" }, { pickFolder: async () => dir });
  try {
    fs.writeFileSync(path.join(dir, "mine.txt"), "the owner's");
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const create = (accessFor, more = {}) => t.post("/api/rooms/create", { name: "Each", folder: picked.path, accessFor, ...more });
    // (one that isn't an AI here, or isn't a permission, is refused)
    for (const bad of [{ claude: "all" }, { nobody: "both" }, { constructor: "both" }]) assert.equal((await create(bad)).status, 400, JSON.stringify(bad));
    const { id } = await (await create({ claude: "write" })).json();
    const room = async () => (await t.state(id)).rooms.find((r) => r.id === id);
    const notes = (s) => s.messages.filter((m) => m.from === "system").map((m) => m.text);
    // (an AI that wasn't given one can only read)
    let r = await room();
    assert.deepEqual([r.access, r.accessFor.claude, r.accessFor.codex], ["read", "write", "read"]);
    assert.match((await t.state(id)).messages[0].text, /Claude can add files to it, without reading what's in it\. Codex.* can read it, not change it\./);

    await t.post("/api/send", { room: id, text: "@Claude @Codex save it" });
    let s = await t.until((s) => notes(s).some((n) => /^Claude added/.test(n)) && notes(s).some((n) => /Codex can't write in this room's folder/.test(n)), 12000, id);
    assert.ok(notes(s).includes(`Claude added notes/plan.md, mine (2).txt in ${base}.`));
    assert.ok(!notes(s).some((n) => /^Codex added/.test(n)));
    assert.equal(fs.readFileSync(path.join(dir, "mine.txt"), "utf8"), "the owner's");
    assert.match(fs.readFileSync(path.join(dir, "notes", "plan.md"), "utf8"), /by Claude/);

    // swapped: the next answers follow the new choice
    assert.equal((await t.post("/api/room-access", { room: id, accessFor: { claude: "read", codex: "both" } })).status, 200);
    assert.match((await t.state(id)).messages.at(-1).text, /Codex can read, add and change files in that folder\. Claude.* can read it, not change it\./);
    await t.post("/api/send", { room: id, text: "@Claude @Codex again" });
    s = await t.until((s) => notes(s).some((n) => /^Codex /.test(n)) && notes(s).some((n) => /Claude can't write in this room's folder/.test(n)), 12000, id);
    assert.equal(fs.readFileSync(path.join(dir, "mine.txt"), "utf8"), "Codex");

    // kept after a restart, and nothing said again when nothing changed
    const count = (await t.state(id)).messages.length;
    await t.post("/api/room-access", { room: id, accessFor: { claude: "read", codex: "both" } });
    assert.equal((await t.state(id)).messages.length, count);
    const { loadRooms } = await import("../src/rooms.mjs");
    const kept = loadRooms(t.home).find((x) => x.id === id);
    assert.deepEqual([accessOf(kept, "claude"), accessOf(kept, "codex"), accessOf(kept, "grok")], ["read", "both", "read"]);

    // back to one for all of them
    await t.post("/api/room-access", { room: id, access: "read" });
    r = await room();
    assert.deepEqual([r.access, r.accessFor], ["read", {}]);
    // (Claude can't carry on a conversation about a folder it isn't to read)
    assert.match(await (await create({ claude: "write", codex: "both" }, { claudeSession: "x" })).text(), /only carry on that conversation if it can read/);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(cleanAccessFor({ claude: "both", codex: "x", "../a": "both", grok: 1 }), { claude: "both" });
  assert.deepEqual([cleanAccessFor(null), cleanAccessFor(["both"]), cleanAccessFor("both")], [{}, {}, {}]);
  assert.equal(accessOf({ access: "both" }, "claude"), "both"); // (a room from before each could have its own)
});

test("each AI is told what it may do, works where it should, and one that only reads doesn't wait", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-told-"));
  const base = path.basename(dir);
  const told = await start("may", { pickFolder: async () => dir });
  try {
    const picked = await (await told.post("/api/pick-folder", {})).json();
    const make = async (accessFor) => (await (await told.post("/api/rooms/create", { name: "T", folder: picked.path, accessFor })).json()).id;
    const hear = async (id) => {
      await told.post("/api/send", { room: id, text: "@Claude @Codex what may you do?" });
      const s = await told.until((s) => ["claude", "codex"].every((a) => s.messages.some((m) => m.from === a)), 12000, id);
      return ["claude", "codex"].map((a) => s.messages.find((m) => m.from === a).text);
    };
    assert.deepEqual(await hear(await make({ claude: "both", codex: "read" })), [`may: read and write in this room cwd=${base}`, `may: read, but not change or add files cwd=${base}`]);
    assert.deepEqual(await hear(await make({ claude: "write", codex: "both" })), ["may: add files to this room cwd=work", `may: read and write in this room cwd=${base}`]);
    assert.deepEqual(await hear(await make({ claude: "read", codex: "read" })), [`may: not told cwd=${base}`, `may: not told cwd=${base}`]);
  } finally {
    await told.stop();
  }
  const t = await start({ claude: "slow", codex: "chat" }, { pickFolder: async () => dir });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "W", folder: picked.path, accessFor: { claude: "both", codex: "read" } })).json();
    await t.post("/api/send", { room: id, text: "@Claude @Codex go" });
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude"), 12000, id);
    assert.deepEqual(s.messages.filter((m) => ["claude", "codex"].includes(m.from)).map((m) => m.from), ["codex", "claude"]);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- an AI's question, with choices ----------

test("a question block becomes buttons, or stays as text when it can't", () => {
  const { text, ask } = extractAsk("Both work.\r\n```ask\r\n**Which** one?\r\n1. `SQLite`\r\n- Postgres,\r\n  on a server\r\n- sqlite\r\n- Other (please say)\r\n```\r\nThanks!");
  assert.equal(text, "Both work.\n\nThanks!");
  assert.deepEqual(ask, { question: "Which one?", options: ["SQLite", "Postgres, on a server"] });
  // (never closed: to the end)
  assert.deepEqual(extractAsk("```ask\nGo?\n- Yes\n- No").ask, { question: "Go?", options: ["Yes", "No"] });
  // (what a button says is what it sends: no hidden or reversing characters)
  assert.deepEqual(extractAsk("```ask\nGo?\n- Ye\u202es\u200b\u0007 now\n- No\n```").ask.options, ["Ye s now", "No"]);
  // (no choices, no question, too many or too long: plain text, nothing lost)
  for (const bad of ["How are you?", "- Yes\n- No", `Q?\n${Array.from({ length: 7 }, (_, i) => `- o${i}`).join("\n")}`, `Q?\n- ${"x".repeat(121)}\n- b`]) assert.deepEqual(extractAsk(`Hi\n\`\`\`ask\n${bad}\n\`\`\``), { text: `Hi\n\n${bad}`, ask: null }, bad);
  assert.deepEqual(extractAsk("no ```ask here"), { text: "no ```ask here", ask: null });
  assert.equal(choicesText({ options: ["A", "B"], answer: 1 }), '(Choices: 1. A  2. B; the owner picked "B")');
});

test("answering an AI's question: a click, your own words, or putting it away", async () => {
  const t = await start({ claude: "ask", codex: "chat" });
  try {
    const post = async (body) => (await t.post("/api/answer", { room: "general", ...body })).status;
    const asked = async (n) => (await t.until((s) => s.messages.filter((m) => m.ask).length >= n)).messages.filter((m) => m.ask)[n - 1];
    await t.send("@Claude which one?");
    let q = await asked(1);
    assert.equal(q.text, "I looked at both.\n\nWhich database should we use?");
    assert.deepEqual(q.ask, { question: "Which database should we use?", options: ["SQLite", "Postgres, on a server"] });
    // (only a real choice, of a message that asked)
    for (const bad of [{ id: q.id }, { id: q.id, option: 2 }, { id: q.id, option: -1 }, { id: q.id, option: "0" }, { id: "nope", option: 0 }]) assert.equal(await post(bad), 400, JSON.stringify(bad));
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ room: "general", id: q.id, option: 0 }) })).status, 403);

    // a click goes to the AI that asked, about its question; a second one isn't sent
    assert.deepEqual((await Promise.all([post({ id: q.id, option: 1 }), post({ id: q.id, option: 0 })])).sort(), [200, 400]);
    let s = await t.until((s) => s.messages.some((m) => /^got:/.test(m.text)));
    const mine = s.messages.filter((m) => m.from === "owner");
    assert.equal(mine.length, 2);
    q = s.messages.find((m) => m.id === q.id);
    assert.equal(mine[1].text, `@Claude ${q.ask.options[q.ask.answer]}`);
    assert.deepEqual(mine[1].replyTo, { id: q.id, from: "claude", text: "Which database should we use?" });
    assert.match(s.messages.find((m) => /^got:/.test(m.text)).text, /replying to this message from you: "Which database should we use\?"/);
    assert.ok(!s.messages.some((m) => m.from === "codex"));

    // the other AIs see the choices and what was picked
    await t.send("@Codex and you?");
    await t.until((s) => s.messages.some((m) => m.from === "codex"));
    const { toMarkdown } = await import("../src/export.mjs");
    const out = toMarkdown({ name: "General", messages: s.messages }, AGENTS);
    assert.ok(out.includes(choicesText(q.ask)) && /the owner picked/.test(out));

    // your own answer: a reply that answers the question; a normal reply leaves the buttons
    await t.send("@Claude ask me again");
    let q2 = await asked(2);
    await t.post("/api/send", { room: "general", text: "@Codex what do you think?", replyTo: { id: q2.id } });
    assert.equal((await t.state()).messages.find((m) => m.id === q2.id).ask.answer, undefined);
    await t.post("/api/send", { room: "general", text: "@Claude MariaDB", replyTo: { id: q2.id, answers: true } });
    s = await t.state();
    assert.equal(s.messages.find((m) => m.id === q2.id).ask.answer, "own");
    assert.equal(s.messages.findLast((m) => m.from === "owner").replyTo.text, "Which database should we use?");
    assert.equal(await post({ id: q2.id, option: 0 }), 400);

    // put away: nothing is sent
    await t.until((s) => !Object.keys(s.activity).length && s.messages.filter((m) => /^got:/.test(m.text)).length === 2);
    await t.send("@Claude once more");
    const q3 = await asked(3);
    const before = (await t.state()).messages.length;
    assert.equal(await post({ id: q3.id, close: true }), 200);
    s = await t.state();
    assert.deepEqual([s.messages.length, s.messages.find((m) => m.id === q3.id).ask.answer], [before, "closed"]);
  } finally {
    await t.stop();
  }
});

test("mentions in a choice button go only to the AI that asked", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-choice-"));
  const ask = "```ask\nHow should I continue?\n- Continue without @Codex\n- Don't call @everyone\n```";
  const agents = teamAgents(dir, { claude: { else: ask }, codex: { else: "I was called" } });
  const t = await start(null, { agents });
  try {
    await t.send("@Claude ask me");
    for (const option of [0, 1]) {
      const s = await t.until((s) => s.messages.at(-1)?.ask && !Object.keys(s.activity).length);
      const q = s.messages.at(-1);
      const res = await t.post("/api/answer", { room: "general", id: q.id, option });
      assert.equal(res.status, 200);
      const next = await t.until((s) => s.messages.filter((m) => m.ask).length === option + 2 && !Object.keys(s.activity).length);
      assert.equal(next.messages.findLast((m) => m.from === "owner").text, "@Claude " + q.ask.options[option]);
      assert.equal(toldTo(dir, "codex").length, 0);
    }
    await t.send("@Codex normal message");
    await t.until((s) => s.messages.some((m) => m.from === "codex"));
    assert.equal(toldTo(dir, "codex").length, 1);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a choice can't be used up while the AIs are paused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-paused-"));
  const agents = teamAgents(dir, { claude: { else: "```ask\nWhich way?\n- Go left\n- Go right\n```" } });
  const t = await start(null, { agents });
  try {
    await t.send("@Claude ask me");
    const q = (await t.until((s) => s.messages.at(-1)?.ask && !Object.keys(s.activity).length)).messages.at(-1);
    await t.post("/api/pause", { paused: true });
    const res = await t.post("/api/answer", { room: "general", id: q.id, option: 0 });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /paused/);
    assert.equal((await t.state()).messages.find((m) => m.id === q.id).ask.answer, undefined);
    await t.post("/api/pause", { paused: false });
    assert.equal((await t.post("/api/answer", { room: "general", id: q.id, option: 0 })).status, 200);
    await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------- who waits for whom in a room's folder ----------

test("in a folder they can write in, only Claude and Codex take turns; the others answer at the same time", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-same-"));
  const base = path.basename(dir);
  const t = await start({ claude: "slowcode", codex: "chat", gemini: "save", grok: "save" }, { pickFolder: async () => dir });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Same", folder: picked.path, access: "both" })).json();
    assert.match((await t.state(id)).messages[0].text, /Claude and Codex take turns/);
    await t.post("/api/send", { room: id, text: "@Claude @Codex @Gemini @Grok go" });
    // (Codex is shown as waiting, not thinking, while Claude works)
    const s1 = await t.until((s) => s.activity.codex === "waiting", 5000, id);
    assert.equal(s1.activity.claude, "thinking");
    const s = await t.until((s) => s.messages.some((m) => m.from === "codex"), 15000, id);
    const order = s.messages.filter((m) => ["claude", "codex", "gemini", "grok"].includes(m.from)).map((m) => m.from);
    assert.deepEqual([order.slice(0, 2).sort(), order.slice(2)], [["gemini", "grok"], ["claude", "codex"]]);
    const notes = s.messages.filter((m) => m.from === "system").map((m) => m.text);
    // (what CrossTalk saved for the others while Claude worked isn't put down to Claude)
    assert.ok(notes.includes(`Claude added claude-was-here.txt in ${base}.`), notes.join("\n"));
    // (both made the same files at the same time: nobody's is lost)
    const made = fs.readdirSync(dir).filter((f) => /^mine/.test(f)).map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
    assert.deepEqual(made.sort(), ["Gemini", "Grok"]);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("switching writing code changes where the next answer can save, and every refused file is reported", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-switch-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "first"], { cwd: repo });
  const agents = fakeAgents({ gemini: "save" });
  // Let the owner switch modes before CrossTalk handles each result.
  let finish;
  agents.find((a) => a.id === "gemini").adapter.parse = (...args) => {
    const out = claudeAdapter.parse(...args);
    return new Promise((resolve) => (finish = () => resolve(out)));
  };
  const t = await start(null, { agents, pickFolder: async () => repo });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { name: "Switch", folder: picked.path, access: "both" })).json();
    const switchDuringAnswer = async (on) => {
      finish = null;
      const before = (await t.state(room)).messages.length;
      await t.post("/api/send", { room, text: "@Gemini make files" });
      await t.until(() => finish, 8000, room);
      assert.equal((await t.post("/api/project/coding", { room, on })).status, 200);
      finish();
      const s = await t.until((s) => s.messages.slice(before).some((m) => m.from === "gemini"), 8000, room);
      return s.messages.slice(before).filter((m) => m.from === "system").map((m) => m.text).join("\n");
    };
    const on = await switchDuringAnswer(true);
    assert.match(on, /Gemini added notes\/plan.md, mine.txt/);
    assert.equal(fs.readFileSync(path.join(repo, "mine.txt"), "utf8"), "Gemini");
    assert.match(on, /outside.txt wasn't saved/);
    assert.match(on, /pre-commit wasn't saved/);
    fs.writeFileSync(path.join(repo, "mine.txt"), "the owner's");
    const off = await switchDuringAnswer(false);
    assert.match(off, /notes\/plan.md, .*mine.txt wasn't saved/);
    assert.equal(fs.readFileSync(path.join(repo, "mine.txt"), "utf8"), "the owner's");
  } finally {
    finish?.();
    await t.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("turning writing code off reports the actual folder permissions for the next answer", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-access-note-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "first"], { cwd: repo });
  const t = await start({ gemini: "save" }, { pickFolder: async () => repo });
  try {
    const { path: folder } = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { folder, access: "both", team: false })).json();
    const toggle = async () => {
      for (const on of [true, false]) assert.equal((await t.post("/api/project/coding", { room, on })).status, 200);
      return (await t.state(room)).messages.at(-1).text;
    };
    assert.match(await toggle(), /Writing code is off.*can read, add and change files/);
    await t.post("/api/send", { room, text: "@Gemini add files" });
    await t.until((s) => s.messages.some((m) => m.from === "gemini"), 5000, room);
    assert.equal(fs.readFileSync(path.join(repo, "mine.txt"), "utf8"), "Gemini");
    const accessFor = { claude: "both", codex: "write" };
    await t.post("/api/room-access", { room, accessFor });
    const note = await toggle();
    assert.match(note, /Claude can read, add and change files/);
    assert.match(note, /Codex can add files to it, without reading/);
    assert.match(note, /Gemini and Grok can read it, not change it/);
    await t.post("/api/room-access", { room, access: "read" });
    assert.match(await toggle(), /they can read it, not change it/);
  } finally {
    await t.stop();
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("switching to read only stops Claude and Gemini, and waiting Codex starts read only", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-stop-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-access-"));
  const save = (id) => [`\`\`\`save:${id}.txt\nhello\n\`\`\`\nfinished`, 6000];
  const agents = teamAgents(dir, { claude: { else: save("claude") }, gemini: { else: save("gemini") }, codex: { else: "my turn" } });
  const t = await start(null, { agents, pickFolder: async () => folder });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { name: "Stop", folder: picked.path, access: "both", team: false })).json();
    await t.post("/api/send", { room, text: "@Claude @Codex @Gemini make a file" });
    await t.until((s) => s.activity.codex === "waiting" && toldTo(dir, "claude").length && toldTo(dir, "gemini").length, 5000, room);
    assert.equal(toldTo(dir, "claude")[0].w, folder);
    assert.equal((await t.post("/api/room-access", { room, access: "read" })).status, 200);
    const s = await t.until((s) => !Object.keys(s.activity).length && s.messages.some((m) => m.from === "codex"), 8000, room);
    assert.deepEqual(fs.readdirSync(folder), []);
    assert.deepEqual(toldTo(dir, "codex").map((x) => x.w), ["-"]);
    for (const id of ["claude", "gemini"]) {
      assert.ok(!fs.existsSync(path.join(dir, id + ".done")), id);
      assert.ok(!s.messages.some((m) => m.from === id));
      assert.ok(s.messages.some((m) => m.from === "system" && /stopped/i.test(m.text) && m.text.toLowerCase().includes(id)), id);
    }
    assert.ok(!s.messages.some((m) => /couldn't answer|stopped Codex/i.test(m.text)));
  } finally {
    await t.stop();
    for (const d of [dir, folder]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("losing read or write stops just that AI, while unchanged and increased permissions carry on", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-each-"));
  const t = await start({ claude: "slowsave", codex: "slow", gemini: "slowsave", grok: "slow" }, { pickFolder: async () => dir });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const accessFor = { claude: "both", codex: "read", gemini: "write", grok: "read" };
    const { id: room } = await (await t.post("/api/rooms/create", { name: "Each", folder: picked.path, accessFor, team: false })).json();
    await t.post("/api/send", { room, text: "go" });
    await t.until((s) => Object.keys(accessFor).every((id) => s.activity[id] === "thinking"), 5000, room);
    await t.post("/api/room-access", { room, accessFor: { claude: "write", codex: "read", gemini: "read", grok: "both" } });
    const s = await t.until((s) => !Object.keys(s.activity).length, 8000, room);
    assert.deepEqual(s.messages.filter((m) => m.from in accessFor).map((m) => m.from).sort(), ["codex", "grok"]);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("drives without hard links get an exclusive copy for any error except a taken name", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-copy-"));
  const codes = ["EISDIR", "EINVAL", "UNKNOWN", "EPERM", "ENOTSUP", "ENOSYS"];
  t.mock.method(fs, "linkSync", (tmp, file) => {
    const code = path.basename(file, ".txt");
    throw Object.assign(new Error(code), { code });
  });
  const copies = t.mock.method(fs, "copyFileSync");
  try {
    const { saved, problems } = await saveInFolder(codes.map((code) => ({ name: code + ".txt", content: code })), dir);
    assert.deepEqual(problems, []);
    assert.equal(saved.length, codes.length);
    assert.deepEqual(copies.mock.calls.map((c) => c.arguments[2]), codes.map(() => fs.constants.COPYFILE_EXCL));
    for (const code of codes) assert.equal(fs.readFileSync(path.join(dir, code + ".txt"), "utf8"), code);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("names taken at the last moment during a link or copy are skipped without replacing anything", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-taken-"));
  const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");
  t.mock.method(fs, "linkSync", (tmp, file) => {
    if (path.basename(file) === "plan.txt") {
      fs.writeFileSync(file, "first");
      throw Object.assign(new Error("taken"), { code: "EEXIST" });
    }
    // The next name is taken just before the exclusive copy.
    if (path.basename(file) === "plan (2).txt") fs.writeFileSync(file, "second");
    throw Object.assign(new Error("no links"), { code: "EPERM" });
  });
  const copies = t.mock.method(fs, "copyFileSync");
  try {
    fs.writeFileSync(path.join(dir, "plan (3).txt"), "third");
    const result = await saveInFolder([{ name: "plan.txt", content: "new" }], dir);
    assert.deepEqual(result.problems, []);
    assert.deepEqual(result.saved, [{ rel: "plan (4).txt", replaced: false }]);
    assert.deepEqual(result.aside, [{ rel: "plan.txt", as: "plan (4).txt" }]);
    assert.deepEqual(copies.mock.calls.map((c) => path.basename(c.arguments[1])), ["plan (2).txt", "plan (4).txt"]);
    assert.deepEqual(["plan.txt", "plan (2).txt", "plan (3).txt", "plan (4).txt"].map(read), ["first", "second", "third", "new"]);
    assert.equal(fs.readdirSync(dir).length, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed write removes only the temporary file CrossTalk actually created", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-partial-"));
  const existing = `taken.txt.${process.pid}.crosstalk`;
  const write = fs.writeFileSync;
  try {
    write(path.join(dir, existing), "keep me");
    t.mock.method(fs, "writeFileSync", (file, data, options) => {
      write(file, data.subarray(0, 1), options);
      throw new Error("disk full");
    });
    const { saved, problems } = await saveInFolder([{ name: "partial.txt", content: "abc" }, { name: "taken.txt", content: "def" }], dir);
    assert.deepEqual(saved, []);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /disk full/);
    assert.equal(fs.readFileSync(path.join(dir, existing), "utf8"), "keep me");
    assert.deepEqual(fs.readdirSync(dir), [existing]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file created while CrossTalk makes a document is kept, with the new document beside it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-document-"));
  try {
    const saving = saveInFolder([{ name: "plan.pdf", content: "# Plan" }], dir);
    fs.writeFileSync(path.join(dir, "plan.pdf"), "the owner's");
    const { saved, aside } = await saving;
    assert.deepEqual(saved, [{ rel: "plan (2).pdf", replaced: false }]);
    assert.deepEqual(aside, [{ rel: "plan.pdf", as: "plan (2).pdf" }]);
    assert.equal(fs.readFileSync(path.join(dir, "plan.pdf"), "utf8"), "the owner's");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("permission is checked again after making a document and before saving any more files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-revoke-"));
  try {
    let allowed = true;
    const saving = saveInFolder([{ name: "notes/plan.pdf", content: "# Plan" }, { name: "more.txt", content: "more" }], dir, () => true, () => allowed);
    allowed = false;
    assert.deepEqual((await saving).saved, []);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const id of ["claude", "codex"]) {
  test(id + " taking turns keeps the owner's new and edited files when CrossTalk saves its answer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-owner-"));
    const file = (name) => path.join(dir, name);
    const agents = fakeAgents("echo");
    const agent = agents.find((a) => a.id === id);
    agent.adapter.parse = (...args) => {
      const out = claudeAdapter.parse(...args);
      // The owner saved these after the AI started but before it returned its files.
      fs.writeFileSync(file("report.docx"), "owner's new file");
      fs.writeFileSync(file("mine.txt"), "owner's edit");
      out.text = "Done.\n```save:report.docx\n# Report\n```\n```save:mine.txt\nAI edit\n```\n```save:old.txt\nupdated\n```";
      return out;
    };
    const t = await start(null, { agents, pickFolder: async () => dir });
    try {
      fs.writeFileSync(file("mine.txt"), "original");
      fs.writeFileSync(file("old.txt"), "original");
      const { path: folder } = await (await t.post("/api/pick-folder", {})).json();
      const { id: room } = await (await t.post("/api/rooms/create", { folder, access: "both", team: false })).json();
      await t.post("/api/send", { room, text: `@${agent.name} update the files` });
      const s = await t.until((s) => s.messages.some((m) => m.from === id), 8000, room);
      assert.equal(fs.readFileSync(file("mine.txt"), "utf8"), "owner's edit");
      assert.ok(fs.readFileSync(file("report.docx")).equals(Buffer.from("owner's new file")));
      assert.equal(fs.readFileSync(file("mine (2).txt"), "utf8"), "AI edit");
      assert.equal(fs.readFileSync(file("report (2).docx"), "latin1").slice(0, 2), "PK");
      assert.equal(fs.readFileSync(file("old.txt"), "utf8"), "updated");
      assert.equal(s.messages.filter((m) => m.text.includes("changed while")).length, 2);
      assert.ok(!s.messages.some((m) => m.text.startsWith(agent.name) && /\b(?:mine\.txt|report\.docx)\b/.test(m.text)));
    } finally {
      await t.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a file an AI edited itself is its own to save, unless the owner changed it after that", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-own-"));
  const file = (name) => path.join(dir, name);
  const agents = fakeAgents("echo");
  const claude = agents.find((a) => a.id === "claude");
  // (edits three files with its own tool, as Claude Code reports it, and sends two of them again in its answer)
  const run = `const fs = require("node:fs");
    const say = (x) => console.log(JSON.stringify(x));
    for (const [i, name] of ["notes.md", "plan.md", "new.md"].entries()) {
      say({ type: "assistant", message: { content: [{ type: "tool_use", id: "t" + i, name: "Write", input: { file_path: require("node:path").resolve(name) } }] } });
      fs.writeFileSync(name, "Claude's own edit");
      say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t" + i }] } });
    }
    setTimeout(() => say({ type: "result", session_id: "test", result: "Done.\\n" + ["notes.md", "plan.md", "README.md", "new.md"].map((n) => "\`\`\`save:" + n + "\\nfinal\\n\`\`\`").join("\\n") }), 700);`;
  claude.adapter.args = () => ["-e", run];
  const t = await start(null, { agents, pickFolder: async () => dir });
  try {
    for (const name of ["notes.md", "plan.md", "readme.md"]) fs.writeFileSync(file(name), "original");
    await new Promise((r) => setTimeout(r, 30));
    const { path: folder } = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { folder, access: "both", team: false })).json();
    await t.post("/api/send", { room, text: "@Claude update the files" });
    for (let i = 0; i < 200 && !fs.existsSync(file("new.md")); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(file("plan.md"), "the owner's own change");
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude") && s.messages.some((m) => /^Claude (added|changed)/.test(m.text)), 8000, room);
    const read = (name) => fs.readFileSync(file(name), "utf8");
    assert.deepEqual([read("notes.md"), read("plan.md"), read("plan (2).md"), read("new.md")], ["final", "the owner's own change", "final", "final"]);
    assert.equal(fs.existsSync(file("notes (2).md")), false);
    assert.deepEqual(s.messages.filter((m) => m.text.includes("changed while")).map((m) => m.text), ["From Claude: plan.md changed while Claude was answering, so its version was saved as plan (2).md."]);
    const note = s.messages.find((m) => /^Claude (added|changed)/.test(m.text)).text;
    // (on Windows README.md is the readme.md that's there: replaced, under its own name)
    if (process.platform === "win32") {
      assert.deepEqual(fs.readdirSync(dir).sort(), ["new.md", "notes.md", "plan (2).md", "plan.md", "readme.md"]);
      assert.equal(read("readme.md"), "final");
      assert.match(note, /changed .*readme\.md/);
    }
    assert.match(note, /added [^;]*new\.md/);
    assert.match(note, /changed [^;]*notes\.md/);
    assert.match(note, /changed [^;]*plan\.md/);
    assert.doesNotMatch(note, /changed [^;]*new\.md/);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("an AI's file never gets into a protected folder by another name", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-short-"));
  try {
    for (const d of [".git/hooks", ".vscode", "a folder with a long name"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, ".env.local"), "secret");
    // (a link that stays inside the folder, and Windows' own short names, on drives that have them)
    fs.symlinkSync(path.join(dir, ".git"), path.join(dir, "link"), "junction");
    const tries = ["link/hooks/pre-commit", "link/new/deeper/x.txt", "GIT~1/hooks/pre-commit", "VSCODE~1/tasks.json", "ENV~1.LOC"].filter((n) => fs.existsSync(path.join(dir, n.split("/")[0])));
    const { saved, problems } = await saveInFolder(tries.map((name) => ({ name, content: "bad" })), dir);
    assert.deepEqual([saved, problems.length], [[], tries.length]);
    for (const p of problems) assert.match(p, /secret, or one your programs run/);
    assert.deepEqual(fs.readdirSync(path.join(dir, ".git", "hooks")), []);
    assert.equal(fs.readFileSync(path.join(dir, ".env.local"), "utf8"), "secret");
    // (a short name for an ordinary folder is fine, and goes by its real name)
    if (fs.existsSync(path.join(dir, "AFOLDE~1"))) assert.equal(placeFor(dir, "AFOLDE~1/x.txt").rel, "a folder with a long name/x.txt");
    assert.equal(placeFor(dir, "backup~1.txt").rel, "backup~1.txt");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that changed while an AI was answering isn't written over", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-since-"));
  const t = await start({ gemini: "slowsave" }, { pickFolder: async () => dir });
  try {
    fs.mkdirSync(path.join(dir, "notes"));
    for (const [f, text] of [["mine.txt", "v1"], ["mine (2).txt", "an older copy"], ["notes/plan.md", "old plan"]]) fs.writeFileSync(path.join(dir, f), text);
    await new Promise((r) => setTimeout(r, 30));
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Since", folder: picked.path, access: "both" })).json();
    await t.post("/api/send", { room: id, text: "@Gemini go" });
    await t.until((s) => s.activity.gemini === "thinking", 5000, id);
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(path.join(dir, "mine.txt"), "v2, by the owner");
    const s = await t.until((s) => s.messages.some((m) => /^Gemini added/.test(m.text)) && s.messages.some((m) => /was answering/.test(m.text)), 10000, id);
    const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
    assert.deepEqual([read("mine.txt"), read("mine (2).txt"), read("mine (3).txt")], ["v2, by the owner", "an older copy", "Gemini"]);
    assert.ok(s.messages.some((m) => m.text === "From Gemini: mine.txt changed while Gemini was answering, so its version was saved as mine (3).txt."));
    // (one that didn't change is replaced, as asked)
    assert.match(read("notes/plan.md"), /by Gemini/);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the time limit is the owner's choice, also for an AI already at work, and pausing clears who's waiting", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-longer-"));
  // (a minute here is 35 ms, so the usual 20 are 700 ms, and Gemini needs 1200)
  const t = await start({ claude: "long", codex: "chat", gemini: "slowsave" }, { pickFolder: async () => dir, minute: 35 });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const both = (await (await t.post("/api/rooms/create", { name: "both", folder: picked.path, access: "both" })).json()).id;
    const limit = async () => (await t.state()).settings.timeLimit;
    assert.equal(await limit(), 20);
    await t.post("/api/send", { room: both, text: "@Gemini go" });
    let s = await t.until((s) => s.messages.some((m) => /Gemini couldn't answer: no answer after .* You can change the time limit in Settings\./.test(m.text)), 8000, both);
    assert.ok(!s.messages.some((m) => m.from === "gemini"));
    // (only the choices there are)
    for (const bad of [15, -1, "30", null, 1e9]) await t.post("/api/settings", { timeLimit: bad });
    assert.equal(await limit(), 20);
    for (const ok of [10, 20, 30, 40, 50, 60, 0]) {
      await t.post("/api/settings", { timeLimit: ok });
      assert.equal(await limit(), ok);
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(t.home, "settings.json"), "utf8")).timeLimit, 0);
    // (changed to never while it works, so it gets to finish; a limit it's already past doesn't stop it on the spot)
    await t.post("/api/settings", { timeLimit: 20 });
    await t.post("/api/send", { room: both, text: "@Gemini go" });
    await t.until((s) => s.rooms.find((r) => r.id === both).progress?.gemini?.limit === 700, 5000, both);
    await t.post("/api/settings", { timeLimit: 0 });
    await new Promise((r) => setTimeout(r, 500));
    await t.post("/api/settings", { timeLimit: 10 });
    s = await t.until((s) => s.messages.some((m) => m.from === "gemini"), 8000, both);
    await t.post("/api/settings", { timeLimit: 0 });
    await t.post("/api/send", { room: both, text: "@Claude @Codex go" });
    await t.until((s) => s.activity.codex === "waiting", 5000, both);
    await t.post("/api/pause", { paused: true });
    await t.until((s) => !Object.keys(s.activity).length, 5000, both);
  } finally {
    await t.stop();
    // (Windows takes a moment to let go of the folder of an AI that was just stopped: well under the 4 seconds it
    // would have gone on for, so this also shows that pausing really stopped it)
    const until = Date.now() + 2500;
    for (;;) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch (err) {
        if (Date.now() > until) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
});

// ---------- what the AIs are doing while they work ----------

// (lines as each tool printed them for real on 2026-12-17, shortened)
function stepsFrom(kind, lines, cwd = path.resolve("/room")) {
  let t = 0;
  const f = followSteps(kind, { cwd, now: () => t });
  const kept = [];
  for (const [at, e] of lines) {
    t = at;
    if (f.line(e)) kept.push(e);
  }
  return { steps: f.steps.map((s) => [s.do, s.what, s.chars ?? 0]), kept, all: f.steps };
}

test("steps: each AI's own report becomes the same short list, and its reasoning is never kept", () => {
  const room = path.resolve("/room");
  const piece = (event) => ({ type: "stream_event", event });
  const claude = stepsFrom("claude", [
    [10, { type: "system", subtype: "init" }],
    [2000, piece({ type: "content_block_start", content_block: { type: "tool_use", name: "Read", input: {} } })],
    [2100, { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: path.join(room, "notes", "a.txt") } }] } }],
    [2200, { type: "user", message: { content: [] } }],
    [3000, piece({ type: "content_block_start", content_block: { type: "thinking", thinking: "" } })],
    [3100, piece({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "SECRET" } })],
    [9000, { type: "assistant", message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "tulip", path: room } }] } }],
    [9100, piece({ type: "content_block_start", content_block: { type: "text", text: "" } })],
    [9200, piece({ type: "content_block_delta", delta: { type: "text_delta", text: "Hello" } })],
    [9300, { type: "result", result: "Hello", session_id: "s" }],
  ]);
  assert.deepEqual(claude.steps, [["start", "", 0], ["think", "", 0], ["read", "notes/a.txt", 0], ["think", "", 0], ["search", "tulip", 0], ["answer", "", 5]]);
  assert.deepEqual(claude.kept.map((e) => e.type), ["result"]);
  assert.ok(!JSON.stringify(claude.all).includes("SECRET"));

  const codex = stepsFrom("codex", [
    [1, { type: "thread.started", thread_id: "t" }],
    [2, { type: "turn.started" }],
    [3000, { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "I'll read both files." } }],
    [4000, { type: "item.started", item: { type: "command_execution", command: '"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command "Get-Content -LiteralPath .\\\\note.txt"' } }],
    [4500, { type: "item.completed", item: { type: "command_execution", command: "x", aggregated_output: "a lot" } }],
    [7000, { type: "item.started", item: { type: "file_change", changes: [{ path: path.join(room, "b.md"), kind: "add" }] } }],
    [7100, { type: "item.completed", item: { type: "file_change", changes: [{ path: path.join(room, "b.md"), kind: "add" }] } }],
    [9000, { type: "item.completed", item: { type: "agent_message", text: "Done." } }],
    [9001, { type: "turn.completed", usage: {} }],
  ]);
  assert.deepEqual(codex.steps, [["start", "", 0], ["think", "", 0], ["note", "I'll read both files.", 0], ["run", "Get-Content -LiteralPath .\\note.txt", 0], ["think", "", 0], ["edit", "b.md", 0], ["think", "", 0], ["answer", "", 5]]);
  assert.deepEqual(codex.kept.map((e) => e.type), ["thread.started", "turn.started", "item.completed", "item.completed", "turn.completed"]);

  const step = (s) => ({ event: "step_update", step_update: s });
  const gemini = stepsFrom("gemini", [
    [1, { event: "init", conversation_id: "c" }],
    [4000, step({ state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: path.resolve("/elsewhere/house.obj") } } })],
    [4100, step({ state: "DONE", step_type: "tool", tool_name: "read_file" })],
    [9000, step({ state: "ACTIVE", step_type: "agent_response", text_delta: "Hi" })],
    [9100, step({ state: "DONE", step_type: "agent_response", text_delta: " you", usage: { total_tokens: 9 } })],
    [9200, { event: "result", result: { status: "SUCCESS", response: "Hi you" } }],
  ]);
  // (a file outside the room's folder goes by its name, not where it is)
  assert.deepEqual(gemini.steps, [["start", "", 0], ["think", "", 0], ["read", "house.obj", 0], ["think", "", 0], ["answer", "", 6]]);
  assert.equal(agyAdapter.parse(gemini.kept.map((e) => JSON.stringify(e)).join("\n")).text, "Hi you");

  const grok = stepsFrom("grok", [
    [5000, { type: "thought", data: "SECRET" }],
    [9000, { type: "text", data: "I'll look." }],
    [9100, { type: "tool_call", toolName: "list_dir", rawInput: { target_directory: room } }],
    [9200, { type: "tool_call_update", status: "completed", rawOutput: "a lot" }],
    [9900, { type: "thought", data: "SECRET" }],
    [20000, { type: "text", data: "A " }],
    [20100, { type: "text", data: "house." }],
    [20200, { type: "end", sessionId: "g", usage: { input_tokens: 10, output_tokens: 2 }, modelUsage: { m: { modelCalls: 1 } } }],
  ]);
  assert.deepEqual(grok.steps, [["start", "", 0], ["think", "", 0], ["answer", "", 10], ["list", "", 0], ["think", "", 0], ["answer", "", 8]]);
  const said = grokAdapter.parse(grok.kept.map((e) => JSON.stringify(e)).join("\n"));
  assert.deepEqual([said.text, said.session, said.usage.in], ["I'll look.\n\nA house.", "g", 10]); // (a new paragraph after using a tool, so a file block still starts its own line)
  assert.ok(!JSON.stringify([grok.kept, grok.all]).includes("SECRET"));
  assert.throws(() => grokAdapter.parse('{"type":"thought","data":"x"}\n{"type":"error","message":"usage balance exhausted"}'), /balance exhausted/);

  // (a name made to mislead, and lines that make no sense, do no harm)
  const odd = stepsFrom("grok", [[1, { type: "tool_call", toolName: "read_file", rawInput: { target_file: "a\u202egnp.\nexe" } }], [2, { type: "tool_call", rawInput: null }], [3, {}]]);
  assert.ok(odd.steps.every(([, what]) => !/[\u202e\n]/.test(what)));
  assert.equal(followSteps("claude").line({ type: "assistant", message: { content: 5 } }), true);
});

test("while an AI works, the window hears its steps, which message it's on and what's waiting, and nothing after", async () => {
  const t = await start({ claude: "steps", codex: "slow" });
  const abort = new AbortController();
  try {
    const heard = [];
    const events = await fetch(`http://127.0.0.1:${t.port}/api/events`, { signal: abort.signal });
    (async () => {
      let part = "";
      const read = new TextDecoder();
      for await (const d of events.body) {
        const all = (part + read.decode(d, { stream: true })).split("\n\n");
        part = all.pop();
        for (const e of all) if (e.includes("event: steps\n")) heard.push(JSON.parse(e.split("data: ")[1]));
      }
    })().catch(() => {});
    await t.send("@Claude   show me\nthe plan");
    const s1 = await t.until((s) => s.rooms[0].progress?.claude?.steps.some((x) => x.do === "read"));
    const p = s1.rooms[0].progress.claude;
    assert.deepEqual(p.about, { from: "owner", text: "@Claude show me the plan" });
    assert.ok(p.since <= Date.now() && p.limit >= 60_000);
    await t.send("@Claude and then?");
    await t.until((s) => s.rooms[0].queued?.claude === 1);
    const s = await t.until((s) => s.messages.filter((m) => m.from === "claude").length === 2 && !s.activity.claude, 15000);
    assert.deepEqual([s.rooms[0].progress, s.rooms[0].queued], [{}, {}]);
    const last = heard.filter((h) => h.room === "general" && h.agent === "claude").at(-1).progress.steps.map((x) => [x.do, x.what]);
    assert.deepEqual(last, [["start", ""], ["read", "plan.md"], ["read", "notes/ideas.txt"], ["answer", ""]]); // (thinking for under a second isn't listed)
    assert.ok(!JSON.stringify(heard).includes("private thoughts") && !JSON.stringify(heard).includes("what the file says"));
    assert.match(s.messages.find((m) => m.from === "claude").text, /^Claude heard: /);
  } finally {
    abort.abort();
    await t.stop();
  }
});

test("Codex is told it can read files by running commands, and the others that they can't run any", async () => {
  // (a stand-in that writes down everything it was told)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-told-"));
  const tell = `const fs=require("fs");const p=fs.readFileSync(0,"utf8");fs.appendFileSync(process.argv[1],p+"\\n=====\\n");console.log(JSON.stringify({type:"result",result:"ok",session_id:"s"}))`;
  const agents = fakeAgents("echo").map((a) => (a.exe ? { ...a, adapter: { ...a.adapter, args: () => ["-e", tell, path.join(dir, a.id)] } } : a));
  const t = await start("echo", { agents });
  try {
    const told = (id) => fs.readFileSync(path.join(dir, id), "utf8").split("=====").map((x) => x.trim()).filter(Boolean);
    for (const n of [1, 2]) {
      await t.send(`@Claude @Codex hello ${n}`);
      await t.until((s) => s.messages.filter((m) => m.text === "ok").length === n * 2);
    }
    assert.match(told("claude")[0], /You can't run commands or edit files here/);
    for (const p of told("codex")) {
      assert.match(p, /running commands that only read/);
      assert.doesNotMatch(p, /You can't run commands/);
    }
    assert.equal(told("codex").length, 2);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- teamwork: planning together, quick looks, and working in the folder at the same time ----------

// Stand-ins that keep what they were told (and where they could write) in `dir`, and answer by what it asks of them:
// `say` is { <agent id>: { plan, wait, look, else } }, each a text or [text, milliseconds it takes].
function teamAgents(dir, say) {
  const run = `const fs=require("fs");const p=fs.readFileSync(0,"utf8");const [f,say,w,live]=process.argv.slice(1);
    const kind=/This is a quick look/.test(p)?"look":/You write the plan this time/.test(p)?"plan":/writes the plan this time/.test(p)?"wait":"else";
    const own=JSON.parse(say);const a=[].concat(own[kind]??own.else??"ok");
    fs.appendFileSync(f,JSON.stringify({kind,w,p,live,at:Date.now()})+"\\n");
    setTimeout(()=>{
      if(own.check && live && fs.existsSync(live)) fs.writeFileSync(f+".check",fs.readFileSync(live));
      fs.appendFileSync(f+".done",kind+"\\n");console.log(JSON.stringify({type:"result",result:a[0],session_id:"s"}))
    },a[1]??0);`;
  return AGENTS.map((a) => {
    if (!say[a.id]) return { ...a, exe: null };
    const args = ({ writable, readable }) => {
      const chat = readable.find((d) => path.basename(d).startsWith("team-chat-"));
      return ["-e", run, path.join(dir, a.id), JSON.stringify(say[a.id]), writable ?? "-", chat ? path.join(chat, "chat.txt") : "-"];
    };
    return { ...a, exe: process.execPath, adapter: { ...claudeAdapter, args } };
  });
}
const toldTo = (dir, id) => (fs.existsSync(path.join(dir, id)) ? fs.readFileSync(path.join(dir, id), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const quietFor = (ms) => new Promise((r) => setTimeout(r, ms));

test("teamwork: a working AI can check new replies before it finishes, in its room only", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-live-"));
  const agents = teamAgents(dir, {
    claude: { plan: ["Porch finished.", 1700], check: true },
    codex: { wait: ["Cabin ready in cedar.glb", 450], else: "Other room only." },
  });
  const t = await start(null, { agents, lookDelay: 30_000 });
  try {
    const { id } = await (await t.post("/api/rooms/create", { name: "Elsewhere", team: false })).json();
    await t.post("/api/room-team", { room: "general", team: true });
    await t.send("Improve the models together");
    await t.until(() => toldTo(dir, "claude").length && toldTo(dir, "codex").length);
    const { live, w, p } = toldTo(dir, "claude")[0];
    await t.post("/api/send", { room: id, text: "@Codex other room request" });
    await t.until((s) => s.messages.some((m) => m.text === "Other room only."), 5000, id);
    await t.until((s) => s.messages.some((m) => m.text === "Porch finished."));
    assert.ok(p.includes(live) && live !== "-", "the working AI was given a readable chat file");
    assert.equal(w, "-");
    assert.doesNotMatch(p, /Cabin ready/);
    assert.match(p, /don't poll/i);
    const read = fs.readFileSync(path.join(dir, "claude.check"), "utf8");
    assert.match(read, /Codex.*Cabin ready in cedar\.glb/);
    assert.doesNotMatch(read, /other room|Other room/);
    assert.ok(!fs.existsSync(path.dirname(live)));
    assert.equal(toldTo(dir, "claude").length, 1, "checking didn't require a second turn");
    assert.equal(toldTo(dir, "codex").find((x) => x.kind === "else").live, "-");
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("teamwork: a reply that comes in while an AI is reading the team chat still gets there", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-reading-"));
  const agents = teamAgents(dir, { claude: { plan: ["Porch finished.", 2600], check: true }, codex: { wait: ["Cabin ready in cedar.glb", 700] } });
  const t = await start(null, { agents, lookDelay: 30_000 });
  try {
    await t.post("/api/room-team", { room: "general", team: true });
    await t.send("Improve the models together");
    await t.until(() => toldTo(dir, "claude").length && fs.existsSync(toldTo(dir, "claude")[0].live));
    // (Windows won't swap a file that's open, so the new copy has to wait for this to close)
    const open = fs.openSync(toldTo(dir, "claude")[0].live, "r");
    await t.until((s) => s.messages.some((m) => /cedar/.test(m.text)));
    await quietFor(150);
    fs.closeSync(open);
    await t.until((s) => s.messages.some((m) => m.text === "Porch finished."));
    assert.match(fs.readFileSync(path.join(dir, "claude.check"), "utf8"), /Cabin ready in cedar\.glb/);
    assert.deepEqual(fs.readdirSync(t.home).filter((n) => n.startsWith("team-chat-")), []);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a team chat that a crash left behind is removed at the next start, and nothing else is", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-crash-"));
  const put = (folder, file) => (fs.mkdirSync(path.join(home, folder), { recursive: true }), fs.writeFileSync(path.join(home, folder, file), "words"));
  put("team-chat-aB3dE9", "chat.txt");
  put("team-chat-aB3dE9", "next.txt");
  put("team-chat-Zz9yX1", "mine.txt");
  put("team-chat-notes", "chat.txt");
  const t = await start(null, { home, agents: [] });
  try {
    assert.deepEqual(fs.readdirSync(home).filter((n) => n.startsWith("team-chat-")).sort(), ["team-chat-Zz9yX1", "team-chat-notes"]);
    assert.ok(fs.existsSync(path.join(home, "team-chat-Zz9yX1", "mine.txt")));
  } finally {
    await t.stop();
  }
});

test("deleting a room works while one of its files is open in another program", async (t) => {
  const c = await start("echo");
  try {
    const { id } = await (await c.post("/api/rooms/create", { name: "Plans" })).json();
    const up = await (await fetch(`http://127.0.0.1:${c.port}/api/upload`, { method: "POST", headers: { "X-Crosstalk-Secret": c.secret, "X-File-Name": "plan.docx" }, body: "words" })).json();
    await c.post("/api/send", { room: id, text: "@Nobody see this", attachments: [{ id: up.id }] });
    const remove = fs.rmSync;
    t.mock.method(fs, "rmSync", (p, o) => {
      if (String(p).endsWith(up.id)) throw Object.assign(new Error("EPERM, Permission denied"), { code: "EPERM" });
      return remove(p, o);
    });
    assert.equal((await c.post("/api/rooms/delete", { room: id })).status, 200);
    assert.ok(!(await c.state()).rooms.some((r) => r.id === id));
  } finally {
    t.mock.restoreAll();
    await c.stop();
  }
});

test("teamwork: continue the owner's work without another go, including after a look, compact and restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-houses-"));
  const room = "general";
  const agents = teamAgents(dir, {
    claude: { plan: "I have the porch in house.ply.", look: "PASS", else: "Short notes." },
    codex: { wait: "I built the cedar cabin.", look: "PASS", else: "Hidden cabin revision." },
  });
  let t = await start(null, { agents, keepHome: true, lookDelay: 60 });
  try {
    await t.post("/api/room-team", { room, team: true });
    await t.send("Everyone improve your own houses. Keep the same files.");
    await t.until((s) => ["claude", "codex"].every((id) => toldTo(dir, id).some((x) => x.kind === "look") && !s.activity[id]));
    const initial = ["claude", "codex"].map((id) => toldTo(dir, id)[0].p);
    const check = toldTo(dir, "claude").find((x) => x.kind === "look").p;
    await t.post("/api/compact", { room, id: "claude" });
    await t.until((s) => s.messages.some((m) => /Claude's conversation here was compacted/.test(m.text)));
    const compact = toldTo(dir, "claude").at(-1).p;
    await t.stop();
    t = await start(null, { home: t.home, keepHome: true, agents, lookDelay: 60 });
    await t.send("@Claude keep going");
    await t.until((s) => s.messages.some((m) => m.text === "Short notes."));
    const again = toldTo(dir, "claude").at(-1).p;
    await t.post("/api/room-agent", { room, id: "claude", muted: true });
    await t.send("@Codex hidden design");
    await t.until((s) => s.messages.some((m) => m.text === "Hidden cabin revision."));
    await t.post("/api/room-agent", { room, id: "claude", muted: false });
    await t.send("@Claude continue with the porch");
    await t.until((s) => s.messages.filter((m) => m.text === "Short notes.").length === 2);
    const afterMute = toldTo(dir, "claude").at(-1).p;
    assert.doesNotMatch(afterMute, /hidden design|Hidden cabin revision/);
    for (const p of [...initial, again, afterMute]) {
      assert.doesNotMatch(p, /telling the owner to say go|make no files and change nothing now|if a plan is settled and the owner says to start/i);
      assert.match(p, /Teamwork is on\./);
      assert.match(p, /do your part now/i);
      assert.match(p, /plan only|plan-only/i);
      assert.match(p, /approval/i);
    }
    assert.match(compact, /who owns which files/);
    for (const p of [check, again]) {
      assert.match(p, /Everyone improve your own houses/);
      assert.match(p, /porch in house\.ply/);
      assert.match(p, /built the cedar cabin/);
    }
    assert.match(check, /Only read and reply now/);
    assert.doesNotMatch(again, /This is a quick look|You write the plan this time/);
    assert.match(again, /\[Owner\] @Claude keep going/);
    assert.equal(toldTo(dir, "codex").length, 3, "a direct follow-up doesn't wake the whole team");
  } finally {
    await t.stop();
    for (const d of [dir, t.home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("teamwork: a teammate waiting for the folder sees the work already posted and the owner's request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-sequence-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-sequence-project-"));
  const agents = teamAgents(dir, { claude: { plan: "Porch complete.", look: "PASS" }, codex: { wait: ["Cabin complete.", 550], look: "PASS" } });
  const t = await start(null, { agents, pickFolder: async () => folder, lookDelay: 60 });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Houses", folder: picked.path, access: "both" })).json();
    await t.post("/api/send", { room: id, text: "Keep working on your own houses." });
    const s = await t.until((s) => s.rooms.find((r) => r.id === id).progress.codex?.about, 6000, id);
    const step = s.rooms.find((r) => r.id === id).progress.codex;
    assert.equal(step.about.from, "owner");
    assert.match(step.about.text, /Keep working on your own houses/);
    assert.match(toldTo(dir, "claude")[0].p, /Waiting for a turn in the folder: Codex/);
    // Wait for the final check to release its working folder before removing the fixture on Windows.
    await t.until((s) => s.messages.some((m) => m.text === "Cabin complete.") && toldTo(dir, "claude").some((x) => x.kind === "look") && !s.activity.claude, 6000, id);
    const next = toldTo(dir, "codex")[0];
    assert.equal(next.w, folder);
    assert.match(next.p, /\[Claude \(AI\)\] Porch complete/);
    assert.doesNotMatch(next.p, /same moment as you|can't see each other's answers/);
  } finally {
    await t.stop();
    for (const d of [dir, folder]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("teamwork: handoffs keep the owner's goal, and a read-only check can't start a new job", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-relay-"));
  const agents = teamAgents(dir, {
    claude: { else: "@Codex check my roof dimensions", look: "@Gemini make another roof" },
    codex: { else: "The dimensions match.", look: "PASS" },
    gemini: { else: "Unexpected job.", look: "PASS" },
  });
  const t = await start(null, { agents, lookDelay: 60, maxHops: 5 });
  try {
    await t.post("/api/room-team", { room: "general", team: true });
    await t.send("@Claude check the roof with Codex. Review only.");
    await t.until((s) => s.messages.some((m) => m.text === "@Gemini make another roof"));
    await quietFor(500);
    assert.equal(toldTo(dir, "gemini").length, 0);
    const handoff = toldTo(dir, "codex")[0].p;
    assert.match(handoff, /Teamwork is on\./);
    assert.match(handoff, /Review only/);
    assert.match(handoff, /handoff/i);
    assert.doesNotMatch(handoff, /writes the plan this time/);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("teamwork: turning it off cancels a check in progress without stopping real work", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-check-"));
  const agents = teamAgents(dir, {
    claude: { plan: "Porch finished.", look: ["Stale suggestion.", 950] },
    codex: { wait: "Cabin finished.", look: "PASS" },
    gemini: { wait: ["Villa finished.", 1900], look: "PASS" },
  });
  const t = await start(null, { agents, lookDelay: 60 });
  const team = (on) => t.post("/api/room-team", { room: "general", team: on });
  try {
    await team(true);
    await t.send("Continue with the houses.");
    await t.until(() => toldTo(dir, "claude").some((x) => x.kind === "look") && toldTo(dir, "gemini").length);
    const live = toldTo(dir, "gemini")[0].live;
    assert.ok(fs.existsSync(live));
    await team(false);
    assert.ok(!fs.existsSync(live));
    await t.until((s) => s.messages.some((m) => m.text === "Villa finished."));
    const s = await t.state();
    assert.ok(!s.messages.some((m) => /Stale suggestion|couldn't answer/.test(m.text)));
    assert.equal(toldTo(dir, "gemini").length, 1);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("teamwork: one AI plans, the others answer the plan on a look, and then it stops", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-team-"));
  const t = await start("echo", {
    lookDelay: 60,
    agents: teamAgents(dir, {
      claude: { plan: "The plan: Codex makes the street, Gemini the sky.", look: "PASS", else: "on my own" },
      codex: { wait: "PASS", look: "I'll make the street.", else: "on my own" },
      gemini: { wait: "PASS", look: "I'll make the sky.", else: "on my own" },
    }),
  });
  try {
    const kinds = (id) => toldTo(dir, id).map((x) => x.kind).join(" ");
    // (off unless the owner turns it on: no plan, no looks)
    await t.send("make a street together");
    await t.until((s) => s.messages.filter((m) => m.text === "on my own").length === 3);
    await quietFor(500);
    for (const id of ["claude", "codex", "gemini"]) assert.equal(kinds(id), "else", id);

    assert.equal((await t.post("/api/room-team", { room: "general", team: true })).status, 200);
    assert.match((await t.state()).messages.at(-1).text, /Teamwork is on/);
    await t.send("make a street together");
    const s = await t.until((s) => s.messages.some((m) => /make the street\./.test(m.text) && m.from === "codex") && s.messages.some((m) => /make the sky\.$/.test(m.text) && m.from === "gemini"));
    assert.ok(!s.messages.some((m) => /PASS/.test(m.text)));
    assert.ok(!s.messages.some((m) => m.passed?.length), "they had something to add after all");
    await quietFor(1200);
    // (Claude reads their answers once; nobody is asked more than twice, and then nothing runs)
    assert.equal(kinds("claude"), "else plan look");
    for (const id of ["codex", "gemini"]) assert.match(kinds(id), /^else wait look( look)?$/, id);
    const before = ["claude", "codex", "gemini"].map(kinds);
    await quietFor(600);
    assert.deepEqual(["claude", "codex", "gemini"].map(kinds), before);
    const look = toldTo(dir, "codex").find((x) => x.kind === "look");
    assert.match(look.p, /\[Claude \(AI\)\] The plan: Codex makes the street/);
    assert.match(toldTo(dir, "codex").find((x) => x.kind === "wait").p, /What the owner says in the chat comes first: if they say to skip the plan/);
    assert.match(toldTo(dir, "codex").find((x) => x.kind === "wait").p, /At work right now, on their current turn: .*Claude/);

    // (a message for one AI is that AI's alone: no plan, and nobody else looks)
    const runs = kinds("codex");
    await t.send("@Claude just you");
    await t.until((s) => s.messages.at(-1).from === "claude");
    await quietFor(500);
    assert.deepEqual([kinds("codex"), toldTo(dir, "claude").at(-1).kind], [runs, "else"]);
    assert.equal((await t.state()).rooms.find((r) => r.id === "general").team, true);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("teamwork: an AI that's free looks while another works, changes nothing then, and the owner's message comes first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-look-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-lookdir-"));
  const t = await start("echo", {
    lookDelay: 60,
    pickFolder: async () => folder,
    agents: teamAgents(dir, {
      claude: { plan: "my plan", look: ["```save:sneaky.txt\nhello\n```\nlooked", 1500], else: "to the owner" },
      codex: { wait: ["codex is done", 4000], look: "PASS", else: "ok" },
      gemini: { wait: "gemini is done", look: "PASS", else: "ok" },
    }),
  });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Look", folder: picked.path, access: "both" })).json();
    await t.post("/api/room-team", { room: id, team: true, sameTime: true });
    await t.post("/api/send", { room: id, text: "build it" });
    // Claude is free and looks at Gemini's message while Codex is still at work
    // (its line shows a moment before the stand-in has written down what it was asked)
    const s = await t.until((s) => s.rooms.find((r) => r.id === id).progress?.claude?.look === true && toldTo(dir, "claude").some((x) => x.kind === "look"), 6000, id);
    assert.equal(s.activity.codex, "thinking");
    assert.ok(!s.messages.some((m) => m.from === "codex"));
    assert.equal(toldTo(dir, "claude").find((x) => x.kind === "look").w, "-");
    // (the owner writes: the look stops, and Claude answers the owner)
    await t.post("/api/send", { room: id, text: "@Claude a question" });
    const s2 = await t.until((s) => s.messages.some((m) => m.text === "to the owner"), 3000, id);
    assert.ok(!s2.messages.some((m) => /looked|couldn't answer/.test(m.text)));
    // (and the last look: what it tries to save then isn't saved)
    const s3 = await t.until((s) => s.messages.some((m) => /only having a quick look/.test(m.text)), 9000, id);
    assert.ok(s3.messages.some((m) => m.from === "claude" && m.text === "looked"));
    assert.deepEqual(fs.readdirSync(folder), []);
  } finally {
    await t.stop();
    for (const d of [dir, folder]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("Claude and Codex can work in the folder at the same time, with CrossTalk saving their files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-both-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-bothdir-"));
  const file = (who) => [`Done.\n\`\`\`save:shared.txt\n${who}\n\`\`\``, 700];
  const agents = teamAgents(dir, { claude: { else: file("Claude") }, codex: { else: file("Codex") } });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  let t = await start("echo", { home, keepHome: true, agents, pickFolder: async () => folder });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Both", folder: picked.path, access: "both" })).json();
    await t.post("/api/room-team", { room: id, sameTime: true });
    assert.match((await t.state(id)).messages.at(-1).text, /Claude and Codex now work at the same time/);
    await t.post("/api/send", { room: id, text: "go" });
    await t.until((s) => s.activity.claude === "thinking" && s.activity.codex === "thinking", 3000, id);
    const s = await t.until((s) => ["claude", "codex"].every((a) => s.messages.some((m) => m.from === a)), 6000, id);
    // (neither could write there itself, and both files are kept)
    for (const a of ["claude", "codex"]) assert.deepEqual([toldTo(dir, a)[0].w, /CrossTalk writes for you/.test(toldTo(dir, a)[0].p)], ["-", true]);
    assert.match(toldTo(dir, "codex")[0].p, /Your commands can only read here/);
    assert.deepEqual(fs.readdirSync(folder).map((f) => fs.readFileSync(path.join(folder, f), "utf8").trim()).sort(), ["Claude", "Codex"], JSON.stringify(s.messages.map((m) => m.text)));
    // (kept after a restart, and taking turns again gives them back their own tools)
    await t.stop();
    t = await start("echo", { home, keepHome: true, agents, pickFolder: async () => folder });
    assert.equal((await t.state(id)).rooms.find((r) => r.id === id).sameTime, true);
    await t.post("/api/room-team", { room: id, sameTime: false });
    assert.match((await t.state(id)).messages.at(-1).text, /take turns/);
    await t.post("/api/send", { room: id, text: "@Claude again" });
    await t.until((s) => toldTo(dir, "claude").length === 2 && s.messages.at(-1).from !== "owner" && !s.activity.claude, 5000, id);
    assert.equal(path.resolve(toldTo(dir, "claude")[1].w), path.resolve(folder));
  } finally {
    await t.stop();
    for (const d of [dir, folder, home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

// ---------- links to files in the chat ----------

test("a web page in a room's folder opens with the files it uses, and gets nothing else", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-page-"));
  const folder = path.join(base, "house");
  const other = path.join(base, "private");
  for (const d of [path.join(folder, "my parts"), path.join(folder, ".git"), other]) fs.mkdirSync(d, { recursive: true });
  const put = (name, text) => fs.writeFileSync(path.join(folder, name), text);
  put("index.html", '<script src="my parts/walls.js"></script>');
  put("my parts/walls.js", "let walls = 4;");
  put("my parts/roof.glb", "glb");
  put("online.html", '<script type="importmap">{ "imports": { "three": "https://unpkg.com/three/build/three.module.js" } }</script>');
  for (const f of [".env", ".git/config.json", "id_rsa.txt", "run.bat"]) put(f, "secret");
  fs.writeFileSync(path.join(other, "secret.txt"), "secret");
  fs.symlinkSync(other, path.join(folder, "way-out"), "junction");
  for (const desktop of [null, { state: () => ({}) }]) {
    const t = await start({ claude: "chat" }, { pickFolder: async () => folder, desktop });
    try {
      const url = (p) => `http://127.0.0.1:${t.port}${p}`;
      const picked = await (await t.post("/api/pick-folder", {})).json();
      const { id } = await (await t.post("/api/rooms/create", { name: "House", folder: picked.path })).json();
      const opened = await (await t.post("/api/open-page", { room: id, name: "index.html" })).json();
      assert.match(opened.page, /^\/page\/[0-9a-f]{32}\/index\.html$/);
      assert.deepEqual([opened.name, opened.online], ["index.html", false]);
      const page = await fetch(url(opened.page));
      assert.match(page.headers.get("content-type"), /^text\/html/);
      // (its rules: no origin, and nothing but its own address)
      const own = url(opened.page.replace("index.html", ""));
      const rules = page.headers.get("content-security-policy");
      assert.match(rules, /^sandbox allow-scripts allow-pointer-lock; default-src 'none'/);
      assert.doesNotMatch(rules, /allow-same-origin|allow-popups|allow-top|'self'(?!$)|\*/);
      assert.ok(rules.match(/https?:\S+/g).every((x) => x.replace(/;$/, "") === own));
      assert.equal(rules.includes(`connect-src data: blob: ${own}`), Boolean(desktop)); // (reading files as data: only where nothing can leave)
      const js = await fetch(own + "my%20parts/walls.js");
      assert.deepEqual([js.status, await js.text(), js.headers.get("access-control-allow-origin")], [200, "let walls = 4;", "null"]);
      assert.equal((await fetch(own + "my%20parts/roof.glb")).headers.get("content-type"), "model/gltf-binary");
      for (const no of [".env", ".git/config.json", "id_rsa.txt", "run.bat", "way-out/secret.txt", "..%2fprivate%2fsecret.txt", "my%20parts", "gone.js", "%zz", encodeURIComponent(path.join(other, "secret.txt"))]) assert.equal((await fetch(own + no)).status, 404, no);
      assert.equal((await fetch(url(`/page/${"0".repeat(32)}/index.html`))).status, 404);
      // (one that needs the internet says so, and only the owner's window can open one)
      assert.equal((await (await t.post("/api/open-page", { room: id, name: "online.html" })).json()).online, true);
      assert.equal((await t.post("/api/open-page", { room: id, name: "my parts/walls.js" })).status, 400);
      for (const name of ["gone.html", "../private/secret.txt", ""]) assert.equal((await t.post("/api/open-page", { room: id, name })).status, 404, name);
      assert.equal((await t.post("/api/open-page", { room: "general", name: "index.html" })).status, 404);
      const outside = await fetch(url("/api/open-page"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ room: id, name: "index.html" }) });
      assert.equal(outside.status, 403);
      assert.deepEqual((await (await t.post("/api/pages", { room: id })).json()).pages.map((p) => p.name).sort(), ["index.html", "online.html"]);
      assert.deepEqual((await (await t.post("/api/pages", { room: "general" })).json()).pages, []);
      // (the room's own folder, shared in the chat as well: a page can still use what's next to its own folder)
      put("my parts/room.html", '<script src="walls.js"></script><script src="../top.js"></script>');
      put("top.js", "let top = 1;");
      await t.post("/api/pick-folder", {});
      assert.equal((await t.post("/api/send", { room: id, text: "look", attachments: [{ kind: "folder", path: folder }] })).status, 200);
      await t.until((s) => s.messages.some((m) => m.from === "claude") && !Object.keys(s.activity).length, 8000, id); // (or it still runs in the folder when that goes away)
      const deeper = await (await t.post("/api/open-page", { room: id, name: "my parts/room.html" })).json();
      assert.equal(deeper.name, "my parts/room.html");
      assert.equal((await fetch(url(deeper.page.replace("my%20parts/room.html", "top.js")))).status, 200);
      fs.rmSync(path.join(folder, "my parts", "room.html"));
      // (too deep to be served: it isn't listed, and opening it says why)
      const deep = path.join(folder, ...Array(20).fill("d"));
      fs.mkdirSync(deep, { recursive: true });
      fs.writeFileSync(path.join(deep, "index.html"), "deep");
      assert.deepEqual((await (await t.post("/api/pages", { room: id })).json()).pages.map((p) => p.name).sort(), ["index.html", "online.html"]);
      const no = await t.post("/api/open-page", { room: id, name: `${"d/".repeat(20)}index.html` });
      assert.deepEqual([no.status, await no.text()], [400, "CrossTalk can't open that page: that isn't a file name CrossTalk can use."]);
      fs.rmSync(path.join(folder, "d"), { recursive: true, force: true });
    } finally {
      await t.stop();
    }
  }
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("a folder's web pages are found in a very big folder too, and a huge page is only read at its start", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-pages-"));
  try {
    fs.mkdirSync(path.join(folder, "a", "deep"), { recursive: true });
    for (let i = 0; i < 15; i++) fs.writeFileSync(path.join(folder, `p${i}.html`), "x"), fs.utimesSync(path.join(folder, `p${i}.html`), 1000 + i, 1000 + i);
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(folder, "a", `${i}.txt`), "x");
    fs.writeFileSync(path.join(folder, "a", "deep", "far.html"), "x");
    const all = await pagesIn(folder);
    assert.deepEqual([all.pages.length, all.total, all.partial], [16, 16, false]);
    // (more than fit in the list: the newest ones, and how many there are)
    const few = await pagesIn(folder, { most: 3 });
    assert.deepEqual([few.pages.map((p) => p.name), few.total], [["a/deep/far.html", "p14.html", "p13.html"], 16]);
    // (too much to look through: what's near the top, and that it isn't everything)
    const some = await pagesIn(folder, { limit: 20 });
    assert.deepEqual([some.pages.length, some.partial], [15, true]);
    const online = '<script src="https://example.com/three.js"></script>';
    const pages = createPages();
    fs.writeFileSync(path.join(folder, "big.html"), online + "x".repeat(3_000_000));
    assert.equal((await pages.open(folder, real(path.join(folder, "big.html")))).online, true);
    fs.writeFileSync(path.join(folder, "big.html"), "x".repeat(3_000_000) + online);
    assert.equal((await pages.open(folder, real(path.join(folder, "big.html")))).online, false);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("a file named in the chat can be shown in File Explorer, but only one in this room's own folders", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-links-"));
  const folder = path.join(base, "my street");
  const other = path.join(base, "private");
  fs.mkdirSync(path.join(folder, "houses"), { recursive: true });
  fs.mkdirSync(other);
  for (const f of [path.join(folder, "street (2).html"), path.join(folder, "houses", "red.obj"), path.join(other, "secret.txt")]) fs.writeFileSync(f, "x");
  fs.symlinkSync(other, path.join(folder, "way-out"), "junction");
  const shown = [];
  const t = await start("draw", { pickFolder: async () => folder, showInFolder: async (p, open) => shown.push([p, open]) });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Links", folder: picked.path })).json();
    const good = ["street (2).html", "houses/red.obj", "houses\\red.obj", "houses", "houses/red.obj:12", "houses/red.obj#L12", "houses/red.obj#L12-L20", path.join(folder, "houses", "red.obj"), "my street/houses/red.obj", folder];
    const bad = ["nothing.txt", "../private/secret.txt", path.join(other, "secret.txt"), "way-out/secret.txt", "\\\\server\\share\\a.txt", "street*.html", "", "C:\\Windows\\win.ini", 7, null];
    if (process.platform !== "win32") good.splice(2, 1);
    const { found } = await (await t.post("/api/find-files", { room: id, names: [...good, ...bad] })).json();
    assert.deepEqual(found, good);
    const at = fs.realpathSync.native(folder);
    assert.equal((await t.post("/api/show-file", { room: id, name: "houses/red.obj" })).status, 200);
    assert.equal((await t.post("/api/show-file", { room: id, name: folder })).status, 200);
    for (const name of bad.filter((n) => typeof n === "string")) assert.equal((await t.post("/api/show-file", { room: id, name })).status, 404, name);
    // (a room without a folder links nothing, and a page that isn't CrossTalk's can't ask)
    assert.deepEqual((await (await t.post("/api/find-files", { room: "general", names: good })).json()).found, []);
    const outside = await fetch(`http://127.0.0.1:${t.port}/api/show-file`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ room: id, name: "houses" }) });
    assert.equal(outside.status, 403);
    // (a file shared in the chat: CrossTalk's own copy)
    await t.post("/api/send", { room: id, text: "@Claude draw" });
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude" && m.attachments?.length), 8000, id);
    const a = s.messages.find((m) => m.from === "claude").attachments.find((x) => x.name === "cube.obj");
    assert.equal((await t.post("/api/show-file", { id: a.id, name: a.name })).status, 200);
    for (const x of [{ id: a.id, name: "../x" }, { id: "..", name: "settings.json" }, { id: a.id, name: "no.obj" }]) assert.equal((await t.post("/api/show-file", x)).status, 404);
    assert.deepEqual(shown.slice(0, 2), [[path.join(at, "houses", "red.obj"), false], [at, true]]);
    assert.deepEqual([shown.length, path.basename(shown[2][0]), shown[2][1]], [3, "cube.obj", false]);
  } finally {
    await t.stop();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("a quick look: Gemini and Grok think as little as they can, whatever the owner picked", async () => {
  const gemini = [{ id: "g", efforts: ["low", "medium", "high"], ids: { low: "g-low", medium: "g-medium", high: "g-high" } }];
  const grok = [{ id: "k", efforts: ["low", "high"] }];
  const choice = { model: "g", effort: "medium" };
  assert.equal((await runChoice({ id: "gemini" }, choice, gemini)).model, "g-medium");
  assert.equal((await runChoice({ id: "gemini" }, choice, gemini, true)).model, "g-low");
  assert.equal((await runChoice({ id: "gemini" }, choice, [{ ...gemini[0], efforts: ["medium", "high"] }], true)).model, "g-medium");
  assert.equal((await runChoice({ id: "grok" }, { model: "k", effort: "high" }, grok, true)).effort, "low");
  assert.equal((await runChoice({ id: "claude" }, { model: "opus", effort: "high" }, null, true)).effort, "high");
});

test("Stop: one AI stops, its next message and the others carry on, and one waiting for its turn can be stopped too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-stop-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-stopdir-"));
  const agents = teamAgents(dir, { claude: { else: ["from Claude", 1500] }, codex: { else: ["from Codex", 300] }, gemini: { else: ["from Gemini", 900] } });
  const t = await start("echo", { agents, pickFolder: async () => folder });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Stop", folder: picked.path, access: "both" })).json();
    const stop = async (who) => (await (await t.post("/api/agent-stop", { room: id, id: who })).json()).stopped;
    const from = (s, who) => s.messages.filter((m) => m.from === who).length;
    assert.equal(await stop("claude"), false); // (nothing to stop)
    await t.post("/api/send", { room: id, text: "go" });
    await t.until((s) => s.activity.claude === "thinking" && s.activity.codex === "waiting" && toldTo(dir, "claude").length === 1, 5000, id);
    assert.equal(await stop("codex"), true);
    let s = await t.state(id);
    assert.deepEqual([s.activity.codex, s.messages.at(-1).text], [undefined, "You stopped Codex."]);
    await t.post("/api/send", { room: id, text: "@Claude one more" });
    assert.equal(await stop("claude"), true);
    // (Gemini's answer still comes, and so does Claude's to the second message, once)
    s = await t.until((s) => from(s, "claude") === 1 && from(s, "gemini") === 1 && !Object.keys(s.activity).length, 8000, id);
    assert.equal(toldTo(dir, "claude").length, 2);
    assert.equal(fs.readFileSync(path.join(dir, "claude.done"), "utf8").trim(), "else"); // (the first one really stopped)
    assert.deepEqual([from(s, "codex"), toldTo(dir, "codex").length], [0, 0]);
    assert.ok(!s.messages.some((m) => /couldn't answer/.test(m.text)));
    // (and Codex answers again when it's asked)
    await t.post("/api/send", { room: id, text: "@Codex now you" });
    await t.until((s) => from(s, "codex") === 1 && !Object.keys(s.activity).length, 5000, id);
    assert.equal((await t.post("/api/agent-stop", { room: id, id: "nobody" })).status, 400);
  } finally {
    await t.stop();
    for (const d of [dir, folder]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("Stop: a second click doesn't drop the next message", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-twice-"));
  const agents = teamAgents(dir, { claude: { else: ["Here you go.", 1200] } });
  const t = await start(null, { agents });
  try {
    await t.send("@Claude number one");
    await t.until((s) => s.activity.claude === "thinking" && toldTo(dir, "claude").length === 1);
    await t.send("@Claude number two");
    const stop = async () => (await (await t.post("/api/agent-stop", { room: "general", id: "claude" })).json()).stopped;
    assert.deepEqual((await Promise.all([stop(), stop()])).sort(), [false, true]);
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude") && !Object.keys(s.activity).length);
    assert.equal(s.messages.filter((m) => m.from === "claude").length, 1);
    assert.match(toldTo(dir, "claude").at(-1).p, /number two/);
    assert.equal(s.messages.filter((m) => m.text === "You stopped Claude.").length, 1);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("Stop: an AI that finishes just as it's stopped doesn't answer or save files anyway", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-late-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-latedir-"));
  // (stopping a program takes Windows a moment, and this one is done 40 ms after it starts)
  const agents = teamAgents(dir, { gemini: { else: ["```save:late.txt\nhello\n```\ntoo late", 40] } });
  const t = await start("echo", { agents, pickFolder: async () => folder });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "Late", folder: picked.path, access: "both" })).json();
    for (let i = 1; i <= 8; i++) {
      const before = (await t.state(id)).messages.length;
      await t.post("/api/send", { room: id, text: "@Gemini go" });
      while (toldTo(dir, "gemini").length < i) await quietFor(2);
      await quietFor(i * 4);
      const { stopped } = await (await t.post("/api/agent-stop", { room: id, id: "gemini" })).json();
      await t.until((s) => !Object.keys(s.activity).length, 5000, id);
      await quietFor(60);
      const now = (await t.state(id)).messages.slice(before);
      if (stopped) {
        assert.deepEqual(now.map((m) => m.text), ["@Gemini go", "You stopped Gemini."], `round ${i}`);
        assert.ok(!fs.existsSync(path.join(folder, "late.txt")), `round ${i}`);
      }
      fs.rmSync(path.join(folder, "late.txt"), { force: true });
    }
  } finally {
    await t.stop();
    for (const d of [dir, folder]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("teamwork is on in new rooms, with or without a folder, and stays off where the owner turned it off", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-teamon-"));
  let t = await start("echo", { pickFolder: async () => folder, keepHome: true });
  const { home } = t;
  const team = async (id) => (await t.state()).rooms.find((r) => r.id === id).team;
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const make = async (body) => (await (await t.post("/api/rooms/create", body)).json()).id;
    const [plain, project] = [await make({ name: "Plain" }), await make({ name: "Project", folder: picked.path, access: "both" })];
    for (const id of [plain, project]) {
      assert.equal(await team(id), true);
      assert.match((await t.state(id)).messages[0].text, /Teamwork is on: .* You can turn it off in Project settings\.$/);
    }
    assert.equal(await team("general"), false); // (a room from before keeps what it had)
    await t.post("/api/room-team", { room: plain, team: false });
    // (picked in the New room window: off, and working at the same time, which needs both to read and write)
    const off = await make({ name: "Off", team: false });
    assert.equal(await team(off), false);
    assert.doesNotMatch((await t.state(off)).messages[0].text, /Teamwork/);
    const same = async (body) => {
      const id = await make({ name: "Same", sameTime: true, ...body });
      return { on: (await t.state()).rooms.find((r) => r.id === id).sameTime, said: (await t.state(id)).messages[0].text };
    };
    const both = await same({ folder: picked.path, access: "both" });
    assert.equal(both.on, true);
    assert.match(both.said, /Claude and Codex work at the same time/);
    assert.equal((await same({ folder: picked.path, accessFor: { claude: "both", codex: "both" } })).on, true);
    for (const body of [{}, { folder: picked.path, access: "read" }, { folder: picked.path, accessFor: { claude: "both", codex: "read" } }, { folder: picked.path, access: "both", sameTime: "yes" }]) assert.equal((await same(body)).on, false);
    await t.stop();
    t = await start("echo", { home });
    assert.deepEqual([await team(plain), await team(project)], [false, true]);
  } finally {
    await t.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

// ---------- nothing gets lost: damaged files, files held open, lost conversations, half-done merges ----------

// An AI that runs a few lines of JavaScript: `prompt`, `resumed`, `last` (the last line of the chat), fs, and say(text) to answer.
const scripted = (id, code, mode) => {
  const agents = fakeAgents(mode ?? { claude: "echo", codex: "echo", [id]: "echo" });
  const run = `const fs = require("node:fs"); const prompt = fs.readFileSync(0, "utf8"); const [resumed, session] = process.argv.slice(1);
    const last = prompt.split("--- Chat ---")[1]?.split("--- End ---")[0].trim().split("\\n").at(-1) ?? "";
    const say = (result) => console.log(JSON.stringify({ type: "result", result, session_id: session }));
    ${code}`;
  agents.find((a) => a.id === id).adapter.args = ({ session, isNew }) => ["-e", run, isNew ? "" : "resumed", session];
  return agents;
};
const madeRepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-kept-"));
  const repo = path.join(dir, "project");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const first = () => {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "T");
    git("config", "user.email", "t@example.com");
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-qm", "first");
  };
  first();
  return { dir, repo, git, first };
};
const codeRoom = async (t, folder) => {
  await t.post("/api/pick-folder", {});
  const { id } = await (await t.post("/api/rooms/create", { name: "Kept", folder, team: false })).json();
  assert.equal((await t.post("/api/project/coding", { room: id, on: true })).status, 200);
  return id;
};
const done = (t, room, n = 1, who = "claude") => t.until((s) => s.messages.filter((m) => m.from === who).length >= n && !Object.keys(s.activity).length, 15000, room);

test("a missing commit target never falls back to another project or reports success", async () => {
  const { dir, repo, git } = madeRepo();
  const other = path.join(dir, "other");
  fs.mkdirSync(other);
  const folders = [repo, other];
  const t = await start("echo", { pickFolder: async () => folders.shift() });
  try {
    fs.writeFileSync(path.join(repo, "a.txt"), "pending");
    await t.post("/api/pick-folder", {});
    const shared = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { folder: repo })).json();
    await t.post("/api/send", { room, text: "@Claude see this", attachments: [shared] });
    await done(t, room);
    assert.equal((await (await t.post("/api/project", { room, folder: other })).json()).folder, other);
    fs.renameSync(other, other + "-moved");
    const commit = (room) => t.post("/api/project/commit", { room, folder: other, message: "Only the other project", files: ["a.txt"] });
    assert.equal((await commit(room)).status, 400);
    assert.equal((await commit("general")).status, 400);
    assert.equal(git("show", "HEAD:a.txt").trim(), "one");
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("write only protects an owner's edit during the rest of a batch", async (test) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-batch-"));
  const agents = scripted("claude", 'say("Done.\\n```save:plan.txt\\nAI\\n```" + (resumed ? "" : "\\n```save:report.txt\\nreport\\n```"))');
  const t = await start(null, { agents, pickFolder: async () => dir });
  try {
    await t.post("/api/pick-folder", {});
    const { id: room } = await (await t.post("/api/rooms/create", { folder: dir, access: "write" })).json();
    const plan = path.join(dir, "plan.txt");
    const open = fs.openSync;
    test.mock.method(fs, "openSync", (file, ...args) => {
      if (file === path.join(dir, `report.txt.${process.pid}.crosstalk`)) fs.writeFileSync(plan, "owner's revision");
      return open(file, ...args);
    });
    for (const n of [1, 2]) {
      await t.post("/api/send", { room, text: "@Claude write the plan" });
      await done(t, room, n);
    }
    assert.equal(fs.readFileSync(plan, "utf8"), "owner's revision");
    assert.equal(fs.readFileSync(path.join(dir, "plan (2).txt"), "utf8"), "AI");
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a room preserves all recovered copies and tells the owner where they are", async () => {
  const t = await start("echo");
  try {
    const { id: room } = await (await t.post("/api/rooms/create", { name: "Old work" })).json();
    const code = path.join(t.home, "rooms", room, "code");
    const copies = ["claude-before", "codex-before-2"];
    for (const copy of copies) {
      fs.mkdirSync(path.join(code, copy), { recursive: true });
      fs.writeFileSync(path.join(code, copy, "plan.txt"), copy);
    }
    assert.equal((await t.post("/api/rooms/delete", { room })).status, 200);
    for (const copy of copies) assert.equal(fs.readFileSync(path.join(code, copy, "plan.txt"), "utf8"), copy);
    assert.equal(fs.existsSync(path.join(code, "..", "chat.json")), false);
    assert.ok((await t.state()).messages.some((m) => m.text.includes(code)));
  } finally {
    await t.stop();
  }
});

test("a failed retention change cannot delete messages after a later settings save", async (test) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-retention-"));
  fs.writeFileSync(path.join(home, "chat.json"), JSON.stringify({ messages: [{ id: "old", from: "owner", text: "keep me", at: 1 }] }));
  let t = await start("echo", { home, keepHome: true });
  try {
    const rename = fs.renameSync;
    const blocked = test.mock.method(fs, "renameSync", (a, b) => {
      if (b === path.join(home, "settings.json")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return rename(a, b);
    });
    assert.equal((await t.post("/api/settings", { keepDays: 7 })).status, 500);
    blocked.mock.restore();
    assert.ok((await t.post("/api/settings", { notify: false })).ok);
    await t.stop();
    t = await start("echo", { home, keepHome: true });
    assert.ok((await t.state()).messages.some((m) => m.id === "old"));
  } finally {
    await t.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("pause never sends a cancelled queued request again on the next turn", async () => {
  const agents = scripted("claude", 'say(prompt.includes("cancelled.txt") ? "replayed" : "new work")');
  const parse = agents[0].adapter.parse;
  let finish;
  agents[0].adapter.parse = (...args) => finish ? parse(...args) : new Promise((resolve) => (finish = () => resolve(parse(...args))));
  const t = await start(null, { agents });
  try {
    await t.send("@Claude initial work");
    await t.until(() => finish);
    await t.send("@Claude make cancelled.txt");
    await t.post("/api/pause", { paused: true });
    await t.post("/api/pause", { paused: false });
    finish();
    await t.send("@Claude what day is it?");
    const s = await done(t, "general");
    assert.equal(s.messages.at(-1).text, "new work");
    assert.ok(s.messages.some((m) => m.text.includes("cancelled.txt")), "owner still sees the cancelled message");
  } finally {
    finish?.();
    await t.stop();
  }
});

test("a chat still busy after all retries stays in place for the next start", async (test) => {
  const { readJson } = await import("../src/store.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-busy-"));
  const file = path.join(dir, "chat.json");
  try {
    fs.writeFileSync(file, '{"messages":["still here"]}');
    const read = fs.readFileSync;
    const lock = test.mock.method(fs, "readFileSync", (p, ...args) => {
      if (p === file) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return read(p, ...args);
    });
    assert.throws(() => readJson(file), { code: "EBUSY" });
    lock.mock.restore();
    assert.deepEqual(readJson(file).messages, ["still here"]);
    assert.deepEqual(fs.readdirSync(dir), ["chat.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a slow send keeps the follow-up draft and new reply after switching rooms", async () => {
  // Exercise the window's submit handler with a delayed response and two rooms.
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf("let sending = false"), source.indexOf('text.addEventListener("keydown"'));
  let submit, finish;
  const ui = {
    $: () => ({ addEventListener: (_, fn) => (submit = fn) }),
    text: { value: "sent", focus() {} }, reply: { id: "old" }, state: { settings: {} },
    pending: [], drafts: {}, draftRoom: "A", room: () => ({ id: "A" }),
    call: () => new Promise((resolve) => (finish = resolve)),
    closePrompts() {}, keepDraft() {}, drawTray() {},
  };
  runInNewContext(handler, ui);
  const request = submit({ preventDefault() {} });
  ui.drafts.A = { text: "sent follow-up", reply: { id: "new" } };
  ui.draftRoom = "B";
  ui.text.value = "other room";
  finish();
  await request;
  assert.equal(ui.drafts.A?.text, "follow-up");
  assert.equal(ui.drafts.A.reply.id, "new");
  assert.equal(ui.text.value, "other room");
});

test("session recovery includes the AI's own recent answer with Teamwork off", async () => {
  const agents = scripted("claude", `
    if (resumed) { console.error("No conversation found"); process.exit(1); }
    say(last.includes("suggestions") ? "First: oak. Second: pine." : prompt.includes("Second: pine.") ? "pine" : "unknown");`);
  const t = await start(null, { agents });
  try {
    await t.post("/api/room-team", { room: "general", team: false });
    await t.send("@Claude give two suggestions");
    await done(t, "general");
    await t.send("@Claude what was your second suggestion?");
    const s = await done(t, "general", 2);
    assert.equal(s.messages.findLast((m) => m.from === "claude").text, "pine");
  } finally {
    await t.stop();
  }
});

test("a queued message handled by a retry doesn't wake the AI for just a recovery notice", async () => {
  const agents = fakeAgents("chat");
  let fail, calls = 0;
  agents[0].adapter.parse = (...args) => ++calls === 2
    ? new Promise((_, reject) => (fail = () => reject(new Error("No conversation found"))))
    : claudeAdapter.parse(...args);
  const t = await start(null, { agents });
  try {
    await t.send("@Claude start");
    await done(t, "general");
    await t.send("@Claude first part");
    await t.until(() => fail);
    await t.send("@Claude second part");
    fail();
    const s = await done(t, "general", 2);
    assert.match(s.messages.filter((m) => m.from === "claude")[1].text, /first part[\s\S]*second part/);
    await t.send("@Claude follow-up");
    await done(t, "general", 3);
    assert.equal(calls, 4);
  } finally {
    fail?.();
    await t.stop();
  }
});

test("a typed answer without a mention goes only to the mentions-only AI that asked", async () => {
  const t = await start({ claude: "ask", codex: "chat" });
  try {
    await t.post("/api/room-agent", { room: "general", id: "claude", quiet: true });
    await t.send("@Claude which one?");
    const q = (await done(t, "general")).messages.at(-1);
    await t.post("/api/send", { text: "MariaDB", replyTo: { id: q.id, answers: true } });
    const s = await t.until((s) => s.messages.at(-1).from !== "owner" && !Object.keys(s.activity).length);
    assert.equal(s.messages.at(-1).from, "claude");
    assert.match(s.messages.at(-1).text, /got:.*MariaDB/);
    assert.ok(!s.messages.some((m) => m.from === "codex"));
  } finally {
    await t.stop();
  }
});

test("a signed-out asker leaves its question available for a click or typed answer after reconnecting", async () => {
  const agents = fakeAgents({ claude: "ask" });
  const t = await start(null, { agents });
  try {
    await t.send("@Claude which one?");
    const { id } = (await done(t, "general")).messages.at(-1);
    agents[0].signedIn = false;
    const click = () => t.post("/api/answer", { id, option: 0 });
    assert.equal((await click()).status, 400);
    assert.equal((await t.post("/api/send", { text: "MariaDB", replyTo: { id, answers: true } })).status, 400);
    assert.equal((await t.state()).messages.at(-1).ask.answer, undefined);
    agents[0].signedIn = true;
    assert.ok((await click()).ok);
    assert.match((await done(t, "general", 2)).messages.at(-1).text, /got:.*SQLite/);
  } finally {
    await t.stop();
  }
});

test("reducing one writer's permission clears hidden simultaneous work for the other", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-writer-"));
  const agents = fakeAgents("echo");
  const codex = agents.find((a) => a.id === "codex");
  const args = codex.adapter.args;
  let writable;
  codex.adapter.args = (options) => (writable = options.writable, args(options));
  const t = await start(null, { agents, pickFolder: async () => folder });
  try {
    await t.post("/api/pick-folder", {});
    const { id: room } = await (await t.post("/api/rooms/create", { folder, access: "both", sameTime: true })).json();
    await t.post("/api/room-access", { room, accessFor: { claude: "read", codex: "both" } });
    const same = async () => (await t.state()).rooms.find((r) => r.id === room).sameTime;
    assert.equal(await same(), false);
    await t.post("/api/room-team", { room, sameTime: true });
    assert.equal(await same(), false);
    await t.post("/api/send", { room, text: "@Codex check" });
    await done(t, room, 1, "codex");
    assert.equal(writable, folder);
  } finally {
    await t.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("take turns also works in Project (copy) while direct writes stay disabled", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-turns-"));
  const folder = path.join(dir, "Project (copy)");
  fs.mkdirSync(folder);
  const agents = fakeAgents("chat"); // don't repeat the mentions and start another turn
  const calls = [];
  for (const a of agents.filter((a) => a.exe)) {
    const args = a.adapter.args;
    a.adapter.args = (o) => (calls.push([a.id, Boolean(o.writable)]), args(o));
  }
  let release;
  agents[0].adapter.parse = (...args) => new Promise((resolve) => (release = () => resolve(claudeAdapter.parse(...args))));
  const t = await start(null, { agents, pickFolder: async () => folder });
  try {
    const picked = await (await t.post("/api/pick-folder", {})).json();
    const { id: room } = await (await t.post("/api/rooms/create", { folder, access: "both", team: false })).json();
    await t.post("/api/send", { room, text: "@Claude @Codex go" });
    const s = await t.until(() => release, 5000, room);
    assert.equal(s.activity.codex, "waiting");
    assert.equal(picked.indirect, true);
    assert.equal(s.rooms.find((r) => r.id === room).indirect, true);
    assert.deepEqual(calls, [["claude", false]]);
    release();
    await done(t, room, 1, "codex");
    assert.deepEqual(calls, [["claude", false], ["codex", false]]);
  } finally {
    release?.();
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a damaged chat or list of rooms is put aside, never written over", async () => {
  let t = await start("echo", { keepHome: true });
  const { home } = t;
  try {
    const { id } = await (await t.post("/api/rooms/create", { name: "Work", team: false })).json();
    await t.post("/api/send", { room: id, text: "@Claude hello" });
    await done(t, id);
    await t.stop();
    const at = (...p) => path.join(home, ...p);
    const chat = fs.readFileSync(at("rooms", id, "chat.json"), "utf8");
    // (the list of rooms, as a power cut can leave it: the rooms are found by their chats, with their names)
    fs.writeFileSync(at("rooms.json"), Buffer.alloc(200));
    t = await start("echo", { home, keepHome: true });
    let s = await t.state(id);
    assert.deepEqual(s.rooms.map((r) => r.name), ["General", "Work"]);
    assert.ok(s.messages.some((m) => m.text === "@Claude hello"));
    assert.match((await t.state()).messages.at(-1).text, /list of your rooms couldn't be read.*found the rooms again.*rooms\.damaged/);
    await t.stop();
    // (half a chat: what's left of it is kept, and the owner is told where)
    fs.writeFileSync(at("rooms", id, "chat.json"), chat.slice(0, -40));
    fs.writeFileSync(at("settings.json"), "null");
    t = await start("echo", { home, keepHome: true });
    s = await t.state(id);
    assert.match(s.messages[0].text, /This room's chat couldn't be read.*chat\.damaged/);
    const kept = fs.readdirSync(at("rooms", id)).find((f) => f.startsWith("chat.damaged"));
    assert.equal(fs.readFileSync(at("rooms", id, kept), "utf8"), chat.slice(0, -40));
    assert.ok(fs.readdirSync(home).some((f) => f.startsWith("settings.damaged")));
  } finally {
    await t.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a chat file another program holds open doesn't stop a message or an answer, and is saved after", async () => {
  const t = await start("echo", { keepHome: true });
  const file = path.join(t.home, "rooms", "general", "chat.json");
  const swap = fs.renameSync;
  try {
    await t.send("@Claude one");
    await done(t, "general");
    fs.renameSync = (from, to) => {
      if (to === file) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      return swap(from, to);
    };
    assert.equal((await t.send("@Claude two")).status, 200);
    let s = await done(t, "general", 2);
    assert.deepEqual(s.messages.map((m) => m.from), ["owner", "claude", "owner", "claude"]);
    assert.ok(!fs.readFileSync(file, "utf8").includes("@Claude two"));
    fs.renameSync = swap;
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(fs.readFileSync(file, "utf8").includes("@Claude two"));
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp")), []);
  } finally {
    fs.renameSync = swap;
    await t.stop();
    fs.rmSync(t.home, { recursive: true, force: true });
  }
});

test("an AI whose tool lost the conversation starts a new one and answers", async () => {
  // (as if it was cleared: it knows only conversations it started since "forget" was written)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-lost-"));
  const known = JSON.stringify(path.join(dir, "known"));
  const t = await start(null, { agents: scripted("claude", `
    if (resumed && fs.readFileSync(${known}, "utf8") !== session) { console.error("No conversation found with session ID: " + session); process.exit(1); }
    fs.writeFileSync(${known}, session);
    say((resumed ? "carried on: " : "new: ") + last);`) });
  try {
    await t.send("@Claude one");
    await done(t, "general");
    fs.writeFileSync(path.join(dir, "known"), "another");
    await t.send("@Claude two");
    await done(t, "general", 2);
    await t.send("@Claude three");
    let s = await done(t, "general", 3);
    assert.deepEqual(s.messages.filter((m) => m.from === "claude").map((m) => m.text), ["new: [Owner] @Claude one", "new: [Owner] @Claude two", "carried on: [Owner] @Claude three"]);
    assert.equal(s.messages.filter((m) => /wasn't there anymore, so it started a new one/.test(m.text)).length, 1);
    fs.writeFileSync(path.join(dir, "known"), "another");
    await t.post("/api/compact", { room: "general", id: "claude" });
    s = await t.until((s) => /nothing to compact/.test(s.messages.at(-1).text));
    await t.send("@Claude four");
    s = await done(t, "general", 4);
    assert.equal(s.messages.at(-1).text, "new: [Owner] @Claude four");
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex reconnecting on the way doesn't lose its answer", () => {
  const lines = (...events) => events.map((e) => JSON.stringify(e)).join("\n");
  const again = { type: "error", message: "Reconnecting... 1/5 (stream disconnected before completion)" };
  const ok = codexAdapter.parse(lines({ type: "thread.started", thread_id: "t1" }, again, { type: "item.completed", item: { type: "agent_message", text: "here" } }, { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } }), "here", null);
  assert.deepEqual([ok.text, ok.session, ok.usage.out], ["here", "t1", 2]);
  assert.throws(() => codexAdapter.parse(lines({ type: "thread.started", thread_id: "t1" }, again), null, null), /Reconnecting/);
  assert.throws(() => codexAdapter.parse(lines(again, { type: "turn.failed", error: { message: "stream lost" } }), null, null), /stream lost/);
});

test("an answer isn't held up by a program the AI's tool left running", async () => {
  const t = await start(null, { agents: scripted("claude", `
    say("the server is running");
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 9000)"], { cwd: require("node:os").tmpdir(), detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
    child.unref();`) });
  try {
    const began = Date.now();
    await t.send("@Claude start it");
    const s = await done(t, "general");
    assert.equal(s.messages.at(-1).text, "the server is running");
    assert.ok(Date.now() - began < 6000, `${Date.now() - began} ms`);
  } finally {
    await t.stop();
  }
});

test("merging never touches a merge the owner is in the middle of, and one that fails is taken back", async () => {
  const { dir, repo, git } = madeRepo();
  const t = await start(null, { agents: scripted("claude", `fs.writeFileSync("new.txt", "by Claude\\n"); say("done");`), pickFolder: async () => repo });
  try {
    const id = await codeRoom(t, repo);
    await t.post("/api/send", { room: id, text: "@Claude build" });
    await done(t, id);
    const put = (f, text) => fs.writeFileSync(path.join(repo, f), text);
    const commit = (m) => (git("add", "-A"), git("commit", "-qm", m));
    git("switch", "-qc", "other");
    put("a.txt", "theirs\n");
    commit("theirs");
    git("switch", "-q", "main");
    put("a.txt", "mine\n");
    commit("mine");
    assert.throws(() => git("merge", "other"));
    put("a.txt", "settled by hand\n");
    const merge = () => t.post("/api/project/merge", { room: id, agent: "claude" });
    let res = await merge();
    assert.equal(res.status, 500);
    assert.match(await res.text(), /in the middle of a merge/);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "settled by hand\n");
    assert.ok(git("rev-parse", "MERGE_HEAD"));
    commit("settled");
    // (a hook that refuses the merge's message)
    const hook = path.join(repo, ".git", "hooks", "commit-msg");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho start with fix: >&2\nexit 1\n", { mode: 0o755 });
    res = await merge();
    assert.equal(res.status, 500);
    assert.equal(git("status", "--porcelain"), "");
    assert.throws(() => git("rev-parse", "-q", "--verify", "MERGE_HEAD"));
    fs.rmSync(hook);
    assert.equal((await merge()).status, 200);
    assert.ok(fs.existsSync(path.join(repo, "new.txt")));
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("what an AI had done when it was stopped, or its room deleted, is on its branch", async () => {
  const { dir, repo, git } = madeRepo();
  const t = await start(null, { agents: scripted("claude", `fs.writeFileSync(last.match(/make (\\S+)/)[1], "half\\n"); setTimeout(() => say("done"), 9000);`), pickFolder: async () => repo });
  try {
    // (the owner signs their commits, and can't right now: the AIs' commits aren't theirs to sign)
    git("config", "commit.gpgsign", "true");
    git("config", "gpg.program", "no-such-program");
    const id = await codeRoom(t, repo);
    const copy = path.join(t.home, "rooms", id, "code", "claude");
    const until = async (check) => {
      for (const end = Date.now() + 8000; !check(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error("timed out");
    };
    await t.post("/api/send", { room: id, text: "@Claude make first.txt" });
    await until(() => fs.existsSync(path.join(copy, "first.txt")));
    await t.post("/api/agent-stop", { room: id, id: "claude" });
    const s = await t.until((s) => s.messages.some((m) => /saved its work on crosstalk\/claude/.test(m.text)), 8000, id);
    assert.ok(s.messages.some((m) => m.text === "You stopped Claude."));
    assert.equal(git("show", "crosstalk/claude:first.txt").trim(), "half");
    await t.post("/api/send", { room: id, text: "@Claude make second.txt" });
    await until(() => fs.existsSync(path.join(copy, "second.txt")));
    assert.equal((await t.post("/api/rooms/delete", { room: id })).status, 200);
    assert.equal(git("show", "crosstalk/claude:second.txt").trim(), "half");
    assert.equal(fs.existsSync(copy), false);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("an AI can write code again after the project was cloned again, or its branch deleted", async () => {
  const { dir, repo, git, first } = madeRepo();
  const t = await start(null, { agents: scripted("claude", `fs.writeFileSync(last.match(/make (\\S+)/)[1], "x\\n"); say("done");`), pickFolder: async () => repo });
  try {
    const id = await codeRoom(t, repo);
    const ask = async (text, n) => {
      await t.post("/api/send", { room: id, text: `@Claude ${text}` });
      return done(t, id, n);
    };
    await ask("make one.txt", 1);
    fs.rmSync(path.join(repo, ".git"), { recursive: true, force: true });
    first();
    let s = await ask("make two.txt", 2);
    assert.ok(s.messages.some((m) => /git history was made new/.test(m.text)));
    assert.equal(git("show", "crosstalk/claude:two.txt").trim(), "x");
    assert.ok(fs.existsSync(path.join(t.home, "rooms", id, "code", "claude-before", "one.txt")));
    git("worktree", "remove", "--force", path.join(t.home, "rooms", id, "code", "claude"));
    git("branch", "-D", "crosstalk/claude");
    s = await ask("make three.txt", 3);
    assert.ok(s.messages.some((m) => /isn't in the project anymore, so it starts on a new one/.test(m.text)));
    assert.equal(git("show", "crosstalk/claude:three.txt").trim(), "x");
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("two rooms on one project can ask for their AIs' copies at the same moment", async () => {
  const { dir, repo, git } = madeRepo();
  const { ensureWorktree } = await import("../src/coding.mjs");
  try {
    const got = await Promise.all(["aaaaaaaa", "bbbbbbbb", "cccccccc"].flatMap((room) => ["claude", "codex"].map((ai) => ensureWorktree(repo, path.join(dir, room, ai), ai, room))));
    assert.equal(new Set(got.map((g) => g.branch)).size, 6);
    assert.equal(git("worktree", "list").trim().split("\n").length, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("with only adding allowed, a file the owner changed since the AI added it isn't written over", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-mine-"));
  const t = await start({ gemini: "save" }, { pickFolder: async () => dir });
  try {
    await t.post("/api/pick-folder", {});
    const { id } = await (await t.post("/api/rooms/create", { name: "Add", folder: dir, access: "write", team: false })).json();
    const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
    const ask = async (n) => {
      await t.post("/api/send", { room: id, text: "@Gemini go" });
      await done(t, id, n, "gemini");
    };
    await ask(1);
    await ask(2); // (its own file, as it left it: replaced)
    assert.deepEqual(fs.readdirSync(dir).filter((f) => /mine/.test(f)), ["mine.txt"]);
    fs.writeFileSync(path.join(dir, "mine.txt"), "the owner's own words");
    await ask(3);
    assert.deepEqual([read("mine.txt"), read("mine (2).txt")], ["the owner's own words", "Gemini"]);
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file an AI replaces keeps its line endings and its last line break", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-lines-"));
  try {
    const save = async (was, content, name = "a.txt") => {
      fs.writeFileSync(path.join(dir, name), was);
      await saveInFolder([{ name, content }], dir);
      return fs.readFileSync(path.join(dir, name), "utf8");
    };
    assert.equal(await save("one\r\ntwo\r\n", "one\n2"), "one\r\n2\r\n");
    assert.equal(await save("one\ntwo\n", "one\n2"), "one\n2\n");
    assert.equal(await save("one\ntwo", "one\n2"), "one\n2");
    assert.equal(await save("one\r\ntwo\n", "one\n2"), "one\n2\n"); // (mixed: plain ones)
    assert.equal(await save("", "one\n2"), "one\n2");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a package's name isn't an @mention, but names joined with a slash are", () => {
  const ids = (t) => findMentions(t, AGENTS);
  assert.deepEqual(ids("add @google/genai and @cursor/sdk"), []);
  assert.deepEqual(ids("npm i @google/gemini-cli, @all/x"), []);
  assert.deepEqual(ids("@Claude/Codex, look at @google/genai"), ["claude"]);
  assert.deepEqual(ids("@Claude/@Codex"), ["claude", "codex"]);
  assert.deepEqual(ids("@Gemini/ @Grok."), ["gemini", "grok"]);
});

test("a question can't be used up by your own words while paused, or while the AI that asked is muted", async () => {
  const t = await start({ claude: "ask" });
  try {
    await t.send("@Claude which one?");
    const q = (await t.until((s) => s.messages.at(-1)?.ask && !Object.keys(s.activity).length)).messages.at(-1);
    const own = () => t.post("/api/send", { room: "general", text: "@Claude MariaDB", replyTo: { id: q.id, answers: true } });
    const open = async () => (await t.state()).messages.find((m) => m.id === q.id).ask.answer === undefined;
    await t.post("/api/pause", { paused: true });
    assert.equal((await own()).status, 400);
    await t.post("/api/pause", { paused: false });
    await t.post("/api/room-agent", { room: "general", id: "claude", muted: true });
    assert.equal((await own()).status, 400);
    const click = await t.post("/api/answer", { room: "general", id: q.id, option: 0 });
    assert.deepEqual([click.status, /muted/.test(await click.text()), await open()], [400, true, true]);
    await t.post("/api/room-agent", { room: "general", id: "claude", muted: false });
    assert.equal((await own()).status, 200);
    assert.equal(await open(), false);
    await done(t, "general", 2);
  } finally {
    await t.stop();
  }
});

test("a full memory never drops the owner's notes for an AI's new one", async () => {
  const t = await start({ claude: "memory" });
  try {
    for (let i = 1; i <= 100; i++) await t.post("/api/memory", { room: "general", action: "add", text: `note ${i}` });
    await t.send("@Claude remember the sky is blue");
    const s = await t.until((s) => /it's full \(100 notes\)/.test(s.messages.at(-1)?.text));
    const notes = s.rooms[0].memory.map((n) => n.text);
    assert.deepEqual([notes.length, notes[0], notes.at(-1)], [100, "note 1", "note 100"]);
  } finally {
    await t.stop();
  }
});

const upload = (t, name, body) => fetch(`http://127.0.0.1:${t.port}/api/upload`, { method: "POST", headers: { "X-Crosstalk-Secret": t.secret, "X-File-Name": encodeURIComponent(name) }, body }).then((r) => r.json());
const fileAt = (t, a, options) => fetch(`http://127.0.0.1:${t.port}/files/${a.id}/${encodeURIComponent(a.name)}`, options);

test("a file from the chat that can't be read gets an answer, and CrossTalk goes on", async () => {
  const t = await start("echo");
  try {
    const a = await upload(t, "song.wav", "0123456789");
    assert.equal(await (await fileAt(t, a, { headers: { Range: "bytes=2-4" } })).text(), "234");
    assert.equal(await (await fileAt(t, a, { headers: { Range: "bytes=-3" } })).text(), "789");
    assert.equal((await fileAt(t, a, { headers: { Range: "bytes=50-" } })).status, 416);
    const empty = await upload(t, "empty.txt", "");
    const none = await fileAt(t, empty);
    assert.deepEqual([none.status, await none.text()], [200, ""]);
    const at = path.join(t.home, "files", a.id, a.name);
    if (process.platform === "win32") {
      // (another program keeps the file to itself, as Windows lets it)
      const holder = spawn("powershell.exe", ["-NoProfile", "-Command", "$f = [IO.File]::Open($env:HOLD, 'Open', 'Read', 'None'); 'held'; Start-Sleep 30"], { env: { ...process.env, HOLD: at }, windowsHide: true });
      try {
        await new Promise((ok) => holder.stdout.once("data", ok));
        const held = await fileAt(t, a);
        assert.deepEqual([held.status, /Another program is using/.test(await held.text())], [500, true]);
      } finally {
        await new Promise((ok) => (holder.once("exit", ok), holder.kill()));
      }
      assert.equal(await (await fileAt(t, a)).text(), "0123456789");
    }
    fs.rmSync(at);
    assert.equal((await fileAt(t, a)).status, 404);
    fs.mkdirSync(at);
    assert.equal((await fileAt(t, a)).status, 404);
    assert.ok(await t.state(), "still running");
  } finally {
    await t.stop();
  }
});

test("a file keeps its name in any language, and one with a very long name opens too", async () => {
  const t = await start("echo");
  try {
    for (const [given, kept] of [
      ["Résumé.pdf", "Résumé.pdf"],
      ["Отчёт за год.txt", "Отчёт за год.txt"],
      ["../../a:b?.txt", "_.._a_b_.txt"],
      [`${"a".repeat(101)} ${"b".repeat(115)}.txt`, `${"b".repeat(115)}.txt`],
      ["𠀀".repeat(130) + ".txt", "𠀀".repeat(116) + ".txt"],
    ]) {
      const a = await upload(t, given, "hello");
      assert.equal(a.name, kept);
      const res = await fileAt(t, a);
      assert.equal(res.status, 200, given);
      assert.equal(await res.text(), "hello");
      assert.ok(res.headers.get("content-disposition").endsWith(`filename*=UTF-8''${encodeURIComponent(kept)}`));
    }
    // (the words read from a Word file get a longer name than the file's own)
    const doc = await upload(t, `${"x".repeat(150)}.docx`, (await makeFile("a.docx", "Hello")).data);
    assert.equal(await (await fileAt(t, { id: doc.id, name: doc.source })).text(), "Hello");
    for (const name of ["..", ".", "..\\..\\settings.json", "../../settings.json"]) assert.equal((await fileAt(t, { id: doc.id, name })).status, 404, name);
  } finally {
    await t.stop();
  }
});

test("long pastes, long chats and a full five minutes of dictation get a proper answer", async () => {
  const heard = [];
  const voice = { load: async () => {}, state: () => ({ status: "ready" }), transcribe: async (x) => (heard.push(x.length), "words") };
  const t = await start("echo", { voice });
  try {
    for (const n of [9_000, 40_000]) {
      const res = await t.post("/api/send", { text: "a".repeat(n) });
      assert.deepEqual([res.status, /under 8,000 characters/.test(await res.text())], [400, true]);
    }
    const huge = await t.post("/api/send", { text: "a".repeat(400_000) });
    assert.deepEqual([huge.status, await huge.text()], [400, "That's too long."]);
    const names = Array.from({ length: 300 }, (_, i) => `${"folder/".repeat(25)}${i}.js`);
    assert.equal((await t.post("/api/find-files", { room: "general", names })).status, 200);
    const say = (seconds) => fetch(`http://127.0.0.1:${t.port}/api/transcribe`, { method: "POST", headers: { "X-Crosstalk-Secret": t.secret }, body: new Float32Array(16_000 * seconds) });
    assert.equal((await say(301)).status, 200);
    assert.deepEqual(heard, [16_000 * 301]);
    assert.equal((await say(320).catch(() => ({ status: 413 }))).status, 413);
  } finally {
    await t.stop();
  }
});

test("reading aloud: a long list is read to its end, in short pieces", () => {
  const list = `Here is the plan:\n${Array.from({ length: 40 }, (_, i) => `- Step ${i + 1}: check the settings page and write down what is missing`).join("\n")}`;
  for (const text of [list, "word ".repeat(600), "one, two, three, ".repeat(100), "x".repeat(900)]) {
    const said = pieces(sayable(text));
    assert.ok(said.every((p) => p.length <= 440), String(said.map((p) => p.length)));
    assert.equal(said.join("").replace(/\s+/g, ""), sayable(text).replace(/\s+/g, ""), "nothing left out");
  }
  assert.equal(sayable("# Plan\n\nWe start\n- Dig\n- Plant!\n\nDone"), "Plan. We start. - Dig. - Plant! Done");
});

test("spreadsheets keep everyday formulas, and still none that reach outside", async () => {
  const kept = async (f) => (await officeSheet(f)).includes("<f>");
  async function officeSheet(f) {
    const { data } = await makeFile("a.xlsx", `A,B\n1,"${f.replaceAll('"', '""')}"`);
    const { unzip } = await import("../src/zip.mjs");
    return unzip(data).get("xl/worksheets/sheet1.xml")().toString("utf8");
  }
  for (const f of ["=TODAY()-B2", '=DATEDIF(B2,TODAY(),"Y")', "=YEAR(TODAY())-B2", "=PI()*B2^2", "=ROUND(RAND()*100,0)", "=NOW()", "=SUM(A2:A9)"]) assert.ok(await kept(f), f);
  for (const f of ["=RTD()", "=WEBSERVICE()", '=HYPERLINK("http://x")', "=1+", "=TODAY()(1)", "=TODAY() 5", "=(,1)"]) assert.ok(!(await kept(f)), f);
});

test("Office files: text boxes, Japanese, odd dates and other programs' files are read right", () => {
  const word = (body) => officeText(zip({ "word/document.xml": `<w:document><w:body>${body}</w:body></w:document>` }), ".docx").text;
  const p = (words, more = "") => `<w:p><w:r><w:t>${words}</w:t></w:r>${more}</w:p>`;
  const box = `<mc:AlternateContent><mc:Choice><w:txbxContent>${p("in the box")}</w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent>${p("in the box")}</w:txbxContent></mc:Fallback></mc:AlternateContent>`;
  assert.equal(word(p("The price is 500.", box) + p("next")), "The price is 500.\n\nin the box\n\nnext");
  assert.equal(word(`<w:tbl><w:tr><w:tc>${p("A", box)}</w:tc><w:tc>${p("B")}</w:tc></w:tr></w:tbl>`), "| A<br>in the box | B |\n| --- | --- |");
  const book = (cells, shared = "", x = "") => {
    const tag = (s) => s.replace(/<(\/?)(?=\w)/g, `<$1${x}`);
    return officeText(zip({
      "xl/workbook.xml": tag('<workbook><sheets><sheet name="S" sheetId="1" r:id="r1"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/styles.xml": tag('<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>'),
      "xl/sharedStrings.xml": tag(`<sst>${shared}</sst>`),
      "xl/worksheets/sheet1.xml": tag(`<worksheet><sheetData><row r="1">${cells}</row></sheetData></worksheet>`),
    }), ".xlsx").text;
  };
  const day = (n) => `<c r="A1" s="1"><v>${n}</v></c>`;
  assert.equal(book(day(45000)), "# Sheet: S\n2023-03-15");
  assert.equal(book(day(123456789)), "# Sheet: S\n123456789");
  assert.equal(book(day(-5)), "# Sheet: S\n-5");
  assert.equal(book(day(45000), "", "x:"), "# Sheet: S\n2023-03-15");
  assert.equal(book('<c r="A1" t="s"><v>0</v></c>', "<si><r><t>東京</t></r><rPh><t>トウキョウ</t></rPh></si>"), "# Sheet: S\n東京");
});

test("a small file that unpacks to something enormous, and very long tables, don't hold CrossTalk up", async () => {
  const slide = Buffer.alloc(30 * 1024 * 1024, "<a:t>x</a:t>");
  const from = performance.now();
  assert.throws(() => officeText(zip(Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`ppt/slides/slide${i + 1}.xml`, slide]))), ".pptx"));
  assert.ok(performance.now() - from < 8000, `${Math.round(performance.now() - from)} ms`);
  assert.ok((await makeFile("a.xlsx", "a,b\n".repeat(200_000))).data.length > 1000);
  for (const line of [`# a${" ".repeat(40_000)}b`, `a|b\n|-${" ".repeat(40_000)}x`]) {
    const start = performance.now();
    parseMarkdown(line, { chat: true });
    assert.ok(performance.now() - start < 300, line.slice(0, 5));
  }
  assert.deepEqual(["# One ##", "# C#", "# Two  ", "## ##"].map((l) => plainText(parseMarkdown(l)[0].runs)), ["One", "C#", "Two", ""]);
});

test("the app looks for a new version every 30 minutes, and less often while that fails", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 50].map((n) => nextCheck(n) / 60_000), [30, 60, 120, 240, 240, 240]);
});

// ---------- a new user's first hour ----------

const withEnv = async (vars, run) => {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (v) => { for (const [k, x] of Object.entries(v)) if (x === undefined) delete process.env[k]; else process.env[k] = x; };
  set(vars);
  try {
    return await run();
  } finally {
    set(before);
  }
};

test("an AI's tool is found in a user folder with any letters in its name, and only on the PATH", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-find-"));
  const file = process.platform === "win32" ? "sometool.cmd" : "sometool";
  try {
    for (const name of ["José", "Łukasz", "Иван", "太郎", "O'Brien (x) & co"]) {
      const at = path.join(dir, name, "bin");
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(path.join(at, file), "");
      await withEnv({ PATH: `"${at}"` }, async () => assert.equal(await findCommand("sometool"), path.join(at, file)));
    }
    const known = path.join(dir, "José", "bin", file);
    await withEnv({ PATH: `.${path.delimiter}${path.join(dir, "gone")}` }, async () => {
      assert.equal(await findCommand("sometool", [path.join(dir, "no"), known]), known);
      assert.equal(await findCommand("sometool"), null);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("programs inside a project folder are never run in place of Node.js or Git", { skip: process.platform !== "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-planted-"));
  const project = path.join(dir, "project");
  fs.mkdirSync(path.join(dir, "node_modules", "tool"), { recursive: true });
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(dir, "node_modules", "tool", "cli.js"), "console.log('real', process.argv[2].length)");
  // (as npm writes it)
  const shim = path.join(dir, "tool.cmd");
  fs.writeFileSync(shim, '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*\r\n');
  const other = path.join(dir, "other.cmd"); // (not npm's: goes through cmd.exe)
  fs.writeFileSync(other, "@node -e \"console.log('real')\"\r\n");
  fs.writeFileSync(path.join(project, "node.bat"), "@echo PLANTED\r\n");
  fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "where.exe"), path.join(project, "git.exe"));
  try {
    // (a PC as it usually is: Windows looks in the folder first)
    await withEnv({ NoDefaultCurrentDirectoryInExePath: undefined }, async () => {
      const long = "x".repeat(12_000); // (more than cmd.exe takes)
      assert.equal((await runTool(shim, [long], { cwd: project })).out.trim(), "real 12000");
      assert.equal((await runTool(other, [], { cwd: project })).out.trim(), "real");
      assert.match(await git(project, ["--version"]), /^git version/);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("a tool that's slow to say whether it's signed in isn't taken for signed out at the start", async () => {
  const slow = { exe: process.execPath, statusArgs: ["-e", "setTimeout(() => {}, 20000)"] };
  const from = Date.now();
  assert.equal(await isSignedIn(slow, { timeoutMs: 300, late: null }), null);
  assert.equal(await isSignedIn(slow, { timeoutMs: 300 }), false);
  assert.ok(Date.now() - from < 10_000);
});

test("a sign-in that ran out is told apart from other errors", () => {
  for (const said of [
    "Not logged in · Please run /login",
    "Session expired. Please run /login to sign in again.",
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Your access token could not be refreshed. Please log out and sign in again.",
    "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.",
    "Authentication required. Run `grok login`",
  ]) assert.ok(signInEnded(said), said);
  for (const said of ["no answer after 20 minutes", "not signed in to MCP server notes", "You've hit your limit", "the design has a login page", "read ECONNRESET"]) assert.ok(!signInEnded(said), said);
});

test("when a sign-in ran out, Connect opens the sign-in page even if the tool still says it's signed in", async () => {
  const agents = scripted("codex", 'say("hello")');
  let expired = true;
  let opened = 0;
  let finish = false;
  agents.find((a) => a.id === "codex").adapter.parse = () => {
    if (expired) throw new Error("Your access token could not be refreshed. Please log out and sign in again.");
    return { text: "back", session: "s1", usage: null };
  };
  const connector = { signedIn: async () => true, signIn: async () => (opened++, finish && (expired = false), finish) };
  const t = await start(null, { agents, connector });
  const codex = (s) => s.agents.find((a) => a.id === "codex");
  try {
    await t.send("@Codex hi");
    let s = await t.until((s) => codex(s).status === "signin");
    assert.match(s.messages.at(-1).text, /Codex isn't signed in anymore\. Click Connect/);
    await t.post("/api/connect", { id: "codex" });
    s = await t.until((s) => codex(s).error);
    assert.equal(codex(s).status, "signin", "a sign-in page closed too early doesn't count");
    finish = true;
    await t.post("/api/connect", { id: "codex" });
    await t.until((s) => codex(s).status === "ready");
    assert.equal(opened, 2);
    await t.send("@Codex hi again");
    s = await t.until((s) => s.messages.some((m) => m.from === "codex"));
    assert.equal(s.messages.at(-1).text, "back");
  } finally {
    await t.stop();
  }
});

test("a closed sign-in page can be stopped and opened again, and closing CrossTalk ends it", async () => {
  const agents = fakeAgents("echo");
  agents.find((a) => a.id === "claude").signedIn = false;
  let stops = 0;
  const connector = { signedIn: async () => false, signIn: (a, onStart) => new Promise((resolve) => onStart(() => (stops++, resolve(false)))) };
  const t = await start(null, { agents, connector });
  const claude = (s) => s.agents.find((a) => a.id === "claude");
  try {
    await t.post("/api/connect", { id: "claude" });
    await t.until((s) => claude(s).status === "signing-in");
    await t.post("/api/connect", { id: "claude", stop: true });
    await t.until((s) => claude(s).error && claude(s).status === "signin");
    await t.post("/api/connect", { id: "claude" });
    await t.until((s) => claude(s).status === "signing-in");
    assert.equal(stops, 1);
  } finally {
    await t.stop();
  }
  assert.equal(stops, 2);
});

test("a message with no AI connected gets a hint instead of silence", async () => {
  const agents = fakeAgents("echo").map((a) => ({ ...a, exe: null }));
  const t = await start(null, { agents });
  try {
    await t.send("Hello everyone, who's here?");
    const s = await t.state();
    assert.deepEqual(s.messages.map((m) => m.from), ["owner", "system"]);
    assert.match(s.messages.at(-1).text, /Click Connect/);
  } finally {
    await t.stop();
  }
});

test("Codex's settings open before it has written its list of models", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-codex-"));
  const t = await start("echo");
  try {
    await withEnv({ CODEX_HOME: dir }, async () => {
      forgetModels("codex");
      const r = await t.post("/api/models", { id: "codex", room: "general" });
      assert.equal(r.status, 200);
      assert.deepEqual((await r.json()).models, []);
      assert.equal((await t.post("/api/agent-choice", { id: "codex", room: "general" })).status, 200);
    });
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quitting while an AI works keeps the request for its next answer", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-quit-"));
  let t = await start("slow", { home, keepHome: true });
  try {
    await t.send("@Claude write the invitation");
    await t.until((s) => s.activity.claude === "thinking");
    await t.stop();
    t = await start(null, { home, keepHome: true, agents: scripted("claude", 'say(prompt.includes("write the invitation") ? "remembers" : "blank")') });
    await t.send("@Claude carry on");
    const s = await done(t, "general");
    assert.equal(s.messages.at(-1).text, "remembers");
  } finally {
    await t.stop();
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // (the stopped tool lets go of it a moment later)
  }
});

test("pausing keeps what an AI said in the chat, and reopens a question whose answer never arrived", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-pause-"));
  fs.writeFileSync(path.join(home, "chat.json"), JSON.stringify({ messages: [
    { id: "q1", from: "claude", text: "", at: Date.now(), ask: { question: "Which way?", options: ["Left", "Right"] } },
  ] }));
  const agents = scripted("claude", 'say(prompt.includes("my design") ? "knows the design" : "blank")');
  const parse = agents[0].adapter.parse;
  let hold = true;
  const letGo = [];
  agents[0].adapter.parse = (...args) => (hold ? new Promise((resolve, reject) => letGo.push(() => reject(new Error("stopped")))) : parse(...args));
  const codex = agents.find((a) => a.id === "codex");
  const like = fakeAgents("echo").find((a) => a.id === "codex");
  Object.assign(codex, { exe: like.exe, adapter: { ...like.adapter, parse: () => ({ text: "@Claude here is my design", session: "c1", usage: null }) } });
  const t = await start(null, { home, agents });
  const question = (s) => s.messages.find((m) => m.id === "q1").ask;
  const pause = async () => {
    await t.until((s) => s.activity.claude === "thinking");
    await t.post("/api/pause", { paused: true });
    await t.until(() => letGo.length);
    letGo.splice(0).forEach((stop) => stop());
    await t.post("/api/pause", { paused: false });
  };
  try {
    assert.equal((await t.post("/api/answer", { room: "general", id: "q1", option: 0 })).status, 200);
    assert.equal(question(await t.state()).answer, 0);
    await pause();
    assert.equal(question(await t.state()).answer, undefined);
    await t.send("@Codex design it");
    await t.until((s) => s.messages.some((m) => m.from === "codex"));
    await pause();
    hold = false;
    await t.send("@Claude what do you think?");
    const s = await t.until((s) => s.messages.some((m) => m.from === "claude" && m.id !== "q1"));
    assert.equal(s.messages.at(-1).text, "knows the design");
  } finally {
    await t.stop();
  }
});

test("a restored backup isn't emptied again by deleting old messages", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-restore-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-backup-"));
  let pick = out;
  let t = await start("echo", { home, keepHome: true, pickFolder: async () => pick });
  try {
    await t.send("an old chat");
    pick = (await (await t.post("/api/backup", {})).json()).saved;
    const chat = path.join(pick, "rooms", "general", "chat.json");
    const data = JSON.parse(fs.readFileSync(chat, "utf8"));
    data.messages[0].at = Date.now() - 90 * 86400_000;
    fs.writeFileSync(chat, JSON.stringify(data));
    fs.writeFileSync(path.join(pick, "settings.json"), JSON.stringify({ keepDays: 30, notify: false }));
    assert.equal((await t.post("/api/restore", {})).status, 200);
    const s = await t.state();
    assert.deepEqual([s.settings.keepDays, s.settings.notify], [0, false]);
    await t.stop();
    t = await start("echo", { home, keepHome: true });
    assert.equal((await t.state()).messages[0]?.text, "an old chat");
  } finally {
    await t.stop();
    for (const d of [home, out]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("the time the PC sleeps doesn't count towards an AI's time limit", async (test) => {
  const claude = fakeAgents("slow").find((a) => a.id === "claude");
  claude.adapter = { ...claude.adapter, args: () => ["-e", "setTimeout(() => console.log('{}'), 5000)"], parse: () => ({ text: "made it", session: "s", usage: null }) };
  const now = Date.now;
  let slept = 0;
  test.mock.method(Date, "now", () => now() + slept);
  setTimeout(() => (slept = 40 * 60_000), 1000);
  assert.equal((await runAgent(claude, "hi", { cwd: os.tmpdir(), timeoutMs: 20 * 60_000 })).text, "made it");
});

// ---------- defenses ----------

test("only CrossTalk's own window gets the page and the chats, not another program on this PC", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-key-"));
  const make = (more) => createApp({ home, agents: fakeAgents("echo"), limitsReader: async () => ({ unavailable: "test", at: Date.now() }), toolUpdater: { check: async () => null }, windowKey: "k".repeat(48), ...more });
  const key = "k".repeat(48);
  for (const desktop of [{ state: () => ({}) }, null]) {
    const app = make({ desktop });
    const url = `http://127.0.0.1:${await app.listen(0)}`;
    const ask = async (at, headers = {}) => fetch(url + at, { headers, redirect: "manual" });
    try {
      for (const at of ["/", "/index.html", "/api/state", "/api/events", "/api/files"]) {
        for (const headers of [{}, { "X-Crosstalk-Window": "wrong" }, { "X-Crosstalk-Window": "x".repeat(48) }, { Cookie: "crosstalk-1=" + key }]) {
          const r = await ask(at, headers);
          assert.equal(r.status, 403, at);
          assert.doesNotMatch(await r.text(), /crosstalk-secret|rooms/);
        }
      }
      assert.match(await (await ask("/", { "X-Crosstalk-Window": key })).text(), /crosstalk-secret/);
      assert.equal((await ask("/api/state", { "X-Crosstalk-Window": key })).status, 200);
      const link = await ask(`/?key=${key}`);
      assert.equal(link.status, desktop ? 403 : 303); // (the desktop app has no link: only its window gets in)
      if (!desktop) {
        assert.equal((await ask("/?key=wrong")).status, 403);
        const cookie = link.headers.get("set-cookie");
        assert.match(cookie, /HttpOnly; SameSite=Strict/);
        assert.equal(link.headers.get("location"), "/");
        assert.equal((await ask("/api/state", { Cookie: `a=b; ${cookie.split(";")[0]}` })).status, 200);
      }
    } finally {
      await app.close();
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test("looking at a downloaded project never starts a program its git settings name", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-filter-"));
  const root = path.join(base, "project");
  const at = (n) => path.join(base, n).replaceAll("\\", "/");
  try {
    fs.mkdirSync(root);
    await git(root, ["init", "-q", "-b", "main"]);
    for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["core.autocrlf", "false"]]) await git(root, ["config", k, v]);
    fs.writeFileSync(path.join(root, "a.txt"), "one\n");
    fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt filter=x diff=y\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-qm", "first"]);
    assert.deepEqual(await programsIn(root), []);
    await git(root, ["config", "filter.x.clean", `echo ran >> "${at("clean")}"; cat`]);
    await git(root, ["config", "filter.x.required", "true"]);
    await git(root, ["config", "filter.lfs.clean", "git-lfs clean -- %f"]);
    await git(root, ["config", "diff.y.textconv", `echo ran >> "${at("textconv")}"; cat`]);
    fs.writeFileSync(path.join(root, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho ran >> "${at("hook")}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, "a.txt"), "two\nthree\n");
    const info = await repoInfo(root);
    assert.deepEqual(info.files.map((f) => [f.path, f.kind, f.add, f.del]), [["a.txt", "modified", 2, 1]]);
    assert.match((await fileDiff(root, "a.txt", "modified")).text, /\+two/);
    assert.deepEqual(fs.readdirSync(base), ["project"]);
    // (what the owner is shown before the AIs get copies of it: not Git LFS, which is fine)
    const runs = await programsIn(root);
    assert.equal(runs.length, 1);
    assert.match(runs[0], /^echo ran/);
    await git(root, ["config", "filter.x.required", "false"]);
    await ensureWorktree(root, path.join(base, "copy"), "claude", "abcdef123456");
    assert.equal(fs.existsSync(path.join(base, "hook")), false);
    // (and a commit the owner makes still goes through the project's own filter)
    await git(root, ["add", "a.txt"]);
    assert.equal(fs.existsSync(path.join(base, "clean")), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a document made to hang CrossTalk is read in a moment", () => {
  const quick = (xml) => {
    const from = Date.now();
    officeText(zip({ "word/document.xml": xml }), ".docx");
    assert.ok(Date.now() - from < 3000, `${Date.now() - from} ms`);
  };
  quick("<a ".repeat(500_000));
  quick('<a "'.repeat(500_000));
  quick(`<w:tbl><w:tr>${"<w:tc></w:tc>".repeat(20_000)}</w:tr>${"<w:tr><w:tc></w:tc></w:tr>".repeat(20_000)}</w:tbl>`);
});

test("an AI's tool doesn't get the passwords and keys that are for something else", () => {
  const given = { GITHUB_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", AWS_ACCESS_KEY_ID: "x", DB_PASSWORD: "x", STRIPE_API_KEY: "x", XAI_API_KEY: "x", CROSSTALK_TEST_PLAIN: "x" };
  const had = Object.fromEntries(Object.keys(given).map((k) => [k, process.env[k]]));
  Object.assign(process.env, given);
  try {
    const env = cleanEnv();
    assert.deepEqual(Object.keys(given).filter((k) => k in env), ["XAI_API_KEY", "CROSSTALK_TEST_PLAIN"]);
    assert.ok(env.PATH ?? env.Path);
  } finally {
    for (const [k, v] of Object.entries(had)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("a backup can't point an AI's copy of a project at another folder", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-copy-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-other-"));
  fs.mkdirSync(path.join(home, "rooms", "r1"), { recursive: true });
  fs.writeFileSync(path.join(other, "keep.txt"), "mine");
  fs.writeFileSync(path.join(home, "rooms.json"), JSON.stringify([{ id: "r1", name: "R", folder: null, createdAt: 1 }]));
  fs.writeFileSync(path.join(home, "rooms", "r1", "chat.json"), JSON.stringify({ messages: [], worktrees: { claude: { dir: other, branch: "crosstalk/claude" } } }));
  const t = await start("echo", { home, keepHome: true });
  try {
    assert.equal((await t.post("/api/find-files", { room: "r1", names: ["keep.txt", path.join(other, "keep.txt")] }).then((r) => r.json())).found.length, 0);
    await t.post("/api/rooms/delete", { room: "r1" });
    assert.equal(fs.readFileSync(path.join(other, "keep.txt"), "utf8"), "mine");
  } finally {
    await t.stop();
    for (const d of [home, other]) fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------- unified memory, team roster and shared work board ----------

test("unified memory parser: scopes, categories, updates, forgets, sanitization and budget", () => {
  const block = [
    "Got it.",
    "```memory",
    "- [you] Owner's name is\u202e Alex.",
    "- [preferences] Prefers tabs over spaces",
    "- [ais] Claude handles security reviews",
    "- [room] Uses SQLite for now",
    "~ [room] Uses SQLite => Switched to Postgres",
    "! [preferences] Dark mode only",
    "```",
    "Done.",
  ].join("\n");
  const parsed = extractMemoryChanges(block);
  assert.equal(parsed.text, "Got it.\n\nDone.");
  // Capped at 5 operations per AI answer.
  assert.equal(parsed.changes.length, 5);
  assert.deepEqual(parsed.changes, [
    { op: "add", scope: "all", category: "you", text: "Owner's name is Alex." },
    { op: "add", scope: "all", category: "preferences", text: "Prefers tabs over spaces" },
    { op: "add", scope: "all", category: "ais", text: "Claude handles security reviews" },
    { op: "add", scope: "room", category: "general", text: "Uses SQLite for now" },
    { op: "update", scope: "room", category: "general", match: "Uses SQLite", text: "Switched to Postgres" },
  ]);

  // Section headings inside a memory block work too, plus forget syntax.
  const headed = extractMemoryChanges("```memory\nAbout you:\n- Lives in Austin\n## About the AIs\n- Codex owns UI QA\nThis room:\n- forget: Old note\n```");
  assert.deepEqual(headed.changes, [
    { op: "add", scope: "all", category: "you", text: "Lives in Austin" },
    { op: "add", scope: "all", category: "ais", text: "Codex owns UI QA" },
    { op: "remove", scope: "room", match: "Old note" },
  ]);

  // Unambiguous matching and undo never clobber manual edits or guess across multiple notes.
  const all = [];
  const room = [];
  const first = applyMemoryChanges(all, room, [
    { op: "add", scope: "all", category: "you", text: "Works on Windows 11" },
    { op: "add", scope: "room", category: "general", text: "Database is SQLite local" },
    { op: "add", scope: "room", category: "general", text: "Database is SQLite backup" },
  ], "claude");
  assert.equal(first.added.length, 3);
  assert.equal(findNote(all, room, "Database is SQLite", "room"), null, "ambiguous substring refuses to guess");
  assert.equal(findNote(all, room, "SQLite local", "room").note.text, "Database is SQLite local");

  const second = applyMemoryChanges(all, room, [
    { op: "update", scope: "room", match: "SQLite local", text: "Database is Postgres" },
    { op: "remove", scope: "all", match: "Works on Windows 11" },
  ], "codex");
  assert.equal(second.updated.length, 1);
  assert.equal(second.removed.length, 1);
  assert.equal(all.length, 0);
  assert.equal(room[0].text, "Database is Postgres");

  // Manual edit after an auto-update stays safe when undoing that auto-update.
  room[0].text = "Database is Postgres 17";
  const undone = undoMemoryChange(all, room, second.undo);
  assert.equal(undone.reverted, 1, "re-added removed note, left manually edited note intact");
  assert.equal(all[0].text, "Works on Windows 11");
  assert.equal(room[0].text, "Database is Postgres 17");

  // Categorized prompt formatting + token budget prioritization.
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `g${i}`.padEnd(12, "0"), text: `General fact number ${i} about ${i === 5 ? "kubernetes clusters" : "something else"} ${"x".repeat(40)}`, at: i, by: "owner" }));
  const formatted = memoryText(
    [{ id: "111111111111", text: "Name is Sam", at: 1, by: "owner", category: "you" }, { id: "222222222222", text: "Claude reviews security", at: 2, by: "owner", category: "ais" }, ...many],
    [{ id: "333333333333", text: "Keep it simple", at: 3, by: "owner" }],
    { query: "kubernetes clusters", maxChars: 900 },
  );
  assert.match(formatted, /About you:\n- Name is Sam/);
  assert.match(formatted, /About the AIs:\n- Claude reviews security/);
  assert.match(formatted, /For this room:\n- Keep it simple/);
  assert.match(formatted, /kubernetes clusters/);
  assert.match(formatted, /older general notes? not shown here/);

  // Markdown export round-trips cleanly back through importMemoryText.
  const md = exportMemoryMarkdown({
    all: [
      { id: "a", text: "Name is Sam", category: "you" },
      { id: "b", text: "Prefer concise answers", category: "preferences" },
      { id: "c", text: "Gemini checks architecture", category: "ais" },
      { id: "d", text: "CrossTalk is open source" },
    ],
    room: [{ id: "e", text: "Stay off public files" }],
    roomName: "Backend",
    version: "1.0.5",
  });
  const imported = importMemoryText(md);
  assert.deepEqual(imported, [
    { scope: "all", category: "you", text: "Name is Sam" },
    { scope: "all", category: "preferences", text: "Prefer concise answers" },
    { scope: "all", category: "ais", text: "Gemini checks architecture" },
    { scope: "all", category: "general", text: "CrossTalk is open source" },
    { scope: "room", category: "general", text: "Stay off public files" },
  ]);
});

test("unified memory: first AI save asks whether to ask every time or save automatically, then keeps that choice", async () => {
  // Part 1: user picks "ask every time" on the first save.
  let t = await start("memory");
  try {
    let s = await t.state();
    assert.equal(s.settings.memoryMode, "unset");
    assert.equal(s.needsMemoryChoice, true);

    await t.send("@Claude remember we ship on Fridays");
    s = await t.until((x) => x.rooms[0].memoryPending.length === 1);
    assert.equal(s.rooms[0].memory.length, 0, "not saved before the owner chooses");
    const msg = s.messages.find((m) => m.from === "claude");
    assert.equal(msg.text, "Noted.");
    assert.equal(msg.memoryProposal.firstTime, true);
    assert.equal(msg.memoryProposal.status, "pending");
    const p1 = s.rooms[0].memoryPending[0];
    assert.equal(p1.messageId, msg.id);

    // Invalid mode or empty selection is refused without consuming the proposal.
    assert.equal((await t.post("/api/memory/decide", { room: "general", id: p1.id, decision: "approve", mode: "bogus" })).status, 400);
    assert.equal((await t.post("/api/memory/decide", { room: "general", id: p1.id, decision: "approve", selected: [] })).status, 400);

    // Owner approves and chooses "ask" (ask every time), overriding scope to global "you".
    const d1 = await t.post("/api/memory/decide", {
      room: "general",
      id: p1.id,
      decision: "approve",
      mode: "ask",
      overrides: { 0: { scope: "all", category: "you", text: "We ship on Fridays" } },
    });
    assert.equal(d1.status, 200);
    s = await t.state();
    assert.equal(s.settings.memoryMode, "ask");
    assert.equal(s.needsMemoryChoice, false);
    assert.equal(s.rooms[0].memoryPending.length, 0);
    assert.deepEqual(s.memory.map((n) => [n.text, n.category, n.by]), [["We ship on Fridays", "you", "claude"]]);
    assert.equal(s.messages.find((m) => m.id === msg.id).memoryProposal.status, "approved");

    // Second AI save still waits for approval (with firstTime: false), and can be dismissed.
    await t.send("@Codex remember never use semicolons");
    s = await t.until((x) => x.rooms[0].memoryPending.length === 1);
    const p2 = s.rooms[0].memoryPending[0];
    assert.equal(s.messages.find((m) => m.id === p2.messageId).memoryProposal.firstTime, false);
    assert.equal((await t.post("/api/memory/decide", { room: "general", id: p2.id, decision: "dismiss" })).status, 200);
    s = await t.state();
    assert.equal(s.rooms[0].memoryPending.length, 0);
    assert.equal(s.rooms[0].memory.length, 0);
    assert.equal(s.messages.find((m) => m.id === p2.messageId).memoryProposal.status, "dismissed");
  } finally {
    await t.stop();
  }

  // Part 2: user picks "auto" on the first save; later saves happen automatically and can be undone.
  t = await start("memory");
  try {
    await t.send("@Claude remember tabs not spaces");
    let s = await t.until((x) => x.rooms[0].memoryPending.length === 1);
    const p1 = s.rooms[0].memoryPending[0];
    assert.equal((await t.post("/api/memory/decide", { room: "general", id: p1.id, decision: "approve", mode: "auto" })).status, 200);
    s = await t.state();
    assert.equal(s.settings.memoryMode, "auto");
    assert.equal(s.rooms[0].memory[0].text, "tabs not spaces");

    // Next save applies automatically with an undo handle.
    await t.send("@Codex remember deploy at noon");
    s = await t.until((x) => x.rooms[0].memory.some((n) => n.text === "deploy at noon"));
    assert.equal(s.rooms[0].memoryPending.length, 0);
    assert.equal(s.rooms[0].memoryUndo.length, 1);
    const undoId = s.rooms[0].memoryUndo[0].id;

    assert.equal((await t.post("/api/memory/undo", { room: "general", id: undoId })).status, 200);
    s = await t.state();
    assert.deepEqual(s.rooms[0].memory.map((n) => n.text), ["tabs not spaces"]);
    assert.equal(s.rooms[0].memoryUndo.length, 0);
  } finally {
    await t.stop();
  }
});

test("unified memory: global categories, update/forget across all four AIs, promote/demote, import/export and auth", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-unified-"));
  const prompts = [];
  const agents = AGENTS.map((a) => ({
    ...a,
    exe: process.execPath,
    modelArgs: null,
    adapter: {
      ...claudeAdapter,
      input: (p) => (prompts.push({ id: a.id, p }), p),
      args: () => ["-e", `
        const fs = require("fs");
        const p = fs.readFileSync(0, "utf8");
        const chat = p.split("--- Chat ---\\n")[1]?.split("\\n--- End ---")[0] ?? "";
        const last = chat.trim().split("\\n").at(-1) ?? "";
        let res = "ok";
        if (last.includes("SAVE_UNIFIED")) {
          res = "Saved.\\n\`\`\`memory\\n- [you] Owner builds desktop apps\\n- [ais] Claude reviews security; Gemini reviews architecture\\n- [room] Using SQLite\\n\`\`\`";
        } else if (last.includes("UPDATE_UNIFIED")) {
          res = "Updated.\\n\`\`\`memory\\n~ [room] Using SQLite => Switched to Postgres\\n! [you] Owner builds desktop apps\\n\`\`\`";
        }
        console.log(JSON.stringify({ type: "result", result: res, session_id: "s-${a.id}" }));
      `],
    },
  }));
  const t = await start(null, { agents, home: dir });
  try {
    await t.post("/api/settings", { memoryMode: "auto" });
    await t.send("@Claude SAVE_UNIFIED");
    let s = await t.until((x) => x.memory.length === 2 && x.rooms[0].memory.length === 1);
    assert.deepEqual(s.memory.map((n) => [n.category, n.text]), [
      ["you", "Owner builds desktop apps"],
      ["ais", "Claude reviews security; Gemini reviews architecture"],
    ]);

    // Gemini and Grok in a DIFFERENT room immediately see the global "About you" and "About the AIs" notes.
    const { id: other } = await (await t.post("/api/rooms/create", { name: "Second room", team: false })).json();
    await t.post("/api/send", { room: other, text: "@Gemini @Grok check memory" });
    await t.until((x) => x.messages.filter((m) => m.from === "gemini" || m.from === "grok").length === 2, 8000, other);
    for (const who of ["gemini", "grok"]) {
      const seen = prompts.findLast((x) => x.id === who).p;
      assert.match(seen, /About you:\n- Owner builds desktop apps/);
      assert.match(seen, /About the AIs:\n- Claude reviews security; Gemini reviews architecture/);
      assert.doesNotMatch(seen, /Using SQLite/, "room-scoped note stays in its own room");
    }

    // Codex updates the room note and forgets the outdated global note.
    await t.send("@Codex UPDATE_UNIFIED");
    s = await t.until((x) => x.rooms[0].memory[0]?.text === "Switched to Postgres" && x.memory.length === 1);
    assert.equal(s.memory[0].text, "Claude reviews security; Gemini reviews architecture");

    // Promote room note to global "preferences", edit its category, then demote back.
    const roomNoteId = s.rooms[0].memory[0].id;
    assert.equal((await t.post("/api/memory", { room: "general", action: "promote", id: roomNoteId, category: "preferences" })).status, 200);
    s = await t.state();
    assert.equal(s.rooms[0].memory.length, 0);
    const promoted = s.memory.find((n) => n.text === "Switched to Postgres");
    assert.equal(promoted.category, "preferences");
    assert.equal((await t.post("/api/memory", { scope: "all", action: "edit", id: promoted.id, text: "Always use Postgres", category: "you" })).status, 200);
    s = await t.state();
    assert.deepEqual([s.memory.find((n) => n.id === promoted.id).text, s.memory.find((n) => n.id === promoted.id).category], ["Always use Postgres", "you"]);
    assert.equal((await t.post("/api/memory", { room: other, action: "demote", id: promoted.id })).status, 200);
    s = await t.state(other);
    assert.equal(s.rooms.find((r) => r.id === other).memory[0].text, "Always use Postgres");

    // Import & export endpoints.
    const imp = await (await t.post("/api/memory/import", {
      scope: "all",
      text: "## About you\n- Lives in Texas\n## About the AIs\n- Grok gives quick sanity checks\n- Claude reviews security; Gemini reviews architecture\n",
    })).json();
    assert.deepEqual([imp.added, imp.skipped], [2, 1]);
    const expMd = await t.post("/api/memory/export", { scope: "both", room: other, format: "md" });
    assert.equal(expMd.status, 200);
    const mdText = await expMd.text();
    assert.match(mdText, /## About you[\s\S]*Lives in Texas/);
    assert.match(mdText, /## About the AIs[\s\S]*Grok gives quick sanity checks/);
    assert.match(mdText, /## This room \(Second room\)[\s\S]*Always use Postgres/);
    const expJson = await (await t.post("/api/memory/export", { scope: "all", format: "json" })).json();
    assert.equal(expJson.app, "CrossTalk");
    assert.ok(expJson.memory.some((n) => n.text === "Lives in Texas"));

    // All new memory/privacy routes require the window secret.
    for (const route of ["/api/memory/decide", "/api/memory/undo", "/api/memory/import", "/api/memory/export", "/api/room-privacy"]) {
      const r = await fetch(`http://127.0.0.1:${t.port}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(r.status, 403, route);
    }
  } finally {
    await t.stop();
  }
});

test("team roster and shared work board: AIs know teammates' setup and work across rooms, respecting privacy and mute", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-board-"));
  const prompts = [];
  const agents = fakeAgents("echo").map((a) => {
    if (!a.exe) return a;
    return { ...a, adapter: { ...a.adapter, input: (p) => (prompts.push({ id: a.id, p }), p) } };
  });
  let t = await start(null, { home, keepHome: true, agents });
  try {
    // Configure distinct room setup: Codex is mentions-only, Claude has a model choice.
    await t.post("/api/room-agent", { room: "general", id: "codex", quiet: true });
    await t.post("/api/agent-choice", { room: "general", id: "claude", model: "opus", effort: "high" });

    // Claude finishes a task in General.
    await t.send("@Claude finished auditing the login flow");
    let s = await t.until((x) => x.messages.some((m) => m.from === "claude"));
    assert.match(s.rooms[0].workLog.claude.summary, /finished auditing the login flow/);

    // Codex in General sees Claude's setup (model + effort) in Team setup here.
    await t.send("@Codex status check");
    await t.until((x) => x.messages.some((m) => m.from === "codex"));
    const codexPrompt = prompts.findLast((x) => x.id === "codex").p;
    assert.match(codexPrompt, /Team setup here:.*Claude \(Opus · High\)/);

    // Claude in General sees Codex is mentions-only.
    await t.send("@Claude check team");
    await t.until((x) => x.messages.filter((m) => m.from === "claude").length === 2);
    const claudePrompt = prompts.findLast((x) => x.id === "claude").p;
    assert.match(claudePrompt, /Team setup here:.*Codex \(mentions-only\)/);

    // Cross-room awareness: in Room B, Codex sees what Claude did in General (and its own work there).
    const { id: roomB } = await (await t.post("/api/rooms/create", { name: "Release Prep", team: false })).json();
    await t.post("/api/send", { room: roomB, text: "@Codex what is happening in other rooms?" });
    await t.until((x) => x.messages.some((m) => m.from === "codex"), 8000, roomB);
    const roomBPrompt = prompts.findLast((x) => x.id === "codex").p;
    assert.match(roomBPrompt, /Activity in your other rooms/);
    assert.match(roomBPrompt, /Room "General".*Claude.*check team/);
    assert.match(roomBPrompt, /Room "General".*you.*status check/);

    // Marking General private stops its work from showing up in Room B, and stops Room B from showing in General.
    assert.equal((await t.post("/api/room-privacy", { room: "general", private: true })).status, 200);
    await t.post("/api/send", { room: roomB, text: "@Codex check again after privacy" });
    await t.until((x) => x.messages.filter((m) => m.from === "codex").length === 2, 8000, roomB);
    assert.doesNotMatch(prompts.findLast((x) => x.id === "codex").p, /check team/);

    await t.send("@Claude check in private general");
    await t.until((x) => x.messages.filter((m) => m.from === "claude").length === 3);
    assert.doesNotMatch(prompts.findLast((x) => x.id === "claude").p, /Release Prep/);

    // Turning General non-private again restores sharing, while global shareActivity: false turns it off everywhere.
    await t.post("/api/room-privacy", { room: "general", private: false });
    await t.post("/api/settings", { shareActivity: false });
    await t.post("/api/send", { room: roomB, text: "@Codex check with sharing off" });
    await t.until((x) => x.messages.filter((m) => m.from === "codex").length === 3, 8000, roomB);
    assert.doesNotMatch(prompts.findLast((x) => x.id === "codex").p, /Activity in your other rooms/);

    // Mute safety: work completed by Claude while Codex was muted NEVER leaks via workLog after Codex unmutes or in another room.
    await t.post("/api/settings", { shareActivity: true });
    await t.post("/api/room-agent", { room: "general", id: "codex", muted: true });
    await t.send("@Claude top-secret-muted-work");
    await t.until((x) => x.messages.filter((m) => m.from === "claude").length === 4);
    await t.post("/api/room-agent", { room: "general", id: "codex", muted: false });
    await t.send("@Codex back now");
    await t.until((x) => x.messages.filter((m) => m.from === "codex").length === 2);
    assert.doesNotMatch(prompts.findLast((x) => x.id === "codex").p, /top-secret-muted-work/);
    await t.post("/api/send", { room: roomB, text: "@Codex check cross-room mute" });
    await t.until((x) => x.messages.filter((m) => m.from === "codex").length === 4, 8000, roomB);
    assert.doesNotMatch(prompts.findLast((x) => x.id === "codex").p, /top-secret-muted-work/);

    // Work log survives restart, and backup/restore preserves unified memory settings, privacy and work log.
    await t.stop();
    t = await start(null, { home, keepHome: true, agents });
    const after = await t.state();
    assert.match(after.rooms[0].workLog.claude.summary, /top-secret-muted-work/);
    assert.equal(after.settings.shareActivity, true);

    const backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-unified-bak-"));
    let pick = backupRoot;
    await t.stop();
    t = await start(null, { home, keepHome: true, agents, pickFolder: async () => pick });
    try {
      await t.post("/api/settings", { memoryMode: "ask", shareActivity: false });
      await t.post("/api/room-privacy", { room: "general", private: true });
      await t.post("/api/memory", { scope: "all", action: "add", category: "ais", text: "Claude reviews security" });
      pick = (await (await t.post("/api/backup", {})).json()).saved;
      await t.post("/api/settings", { memoryMode: "auto", shareActivity: true });
      await t.post("/api/room-privacy", { room: "general", private: false });
      assert.equal((await t.post("/api/restore", {})).status, 200);
      const restored = await t.state();
      assert.deepEqual([restored.settings.memoryMode, restored.settings.shareActivity, restored.rooms[0].private], ["ask", false, true]);
      assert.deepEqual(restored.memory.map((n) => [n.category, n.text]), [["ais", "Claude reviews security"]]);
      assert.match(restored.rooms[0].workLog.claude.summary, /top-secret-muted-work/);
    } finally {
      fs.rmSync(backupRoot, { recursive: true, force: true });
    }
  } finally {
    await t.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("work done while a room was private stays there, even once the room is shared again", async () => {
  const { loadRooms } = await import("../src/rooms.mjs");
  const prompts = [];
  const agents = fakeAgents("echo").map((a) => (a.exe ? { ...a, adapter: { ...a.adapter, input: (p) => (prompts.push({ id: a.id, p }), p) } } : a));
  const t = await start(null, { agents });
  const ask = async (room, id, text) => {
    const n = (await t.state(room)).messages.filter((m) => m.from === id).length;
    await t.post("/api/send", { room, text });
    await t.until((x) => x.messages.filter((m) => m.from === id).length > n, 8000, room);
    return prompts.findLast((x) => x.id === id).p;
  };
  try {
    const { id: secret } = await (await t.post("/api/rooms/create", { name: "Secret", team: false, private: true })).json();
    await ask(secret, "claude", "@Claude the surprise party");
    await t.post("/api/room-privacy", { room: secret, private: false });
    assert.doesNotMatch(await ask("general", "codex", "@Codex anything new?"), /surprise party/);
    assert.equal(loadRooms(t.home).find((r) => r.id === secret).workLog.claude.private, true); // (kept over a restart)
    await ask(secret, "claude", "@Claude the public launch");
    assert.match(await ask("general", "codex", "@Codex and now?"), /public launch/);
  } finally {
    await t.stop();
  }
});

test("an AI that can't read a room's folder isn't told its file names from another room", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-names-"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-papers-"));
  const agents = teamAgents(dir, { claude: { else: "```save:hidden-name.txt\nhello\n```\nfinished" }, codex: { else: "ok" }, gemini: { else: "ok" } });
  const t = await start(null, { agents, pickFolder: async () => folder });
  try {
    await t.post("/api/pick-folder", {});
    const { id: room } = await (await t.post("/api/rooms/create", { name: "Papers", folder, access: "read", accessFor: { claude: "both", codex: "write" }, team: false })).json();
    await t.post("/api/send", { room, text: "@Claude write it" });
    const s = await t.until((x) => x.messages.some((m) => m.from === "claude"), 8000, room);
    assert.deepEqual(s.rooms.find((r) => r.id === room).workLog.claude.files, ["hidden-name.txt"]);
    await t.send("@Codex @Gemini what about the papers?");
    await t.until((x) => ["codex", "gemini"].every((id) => x.messages.some((m) => m.from === id)));
    assert.match(toldTo(dir, "codex").at(-1).p, /Room "Papers"/);
    assert.doesNotMatch(toldTo(dir, "codex").at(-1).p, /hidden-name/);
    assert.match(toldTo(dir, "gemini").at(-1).p, /files: hidden-name/);
  } finally {
    await t.stop();
    for (const d of [dir, folder]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("an AI's name stays on one line next to its Connect button", () => {
  const css = fs.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  assert.match(css, /\.agent-heading strong \{[^}]*white-space: nowrap/);
});

test("memory: quotes and tags the real AIs add around a note aren't saved with it", () => {
  const read = (lines) => extractMemoryChanges("```memory\n" + lines + "\n```").changes;
  assert.deepEqual(read('- "[you] My test snack is popcorn"'), [{ op: "add", scope: "all", category: "you", text: "My test snack is popcorn" }]);
  assert.deepEqual(read('- [you] "Likes “short” answers"')[0].text, "Likes “short” answers");
  assert.equal(read('- Say "yes" and "no"')[0].text, 'Say "yes" and "no"'); // (quotes inside a note stay)
  const all = [{ id: "a1", text: "Claude's test color is teal", by: "claude", at: 1, category: "ais" }];
  for (const line of ['~ Claude\'s test color is teal => [you] Owner\'s test color is orange', '~ [ais] "Claude\'s test color is teal" => "[you] Owner\'s test color is orange"']) {
    const list = structuredClone(all);
    applyMemoryChanges(list, [], read(line), "claude");
    assert.deepEqual([list[0].text, list[0].category], ["Owner's test color is orange", "you"]);
  }
  const room = [{ id: "r1", text: "We ship on Friday", by: "owner", at: 1 }];
  applyMemoryChanges([], room, read("~ We ship on Friday => [room] We ship on Monday"), "codex");
  assert.equal(room[0].text, "We ship on Monday");
});

test("memory: Undo from a restored chat puts back only checked notes, and an empty request is refused", async () => {
  const { cleanUndo } = await import("../src/memory.mjs");
  const evil = { id: "e", text: "z".repeat(9000) + "\u202e", by: { a: 1 }, category: "nope", extra: true };
  const [u, ...more] = cleanUndo([{ id: "u", by: "claude", at: 1, steps: [{ op: "remove", scope: "all", note: evil }, { op: "explode" }, 3, null, { op: "update", scope: "all", before: evil }] }, { id: "v", steps: [7] }]);
  assert.equal(more.length, 0);
  assert.equal(u.steps.length, 1);
  assert.deepEqual([u.steps[0].note.text.length, u.steps[0].note.by, u.steps[0].note.category, u.steps[0].note.extra], [500, "owner", undefined, undefined]);
  const t = await start("echo");
  try {
    for (const route of ["/api/memory", "/api/memory/undo", "/api/room-privacy", "/api/send"]) assert.equal((await t.post(route, null)).status, 400, route);
  } finally {
    await t.stop();
  }
});

test("Support The Project button shows the updated hover message", async () => {
  const t = await start("echo");
  try {
    const page = await (await fetch(`http://127.0.0.1:${t.port}/`)).text();
    const link = page.match(/<a\s+id="support"[^>]*>/)?.[0] ?? "";
    assert.match(link, /title="[^"]*AI subscriptions[^"]*Thank you![^"]*Opens Buy Me a Coffee in your browser[^"]*"/);
    assert.match(link, /myself, which adds up quickly\./);
  } finally {
    await t.stop();
  }
});

test("New Year's decoration uses local January 1 through 5, adapts to width and remembers dismissal for the season", async () => {
  const t = await start("echo");
  try {
    const page = await (await fetch(`http://127.0.0.1:${t.port}/`)).text();
    assert.match(page, /<div id="new-year-decor"[^>]*hidden>[\s\S]*?<button id="new-year-close"[\s\S]*?<\/div>\s*<button id="new-year-restore"[^>]*type="button"[^>]*hidden>[\s\S]*?<\/button>\s*<div class="row">/);
  } finally {
    await t.stop();
  }
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const box = { hidden: true };
  const label = { textContent: "" };
  const store = new Map();
  let pendingHide = null;
  const ui = {
    $: (id) => (id === "new-year-decor" ? box : id === "new-year-label" ? label : {}),
    Date: class extends Date {
      constructor() { super(2027, 0, 1, 0, 1); }
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    setTimeout: (fn) => { pendingHide = fn; },
  };
  const slice = source.slice(source.indexOf("const NY_PROPS ="), source.indexOf("function watchNewYear("));
  runInNewContext(slice, ui);
  for (const [date, wantHidden, wantText] of [
    [new Date(2026, 11, 25, 23, 59), true, null],
    [new Date(2026, 11, 26, 0, 0), true, null],
    [new Date(2026, 11, 29, 19, 30), true, null],
    [new Date(2026, 11, 31, 23, 59, 59, 999), true, null],
    [new Date(2027, 0, 1, 0, 0), false, "Happy New Year"],
    [new Date(2027, 0, 4, 23, 59, 59), false, "Happy New Year"],
    [new Date(2027, 0, 5, 0, 0, 0), false, "Happy New Year"],
    [new Date(2027, 0, 5, 23, 59, 59, 999), false, "Happy New Year"],
    [new Date(2027, 0, 6, 0, 0), true, null],
    [new Date(2027, 0, 6, 12, 0), true, null],
    [new Date(2027, 5, 15, 12, 0), true, null],
    [new Date(2027, 11, 29, 12, 0), true, null],
  ]) {
    label.textContent = "";
    ui.drawNewYear(date);
    assert.equal(box.hidden, wantHidden, date.toISOString());
    if (!wantHidden) assert.equal(label.textContent, wantText, date.toISOString());
  }
  // Clicking the × plays the sink-behind-composer animation, saves the season id immediately, then hides.
  const classes = new Set();
  box.classList = {
    add: (c) => classes.add(c),
    remove: (c) => classes.delete(c),
    contains: (c) => classes.has(c),
  };
  ui.drawNewYear(new Date(2027, 0, 1, 0, 0));
  assert.equal(box.hidden, false);
  ui.dismissNewYear(new Date(2027, 0, 1, 0, 1), { animate: true });
  assert.equal(classes.has("ny-hiding"), true, "adds ny-hiding for sink animation");
  assert.equal(box.hidden, false, "stays visible while houses, trees, and badge sink behind composer");
  assert.equal(store.get("crosstalk-season-dismissed"), "new-year-2027");
  assert.equal(typeof pendingHide, "function");
  pendingHide();
  assert.equal(box.hidden, true, "hides after animation completes");
  assert.equal(classes.has("ny-hiding"), false);
  ui.drawNewYear(new Date(2027, 0, 5, 23, 59));
  assert.equal(box.hidden, true, "dismissed 2027 decoration stays hidden through Jan 5");
  ui.drawNewYear(new Date(2028, 0, 1, 0, 0));
  assert.equal(box.hidden, false, "next seasonal decoration shows automatically");
  assert.equal(label.textContent, "Happy New Year");

  const narrow = ui.buildNewYearWing(120, "left");
  const desktop = ui.buildNewYearWing(240, "left");
  const wide = ui.buildNewYearWing(720, "left");
  const rightWide = ui.buildNewYearWing(720, "right");
  const count = (svg, cls) => (svg.match(new RegExp(`class="${cls}`, "g")) || []).length;
  assert.match(narrow, /viewBox="0 0 120 48"/);
  assert.match(wide, /viewBox="0 0 720 48"/);
  assert.ok(!/style="/.test(wide), "uses CSP-safe CSS classes rather than inline styles");
  const timings = new Set([...wide.matchAll(/ny-rocket[^"]*?(ny-t-\d+)/g)].map((m) => m[1]));
  assert.ok(timings.size >= 6, "fireworks on a wide screen launch at distinct staggered times");
  const dirs = [...wide.matchAll(/class="ny-rocket[^"]*"[^>]*d="M([\d.]+) 46 Q[\d.]+ [\d.]+ ([\d.]+) /g)]
    .map(([, sx, ex]) => Math.sign(Number(ex) - Number(sx)));
  assert.ok(dirs.some((d) => d !== 0), "fireworks shoot at angled directions");
  assert.ok(count(narrow, "ny-house") >= 2, "narrow wing still draws houses");
  assert.ok(count(desktop, "ny-house") > count(narrow, "ny-house"), "desktop wing adds more houses than narrow");
  assert.ok(count(wide, "ny-house") > count(desktop, "ny-house") * 2, "wide wing fills large screens with many houses");
  assert.ok(count(wide, "ny-burst-wrap") > count(desktop, "ny-burst-wrap") * 2, "wide wing adds fireworks across the sky");
  assert.notEqual(wide, rightWide, "left and right streets vary rather than mirroring identically");
});

test("The New Year control travels straight up and down at a constant speed", () => {
  const css = fs.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  const dropDur = Number(css.match(/animation: ny-drop ([\d.]+)s linear both;/)?.[1]);
  const foldDur = Number(css.match(/animation: ny-fold ([\d.]+)s linear both;/)?.[1]);
  const collapseDelay = Number(css.match(/animation: ny-collapse [\d.]+s [^;]+ ([\d.]+)s both;/)?.[1]);
  assert.ok(dropDur > 0 && dropDur <= 0.6, "ny-drop travels briskly rather than crawling");
  assert.equal(foldDur, dropDur, "ny-fold matches ny-drop duration");
  assert.ok(collapseDelay >= dropDur, "ny-drop finishes before container height collapse starts");
  assert.match(css, /\.ny-close svg\s*\{\s*shape-rendering:\s*geometricPrecision;/);
  const drop = css.match(/@keyframes ny-drop\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(drop);
  assert.match(drop, /from\s*\{\s*transform: translateY\(/);
  assert.doesNotMatch(drop, /rotate|translateX|skew|\d+%/);
  assert.match(drop, /to\s*\{\s*transform: translateY\(0\)/);
});

test("The falling New Year × ends on the same arrow used to reopen the scene", () => {
  const page = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  const icon = id => page.match(new RegExp(`id="new-year-${id}"[^>]*>\\s*<svg[^>]*><path d="([^"]+)"`))?.[1];
  const fold = css.match(/@keyframes ny-fold\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(fold && icon("close") && icon("restore"));
  assert.ok(fold.includes(`path("${icon("close")}")`));
  assert.ok(fold.includes(`path("${icon("restore")}")`));
});

test("New Year arrow restores the dismissed scene, respects reduced motion and expires with the season", () => {
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const classes = new Set();
  const box = { hidden: true, addEventListener() {}, classList: {
    add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
  } };
  const close = {}, arrow = { hidden: true };
  const nodes = { "new-year-decor": box, "new-year-close": close, "new-year-restore": arrow, "new-year-label": {} };
  const store = new Map([["crosstalk-season-dismissed", "new-year-2027"]]);
  let now = new Date(2027, 0, 5, 23, 59), reduced = false, finish;
  const ui = {
    $: id => nodes[id],
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
    },
    localStorage: { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) },
    matchMedia: () => ({ matches: reduced }),
    setTimeout(fn) { finish = fn; }, clearTimeout() {},
  };
  runInNewContext(source.slice(source.indexOf("const NY_PROPS ="), source.indexOf("\nwatchNewYear();")), ui);
  ui.watchNewYear();
  assert.equal(arrow.hidden, false, "a saved dismissal shows the arrow after reload");
  arrow.onclick();
  assert.equal(store.has("crosstalk-season-dismissed"), false);
  assert.equal(box.hidden, false);
  assert.equal(arrow.hidden, true);
  assert.ok(classes.has("ny-showing"));
  finish();
  assert.equal(classes.size, 0);
  close.onclick();
  assert.equal(arrow.hidden, true, "wait until the scene finishes sinking");
  finish();
  assert.equal(arrow.hidden, false);
  reduced = true;
  arrow.onclick();
  assert.equal(box.hidden, false);
  assert.equal(classes.size, 0);
  // Even if preferences can't be saved, the buttons still work in this window.
  ui.localStorage.setItem = () => { throw Error("Storage full"); };
  close.onclick();
  assert.equal(arrow.hidden, false);
  arrow.onclick();
  assert.equal(box.hidden, false);
  close.onclick();
  assert.equal(box.hidden, true);
  assert.equal(arrow.hidden, false);
  now = new Date(2027, 0, 6);
  ui.syncNewYear();
  assert.equal(arrow.hidden, true);
  assert.equal(box.hidden, true);
});

test("New Year's decoration appears and disappears at local midnight with the window left open", () => {
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  let now = new Date(2026, 11, 31, 23, 59, 59, 500);
  let next, wait;
  const ui = {
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
    },
    setTimeout: (fn, delay) => { next = fn; wait = delay; },
    clearTimeout() {},
  };
  const box = { hidden: true, addEventListener() {} };
  ui.$ = (id) => id === "new-year-decor" ? box : {};
  runInNewContext(source.slice(source.indexOf("const NY_PROPS ="), source.indexOf("\nwatchNewYear();")), ui);
  ui.watchNewYear();
  assert.equal(box.hidden, true);
  assert.equal(wait, 500);
  now = new Date(2027, 0, 1);
  next();
  assert.equal(box.hidden, false);
  now = new Date(2027, 0, 5, 23, 59, 59, 750);
  next();
  assert.equal(box.hidden, false);
  assert.equal(wait, 250);
  now = new Date(2027, 0, 6);
  next();
  assert.equal(box.hidden, true);
});

// ---------- new versions of the AIs' own tools, and the owner's pictures for the AIs ----------

const toolState = (s, id) => s.toolUpdates.list.find((u) => u.id === id)?.state;

test("a tool's version is read from what it and its company say, and compared as numbers", () => {
  assert.equal(versionIn("2.1.353 (Claude Code)"), "2.1.353");
  assert.equal(versionIn("codex-cli 0.177.4"), "0.177.4");
  assert.equal(versionIn("nothing"), null);
  assert.equal(newestIn("2.1.358\n"), "2.1.358");
  assert.equal(newestIn('{"version":"1.6.6","url":"https://example.com"}'), "1.6.6");
  assert.equal(newestIn("<html>Sorry, version 9.9.9 of this page is gone for good</html>"), null);
  assert.equal(newestIn("{broken"), null);
  assert.ok(isNewer("2.1.10", "2.1.9"));
  assert.ok(isNewer("0.180.0", "0.177.4"));
  assert.ok(!isNewer("1.6.6", "1.6.6"));
  assert.ok(!isNewer("1.9.9", "2.0.0"));
  assert.ok(!isNewer(null, "2.0.0"));
  assert.deepEqual(AGENTS.filter((a) => a.adapter).map((a) => a.updateArgs), [["update"], ["update"], ["update"], ["update"]]);
});

test("updates for the AIs' tools wait for the owner, go one at a time, and one that fails doesn't stop the others", async () => {
  const ran = [];
  let atOnce = 0;
  const toolUpdater = {
    check: async (a) => (a.id === "grok" ? { current: "1.0.0", newest: "1.0.0" } : { current: "1.0.0", newest: "1.1.0" }),
    update: async (a) => {
      assert.equal(++atOnce, 1);
      ran.push(a.id);
      await new Promise((r) => setTimeout(r, 60));
      atOnce--;
      if (a.id === "codex") throw new Error("no internet");
      return a.id === "gemini" ? "1.0.0" : "1.1.0";
    },
  };
  const t = await start({ claude: "echo", codex: "echo", gemini: "echo", grok: "echo" }, { toolUpdater, connector: { locate: async () => process.execPath } });
  try {
    assert.equal((await t.post("/api/tool-updates", { action: "check" })).status, 200);
    let s = await t.state();
    assert.deepEqual(s.toolUpdates.list.map((u) => [u.id, u.state]).sort(), [["claude", "available"], ["codex", "available"], ["gemini", "available"]]);
    assert.deepEqual(ran, []); // (off until the owner says so)
    await t.post("/api/tool-updates", { action: "update", ids: ["claude", "codex", "gemini", "grok", "nobody"] });
    s = await t.until((x) => toolState(x, "gemini") === "same");
    assert.deepEqual([...ran].sort(), ["claude", "codex", "gemini"]);
    assert.equal(toolState(s, "claude"), "updated");
    assert.equal(toolState(s, "codex"), "failed");
    assert.equal(s.toolUpdates.list.find((u) => u.id === "codex").error, "no internet");
    // (a version its updater doesn't give isn't offered over and over)
    await t.post("/api/tool-updates", { action: "check" });
    assert.notEqual(toolState(await t.state(), "gemini"), "available");
    assert.equal((await t.post("/api/tool-updates", { action: "nonsense" })).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/api/tool-updates`, { method: "POST", body: "{}" })).status, 403);
  } finally {
    await t.stop();
  }
});

test("a tool is updated only once its AI is done, and what the AI is asked meanwhile waits", async () => {
  let finish;
  const ran = [];
  const toolUpdater = {
    check: async (a) => (a.id === "claude" ? { current: "1.0.0", newest: "1.1.0" } : null),
    update: async (a) => (ran.push(a.id), await new Promise((r) => (finish = r)), "1.1.0"),
  };
  const t = await start({ claude: "slow", codex: "echo" }, { toolUpdater, connector: { locate: async () => null } });
  try {
    await t.post("/api/tool-updates", { action: "check" });
    await t.send("@Claude first");
    await t.until((s) => s.activity.claude === "thinking");
    await t.post("/api/tool-updates", { action: "update", ids: ["claude"] });
    assert.equal(toolState(await t.state(), "claude"), "waiting");
    assert.deepEqual(ran, []);
    await t.until((s) => toolState(s, "claude") === "updating", 15_000);
    const answers = (s) => s.messages.filter((m) => m.from === "claude").length;
    assert.equal(answers(await t.state()), 1);
    await t.send("@Claude second");
    await new Promise((r) => setTimeout(r, 400));
    assert.notEqual((await t.state()).activity.claude, "thinking");
    finish();
    const s = await t.until((s) => answers(s) === 2, 15_000);
    assert.equal(toolState(s, "claude"), "updated");
  } finally {
    finish?.();
    await t.stop();
  }
});

test("keeping the tools up to date by itself is off at first, and starts what's waiting when turned on", async () => {
  const ran = [];
  const toolUpdater = { check: async (a) => (a.id === "claude" ? { current: "1.0.0", newest: "1.1.0" } : null), update: async (a) => (ran.push(a.id), "1.1.0") };
  const t = await start("echo", { toolUpdater, connector: { locate: async () => null } });
  try {
    assert.equal((await t.state()).settings.updateTools, false);
    await t.post("/api/tool-updates", { action: "check" });
    assert.deepEqual(ran, []);
    assert.deepEqual((await t.state()).toolUpdates.unknown, ["codex"]);
    await t.post("/api/settings", { updateTools: true });
    await t.until((s) => toolState(s, "claude") === "updated");
    assert.deepEqual(ran, ["claude"]);
  } finally {
    await t.stop();
  }
});

test("the owner's picture for an AI is kept, can be removed, and is only ever a small PNG", async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.from([0, 0, 0, 192, 0, 0, 0, 192, 8, 6, 0, 0, 0]), Buffer.alloc(40)]);
  const wide = Buffer.from(png);
  wide.writeUInt32BE(9000, 16);
  const t = await start("echo", { keepHome: true });
  const pictureOf = (s) => s.agents.find((a) => a.id === "claude").picture;
  try {
    assert.equal(pictureOf(await t.state()), null);
    for (const [id, bytes] of [["claude", Buffer.from("<svg onload='alert(1)'/>".repeat(5))], ["claude", wide], ["../settings", png], ["nobody", png]])
      assert.equal((await t.post("/api/agent-picture", { id, picture: bytes.toString("base64") })).status, 400);
    assert.equal((await t.post("/api/agent-picture", { id: "claude", picture: png.toString("base64") })).status, 200);
    const url = pictureOf(await t.state());
    const got = await fetch(`http://127.0.0.1:${t.port}${url}`);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), png);
    assert.equal((await fetch(`http://127.0.0.1:${t.port}/api/agent-picture/..%2Fsettings`)).status, 404);
    await t.stop();
    const again = await start("echo", { home: t.home });
    try {
      assert.ok(pictureOf(await again.state()));
      await again.post("/api/agent-picture", { id: "claude", picture: null });
      assert.equal(pictureOf(await again.state()), null);
      assert.ok(!fs.existsSync(path.join(t.home, "pictures", "claude.png")));
    } finally {
      await again.stop();
    }
  } finally {
    await t.stop().catch(() => {});
  }
});

test("without Git, Project settings still shows the folder and what the AIs can do there", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-nogit-"));
  const t = await start("echo", { pickFolder: async () => dir });
  const was = process.env.PATH;
  try {
    const { path: folder } = await (await t.post("/api/pick-folder", {})).json();
    const { id } = await (await t.post("/api/rooms/create", { name: "No Git", folder, access: "read", team: false })).json();
    process.env.PATH = "";
    const got = await t.post("/api/project", { room: id });
    assert.equal(got.status, 200);
    const { folders, info } = await got.json();
    assert.equal(folders.length, 1);
    assert.equal(info.repo, false);
    assert.equal(info.noGit, true);
    assert.match(info.problem, /git-scm\.com, then quit CrossTalk .* open it again/);
    assert.equal((await t.post("/api/room-access", { room: id, access: "read", accessFor: {} })).status, 200);
    // (something that does need Git still says what's wrong)
    const no = await t.post("/api/project/branches", { room: id, folder });
    assert.equal(no.status, 500);
    assert.match(await no.text(), /Git isn't installed/);
    process.env.PATH = was;
    assert.equal((await (await t.post("/api/project", { room: id })).json()).info.noGit, undefined);
  } finally {
    process.env.PATH = was;
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (a stand-in for a tool's updater that never gets anywhere until it's stopped, or told to finish)
function stuckUpdater(over = {}) {
  const runs = [];
  return {
    runs,
    check: async (a) => (["claude", "codex"].includes(a.id) ? { current: "1.0.0", newest: "1.1.0" } : null),
    version: async () => "1.0.0",
    update: (a, { onStart }) => new Promise((resolve, reject) => {
      runs.push({ id: a.id, finish: () => resolve("1.1.0") });
      onStart(() => setTimeout(() => reject(new Error("stopped")), 20));
    }),
    ...over,
  };
}

test("a tool's update that's slow says so, and can be started again on a new connection or cancelled", async () => {
  const up = stuckUpdater();
  const t = await start("echo", { toolUpdater: up, minute: 60, connector: { locate: async () => null } });
  const one = (s, id) => s.toolUpdates.list.find((u) => u.id === id);
  try {
    await t.post("/api/tool-updates", { action: "check" });
    await t.post("/api/tool-updates", { action: "update", ids: ["claude", "codex"] });
    assert.equal(toolState(await t.state(), "codex"), "waiting");
    await t.until((s) => one(s, "claude").slow);
    // (Try again: the same one goes first, not the one behind it)
    await t.post("/api/tool-updates", { action: "retry", id: "claude" });
    const s = await t.until(() => up.runs.length === 2);
    assert.deepEqual(up.runs.map((r) => r.id), ["claude", "claude"]);
    assert.equal(one(s, "claude").state, "updating");
    // (Cancel, for one that's waiting and one that's under way: both can be updated later)
    await t.post("/api/tool-updates", { action: "cancel", id: "codex" });
    assert.equal(toolState(await t.state(), "codex"), "available");
    await t.post("/api/tool-updates", { action: "cancel", id: "claude" });
    await t.until((x) => toolState(x, "claude") === "available");
    assert.equal(up.runs.length, 2);
    await t.post("/api/tool-updates", { action: "update", ids: ["claude"] });
    await t.until(() => up.runs.length === 3);
    up.runs[2].finish();
    await t.until((x) => toolState(x, "claude") === "updated");
    // (nothing under way: nothing happens)
    assert.equal((await t.post("/api/tool-updates", { action: "retry", id: "nobody" })).status, 200);
  } finally {
    await t.stop();
  }
});

test("what an AI was asked while its tool updates is answered as soon as that's cancelled", async () => {
  const up = stuckUpdater();
  const t = await start("echo", { toolUpdater: up, connector: { locate: async () => null } });
  try {
    await t.post("/api/tool-updates", { action: "check" });
    await t.post("/api/tool-updates", { action: "update", ids: ["claude"] });
    await t.send("@Claude hello");
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!(await t.state()).messages.some((m) => m.from === "claude"));
    await t.post("/api/tool-updates", { action: "cancel", id: "claude" });
    await t.until((s) => s.messages.some((m) => m.from === "claude"));
  } finally {
    await t.stop();
  }
});

test("an update the owner cancelled isn't started again by itself", async () => {
  const up = stuckUpdater({ check: async (a) => (a.id === "claude" ? { current: "1.0.0", newest: "1.1.0" } : null) });
  const t = await start("echo", { toolUpdater: up, connector: { locate: async () => null } });
  try {
    await t.post("/api/settings", { updateTools: true });
    await t.post("/api/tool-updates", { action: "check" });
    await t.until((s) => toolState(s, "claude") === "updating");
    await t.post("/api/tool-updates", { action: "cancel", id: "claude" });
    await t.until((s) => toolState(s, "claude") === "available");
    await t.post("/api/tool-updates", { action: "check" });
    assert.equal(toolState(await t.state(), "claude"), "available");
    assert.equal(up.runs.length, 1);
  } finally {
    await t.stop();
  }
});

test("a tool that doesn't start after its update was stopped is put back with its own installer", async () => {
  let works = true;
  const repaired = [];
  const up = stuckUpdater({ version: async () => (works ? "1.0.0" : null), repair: async (a) => (repaired.push(a.id), (works = true), "1.1.0") });
  const t = await start("echo", { toolUpdater: up, connector: { locate: async () => null } });
  try {
    await t.post("/api/tool-updates", { action: "check" });
    await t.post("/api/tool-updates", { action: "update", ids: ["claude"] });
    works = false;
    await t.post("/api/tool-updates", { action: "cancel", id: "claude" });
    const s = await t.until((x) => toolState(x, "claude") === "failed");
    assert.match(s.toolUpdates.list.find((u) => u.id === "claude").error, /installs it fresh/);
    await t.post("/api/tool-updates", { action: "update", ids: ["claude"] });
    await t.until((x) => toolState(x, "claude") === "updated");
    assert.deepEqual(repaired, ["claude"]);
  } finally {
    await t.stop();
  }
});

test("stopping a tool's updater really ends it", { timeout: 30_000 }, async () => {
  let stop;
  const at = Date.now();
  const agent = { exe: process.execPath, updateArgs: ["-e", "setInterval(() => {}, 1000)"] };
  const run = toolUpdater.update(agent, { onStart: (s) => (stop = s) });
  setTimeout(() => stop(), 300);
  await assert.rejects(run);
  assert.ok(Date.now() - at < 15_000);
});

test("every AI has an icon of its own in the window", () => {
  const code = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const icons = Object.fromEntries([.../^const FACES = \{([\s\S]*?)^\};/m.exec(code)[1].matchAll(/^ {2}(\w+): "([^"]+)",\r?$/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(Object.keys(icons).sort(), AGENTS.map((a) => a.id).sort());
  assert.equal(new Set(Object.values(icons)).size, AGENTS.length);
  for (const d of Object.values(icons)) assert.match(d, /^M[\d\s.,a-zA-Z-]+$/);
});
