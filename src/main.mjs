// Starts CrossTalk: finds which AIs are installed, starts the chat on this PC only, and (with --open) opens the window
// in the browser. If CrossTalk is already running, it just opens the window for that one.
//
//   node src/main.mjs --open
//
// The chat is saved in ~/.crosstalk (CROSSTALK_HOME moves it); the port is 4777 (CROSSTALK_PORT changes it).

import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createApp } from "./app.mjs";
import { detectAgents } from "./agents.mjs";
import { inWindows } from "./find.mjs";

const port = Number(process.env.CROSSTALK_PORT) || 4777;
const home = process.env.CROSSTALK_HOME || path.join(os.homedir(), ".crosstalk");
const url = `http://127.0.0.1:${port}`;

// (only who has this link gets in: other programs on this PC can reach the port too. See `windowKey` in app.mjs)
const windowKey = randomBytes(24).toString("hex");
const link = `${url}/?key=${windowKey}`;

function openWindow(url) {
  if (process.platform === "win32") execFile(inWindows("cmd.exe"), ["/c", "start", "", url], { windowsHide: true }, () => {});
  else execFile(process.platform === "darwin" ? "open" : "xdg-open", [url], () => {});
}

const agents = await detectAgents();
const app = createApp({ home, agents, windowKey });
try {
  await app.listen(port);
} catch (err) {
  if (err.code !== "EADDRINUSE") throw err;
  console.log(`CrossTalk is already running at ${url}. If it isn't open anymore, use the link in the terminal where it's running.`);
  if (process.argv.includes("--open")) openWindow(url);
  process.exit(0);
}

console.log(`CrossTalk is running at ${link} (this PC only). Close this window to stop it.`);
for (const a of agents) {
  const state = !a.adapter ? "coming later" : !a.exe ? "not installed" : a.signedIn === false ? `not signed in (${a.exe})` : `ready (${a.exe})`;
  console.log(`  ${a.name.padEnd(7)} ${state}`);
}
if (process.argv.includes("--open")) openWindow(link);
