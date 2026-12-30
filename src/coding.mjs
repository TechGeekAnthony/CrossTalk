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

// The AI's copy, made the first time it's needed (or found again). Returns { dir, branch, note }: note is what the owner
// should know, when its work there couldn't be carried on. (One at a time in each project: two rooms can ask at once.)
const making = new Map(); // project → the copy being made there
export function ensureWorktree(root, ...rest) {
  const at = path.resolve(root).toLowerCase();
  const job = (making.get(at) ?? Promise.resolve()).then(() => worktreeFor(root, ...rest));
  const settled = job.catch(() => {});
  making.set(at, settled);
  settled.then(() => making.get(at) === settled && making.delete(at));
  return job;
}
async function worktreeFor(root, dir, agentId, roomId, savedBranch) {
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
  // (the project was cloned again, or its .git was made new: this copy belongs to one that's gone. Its files are kept. Newer Git
  // words the error differently.)
  let note = null;
  if (fs.existsSync(path.join(dir, ".git")) && (await git(dir, ["rev-parse", "--git-dir"]).then(() => false, (err) => /not a git repository|gitfile does not point to a valid repository/i.test(err.message)))) {
    let kept = `${dir}-before`;
    for (let n = 2; fs.existsSync(kept); n++) kept = `${dir}-before-${n}`;
    fs.renameSync(dir, kept);
    note = `the project's git history was made new, so it starts on a new branch. The files from its old copy are in ${kept}.`;
  }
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
  const missing = savedBranch && !(await exists(savedBranch));
  if (missing) note ??= `its branch ${savedBranch} isn't in the project anymore, so it starts on a new one.`;
  const [hasBase, hasOwn] = [await exists(base), await exists(own)];
  const found = (!missing && savedBranch) || (hasOwn ? own : hasBase && (await roomOf(base)) === roomId ? base : null);
  const branch = found ?? (hasBase ? own : base);
  await git(root, ["worktree", "add", ...(found ? [dir, branch] : ["-b", branch, dir, "HEAD"])], { timeout: 120_000, hooks: false }); // (the project's own hooks aren't for this)
  await claim(branch);
  return { dir, branch, note };
}

// Saves everything the AI changed in its copy as one commit on its branch. Returns the commit's short id, or null if
// nothing changed. (The commit carries the AI's name, with the owner's git email, so it shows as the owner's work on
// GitHub, but never the owner's signature: they didn't write it.)
export async function saveWork(dir, agentName, summary) {
  if (!fs.existsSync(dir)) return null;
  const changed = (await git(dir, ["status", "--porcelain", "-uall"])).trim();
  if (!changed) return null;
  await git(dir, ["add", "-A"], { timeout: 120_000 }); // (big files take a while)
  const email = (await git(dir, ["config", "user.email"], { ok: [0, 1] })).trim() || "crosstalk@localhost";
  const line = String(summary ?? "").replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim().slice(0, 72) || "work in CrossTalk";
  await git(dir, ["-c", `user.name=${agentName} (CrossTalk)`, "-c", `user.email=${email}`, "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", `${agentName}: ${line}`], { timeout: 120_000, hooks: false });
  return (await git(dir, ["rev-parse", "--short", "HEAD"])).trim();
}

// What an AI's branch has that the owner's branch doesn't (since they split): commits and changed files.
export async function branchWork(root, base, branch) {
  if (!base) return { ...EMPTY, ahead: 0, behind: 0 };
  const [counts, numstat] = await Promise.all([
    git(root, ["rev-list", "--left-right", "--count", `${base}...${branch}`]),
    git(root, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", `${base}...${branch}`]),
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
  const text = await git(root, ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", `${base}...${branch}`, "--", file]);
  return text.replace(/^diff --git .*\n(?:(?:index|new file mode|deleted file mode|old mode|new mode) .*\n)*/m, "");
};

// Is a merge (or a rebase, cherry-pick or revert) half done in this folder?
async function halfDone(dir) {
  for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) if ((await git(dir, ["rev-parse", "-q", "--verify", ref], { ok: [0, 1] })).trim()) return true;
  for (const d of ["rebase-merge", "rebase-apply"]) if (fs.existsSync(path.resolve(dir, (await git(dir, ["rev-parse", "--git-path", d])).trim()))) return true;
  return Boolean((await git(dir, ["ls-files", "-u"])).trim());
}
// A merge CrossTalk started and couldn't finish, for any reason: taken back. Says whether it was a conflict.
async function takeBack(dir, err) {
  const conflict = /conflict/i.test(err.message) || Boolean((await git(dir, ["ls-files", "-u"], { ok: [0, 1] })).trim());
  if (await halfDone(dir)) await git(dir, ["merge", "--abort"], { ok: [0, 1, 128] });
  return conflict;
}

// Merges an AI's branch into the owner's branch (in the owner's own folder). A conflict is undone at once, leaving
// everything as it was, and reported: the owner settles it (or asks an AI to update its branch first).
export async function mergeBranch(root, branch, agentName) {
  if (await halfDone(root)) throw new Error(`You're in the middle of a merge or rebase in this folder. Finish it first (or undo it), then merge ${agentName}'s work.`);
  try {
    await git(root, ["merge", "--no-ff", "--no-edit", "-m", `Merge ${agentName}'s work (${branch})`, branch], { timeout: 120_000 });
  } catch (err) {
    if (await takeBack(root, err)) {
      throw new Error(`${agentName}'s work and yours changed the same lines, so CrossTalk didn't merge anything (everything is as it was). Click "Update from" first so ${agentName} gets your newest work, ask it to sort out the overlap, then merge again.`);
    }
    throw err;
  }
}

// Brings the owner's branch's newest work into an AI's copy. A conflict is undone and reported the same way.
export async function updateBranch(dir, base, agentName) {
  if (await halfDone(dir)) throw new Error(`${agentName}'s copy is in the middle of a merge or rebase. Finish it there first (or undo it).`);
  await saveWork(dir, agentName, "work before an update");
  try {
    await git(dir, ["-c", "user.name=CrossTalk", "-c", "user.email=crosstalk@localhost", "-c", "commit.gpgsign=false", "merge", "--no-verify", "--no-edit", "-m", `Bring in ${base}`, base], { timeout: 120_000, hooks: false });
  } catch (err) {
    if (await takeBack(dir, err)) {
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
