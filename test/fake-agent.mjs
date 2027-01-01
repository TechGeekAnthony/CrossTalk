// A stand-in AI for the tests. It reads its message the way the real tools do (on its input) and answers in Claude
// Code's JSON shape, so the tests run without any real AI installed or any usage spent.
//
//   node fake-agent.mjs <name> <mode> <new|resume> <session>
//   echo      answers "<name> heard: <the last chat line>"
//   pingpong  @mentions the other AI every time (to test the hand-off limit)
//   nudge     answers "Go ahead, @<the other AI>."
//   slow      like echo, but takes a moment and leaves out @ signs (so it wakes nobody)
//   long      like echo, but takes 4 seconds (to stop it, mute it or delete its room while it answers)
//   fail      exits with an error
//   spent     exits saying its usage ran out, as Grok does
//   chat      answers with the whole chat it was given
//   docs      answers with one of each kind of document, as file blocks
//   plays     answers whether it was told how to make a video
//   film      answers with a video and two sounds, one of them broken
//   save      answers with files for the room's folder, as save blocks
//   ask       answers with a question and choices, and then with what it was told
//   slowsave  like save, but takes a moment; slowcode like code, but takes a moment after writing its file
//   steps     like slow, but says what it's doing as it goes, the way Claude Code does; longsteps takes longer over each
//   may       answers with what it was told it may do in the room's folder, and the folder it runs in
//   where     answers with the folder it was started in
//   (echo also adds [catch-up] or [rules] when CrossTalk asked for a catch-up or passed on a project's CLAUDE.md, and
//   a conversation carried on with "fork" answers with a new id, <id>-copy, as Claude does; [switched to ...] when
//   CrossTalk said the owner switched its model)
//   quiet     like echo, but Codex says PASS to a message for the whole room (one with no @mention)
//   roster    answers with the line saying which AIs are in the room
//   model     answers with the model and effort CrossTalk passed ("-" for none)
//   (every answer also says how many tokens it used, as Claude Code does: a quarter of the message's length in, 7 out,
//   in a 200K window; asked to compact, it answers "Summary from <name>: ..."; a new conversation that starts from a
//   summary adds [summary])
//   rules     answers with the owner's instructions it was given ("none" if none)
//   code      writes <name>-was-here.txt where it runs and says which folder that was
//   memory    answers with the memory notes it was given ("none" if none); asked to "remember X", saves X in a
//             memory block
//   say       writes what comes after it, as it is (a tool's own list of models)
//   status-in / status-out   answers a sign-in check the way Claude Code does (signed in / not)

import fs from "node:fs";

const [name, mode, how, session] = process.argv.slice(2);
if (mode?.startsWith("status-")) {
  const yes = mode === "status-in";
  process.stdout.write(JSON.stringify({ loggedIn: yes }) + "\n");
  process.exit(yes ? 0 : 1);
}
if (mode === "say") {
  process.stdout.write(how);
  process.exit(0);
}
const prompt = fs.readFileSync(0, "utf8");
// (for a test about something that isn't part of the chat it's given: everything it was told)
if (process.env.CROSSTALK_FAKE_TOLD) fs.appendFileSync(process.env.CROSSTALK_FAKE_TOLD, `=====${name}\n${prompt}`);
const chat = prompt.split("--- Chat ---\n")[1]?.split("\n--- End ---")[0] ?? "";
const lastLine = chat.trim().split("\n").filter(Boolean).at(-1) ?? "";

