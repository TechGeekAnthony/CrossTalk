// Writing code together. In a project room where the owner turns it on, each AI that can be kept to one folder (Claude,
// Codex: see agents.mjs) gets its own copy of the project, a git worktree in CrossTalk's own folder
// (~/.crosstalk/rooms/<room>/code/<ai>), on its own branch (crosstalk/<ai>), started from the owner's branch. It edits
// there and only there, so the AIs never overwrite each other's work or the owner's. After each answer CrossTalk saves
// what it changed as a commit on its branch. The owner looks at each branch in the Project settings panel and decides: merge it
// into their own branch, or bring their branch's newest work into the AI's copy (how one AI gets another's merged
// work). Nothing reaches the owner's branch, or another AI's copy, without the owner's click.

import fs from "node:fs";
import path from "node:path";
import { git } from "./git.mjs";

const EMPTY = { add: 0, del: 0, files: [] };

// The AI's copy, made the first time it's needed (or found again). Returns { dir, branch, base }.
export async function ensureWorktree(root, dir, agentId, roomId, savedBranch) {
  const base = `crosstalk/${agentId}`;
  const own = `${base}-${roomId.slice(0, 6)}`;
  if (savedBranch && savedBranch !== base && savedBranch !== own) throw new Error("the saved branch doesn't match this room.");
  // The project's git settings keep which room a branch belongs to, so a room finds its work again even when CrossTalk's
  // own list doesn't have it (after an older backup, or when its copy was removed).
  const setting = (b) => `branch.${b}.crosstalkroom`;
  const roomOf = async (b) => (await git(root, ["config", "--local", "--get", setting(b)], { ok: [0, 1] })).trim();
  const claim = async (b) => {
    // (another git command can be using the settings right now: the next answer tries again)
    if ((await roomOf(b)) !== roomId) await git(root, ["config", "--local", setting(b), roomId]).catch(() => {});
  };
  if (fs.existsSync(path.join(dir, ".git"))) {
    const branch = (await git(dir, ["symbolic-ref", "--short", "-q", "HEAD"], { ok: [0, 1] })).trim();
    if (branch && savedBranch && branch !== savedBranch) throw new Error(`its copy isn't on its saved branch (${savedBranch}).`);
    if (branch) {
      if (branch === base || branch === own) await claim(branch);
      return { dir, branch };
    }
    // (someone checked out a commit in it, or is in the middle of a rebase there: its work is left as it is)
    throw new Error(`its copy (${dir}) isn't on a branch right now. Put it back on its crosstalk branch (git switch), then it can write code again.`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  await git(root, ["worktree", "prune"]);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  // An existing branch can belong to another room, even when nobody has it
  // checked out. The one with this room's id in its name can't.
  const exists = async (b) => Boolean((await git(root, ["rev-parse", "--verify", "-q", `refs/heads/${b}`], { ok: [0, 1] })).trim());
  if (savedBranch && !(await exists(savedBranch))) throw new Error(`the saved branch ${savedBranch} is missing from this project.`);
  const [hasBase, hasOwn] = [await exists(base), await exists(own)];
  const found = savedBranch || (hasOwn ? own : hasBase && (await roomOf(base)) === roomId ? base : null);
  const branch = found ?? (hasBase ? own : base);
  await git(root, ["worktree", "add", ...(found ? [dir, branch] : ["-b", branch, dir, "HEAD"])], { timeout: 120_000 });
  await claim(branch);
  return { dir, branch };
}

// Saves everything the AI changed in its copy as one commit on its branch. Returns the commit's short id, or null if
// nothing changed. (The commit carries the AI's name, with the owner's git email, so it shows as the owner's work on
// GitHub.)
export async function saveWork(dir, agentName, summary) {
  if (!fs.existsSync(dir)) return null;
  const changed = (await git(dir, ["status", "--porcelain", "-uall"])).trim();
  if (!changed) return null;
  await git(dir, ["add", "-A"]);
  const email = (await git(dir, ["config", "user.email"], { ok: [0, 1] })).trim() || "crosstalk@localhost";
  const line = String(summary ?? "").replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim().slice(0, 72) || "work in CrossTalk";
  await git(dir, ["-c", `user.name=${agentName} (CrossTalk)`, "-c", `user.email=${email}`, "commit", "-q", "--no-verify", "-m", `${agentName}: ${line}`]);
  return (await git(dir, ["rev-parse", "--short", "HEAD"])).trim();
}

// What an AI's branch has that the owner's branch doesn't (since they split): commits and changed files.
export async function branchWork(root, base, branch) {
  if (!base) return { ...EMPTY, ahead: 0, behind: 0 };
  const [counts, numstat] = await Promise.all([
    git(root, ["rev-list", "--left-right", "--count", `${base}...${branch}`]),
    git(root, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", `${base}...${branch}`]),
  ]);
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
  const files = [];
  for (const rec of numstat.split("\0").filter(Boolean)) {
    const [a, d, ...p] = rec.split("\t");
    files.push({ path: p.join("\t"), add: a === "-" ? 0 : Number(a), del: d === "-" ? 0 : Number(d), binary: a === "-" });
  }
  return { ahead, behind, files, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) };
}

// One file's changes on an AI's branch (since it split from the owner's branch).
export const branchDiff = async (root, base, branch, file) => {
  const text = await git(root, ["diff", "--no-renames", "--no-ext-diff", `${base}...${branch}`, "--", file]);
  return text.replace(/^diff --git .*\n(?:(?:index|new file mode|deleted file mode|old mode|new mode) .*\n)*/m, "");
};

// Merges an AI's branch into the owner's branch (in the owner's own folder). A conflict is undone at once, leaving
// everything as it was, and reported: the owner settles it (or asks an AI to update its branch first).
export async function mergeBranch(root, branch, agentName) {
  try {
    await git(root, ["merge", "--no-ff", "--no-edit", "-m", `Merge ${agentName}'s work (${branch})`, branch], { timeout: 120_000 });
  } catch (err) {
    const conflict = /conflict/i.test(err.message) || (await git(root, ["ls-files", "-u"], { ok: [0, 1] })).trim();
    if (conflict) {
      await git(root, ["merge", "--abort"], { ok: [0, 1, 128] });
      throw new Error(`${agentName}'s work and yours changed the same lines, so CrossTalk didn't merge anything (everything is as it was). Click "Update from" first so ${agentName} gets your newest work, ask it to sort out the overlap, then merge again.`);
    }
    throw err;
  }
}

// Brings the owner's branch's newest work into an AI's copy. A conflict is undone and reported the same way.
export async function updateBranch(dir, base, agentName) {
  await saveWork(dir, agentName, "work before an update");
  try {
    await git(dir, ["-c", "user.name=CrossTalk", "-c", "user.email=crosstalk@localhost", "merge", "--no-edit", "-m", `Bring in ${base}`, base], { timeout: 120_000 });
  } catch (err) {
    if (/conflict/i.test(err.message) || (await git(dir, ["ls-files", "-u"], { ok: [0, 1] })).trim()) {
      await git(dir, ["merge", "--abort"], { ok: [0, 1, 128] });
      throw new Error(`Your newest work and ${agentName}'s changed the same lines, so nothing was brought in. Ask ${agentName} to look at what you changed and redo its part on top of it, or merge it as it is and settle the overlap in your editor.`);
    }
    throw err;
  }
}

// Takes an AI's copy away (its branch stays, with every commit on it, unless the owner deletes it in git).
export async function removeWorktree(root, dir) {
  try {
    await git(root, ["worktree", "remove", "--force", dir], { timeout: 60_000 });
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    await git(root, ["worktree", "prune"], { ok: [0, 1, 128] }).catch(() => {});
  }
}
