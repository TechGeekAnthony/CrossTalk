// The Project settings panel's git: what changed in a project folder (lines added and taken out), its branches, and the GitHub
// repository it's linked to. CrossTalk runs the owner's own git, only when the owner opens the panel or clicks one of
// its buttons; the AIs never do (they stay read-only). Pushing and pulling go through git's own sign-in (Git
// Credential Manager on Windows), so CrossTalk never sees or keeps a GitHub password or token.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { onPath } from "./find.mjs";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"; // (git's empty folder: a repo with no commits yet starts from it)
const MAX_FILES = 500; // changed files listed
const MAX_DIFF = 400_000; // characters of one file's changes shown
const MAX_COUNT = 2 * 1024 * 1024; // new files bigger than this aren't read to count their lines

// One git command. Its own settings never pop up an editor, a pager or colors, and a read never takes git's locks
// (so it can't get in the way of the owner's own git, or the editor's). File names are taken as they are, never as
// patterns.
// (CrossTalk learns where programs are when it starts, and its close button only minimizes it: so quit, then open it)
const missing = () => Object.assign(new Error("Git isn't installed on this PC. Install it from git-scm.com, then quit CrossTalk (Settings → App) and open it again."), { noGit: true });
export function git(cwd, args, { timeout = 20_000, ok = [0], input = null, network = false, hooks = true, env = {} } = {}) {
  const exe = onPath([process.platform === "win32" ? "git.exe" : "git"]); // (never one in the project's own folder)
  if (!exe) return Promise.reject(missing());
  return new Promise((resolve, reject) => {
    const child = execFile(
      exe,
      ["-c", "core.quotepath=off", "-c", "core.fsmonitor=false", "-c", "color.ui=false", "-c", "core.pager=cat", "-c", "safe.bareRepository=explicit", ...(hooks ? [] : ["-c", "core.hooksPath=/dev/null"]), ...args],
      {
        cwd,
        timeout,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
        // (network commands may open git's own sign-in window; anything else must never wait on a prompt)
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1", GIT_EDITOR: "true", GIT_PAGER: "cat", ...(network ? {} : { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" }), ...env },
      },
      (err, stdout, stderr) => {
        if (err?.code === "ENOENT") return reject(missing());
        if (err?.killed) return reject(new Error(network ? "Git took too long to reach GitHub. Check the internet connection and try again." : "Git took too long to answer."));
        const code = err ? (typeof err.code === "number" ? err.code : -1) : 0;
        if (!ok.includes(code)) return reject(new Error(explain(stderr || err?.message || "")));
        resolve(stdout);
      },
    );
    child.stdin?.end(input ?? undefined);
  });
}

// A project someone downloaded can come with git settings of its own (in .git/config) that start a program when git looks
// at a file: a filter. Only looking at a project never does that here. (Git LFS's own filters are fine, and so are the ones
// in the owner's own settings.) The hooks are in .git too: they run only for what the owner clicks, like Commit.
const LFS = /^git-lfs (clean -- %f|smudge (--skip )?-- %f|filter-process( --skip)?)$/;
async function filtersIn(root) {
  const out = (await git(root, ["config", "--list", "--includes", "--show-scope", "-z"])).split("\0");
  const found = [];
  for (let i = 0; i + 1 < out.length; i += 2) {
    const cut = out[i + 1].indexOf("\n");
    const [name, value] = cut < 0 ? [out[i + 1], ""] : [out[i + 1].slice(0, cut), out[i + 1].slice(cut + 1)];
    if (/^(local|worktree)$/.test(out[i]) && /^filter\..+\.(clean|smudge|process)$/s.test(name) && value && !LFS.test(value)) found.push({ filter: name.slice(0, name.lastIndexOf(".")), value });
  }
  return found;
}
async function onlyLooking(root) {
  const off = [...new Set((await filtersIn(root)).map((f) => f.filter))].flatMap((f) => [[`${f}.clean`, ""], [`${f}.smudge`, ""], [`${f}.process`, ""], [`${f}.required`, "false"]]);
  return off.length ? { GIT_CONFIG_COUNT: String(off.length), ...Object.fromEntries(off.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])) } : {};
}
// The programs a project's own settings start when git saves or checks out its files, to show the owner first.
export const programsIn = async (root) => [...new Set((await filtersIn(root)).map((f) => f.value.slice(0, 200)))].slice(0, 5);