if (mode === "fail") {
  process.stderr.write("The network went away.\n");
  process.exit(1);
}
if (mode === "spent") {
  process.stderr.write('Internal error: { "message": "API error (status 402 Payment Required): usage balance exhausted", "http_status": 402 }\n');
  process.exit(1);
}
const other = name === "Claude" ? "Codex" : "Claude";
if (mode === "slow") await new Promise((r) => setTimeout(r, 400));
if (mode === "steps" || mode === "longsteps") {
  const say = async (e) => {
    process.stdout.write(JSON.stringify(e) + "\n");
    await new Promise((r) => setTimeout(r, mode === "steps" ? 250 : 2500));
  };
  const piece = (event) => ({ type: "stream_event", event });
  await say({ type: "system", subtype: "init" });
  await say(piece({ type: "content_block_start", content_block: { type: "thinking", thinking: "" } }));
  await say(piece({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "my private thoughts" } }));
  for (const f of ["plan.md", "notes/ideas.txt"]) {
    await say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: `${process.cwd()}/${f}` } }] } });
    await say({ type: "user", message: { content: [{ type: "tool_result", content: "what the file says" }] } });
  }
  await say(piece({ type: "content_block_start", content_block: { type: "text", text: "" } }));
  for (let i = 0; i < 3; i++) await say(piece({ type: "content_block_delta", delta: { type: "text_delta", text: "x".repeat(700) } }));
}
if (mode === "slowsave") await new Promise((r) => setTimeout(r, 1200));
if (mode === "long") await new Promise((r) => setTimeout(r, 4000));
const flags = `${prompt.includes("short catch-up") ? " [catch-up]" : ""}${prompt.includes("its CLAUDE.md") ? " [rules]" : ""}${prompt.includes("the summary you wrote") ? " [summary]" : ""}${prompt.match(/switched you to ([^.]*?) for this room/) ? ` [switched to ${prompt.match(/switched you to ([^.]*?) for this room/)[1]}]` : ""}`;
// (draw: answers with a drawing, a 3D model and a file, as file blocks, plus one block that's broken)
const DRAWING = [
  "Here you go.",
  "```file:sun.svg",
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="20" fill="#f5b021"/><image href="file:///C:/Windows/win.ini"/></svg>',
  "```",
  "```file:cube.obj",
  "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4",
  "```",
  "```file:../../evil name?.csv",
  "a,b\n1,2",
  "```",
  "```file:broken.svg",
  "<svg this is not a drawing",
  "```",
  "That's all.",
].join("\n");
const DOCS = ["All yours.", "```file:plan.pdf", "# Plan\n\nDig, **then** plant.", "```", "```file:letter.docx", "# Letter\n\n- one\n- two", "```", "```file:budget.xlsx", "# Sheet: Costs\nItem,Price\nTulips,5\nRoses,7\nSum,=SUM(B2:B3)\n# Sheet: Notes\nNote\nHello", "```", "```file:deck.pptx", "# Garden\n\nSpring\n\n---\n\n## Why\n\n- It's fun", "```", "```file:game.html", "<h1>Hi</h1><script>document.title='ran'</script>", "```", "```file:notes.md", "# Notes\n\n```js\nlet x = 1;\n```\n\nThe end.", "```", "```file:photo.jpg", "not a photo", "```"].join("\n");
const SAVES = ["Saved them.", "```save:notes/plan.md", `# Plan by ${name}`, "```", "```save:../outside.txt", "no", "```", "```save:.git/hooks/pre-commit", "no", "```", "```save:mine.txt", `${name}`, "```"].join("\n");
const toAll = prompt.includes("doesn't @mention anyone");
const roster = prompt.match(/AIs in this room right now: [^\n]*/)?.[0] ?? "no roster";
const [, , , , passedModel, passedEffort] = process.argv.slice(2);
const given = prompt.match(/The owner(?:'s instructions| changed their instructions\. Now) \([^)]*\):\n<<<\n([\s\S]*?)\n>>>/);
const rules = given ? `${prompt.includes("changed their instructions") ? "changed: " : ""}${given[1].split("\n").join(" | ")}` : "none";
const memo = prompt.match(/CrossTalk's memory(?: changed\. Now)? \([^)]*\):\n<<<\n([\s\S]*?)\n>>>/);
const remember = lastLine.match(/remember (.+)$/i)?.[1];
const memory = remember ? `Noted.\n\`\`\`memory\n- ${remember}\n\`\`\`` : `memory: ${memo ? `${prompt.includes("memory changed") ? "changed: " : ""}${memo[1].split("\n").join(" | ")}` : prompt.includes("memory notes were removed") ? "removed" : "none"}`;
// (code: writes <name>-was-here.txt in the folder it was started in, as an AI writing code would)
let coded = "";
const FILM = ["Here.", "```file:party.webm", "const video = { seconds: 1 };\nfunction draw(ctx, t) {}", "```", "```file:tune.mp3", "tempo 120\npiano: C4:1 [E4 G4]:1\ndrums: kick:1", "```", "```file:bad.wav", "kazoo: C4:1", "```"].join("\n");
if ((mode === "code" || mode === "slowcode") && !prompt.startsWith("CrossTalk is compacting")) {
  fs.writeFileSync(`${name.toLowerCase()}-was-here.txt`, `${name} was here\n`);
  coded = `I added a file. folder=${process.cwd().split(/[\\/]/).slice(-2).join("/")}${prompt.includes("your own copy of the project at") ? " [coding]" : ""}${prompt.includes("Writing code is off") ? " [off]" : ""}`;
}
if (mode === "slowcode") await new Promise((r) => setTimeout(r, 1500));
const text = mode === "chat" ? chat.replaceAll("@", "") : (mode === "code" || mode === "slowcode") && coded ? coded : mode === "memory" ? memory : mode === "rules" ? `rules: ${rules}` : prompt.startsWith("CrossTalk is compacting") ? `Summary from ${name}: we said hello.` : mode === "model" ? `model=${passedModel} effort=${passedEffort}` : mode === "roster" ? roster.replaceAll("@", "") : mode === "quiet" && toAll && name === "Codex" ? "PASS." : mode === "draw" ? DRAWING : mode === "film" ? FILM : mode === "plays" ? (prompt.includes("function draw(ctx, t)") ? "told how" : "not told") : mode === "docs" ? DOCS : mode === "save" || mode === "slowsave" ? SAVES : mode === "ask" ? (/^ ?\(replying to this message from you/.test(prompt.split("--- End ---")[0].split("[Owner]").at(-1)) ? `got: ${prompt.split("--- Chat ---")[1].split("--- End ---")[0].trim().replaceAll("@", "").replaceAll("\n", " | ")}` : "I looked at both.\n```ask\nWhich database should we use?\n- SQLite\n- Postgres, on a server\n- Other\n```") : mode === "may" ? `may: ${prompt.match(/the owner lets you ([a-z, ]+)/i)?.[1] ?? "not told"} cwd=${process.cwd().split(/[\\/]/).at(-1)}` : mode === "where" ? `cwd: ${process.cwd()}` : mode === "pingpong" ? `@${other} your turn` : mode === "nudge" ? `Go ahead, @${other}.` : `${name} heard: ${["slow", "steps", "longsteps"].includes(mode) ? lastLine.replaceAll("@", "") : lastLine}${flags}`;
process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: text, session_id: how === "fork" ? `${session}-copy` : session, usage: { input_tokens: Math.ceil(prompt.length / 4), output_tokens: 7 }, modelUsage: { fake: { inputTokens: Math.ceil(prompt.length / 4), contextWindow: 200000 } } }) + "\n");
