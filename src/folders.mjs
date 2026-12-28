// Picking a folder to share with the AIs. A web page can't learn a folder's real location on the PC (browsers keep
// that hidden on purpose), so CrossTalk opens the computer's own folder picker itself. Nothing is copied: the AIs get
// to read that folder where it is (and to write in it, only when the owner lets them: see access.mjs).

import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { inWindows } from "./find.mjs";

const WINDOWS_PICKER = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }",
  "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$d.Description = 'Pick a folder for the AIs in CrossTalk'",
  "$d.ShowNewFolderButton = $true",
  "if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Out.Write($d.SelectedPath) }",
].join("; ");

// (closing the picker without choosing gives null: PowerShell answers with nothing, the others with exit code 1)
function ask(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: false, timeout: 10 * 60_000, encoding: "utf8" }, (err, stdout) => {
      if (err?.code === "ENOENT") return reject(new Error("this computer has no folder picker CrossTalk can open."));
      const picked = String(stdout ?? "").trim();
      if (picked) return resolve(picked);
      if (err && err.code !== 1) return reject(new Error(`the folder picker didn't open (${String(err.message).split("\n")[0]}).`));
      resolve(null);
    });
  });
}

// The folder the user picked, or null if they closed the picker.
export function pickFolder() {
  if (process.platform === "win32") return ask(inWindows("powershell.exe"), ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_PICKER]);
  if (process.platform === "darwin") return ask("osascript", ["-e", 'POSIX path of (choose folder with prompt "Pick a folder to share with the AIs in CrossTalk")']);
  return ask("zenity", ["--file-selection", "--directory", "--title=Pick a folder to share with the AIs in CrossTalk"]);
}

// Shows a file or folder in File Explorer (or Finder), picked out in the folder it's in. It's never opened or run, so a
// file an AI made can't start anything. (`open`: go into this folder instead; only for one the owner picked.)
export function showInFolder(p, open = false) {
  const start = (cmd, args, more = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore", ...more });
      child.on("error", () => reject(new Error("this computer's file window didn't open.")));
      child.on("spawn", () => (child.unref(), resolve()));
    });
  // (Explorer wants quotes around the path alone; a Windows path can't have a quote in it)
  if (process.platform === "win32") return start(path.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe"), [open ? `"${p}"` : `/select,"${p}"`], { windowsVerbatimArguments: true });
  if (process.platform === "darwin") return start("open", open ? [p] : ["-R", p]);
  return start("xdg-open", [open ? p : path.dirname(p)]);
}