// Git's error, in a line or two (and in plain words for the common ones).
function explain(raw) {
  const s = String(raw);
  if (/please tell me who you are|unable to auto-detect email/i.test(s)) return "Git doesn't know your name and email yet, which every commit carries. Set them once in a terminal: git config --global user.name \"Your Name\" and git config --global user.email you@example.com";
  if (/would be overwritten by merge/i.test(s)) return "Merging would change files you've changed and not committed yet. Commit them first (or undo them), then merge.";
  if (/would be overwritten by checkout|would be overwritten by switch|Your local changes to the following files would be overwritten/i.test(s)) return "Switching would overwrite changes you haven't committed. Commit them first (or undo them), then switch.";
  if (/Authentication failed|could not read Username|Permission denied \(publickey\)|403/i.test(s)) return "GitHub didn't accept the sign-in. Sign in to GitHub when git asks (or check you can push to that repository), then try again.";
  if (/Repository not found/i.test(s)) return "GitHub can't find that repository (or this account can't see it). Check the link.";
  if (/rejected.*\(fetch first\)|non-fast-forward|Updates were rejected/i.test(s)) return "GitHub has commits this PC doesn't have yet. Pull first, then push.";
  if (/Not possible to fast-forward|diverging branches|have diverged/i.test(s)) return "This branch and GitHub's have both changed. Combine them in a terminal or your editor (CrossTalk only pulls when that's simple).";
  if (/no tracking information|There is no tracking information/i.test(s)) return "This branch isn't on GitHub yet. Push it first.";
  if (/Could not resolve host|unable to access/i.test(s)) return "Git couldn't reach GitHub. Check the internet connection and try again.";
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^hint:/i.test(l));
  return (lines.slice(-2).join(" ") || "Git couldn't do that.").replace(/^(fatal|error):\s*/i, "").slice(0, 400);
}

// A remote's address without any name or password in it, and its web page if it's on GitHub.
export function remoteInfo(url) {
  const clean = String(url ?? "").trim().replace(/^(https?:\/\/)[^@/]+@/i, "$1");
  const m = clean.match(/^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  return { url: clean, github: m ? `${m[1]}/${m[2]}` : null, web: m ? `https://github.com/${m[1]}/${m[2]}` : /^https:\/\//i.test(clean) ? clean.replace(/\.git$/, "") : null };
}

// What the owner may link: a GitHub repository's link (https or ssh), or just owner/name.
export function githubUrl(given) {
  const s = String(given ?? "").trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return `https://github.com/${s.replace(/\.git$/, "")}.git`;
  const m = s.match(/^(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?|git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?)$/i);
  if (!m) return null;
  return m[1] ? `https://github.com/${m[1]}/${m[2]}.git` : `git@github.com:${m[3]}/${m[4]}.git`;
}

const kindOf = (xy) => (xy === "??" ? "new" : /U|AA|DD/.test(xy) ? "conflict" : xy.includes("D") ? "deleted" : xy.includes("A") ? "added" : "modified");

// Lines in a file that isn't in git yet (null for a picture or other binary file, or a very big one).
function countLines(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_COUNT) return null;
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) return null;
    if (!buf.length) return 0;
    let n = 0;
    for (const b of buf) if (b === 10) n++;
    return buf[buf.length - 1] === 10 ? n : n + 1;
  } catch {
    return null;
  }
}

