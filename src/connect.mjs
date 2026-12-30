// Connect: what the Connect button next to an AI does, so a new user never types a command. It installs that AI's
// official command-line tool if it isn't there yet, then starts the tool's own sign-in, which opens the AI company's
// sign-in page in the browser. Signing in is the only step the user does; CrossTalk never sees their password.
//
// Windows quirks this takes care of: PowerShell's "running scripts is disabled" setting (Claude's installer runs with
// -ExecutionPolicy Bypass for that one run only; npm and Codex start as .cmd, which it doesn't block), and a freshly
// installed tool not being on CrossTalk's PATH yet (findCommand also looks where each installer puts it).

import { findCommand, isSignedIn, lastLines, runTool } from "./agents.mjs";

// Install the AI's tool with the first installer this PC can use. (`onStart` gets the way to stop it.)
export async function install(agent, { onStart } = {}) {
  const tried = [];
  for (const step of agent.installers?.() ?? []) {
    const exe = step.exe ?? (await findCommand(step.needs));
    if (!exe) {
      tried.push(step.needs);
      continue;
    }
    const { code, out } = await runTool(exe, step.args, { timeoutMs: 15 * 60_000, onStart, stdio: ["ignore", "pipe", "pipe"] });
    if (code !== 0) throw new Error(`the installer stopped with an error: ${lastLines(out) || `exit code ${code}`}`);
    return;
  }
  throw new Error(`there's no way to install it on this PC yet (CrossTalk looked for ${tried.join(", ")}). Install Node.js from nodejs.org, then click Connect again.`);
}

// Where the tool is now (after installing it).
export const locate = (agent) => findCommand(agent.command, agent.knownPaths?.() ?? []);

// Start the tool's sign-in and wait for the user to finish it in the browser (up to 10 minutes, or until they stop it:
// `onStart` gets the way to). Says whether the tool finished it.
export async function signIn(agent, onStart) {
  // (the input stays open: Claude's sign-in can ask for a code there if the browser can't send it back by itself)
  const { code } = await runTool(agent.exe, agent.signInArgs, { timeoutMs: 10 * 60_000, stdio: ["pipe", "pipe", "pipe"], onStart });
  return code === 0;
}

export const connector = { install, locate, signIn, signedIn: isSignedIn };
