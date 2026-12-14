// A stand-in AI for the tests. It reads its message the way the real tools do (on its input) and answers in Claude
// Code's JSON shape, so the tests run without any real AI installed or any usage spent.
//
//   node fake-agent.mjs <name> <mode> <new|resume> <session>
//   echo      answers "<name> heard: <the last chat line>"
//   pingpong  @mentions the other AI every time (to test the hand-off limit)
//   nudge     answers "Go ahead, @<the other AI>."
//   slow      like echo, but takes a moment and leaves out @ signs (so it wakes nobody)
//   fail      exits with an error
//   where     answers with the folder it was started in
//   (echo also adds [catch-up] or [rules] when Crosstalk asked for a catch-up or passed on a project's CLAUDE.md, and
//   a conversation carried on with "fork" answers with a new id, <id>-copy, as Claude does)
//   status-in / status-out   answers a sign-in check the way Claude Code does (signed in / not)

import fs from "node:fs";

const [name, mode, how, session] = process.argv.slice(2);
if (mode?.startsWith("status-")) {
  const yes = mode === "status-in";
  process.stdout.write(JSON.stringify({ loggedIn: yes }) + "\n");
  process.exit(yes ? 0 : 1);
}
const prompt = fs.readFileSync(0, "utf8");
const chat = prompt.split("--- Chat ---\n")[1]?.split("\n--- End ---")[0] ?? "";
const lastLine = chat.trim().split("\n").filter(Boolean).at(-1) ?? "";

if (mode === "fail") {
  process.stderr.write("The network went away.\n");
  process.exit(1);
}
const other = name === "Claude" ? "Codex" : "Claude";
if (mode === "slow") await new Promise((r) => setTimeout(r, 400));
const flags = `${prompt.includes("short catch-up") ? " [catch-up]" : ""}${prompt.includes("its CLAUDE.md") ? " [rules]" : ""}`;
const text = mode === "where" ? `cwd: ${process.cwd()}` : mode === "pingpong" ? `@${other} your turn` : mode === "nudge" ? `Go ahead, @${other}.` : `${name} heard: ${mode === "slow" ? lastLine.replaceAll("@", "") : lastLine}${flags}`;
process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: text, session_id: how === "fork" ? `${session}-copy` : session }) + "\n");