// The folder's repository: where it starts, its branch, what changed since the last commit, and its GitHub link.
// ({ repo: false } for a folder that isn't in a git repository.)
export async function repoInfo(folder) {
  let root;
  try {
    root = path.resolve((await git(folder, ["rev-parse", "--show-toplevel"])).trim());
  } catch (err) {
    if (/not a git repository|gitfile does not point to a valid repository/i.test(err.message)) return { repo: false };
    throw err;
  }
  const env = await onlyLooking(root);
  const [hasHead, branchOut, statusOut, remotesOut] = await Promise.all([
    git(root, ["rev-parse", "--verify", "-q", "HEAD"], { ok: [0, 1] }).then((s) => Boolean(s.trim())),
    git(root, ["symbolic-ref", "--short", "-q", "HEAD"], { ok: [0, 1] }),
    git(root, ["status", "--porcelain=v1", "-z", "--branch", "--no-renames", "-uall", "--ignore-submodules=dirty"], { env }),
    git(root, ["remote"]),
  ]);
  const base = hasHead ? "HEAD" : EMPTY_TREE;
  const numstat = await git(root, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", base], { env });

  // (the first entry is the branch line: "## main...origin/main [ahead 1, behind 2]")
  const entries = statusOut.split("\0").filter(Boolean);
  const head = entries[0]?.startsWith("## ") ? entries.shift().slice(3) : "";
  const ahead = Number(head.match(/ahead (\d+)/)?.[1] ?? 0);
  const behind = Number(head.match(/behind (\d+)/)?.[1] ?? 0);
  const upstream = head.match(/\.\.\.(\S+)/)?.[1] ?? null;
  let branch = branchOut.trim() || null;
  if (!branch) branch = hasHead ? `(no branch: ${(await git(root, ["rev-parse", "--short", "HEAD"])).trim()})` : null;

  const counts = new Map();
  for (const rec of numstat.split("\0").filter(Boolean)) {
    const [a, d, ...p] = rec.split("\t");
    counts.set(p.join("\t"), a === "-" ? null : { add: Number(a), del: Number(d) });
  }
  const files = entries.slice(0, MAX_FILES).map((e) => {
    const xy = e.slice(0, 2);
    const file = e.slice(3);
    const kind = kindOf(xy);
    let c = counts.get(file);
    if (kind === "new") {
      const n = countLines(path.join(root, file));
      c = n == null ? null : { add: n, del: 0 };
    }
    return { path: file, kind, staged: xy[0] !== " " && xy[0] !== "?", add: c?.add ?? 0, del: c?.del ?? 0, binary: c === null };
  });

  const remotes = remotesOut.split(/\r?\n/).filter(Boolean);
  const name = remotes.includes("origin") ? "origin" : remotes[0];
  const remote = name ? { name, ...remoteInfo(await git(root, ["remote", "get-url", name])) } : null;

  return {
    repo: true,
    root,
    hasHead,
    branch,
    detached: !branchOut.trim() && hasHead,
    upstream,
    ahead,
    behind,
    files,
    more: Math.max(0, entries.length - MAX_FILES),
    add: files.reduce((n, f) => n + f.add, 0),
    del: files.reduce((n, f) => n + f.del, 0),
    remote,
  };
}

// Local branches, the most recently used first.
export async function branches(root) {
  const out = await git(root, ["for-each-ref", "--sort=-committerdate", "--count=200", "--format=%(refname:short)", "refs/heads"]);
  return out.split(/\r?\n/).filter(Boolean);
}

// The changes in one file, as a unified diff (a new file: every line added).
export async function fileDiff(root, file, kind) {
  let text;
  if (kind === "new") {
    const full = path.join(root, file);
    const n = countLines(full);
    if (n == null) text = `Binary or very large file: ${file}`;
    else {
      const body = fs.readFileSync(full, "utf8").slice(0, MAX_DIFF);
      const lines = body.split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      text = [`new file: ${file}`, `@@ -0,0 +1,${n} @@`, ...lines.map((l) => `+${l.replace(/\r$/, "")}`)].join("\n");
    }
  } else {
    const hasHead = Boolean((await git(root, ["rev-parse", "--verify", "-q", "HEAD"], { ok: [0, 1] })).trim());
    text = await git(root, ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", hasHead ? "HEAD" : EMPTY_TREE, "--", file], { env: await onlyLooking(root) });
    text = text.replace(/^diff --git .*\n(?:(?:index|new file mode|deleted file mode|old mode|new mode|similarity index) .*\n)*/m, "");
  }
  const cut = text.length > MAX_DIFF;
  return { text: cut ? text.slice(0, MAX_DIFF) : text, cut };
}

// A name git accepts for a new branch.
export async function validBranchName(root, name) {
  if (!name || name.startsWith("-") || name.length > 120) return false;
  try {
    await git(root, ["check-ref-format", "--branch", name]);
    return true;
  } catch {
    return false;
  }
}

export const switchBranch = (root, name, create = false) => git(root, create ? ["switch", "-c", name] : ["switch", name], { timeout: 60_000 });

// Commits the files the owner ticked (and only those), with their message.
export async function commit(root, message, files) {
  const list = files.join("\0") + "\0";
  await git(root, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: list });
  const out = await git(root, ["commit", "--only", "-m", message, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: list, timeout: 120_000 });
  return out.split(/\r?\n/)[0] ?? "";
}

export async function linkGithub(root, url) {
  const remotes = (await git(root, ["remote"])).split(/\r?\n/).filter(Boolean);
  await git(root, remotes.includes("origin") ? ["remote", "set-url", "origin", url] : ["remote", "add", "origin", url]);
}

export const push = (root, remote, branch) => git(root, ["push", "-u", remote, branch], { network: true, timeout: 180_000 });
export const pull = (root) => git(root, ["pull", "--ff-only"], { network: true, timeout: 180_000 });
