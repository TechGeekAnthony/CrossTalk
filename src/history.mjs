// Past Claude Code conversations for a project folder, so a project room can carry one on. Claude Code keeps each
// conversation as a file in ~/.claude/projects/<the folder's path with every other character turned into "-">/.
// CrossTalk only reads the start of each file for a title; the room then continues from a copy of the conversation
// (claude --resume <id> --fork-session), so the original is never changed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
export const claudeProjectDir = (folder, home = claudeHome()) => path.join(home, "projects", path.resolve(folder).replace(/[^a-zA-Z0-9]/g, "-"));

// The first ~256 KB of a file, as lines (enough for the title; conversation files can be many MB).
function headLines(file, bytes = 256 * 1024) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8").split("\n");
  } finally {
    fs.closeSync(fd);
  }
}

// What a conversation is about: Claude Code's own summary if it wrote one, else the owner's first real message.
function titleOf(lines) {
  let first = null;
  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if ((e.type === "summary" && e.summary) || (e.type === "custom-title" && e.customTitle)) return String(e.customTitle ?? e.summary);
    if (!first && e.type === "user" && !e.isMeta) {
      const c = e.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.find((p) => p?.type === "text")?.text : null;
      if (text && !text.trimStart().startsWith("<")) first = text;
    }
  }
  return first ? first.replace(/\s+/g, " ").trim() : null;
}

export function claudeConversations(folder, { home = claudeHome(), limit = 30 } = {}) {
  const dir = claudeProjectDir(folder, home);
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => /^[0-9a-f-]{36}\.jsonl$/i.test(n));
  } catch {
    return [];
  }
  return names
    .map((n) => {
      const file = path.join(dir, n);
      const stat = fs.statSync(file);
      let title = null;
      try {
        title = titleOf(headLines(file));
      } catch {}
      return { id: n.slice(0, -6), title: (title ?? "Untitled conversation").slice(0, 140), at: stat.mtimeMs, size: stat.size };
    })
    .filter((c) => c.size > 0)
    .sort((a, b) => b.at - a.at)
    .slice(0, limit);
}

// A project's own instructions for Claude (its CLAUDE.md), for Claude's first message in a new project room:
// CrossTalk runs Claude in restricted mode, which doesn't load them by itself. Codex loads AGENTS.md itself.
export function projectInstructions(folder, max = 20_000) {
  for (const name of ["CLAUDE.md", path.join(".claude", "CLAUDE.md")]) {
    try {
      const text = fs.readFileSync(path.join(folder, name), "utf8");
      return text.length > max ? `${text.slice(0, max)}\n[...cut short: read ${name} for the rest]` : text;
    } catch {}
  }
  return null;
}
