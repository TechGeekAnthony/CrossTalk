// Crosstalk's checks: who a message @mentions, waking AIs (with stand-in AIs, see fake-agent.mjs), the hand-off limit,
// errors, pausing, and that only Crosstalk's own window can write.
//   npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { findMentions } from "../src/mentions.mjs";
import { createApp } from "../src/app.mjs";
import { AGENTS, claudeAdapter, codexAdapter, isSignedIn } from "../src/agents.mjs";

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
  assert.deepEqual(codexAdapter.parse(events, "from file\n", null), { text: "from file\n", session: "abc-123" });
  assert.equal(codexAdapter.parse(events, null, null).text, "from events");
  assert.deepEqual(codexAdapter.args({ session: "abc-123", outFile: "x.txt" }).slice(-3), ["resume", "abc-123", "-"]);
});

test("Claude's answer: an error it reports is shown as it is", () => {
  assert.equal(claudeAdapter.parse('{"result":"hi","session_id":"s1"}').text, "hi");
  assert.throws(() => claudeAdapter.parse('{"is_error":true,"result":"Credit balance is too low"}'), /Credit balance/);
});

// ---------- the whole chat, with stand-in AIs ----------

function fakeAgents(mode) {
  return AGENTS.map((a) =>
    a.adapter
      ? {
          ...a,
          exe: process.execPath,
          adapter: { ...claudeAdapter, args: ({ session, isNew }) => [FAKE, a.name, typeof mode === "object" ? mode[a.id] : mode, isNew ? "new" : "resume", session] },
        }
      : { ...a, exe: null },
  );
}

async function start(mode, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "crosstalk-test-"));
  const agents = options.agents ?? fakeAgents(mode);
  const app = createApp({ home, ...options, agents });
  const port = await app.listen(0);
  const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  const secret = page.match(/name="crosstalk-secret" content="([0-9a-f]+)"/)[1];
  const send = (text, extra = {}) =>
    fetch(`http://127.0.0.1:${port}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": secret, ...extra },
      body: JSON.stringify({ text }),
    });
  const state = async () => (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  const until = async (check, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const s = await state();
      if (check(s)) return s;
      if (Date.now() > end) throw new Error(`timed out; messages: ${JSON.stringify(s.messages.map((m) => [m.from, m.text]))}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const stop = async () => {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  };
  const post = (route, body) =>
    fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": secret },
      body: JSON.stringify(body),
    });
  return { port, secret, send, post, state, until, stop, home };
}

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
    const saved = JSON.parse(fs.readFileSync(path.join(t.home, "chat.json"), "utf8"));
    assert.match(saved.sessions.claude.session, /^[0-9a-f-]{36}$/);
  } finally {
    await t.stop();
  }
});

test("AIs can wake each other, but only 3 times in a row before Crosstalk waits for the owner", async () => {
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

test("an AI that fails shows why, and one that isn't supported yet says so", async () => {
  const t = await start({ claude: "fail", codex: "echo" });
  try {
    await t.send("@Claude and @Grok, hi");
    const s = await t.until((s) => s.messages.filter((m) => m.from === "system").length === 2);
    const notes = s.messages.filter((m) => m.from === "system").map((m) => m.text).join("\n");
    assert.match(notes, /Claude couldn't answer: The network went away/);
    assert.match(notes, /Grok can't join Crosstalk yet/);
    assert.equal(s.agents.find((a) => a.id === "claude").status, "error");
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

test("only Crosstalk's own window can write: no secret, another website, or another address is turned away", async () => {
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
    assert.match(s.messages.at(-1).text, /Claude is connected/);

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
    assert.equal((await t.post("/api/connect", { id: "grok" })).status, 400, "Grok can't be connected yet");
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
