// Finds a program on this PC by its name: only in the folders on the PATH, never in the folder a program is started in.
// Windows looks in that folder first, and a project someone downloaded could have its own "git.exe" or "node.bat" there.

import fs from "node:fs";
import path from "node:path";

// (lstat: the shortcuts Windows makes for its own apps, like winget, can't be opened the usual way)
const isProgram = (file) => {
  try {
    return !fs.lstatSync(file).isDirectory();
  } catch {
    return false;
  }
};

// One of Windows' own programs, by its full location.
export const inWindows = (name) => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...(name === "powershell.exe" ? ["WindowsPowerShell", "v1.0"] : []), name);

// Where the first of these names is, or null: a name earlier in the list wins over a folder earlier on the PATH.
export function onPath(names) {
  const folders = (process.env.PATH ?? "").split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, "")).filter((d) => path.isAbsolute(d));
  for (const name of names) {
    const folder = folders.find((d) => isProgram(path.join(d, name)));
    if (folder) return path.join(folder, name);
  }
  return null;
}
