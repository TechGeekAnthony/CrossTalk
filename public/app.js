// CrossTalk's window: shows the chat live (the server sends it whenever anything changes) and sends the user's
// messages. Text is always put on the page as text, never as HTML, so nothing in a message can run in the window.

const secret = document.querySelector('meta[name="crosstalk-secret"]').content;
const $ = (id) => document.getElementById(id);
const log = $("log");
const text = $("text");
let state = null;
let shown = ""; // the last message drawn, to know when to scroll
// The room on screen (remembered between visits), and the last message seen in each room (for the "new" dot).
let current = localStorage.getItem("crosstalk-room") || "general";
const seen = JSON.parse(localStorage.getItem("crosstalk-seen") || "{}");
// (a room that was just made can be picked before the window hears about it, and one deleted elsewhere falls back
// to General: so requests always name room().id, the room actually on screen)
const room = () => state.rooms.find((r) => r.id === current) ?? state.rooms[0];

function el(tag, cls, content) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (content != null) e.textContent = content;
  return e;
}

async function call(route, body) {
  const res = await fetch(route, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": secret },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

// ---------- drawing ----------

const agentById = (id) => state.agents.find((a) => a.id === id);
const time = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// Message text: ```code blocks```, `code` and @mentions picked out; everything else as plain text.
function richText(s) {
  const box = el("div", "text");
  s.split(/```/).forEach((part, i) => {
    if (i % 2) {
      box.append(el("pre", null, part.replace(/^[\w+-]*\n/, "").replace(/\n$/, "")));
      return;
    }
    part.split(/(`[^`\n]+`|@[A-Za-z][\w-]*)/).forEach((bit) => {
      if (/^`[^`\n]+`$/.test(bit)) box.append(el("code", null, bit.slice(1, -1)));
      else if (/^@/.test(bit) && state.agents.some((a) => a.name.toLowerCase() === bit.slice(1).toLowerCase() || ["everyone", "all", "chatgpt", "gpt"].includes(bit.slice(1).toLowerCase()))) box.append(el("span", "mention", bit));
      else if (bit) box.append(document.createTextNode(bit));
    });
  });
  return box;
}

function avatar(name, color, status) {
  const a = el("div", "avatar", name[0]);
  a.style.background = color;
  if (status) a.append(el("span", `dot ${status}`));
  return a;
}

// Pictures show as thumbnails (click for full size); files are links that download; folders show where they are.
const fileUrl = (a) => `/files/${a.id}/${encodeURIComponent(a.name)}`;
const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
function attachmentsView(list) {
  const box = el("div", "attachments");
  for (const a of list) {
    if (a.kind === "picture") {
      const link = el("a", "thumb");
      link.href = fileUrl(a);
      link.target = "_blank";
      link.rel = "noopener";
      link.title = a.name;
      const img = el("img");
      img.src = fileUrl(a);
      img.alt = a.name;
      img.loading = "lazy";
      link.append(img);
      box.append(link);
      if (a.source) {
        // (a picture an AI drew: its original SVG can be downloaded too)
        const svg = el("a", "source", "SVG");
        svg.href = `/files/${a.id}/${encodeURIComponent(a.source)}`;
        svg.title = `Download ${a.source}, the drawing as the AI wrote it`;
        box.append(svg);
      }
    } else if (a.kind === "model") {
      const card = el("div", "file model");
      card.append(el("span", null, `🧊 ${a.name}`), el("span", "size", sizeText(a.size)));
      const view = el("button", "view3d", "View in 3D");
      view.type = "button";
      view.onclick = () => openModel(a);
      const save = el("a", "size", "Download");
      save.href = fileUrl(a);
      card.append(view, save);
      box.append(card);
    } else if (a.kind === "folder") {
      const chip = el("span", "file folder", `📁 ${a.name}`);
      chip.title = `Shared folder: ${a.path}`;
      box.append(chip);
    } else {
      const link = el("a", "file", `📄 ${a.name}`);
      link.href = fileUrl(a);
      link.title = `${a.name} (${sizeText(a.size)}), click to download`;
      link.append(el("span", "size", sizeText(a.size)));
      box.append(link);
    }
  }
  return box;
}

function drawMessages() {
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const messages = room().messages;
  log.replaceChildren();
  if (!messages.length) {
    const empty = el("div", "empty");
    empty.append(el("h2", null, "Start the conversation"));
    empty.append(el("p", null, "Write to everyone and each AI answers if it has something to add, or @mention one (like @Claude or @Codex) to talk to just that AI. AIs can @mention each other too."));
    log.append(empty);
    return;
  }
  for (const m of messages) {
    if (m.from === "system") {
      const note = el("div", "msg system", m.text);
      note.dataset.id = m.id;
      log.append(note);
      continue;
    }
    const a = m.from === "owner" ? { name: "You", color: "#7c8cff" } : agentById(m.from) ?? { name: m.from, color: "#888" };
    const row = el("div", `msg ${m.from === "owner" ? "owner" : "ai"}`);
    const body = el("div", "body");
    const meta = el("div", "meta");
    const name = el("span", "name", a.name);
    if (m.from !== "owner") name.style.color = a.color;
    meta.append(name, el("span", "time", time(m.at)));
    if (m.from !== "owner" && m.text) {
      const say = el("button", `speak${speaking === m.id ? " on" : ""}`, speaking === m.id ? "■" : "🔊");
      say.type = "button";
      say.title = speaking === m.id ? "Stop reading" : "Read this aloud";
      say.onclick = () => (speaking === m.id ? stopSpeaking() : speak([{ id: m.id, text: m.text, from: m.from }]));
      meta.append(say);
    }
    body.append(meta);
    if (m.text) body.append(richText(m.text));
    if (m.attachments?.length) body.append(attachmentsView(m.attachments));
    row.dataset.id = m.id;
    row.append(avatar(a.name, a.color), body);
    log.append(row);
  }
  const last = messages.at(-1).id;
  if (atBottom || last !== shown) log.scrollTop = log.scrollHeight;
  shown = last;
  if (seen[room().id] !== last) {
    seen[room().id] = last;
    localStorage.setItem("crosstalk-seen", JSON.stringify(seen));
  }
}

const STATUS = {
  ready: "Ready",
  thinking: "Thinking…",
  compacting: "Compacting…",
  error: "Had a problem",
  missing: "Not connected",
  signin: "Needs sign-in",
  installing: "Installing…",
  checking: "Checking…",
  "signing-in": "Sign in in your browser…",
  soon: "Coming later",
};
const BUSY = new Set(["installing", "checking", "signing-in"]);
const NEEDS_CONNECT = new Set(["missing", "signin"]);
const usable = (a) => !NEEDS_CONNECT.has(a.status) && !BUSY.has(a.status) && a.status !== "soon";

// An AI's state in the room on screen: thinking or had a problem here, else its own state (ready, needs sign-in…).
const statusHere = (a) => (a.status === "ready" ? room().activity[a.id] ?? "ready" : a.status);

function drawRooms() {
  const list = $("rooms");
  list.replaceChildren();
  for (const r of state.rooms) {
    const li = el("li", `room${r.id === room().id ? " on" : ""}`);
    li.append(el("span", "room-icon", r.folder ? "📁" : "#"), el("span", "room-label", r.name));
    const busy = Object.values(r.activity).includes("thinking");
    const fresh = r.id !== room().id && r.messages.length && seen[r.id] !== r.messages.at(-1).id;
    if (busy) li.append(el("span", "dot thinking"));
    else if (fresh) li.append(el("span", "new-dot"));
    li.title = r.folder ?? r.name;
    li.onclick = () => openRoom(r.id);
    list.append(li);
  }
  const r = room();
  $("room-name").textContent = r.name;
  $("room-info").textContent = [r.folder, r.claudeFrom && `Claude carried on "${r.claudeFrom}"`].filter(Boolean).join(" · ");
  $("delete-room").hidden = r.id === "general";
}

function openRoom(id) {
  current = id;
  localStorage.setItem("crosstalk-room", id);
  shown = "";
  draw();
  text.focus();
}

function drawAgents() {
  const list = $("agents");
  list.replaceChildren();
  for (const a of state.agents) {
    const muted = room().muted?.includes(a.id);
    const li = el("li", `agent${usable(a) ? "" : " dim"}${muted && usable(a) ? " muted" : ""}`);
    const who = el("div", "who");
    const here = statusHere(a);
    who.append(el("span", null, a.name), el("span", "state", `${a.maker} · ${STATUS[here] ?? here}`));
    if (usable(a) && !muted && room().quiet?.includes(a.id)) who.append(el("span", "only-at", "Answers only when @mentioned"));
    const high = usable(a) && highest(a.id);
    if (high && high.used >= state.settings.alerts.at) who.append(el("span", "limit-warn", `⚠ ${high.used}% of its ${high.name} limit used`));
    const choice = room()?.choices?.[a.id];
    if (usable(a) && choice) who.append(el("span", "choice", choice));
    let compact = null;
    if (usable(a) && room().compactable?.includes(a.id) && here === "ready") {
      compact = el("button", "compact", "Compact");
      compact.type = "button";
      compact.title = `Ask ${a.name} for a summary of its conversation in this room, then carry on from that (frees up its context window)`;
      compact.onclick = (e) => {
        e.stopPropagation();
        compactNow(a.id);
      };
    }
    if (usable(a)) who.append(...contextMeter(a, compact));
    // (in a room where writing code is on, what each one can do there)
    const reads = room().coding ? (a.codes ? "Writes code in its own copy of this project" : "Reads and reviews the code (can't write it)") : a.reads;
    if (usable(a) && reads) who.append(el("span", "reads", reads));
    li.append(avatar(a.name, a.color, BUSY.has(here) || here === "compacting" ? "thinking" : here), who);

    if (a.status === "soon") li.title = `${a.name} can join in a later version of CrossTalk`;
    else if (NEEDS_CONNECT.has(a.status) || a.error) {
      const b = el("button", "connect", a.error ? "Try again" : "Connect");
      b.type = "button";
      b.title = a.status === "missing" ? `Installs ${a.name}'s official app, then opens its sign-in page` : `Opens ${a.name}'s sign-in page`;
      b.onclick = (e) => {
        e.stopPropagation();
        call("/api/connect", { id: a.id }).catch((err) => alert(err.message));
      };
      li.append(b);
    } else if (usable(a)) {
      li.title = `Click to choose ${a.name}'s model and effort`;
      li.onclick = () => openAgent(a);
    }
    list.append(li);
    if (a.error) {
      const help = el("li", "connect-error", a.error);
      if (a.install) {
        const how = el("details");
        how.append(el("summary", null, "Set it up by hand instead"), el("code", null, a.install), el("code", null, a.login));
        help.append(how);
      }
      list.append(help);
    }
    if (a.status === "signing-in") list.append(el("li", "connect-note", `A sign-in page for ${a.maker} opened in your browser. Sign in there, then come back.`));
  }
  const chips = $("chips");
  chips.replaceChildren();
  for (const a of state.agents.filter((a) => usable(a) && !room().muted?.includes(a.id))) {
    const c = el("button", "chip", `@${a.name}`);
    c.type = "button";
    c.onclick = () => mention(a.name);
    chips.append(c);
  }
  const thinking = state.agents.filter((a) => statusHere(a) === "thinking").map((a) => a.name);
  $("typing").textContent = thinking.length ? `${thinking.join(" and ")} ${thinking.length > 1 ? "are" : "is"} thinking…` : "";
  const sharedList = $("shared");
  sharedList.replaceChildren();
  const shared = room().shared;
  for (const f of shared) {
    const li = el("li", null, `📁 ${f.name}`);
    li.title = f.path;
    const x = el("button", "unshare", "×");
    x.type = "button";
    x.title = `Stop sharing ${f.path}`;
    x.onclick = () => call("/api/unshare", { room: room().id, path: f.path }).catch((err) => alert(err.message));
    li.append(x);
    sharedList.append(li);
  }
  $("shared-box").hidden = !shared.length;
  const many = room().compactable ?? [];
  $("compact-all").hidden = !many.length || state.paused;
  $("compact-all").textContent = many.length > 1 ? `Compact all AIs here (${many.length})` : "Compact the AI here";
  const pause = $("pause");
  pause.textContent = state.paused ? "Paused: click to resume" : "Pause all AIs";
  pause.classList.toggle("on", state.paused);
}

// ---------- tokens and context ----------

const tokens = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M` : n >= 10_000 ? `${Math.round(n / 1000)}K` : n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K` : String(n));
// (how full an AI's conversation in this room is, as a bar when its window is known, and the tokens it's used here)
function contextMeter(a, compact) {
  const u = room().usage?.[a.id];
  if (!u?.runs) {
    if (!compact) return [];
    const line = el("span", "context");
    line.append(compact);
    return [line];
  }
  const used = u.in + u.out;
  const line = el("span", "context");
  if (u.context && u.window) {
    const pct = Math.min(100, Math.round((u.context / u.window) * 100));
    const bar = el("span", `bar${pct >= 80 ? " full" : pct >= 50 ? " half" : ""}`);
    const fill = el("span");
    fill.style.width = `${Math.max(2, pct)}%`;
    bar.append(fill);
    line.append(bar, `${tokens(u.context)} / ${tokens(u.window)}`);
    line.title = `${a.name}'s conversation in this room is about ${pct}% of its context window (${u.context.toLocaleString()} of ${u.window.toLocaleString()} tokens). It has used ${used.toLocaleString()} tokens here in all, over ${u.runs} answer${u.runs === 1 ? "" : "s"}.`;
  } else {
    line.append(u.context ? `${tokens(u.context)} context` : `${tokens(used)} used`);
    line.title = `${a.name} has used ${used.toLocaleString()} tokens in this room, over ${u.runs} answer${u.runs === 1 ? "" : "s"}.${u.context ? ` Its conversation here is about ${u.context.toLocaleString()} tokens; ${a.name}'s tool doesn't say how big its context window is.` : ""}`;
  }
  if (compact) line.append(compact);
  return [line];
}
function usageText(a) {
  const u = room().usage?.[a.id];
  if (!u?.runs) return `${a.name} hasn't answered in this room yet.`;
  const parts = [`${(u.in + u.out).toLocaleString()} tokens used over ${u.runs} answer${u.runs === 1 ? "" : "s"} (${u.in.toLocaleString()} read, ${u.out.toLocaleString()} written).`];
  if (u.context && u.window) parts.push(`Its conversation is about ${u.context.toLocaleString()} tokens, ${Math.round((u.context / u.window) * 100)}% of its ${tokens(u.window)} context window.`);
  else if (u.context) parts.push(`Its conversation is about ${u.context.toLocaleString()} tokens (${a.name}'s tool doesn't say how big its window is).`);
  return parts.join(" ");
}
function compactNow(id) {
  return call("/api/compact", { room: room().id, ...(id ? { id } : {}) }).catch((err) => alert(err.message));
}
$("compact-all").onclick = () => compactNow();

function mention(name) {
  const at = `@${name} `;
  if (!text.value.includes(at)) text.value = (text.value && !text.value.endsWith(" ") ? text.value + " " : text.value) + at;
  text.focus();
  grow();
}

// ---------- live updates and sending ----------

function draw() {
  drawRooms();
  drawAgents();
  drawMessages();
  drawVoice();
  drawUpdates();
  drawRulesButton();
  if (!$("files-panel").hidden) loadFiles();
  if (!$("project-panel").hidden) {
    if (projectFor !== room().id) loadProject();
    else {
      drawMemory();
      // (while AIs write code here, what they've done is looked at again as they answer)
      if (!projectBusy && projectWatch(room()) !== projectKey) loadProject();
    }
  }
  if ($("settings-dialog").open) drawSettingsLive();
  checkAlerts();
  readNew();
}

// ---------- the 3D viewer ----------

let closeModel = null;
async function openModel(a) {
  const dialog = $("model-dialog");
  $("model-name").textContent = a.name;
  $("model-download").href = fileUrl(a);
  $("model-note").textContent = "Loading…";
  dialog.showModal();
  try {
    const { showModel } = await import("/viewer.js");
    closeModel?.();
    closeModel = await showModel($("model-view"), fileUrl(a), a.name);
    $("model-note").textContent = "Drag to turn · scroll to zoom · right-drag to move";
  } catch (err) {
    $("model-note").textContent = `Couldn't show this model: ${err.message}`;
  }
}
$("model-close").onclick = () => $("model-dialog").close();
$("model-dialog").addEventListener("close", () => {
  closeModel?.();
  closeModel = null;
});

// ---------- the Files panel: everything shared in the chats, with filters ----------

const DOCS = /\.(pdf|docx?|odt|rtf|txt|md|xlsx?|ods|csv|pptx?|odp)$/i;
const CODE = /\.(m?js|cjs|ts|tsx|jsx|py|html?|css|json|java|c|cpp|h|hpp|cs|go|rs|sh|ps1|bat|sql|xml|ya?ml|toml|rb|php|swift|kt|lua|r)$/i;
const typeOf = (a) => (a.kind === "picture" ? "pictures" : a.kind === "model" ? "models" : a.kind === "folder" ? "folders" : DOCS.test(a.name) ? "documents" : CODE.test(a.name) ? "code" : "other");
const ICON = { models: "🧊", folders: "📁", documents: "📄", code: "🧾", other: "📦" };
let allFiles = [];
let filesLoading = null;

async function loadFiles() {
  filesLoading ??= fetch("/api/files")
    .then((r) => r.json())
    .then((d) => {
      allFiles = d.files;
      drawFiles();
    })
    .catch(() => {})
    .finally(() => (filesLoading = null));
}

function drawFiles() {
  // (who can be picked: you, the AIs as a group, and each AI that has shared something)
  const who = $("files-who");
  const keep = who.value;
  const people = [...new Set(allFiles.map((f) => f.from))].filter((p) => p !== "owner" && p !== "system");
  who.replaceChildren(...[["all", "Everyone"], ["owner", "You"], ["ais", "All AIs"], ...people.map((p) => [p, agentById(p)?.name ?? p])].map(([v, t]) => Object.assign(el("option", null, t), { value: v })));
  who.value = [...who.options].some((o) => o.value === keep) ? keep : "all";

  const q = $("files-search").value.trim().toLowerCase();
  const type = $("files-type").value;
  const here = $("files-scope").value === "room";
  const list = allFiles.filter(
    (f) =>
      (!here || f.room === room().id) &&
      (type === "all" || typeOf(f) === type) &&
      (who.value === "all" || (who.value === "ais" ? !["owner", "system"].includes(f.from) : f.from === who.value)) &&
      (!q || `${f.name} ${f.path ?? ""} ${f.source ?? ""}`.toLowerCase().includes(q)),
  );
  const box = $("files-list");
  box.replaceChildren();
  $("files-count").textContent = `${list.length} ${list.length === 1 ? "item" : "items"}`;
  if (!list.length) box.append(el("p", "files-empty", allFiles.length ? "Nothing matches these filters." : "Pictures, 3D models and files shared in the chat show up here."));
  for (const f of list) {
    const item = el("div", "file-item");
    const thumb = el("div", "file-thumb");
    if (f.kind === "picture") {
      const img = el("img");
      img.src = fileUrl(f);
      img.alt = "";
      img.loading = "lazy";
      thumb.append(img);
    } else thumb.textContent = ICON[typeOf(f)];
    const info = el("div", "file-info");
    const by = f.from === "owner" ? "You" : agentById(f.from)?.name ?? f.from;
    info.append(el("div", "file-name", f.name), el("div", "file-meta", `${by} · ${new Date(f.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}${here ? "" : ` · ${f.roomName}`}${f.size ? ` · ${sizeText(f.size)}` : ""}`));
    const actions = el("div", "file-actions");
    const action = (label, fn) => {
      const b = el("button", null, label);
      b.type = "button";
      b.onclick = fn;
      actions.append(b);
    };
    if (f.kind === "model") action("View in 3D", () => openModel(f));
    else if (f.kind === "picture") action("Open", () => window.open(fileUrl(f), "_blank", "noopener"));
    if (f.kind !== "folder") action("Download", () => {
      const a = el("a");
      a.href = fileUrl(f);
      a.download = f.name;
      a.click();
    });
    action("Show in chat", () => showInChat(f));
    info.append(actions);
    item.append(thumb, info);
    item.title = f.path ?? f.name;
    box.append(item);
  }
}

function showInChat(f) {
  if (f.room !== room().id) openRoom(f.room);
  requestAnimationFrame(() => {
    const row = log.querySelector(`[data-id="${f.message}"]`);
    if (!row) return alert("That message is too far back to show here.");
    row.scrollIntoView({ behavior: "smooth", block: "center" });
    row.classList.add("flash");
    setTimeout(() => row.classList.remove("flash"), 1800);
  });
}

$("files-button").onclick = () => {
  showPanel("files-panel");
  if (!$("files-panel").hidden) loadFiles();
};
$("files-close").onclick = () => $("files-button").click();
for (const id of ["files-search", "files-type", "files-who", "files-scope"]) $(id).addEventListener("input", drawFiles);

// ---------- the Project panel: the room's code (what changed, branches, GitHub), its instructions and memory ----------

let project = null; // what the server said about the room's folder: { folders, folder, info }
let projectFor = null; // (the room it's about)
let projectBranches = [];
let projectBusy = "";
let projectFolder = null; // (the folder picked when the room has more than one)
let projectSeq = 0;
const KIND = { modified: ["M", "Changed"], added: ["A", "Added"], new: ["N", "New file"], deleted: ["D", "Deleted"], conflict: ["!", "Conflict: needs fixing"] };
const SECRETISH = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa)|credentials?(\.\w+)?|secrets?(\.\w+)?)$/i;

let projectKey = "";
const projectWatch = (r) => (r.coding ? `${r.id}|${JSON.stringify(r.activity)}|${r.messages.length}` : `${r.id}|off`);
async function loadProject() {
  const seq = ++projectSeq;
  const id = room().id;
  projectKey = projectWatch(room());
  if (projectFor !== id) (project = null), (projectFolder = null);
  projectFor = id;
  $("project-status").textContent = "Looking…";
  try {
    const data = await call("/api/project", { room: id, folder: projectFolder });
    let names = [];
    if (data.info?.repo) names = (await call("/api/project/branches", { room: id, folder: data.folder }).catch(() => ({ branches: [] }))).branches;
    if (seq !== projectSeq) return;
    project = data;
    projectFolder = data.folder ?? null;
    projectBranches = names;
    $("project-status").textContent = "";
  } catch (err) {
    if (seq !== projectSeq) return;
    project = { error: err.message };
    $("project-status").textContent = "";
  }
  drawProject();
}

// A button's work: shows what's happening, then the panel as it is after.
async function projectDo(label, route, body, after) {
  if (projectBusy) return;
  projectBusy = label;
  drawProject();
  try {
    const out = await call(`/api/project/${route}`, { room: room().id, folder: projectFolder, ...body });
    if (out.info) project.info = out.info;
    if (out.coding) project.coding = out.coding;
    after?.(out);
    projectBusy = "";
    await loadProject();
  } catch (err) {
    projectBusy = "";
    drawProject();
    alert(err.message);
  }
}

const pButton = (label, fn, cls = "p-small") => {
  const b = el("button", cls, label);
  b.type = "button";
  b.onclick = fn;
  b.disabled = Boolean(projectBusy);
  return b;
};
const pSection = (title, ...right) => {
  const s = el("section", "p-section");
  const t = el("div", "p-title");
  t.append(el("span", null, title), ...right);
  s.append(t);
  return s;
};

function drawProject() {
  const box = $("project-code");
  box.replaceChildren();
  drawMemory();
  $("project-status").textContent = projectBusy ? `${projectBusy}…` : $("project-status").textContent === "Looking…" ? "Looking…" : "";
  if (!project) return;
  if (project.error) return box.append(el("p", "p-note error", project.error));
  if (!project.folders?.length) {
    const s = pSection("Code");
    s.append(el("p", "p-hint", "This room has no project folder. Make a project room (+ New room, then choose a folder), or share a folder here with +. If it's a git repository, its changes, branches and GitHub link show up here."));
    return box.append(s);
  }

  // Folder (a pick when the room has more than one)
  const where = pSection("Folder");
  if (project.folders.length > 1) {
    const pick = el("select", "p-select");
    for (const f of project.folders) pick.append(Object.assign(el("option", null, f.name), { value: f.path, title: f.path }));
    pick.value = project.folder;
    pick.onchange = () => {
      projectFolder = pick.value;
      loadProject();
    };
    where.append(pick);
  } else where.append(el("div", "p-strong", project.folders[0].name));
  const info = project.info;
  where.append(el("div", "p-hint p-path", info?.repo ? info.root : project.folder));
  box.append(where);
  if (!info?.repo) {
    where.append(el("p", "p-hint", "This folder isn't a git repository, so there are no changes or branches to show. (Git keeps track of what changes in a folder: start it there with git init.)"));
    return;
  }

  // Branch
  const br = pSection("Branch");
  const row = el("div", "p-row");
  const sel = el("select", "p-select");
  const names = projectBranches.length ? projectBranches : info.branch ? [info.branch] : [];
  if (info.detached || !info.branch) sel.append(Object.assign(el("option", null, info.branch ?? "No commits yet"), { value: "" }));
  for (const n of names) sel.append(Object.assign(el("option", null, n), { value: n }));
  sel.value = info.detached ? "" : info.branch ?? "";
  sel.disabled = Boolean(projectBusy) || !info.hasHead;
  sel.title = "Switch to another branch";
  sel.onchange = () => {
    if (!sel.value || sel.value === info.branch) return;
    projectDo(`Switching to ${sel.value}`, "switch", { branch: sel.value });
  };
  const newBranch = pButton("New branch", () => {
    form.hidden = !form.hidden;
    if (!form.hidden) input.focus();
  });
  newBranch.disabled ||= !info.hasHead;
  row.append(sel, newBranch);
  const form = el("form", "p-row");
  form.hidden = true;
  const input = el("input", "p-input");
  input.placeholder = "New branch name, like fix/login";
  input.maxLength = 120;
  const make = el("button", "p-small", "Create");
  make.type = "submit";
  form.append(input, make);
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (name) projectDo(`Making ${name}`, "switch", { branch: name, create: true });
  };
  br.append(row, form);
  const sync = !info.remote ? "" : !info.upstream ? "This branch isn't on GitHub yet." : info.ahead || info.behind ? [info.ahead && `${info.ahead} commit${info.ahead === 1 ? "" : "s"} to push`, info.behind && `${info.behind} to pull`].filter(Boolean).join(" · ") : `Up to date with ${info.upstream} (as of the last push or pull).`;
  if (sync) br.append(el("p", "p-hint", sync));
  box.append(br);

  // GitHub
  const gh = pSection("GitHub");
  if (info.remote) {
    const link = el("a", "p-link", info.remote.github ?? info.remote.url);
    if (info.remote.web) {
      link.href = info.remote.web;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.title = "Open it in your browser";
    }
    const acts = el("div", "p-row");
    acts.append(
      pButton(info.ahead ? `Push (${info.ahead})` : "Push", () => projectDo("Pushing", "push", {})),
      pButton(info.behind ? `Pull (${info.behind})` : "Pull", () => projectDo("Pulling", "pull", {})),
      pButton("Change link", () => (linkForm.hidden = !linkForm.hidden)),
    );
    gh.append(link, acts);
  } else gh.append(el("p", "p-hint", "Not linked. Make the repository on github.com first (it can be empty), then paste its link here."));
  const linkForm = el("form", "p-row");
  linkForm.hidden = Boolean(info.remote);
  const linkInput = el("input", "p-input");
  linkInput.placeholder = "https://github.com/you/project or you/project";
  const linkGo = el("button", "p-small", "Link");
  linkGo.type = "submit";
  linkForm.append(linkInput, linkGo);
  linkForm.onsubmit = (e) => {
    e.preventDefault();
    if (linkInput.value.trim()) projectDo("Linking", "link", { url: linkInput.value.trim() });
  };
  gh.append(linkForm, el("p", "p-hint", "Push and Pull use git's own GitHub sign-in (it may open a sign-in window the first time). CrossTalk never sees or keeps your GitHub password."));
  box.append(gh);

  // Changes
  const counts = el("span", "p-counts");
  if (info.files.length) counts.append(el("span", "p-add", `+${info.add.toLocaleString()}`), el("span", "p-del", `−${info.del.toLocaleString()}`));
  const commitButton = pButton("Commit…", openCommit);
  commitButton.disabled ||= !info.files.length || !info.branch;
  const ch = pSection("Changes", counts, commitButton);
  if (!info.files.length) ch.append(el("p", "p-hint", info.hasHead ? "Nothing changed since the last commit." : "No files yet."));
  const list = el("div", "p-files");
  for (const f of info.files) {
    const item = el("button", "p-file");
    item.type = "button";
    const [letter, what] = KIND[f.kind];
    const badge = el("span", `p-kind k-${f.kind}`, letter);
    badge.title = what;
    const slash = f.path.lastIndexOf("/");
    const name = el("span", "p-name");
    name.append(el("span", "p-dir", f.path.slice(0, slash + 1)), f.path.slice(slash + 1));
    const nums = el("span", "p-counts");
    if (f.binary) nums.append(el("span", "p-hint", "binary"));
    else nums.append(el("span", "p-add", `+${f.add}`), el("span", "p-del", `−${f.del}`));
    item.append(badge, name, nums);
    item.title = `${what}: ${f.path}`;
    item.onclick = () => openDiff(f);
    list.append(item);
  }
  if (info.more) list.append(el("p", "p-hint", `…and ${info.more} more files.`));
  ch.append(list);
  box.append(ch);
  drawCoding(box, info);
}

// The AIs writing code: on or off, and each AI's branch (what it changed; merge it, or bring your newest work into it).
const openAi = new Set(); // (AIs whose changed files are shown)
function drawCoding(box, info) {
  const c = project.coding;
  if (!c) return;
  const sec = pSection("AIs writing code");
  const names = c.writers.map((w) => w.name).join(" and ");
  const toggle = el("label", "p-toggle");
  const tick = el("input");
  tick.type = "checkbox";
  tick.checked = c.on;
  tick.disabled = Boolean(projectBusy) || !c.possible;
  tick.onchange = () => projectDo(tick.checked ? "Turning it on" : "Turning it off", "coding", { on: tick.checked });
  toggle.append(tick, el("span", null, `Let ${names} write code here, each on its own branch`));
  sec.append(toggle);
  const base = info.branch && !info.detached ? info.branch : null;
  sec.append(
    el(
      "p",
      "p-hint",
      !c.possible
        ? "Make a first commit in this project, then this can be turned on (each AI's copy starts from it)."
        : `Each gets its own copy of this project and can change only that copy. Nothing reaches ${base ?? "your branch"} until you merge it here. ${c.readers.join(" and ")} can read their work and review it, but can't write code yet (their tools can't be kept to one folder).`,
    ),
  );
  if (c.on && !c.ais.length) sec.append(el("p", "p-hint", "Their copies are made the first time each one answers here."));
  for (const a of c.ais) {
    const card = el("div", "ai-card");
    const head = el("div", "ai-head");
    const who = el("div", "ai-who");
    who.append(el("strong", null, a.name), el("span", "p-hint", a.branch));
    const w = a.work;
    const counts = el("span", "p-counts");
    if (w?.files.length) counts.append(el("span", "p-add", `+${w.add}`), el("span", "p-del", `−${w.del}`));
    head.append(who, counts);
    card.append(head);
    const status = a.busy ? `${a.name} is working on it now…` : !w ? "Switch your folder to a branch to compare." : w.ahead ? `${w.ahead} commit${w.ahead === 1 ? "" : "s"}, ${w.files.length} file${w.files.length === 1 ? "" : "s"} changed${w.behind ? ` · ${base} has ${w.behind} newer commit${w.behind === 1 ? "" : "s"} it doesn't have` : ""}` : w.behind ? `Nothing new from ${a.name} · ${base} has ${w.behind} newer commit${w.behind === 1 ? "" : "s"} it doesn't have` : "Nothing new yet.";
    card.append(el("p", "p-hint", status));
    const acts = el("div", "p-row p-wrap");
    const merge = pButton(`Merge into ${base ?? "your branch"}`, () => {
      if (!confirm(`Merge ${a.name}'s work (${a.branch}: ${w.files.length} file${w.files.length === 1 ? "" : "s"}, +${w.add} −${w.del}) into ${base}?`)) return;
      projectDo(`Merging ${a.name}'s work`, "merge", { agent: a.id }, () => toast(`Merged ${a.name}'s work into ${base}.`));
    }, "p-small p-primary");
    merge.disabled ||= !w?.ahead || a.busy || !base;
    const update = pButton(`Update from ${base ?? "your branch"}`, () => projectDo(`Updating ${a.name}'s copy`, "update", { agent: a.id }, () => toast(`${a.name}'s copy has your newest work.`)));
    update.disabled ||= !w?.behind || a.busy || !base;
    update.title = `Bring ${base ?? "your branch"}'s newest work (like another AI's merged work) into ${a.name}'s copy`;
    const show = pButton(openAi.has(a.id) ? "Hide changes" : "Changes", () => {
      openAi.has(a.id) ? openAi.delete(a.id) : openAi.add(a.id);
      drawProject();
    });
    show.disabled ||= !w?.files.length;
    acts.append(show, merge, update);
    card.append(acts);
    if (openAi.has(a.id) && w?.files.length) {
      const files = el("div", "p-files");
      for (const f of w.files) {
        const item = el("button", "p-file");
        item.type = "button";
        const slash = f.path.lastIndexOf("/");
        const name = el("span", "p-name");
        name.append(el("span", "p-dir", f.path.slice(0, slash + 1)), f.path.slice(slash + 1));
        const nums = el("span", "p-counts");
        if (f.binary) nums.append(el("span", "p-hint", "binary"));
        else nums.append(el("span", "p-add", `+${f.add}`), el("span", "p-del", `−${f.del}`));
        item.append(name, nums);
        item.onclick = () => openDiff({ ...f, kind: "modified" }, a);
        files.append(item);
      }
      card.append(files);
    }
    sec.append(card);
  }
  box.append(sec);
}

function drawMemory() {
  const r = room();
  $("p-rules-text").textContent = r.instructions?.trim() ? r.instructions.trim() : "None for this room. (Instructions for every AI, and for each one, are in Settings.)";
  const list = $("memory-list");
  list.replaceChildren();
  const groups = [["This room", "room", r.memory ?? []], ["Every room", "all", state.memory ?? []]];
  let total = 0;
  for (const [title, scope, notes] of groups) {
    if (!notes.length) continue;
    total += notes.length;
    list.append(el("div", "memory-group", title));
    for (const n of notes) {
      const row = el("div", "memory-note");
      const by = n.by === "owner" ? "You" : agentById(n.by)?.name ?? n.by;
      const body = el("div", "memory-body");
      body.append(el("div", null, n.text), el("div", "p-hint", `${by} · ${new Date(n.at).toLocaleDateString([], { dateStyle: "medium" })}`));
      const x = el("button", "unshare", "×");
      x.type = "button";
      x.title = "Remove this note";
      x.onclick = () => call("/api/memory", { room: r.id, scope, action: "remove", id: n.id }).catch((err) => alert(err.message));
      row.append(body, x);
      list.append(row);
    }
  }
  if (!total) list.append(el("p", "p-hint", "No notes yet."));
  $("memory-count").textContent = total ? `${total} note${total === 1 ? "" : "s"}` : "";
}
$("memory-form").onsubmit = (e) => {
  e.preventDefault();
  const t = $("memory-text");
  if (!t.value.trim()) return;
  call("/api/memory", { room: room().id, scope: $("memory-scope").value, action: "add", text: t.value })
    .then(() => (t.value = ""))
    .catch((err) => alert(err.message));
};
$("p-rules").onclick = () => $("room-rules").click();

// One file's changes: removed lines in red, added in green, with line numbers on both sides.
async function openDiff(f, ai = null) {
  $("diff-name").textContent = ai ? `${f.path} · ${ai.name}'s branch` : f.path;
  $("diff-note").textContent = "Loading…";
  const view = $("diff-view");
  view.replaceChildren();
  $("diff-dialog").showModal();
  let d;
  try {
    d = await call(ai ? "/api/project/ai-diff" : "/api/project/diff", { room: room().id, folder: projectFolder, file: f.path, ...(ai ? { agent: ai.id } : {}) });
  } catch (err) {
    $("diff-note").textContent = err.message;
    return;
  }
  $("diff-note").textContent = `${ai ? `Compared with ${project.info.branch}` : KIND[f.kind][1]} · ${f.binary ? "binary" : `+${f.add} −${f.del}`}${d.cut ? " · too long to show it all" : ""}`;
  let a = 0;
  let b = 0;
  const rows = document.createDocumentFragment();
  for (const line of d.text.replace(/\n$/, "").split("\n")) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
    let cls = "ctx";
    let left = "";
    let right = "";
    if (hunk) {
      a = Number(hunk[1]);
      b = Number(hunk[2]);
      cls = "hunk";
    } else if (/^(\+\+\+|---) |^new file: |^Binary|^\\ No newline/.test(line)) cls = "meta";
    else if (line.startsWith("+")) (cls = "add"), (right = b++);
    else if (line.startsWith("-")) (cls = "del"), (left = a++);
    else (left = a++), (right = b++);
    const row = el("div", `d-row d-${cls}`);
    row.append(el("span", "d-num", left === "" ? "" : String(left)), el("span", "d-num", right === "" ? "" : String(right)), el("span", "d-text", cls === "hunk" || cls === "meta" ? line : line.slice(1) || " "));
    rows.append(row);
  }
  view.append(rows);
}
$("diff-close").onclick = () => $("diff-dialog").close();

function openCommit() {
  const info = project?.info;
  if (!info?.files.length) return;
  $("commit-branch").textContent = info.branch;
  $("commit-error").hidden = true;
  const box = $("commit-files");
  box.replaceChildren();
  for (const f of info.files) {
    const label = el("label", "commit-file");
    const tick = el("input");
    tick.type = "checkbox";
    tick.value = f.path;
    const secret = SECRETISH.test(f.path);
    tick.checked = !secret;
    label.append(tick, el("span", `p-kind k-${f.kind}`, KIND[f.kind][0]), el("span", "p-name", f.path));
    if (secret) label.append(el("span", "p-warn", "may hold a password or key: left out"));
    box.append(label);
  }
  $("commit-dialog").showModal();
  $("commit-message").focus();
}
$("commit-all").onclick = () => $("commit-files").querySelectorAll("input").forEach((t) => (t.checked = true));
$("commit-cancel").onclick = () => $("commit-dialog").close();
$("commit-form").onsubmit = async (e) => {
  e.preventDefault();
  const files = [...$("commit-files").querySelectorAll("input:checked")].map((t) => t.value);
  const message = $("commit-message").value.trim();
  const err = $("commit-error");
  err.hidden = true;
  $("commit-go").disabled = true;
  try {
    const out = await call("/api/project/commit", { room: room().id, folder: projectFolder, message, files });
    $("commit-dialog").close();
    $("commit-message").value = "";
    const done = String(out.done ?? "").match(/^\[(\S+)[^\]]*\]\s*(.*)/);
    toast(done ? `Committed to ${done[1]}: ${done[2]}` : `Committed: ${message.split("\n")[0]}`);
    project.info = out.info;
    loadProject();
  } catch (x) {
    err.textContent = x.message;
    err.hidden = false;
  } finally {
    $("commit-go").disabled = false;
  }
};

function showPanel(which) {
  for (const [panel, button] of [["files-panel", "files-button"], ["project-panel", "project-button"], ["search-panel", null]]) {
    const on = panel === which && $(panel).hidden;
    if (panel === which || !$(panel).hidden) $(panel).hidden = !on;
    if (button) $(button).classList.toggle("on", !$(panel).hidden);
  }
}
$("project-button").onclick = () => {
  showPanel("project-panel");
  if ($("project-panel").hidden) return;
  drawMemory();
  loadProject();
};
$("project-close").onclick = () => $("project-button").click();
// (while a panel is open, the chat makes room for it, so what's being typed stays in view)
const PANELS = ["files-panel", "project-panel", "search-panel"];
function makeRoom() {
  const open = PANELS.map($).find((p) => !p.hidden);
  const main = document.querySelector(".main");
  if (open) {
    main.dataset.panel = open.id;
    main.style.setProperty("--panel-w", `${open.offsetWidth}px`);
    main.style.setProperty("--composer-h", `${$("composer").offsetHeight}px`);
  } else delete main.dataset.panel;
}
const watchPanels = new MutationObserver(makeRoom);
for (const id of PANELS) watchPanels.observe($(id), { attributes: true, attributeFilter: ["hidden"] });
window.addEventListener("resize", makeRoom);
new ResizeObserver(makeRoom).observe($("composer")); // (the box grows as you type more lines)
$("project-refresh").onclick = () => loadProject();
// (looking again when the window comes back: the owner may have changed files or committed in their editor)
window.addEventListener("focus", () => {
  if (!$("project-panel").hidden && !projectBusy) loadProject();
});

// ---------- settings and updates ----------

let laterFor = null; // (the version whose update notice the user hid, until CrossTalk opens again)
function drawUpdates() {
  const u = state.updates;
  $("version").textContent = `version ${state.version}`;
  // (a small notice next to Feedback; CrossTalk never restarts by itself: the new version goes in when the user
  // clicks Update now, or else quietly the next time they quit CrossTalk)
  const pill = $("update-pill");
  pill.hidden = u?.status !== "ready" || laterFor === u.newVersion;
  if (u?.status === "ready") {
    $("update-text").textContent = `CrossTalk ${u.newVersion} is ready. Updating restarts the app.`;
    pill.title = `Update now closes CrossTalk, installs version ${u.newVersion} and opens it again: any AI that's answering stops. Or leave it: it updates itself the next time you quit CrossTalk.`;
  }
  // (one button: Check for updates, then Checking… and Downloading…, then Update once the new version is downloaded,
  // whether that check was automatic or clicked)
  const ready = u?.status === "ready";
  $("check-now").textContent = ready ? `Update to ${u.newVersion}` : u?.status === "checking" ? "Checking…" : u?.status === "downloading" ? `Downloading… ${u.progress}%` : "Check for updates";
  $("check-now").classList.toggle("primary", ready);
  $("auto-update").disabled = !u?.available;
  $("auto-update").checked = Boolean(u?.auto);
  $("check-now").disabled = !u?.available || ["checking", "downloading"].includes(u?.status);
  $("update-status").textContent = !u
    ? "Updates come with the installed CrossTalk app (this copy was started with npm start)."
    : !u.available
      ? "This copy of CrossTalk wasn't built with a place to get updates from."
      : {
          idle: "",
          checking: "",
          "up-to-date": "You have the latest version.",
          downloading: `Getting version ${u.newVersion}.`,
          ready: `Version ${u.newVersion} is ready. CrossTalk will close, update, and open again.`,
          error: u.error,
        }[u.status] ?? "";
}
const updates = (body) => call("/api/updates", body).catch((err) => alert(err.message));

// ---------- each AI's model and effort ----------
//
// Clicking an AI on the left picks its model and effort in the room you're in; Settings has the defaults that each
// new room starts with. Both use the same pair of lists (a "picker").

const option = (value, text) => Object.assign(el("option", null, text), { value });
const EFFORTS = { none: "None", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra", persistent: "Persistent" };
// (the top effort levels: they think the longest and use up a plan's usage faster)
const HEAVY = new Set(["max", "ultra", "persistent"]);
const effortText = (e) => (HEAVY.has(e) ? `${EFFORTS[e] ?? e}  (uses more usage)` : (EFFORTS[e] ?? e));
const modelText = (m) => (m.credits ? `${m.name}  ($ needs usage credits)` : m.name);

// A model list and an effort list, with the notes under them: a model paid with usage credits (where to buy them), and
// an effort that uses more of the plan.
const contextText = (n) => `${tokens(n)} tokens`;
// (only Codex lets CrossTalk pick its context window; the others' is set elsewhere)
const CONTEXT_SET_BY = { claude: "Set by Claude Code", gemini: "Set by Antigravity", grok: "Set in Grok's own app" };
const CONTEXT_HINT = {
  codex: "How much of the conversation Codex can hold at once, for the model above. The larger window remembers more, but every answer reads more of it, so it uses more usage.",
  claude: "Claude Code picks the window for each model (1M tokens on its current models). CrossTalk can't change it.",
  gemini: "Antigravity picks Gemini's window, and doesn't say how big it is. CrossTalk can't change it.",
  grok: "Grok has a 256K and a 500K window, but they can only be switched inside Grok's own app, not from CrossTalk.",
};
function picker({ model, effort, credits, heavy, context = null, contextField = null, onChange = () => {} }) {
  let models = [];
  let whose = null; // (the AI these lists are for)
  const chosen = () => models.find((x) => x.id === model.value);
  function notes() {
    const m = chosen();
    credits.hidden = !m?.credits;
    credits.replaceChildren();
    if (m?.credits) credits.append(el("strong", null, "Needs usage credits. "), `${m.credits.when} ${m.credits.buy}`);
    const e = effort.value || m?.def;
    heavy.hidden = !HEAVY.has(e);
    heavy.replaceChildren();
    if (HEAVY.has(e)) heavy.append(el("strong", null, `${EFFORTS[e]} uses more usage. `), "It thinks the longest, so each answer takes longer and uses up your plan's limits faster than the lower levels.");
  }
  function contexts(keep) {
    if (!context) return;
    if (whose && whose.id !== "codex") {
      context.replaceChildren(option("", CONTEXT_SET_BY[whose.id] ?? "Set by its own app"));
      context.disabled = true;
      return;
    }
    const m = chosen();
    const sizes = m ? (m.contexts ?? []) : [...new Set(models.flatMap((x) => x.contexts ?? []))].sort((a, b) => a - b);
    const usual = Math.min(...sizes);
    context.replaceChildren(option("", sizes.length ? `Default (${contextText(usual)})` : "Default"), ...sizes.filter((n) => n !== usual).map((n) => option(String(n), `${contextText(n)}  (uses more usage)`)));
    context.value = sizes.includes(Number(keep)) && Number(keep) !== usual ? String(keep) : "";
    context.disabled = sizes.length < 2;
  }
  function efforts(keep) {
    contexts(context?.value);
    const m = chosen();
    const list = m ? m.efforts : [...new Set(models.flatMap((x) => x.efforts))];
    effort.replaceChildren(option("", m?.def ? `Default (${effortText(m.def)})` : "Default"), ...list.map((e) => option(e, effortText(e))));
    effort.value = list.includes(keep) ? keep : "";
    effort.disabled = !list.length;
    notes();
  }
  model.onchange = () => {
    efforts(effort.value);
    onChange();
  };
  effort.onchange = () => {
    notes();
    onChange();
  };
  if (context) context.onchange = () => onChange();
  return {
    loading() {
      models = [];
      model.replaceChildren(option("", "Default"));
      effort.replaceChildren(option("", "Default"));
      notes();
      if (context) contexts("");
    },
    fill(agent, list, choice = {}) {
      models = list;
      whose = agent;
      const def = ["gemini", "grok"].includes(agent.id) ? `Default (${list[0]?.name ?? agent.name})` : "Default";
      model.replaceChildren(option("", def), ...list.map((m) => option(m.id, modelText(m))));
      model.value = list.some((m) => m.id === choice.model) ? choice.model : "";
      efforts(choice.effort);
      if (context) contexts(choice.context ?? "");
    },
    value: () => ({ model: model.value || null, effort: effort.value || null, context: context?.value && !context.disabled ? Number(context.value) : null }),
  };
}

const roomPicker = picker({ model: $("agent-model"), effort: $("agent-effort"), credits: $("agent-credits"), heavy: $("agent-heavy"), context: $("agent-context") });
let agentOpen = null;
let agentRoom = null;

async function openAgent(a) {
  agentOpen = a;
  agentRoom = room().id;
  $("agent-title").textContent = `${a.name} (${a.maker})`;
  $("agent-hint").textContent = `Which model ${a.name} answers with in this room (${room().name}), and how hard it thinks.${["gemini", "grok"].includes(a.id) ? ` Only ${a.name}'s own models are offered, so ${a.name} in CrossTalk is always ${a.name}.` : ""}`;
  $("agent-status").textContent = "Looking up the models…";
  $("agent-context-hint").textContent = CONTEXT_HINT[a.id] ?? "";
  $("agent-usage").hidden = !room().usage?.[a.id]?.runs;
  $("agent-usage-text").textContent = usageText(a);
  $("agent-compact").hidden = !room().compactable?.includes(a.id);
  $("agent-open").checked = !room().quiet?.includes(a.id);
  $("agent-muted").checked = Boolean(room().muted?.includes(a.id));
  $("agent-open").disabled = $("agent-muted").checked;
  roomPicker.loading();
  $("agent-save").disabled = true;
  $("agent-dialog").returnValue = ""; // (Esc closes it without saving)
  $("agent-dialog").showModal();
  try {
    const { models, choice } = await call("/api/models", { id: a.id, room: agentRoom });
    if (agentOpen !== a) return;
    roomPicker.fill(a, models, choice);
    $("agent-status").textContent = "It applies from the next message. New rooms start with the models in Settings.";
    $("agent-save").disabled = false;
  } catch (err) {
    $("agent-status").textContent = `Couldn't look up ${a.name}'s models: ${err.message}`;
  }
}
$("agent-open").onchange = (e) => call("/api/room-agent", { room: agentRoom, id: agentOpen.id, quiet: !e.target.checked }).catch((err) => alert(err.message));
$("agent-muted").onchange = (e) => {
  $("agent-open").disabled = e.target.checked;
  call("/api/room-agent", { room: agentRoom, id: agentOpen.id, muted: e.target.checked }).catch((err) => alert(err.message));
};
$("agent-compact").onclick = () => {
  $("agent-dialog").close();
  if (agentOpen) compactNow(agentOpen.id);
};
$("agent-mention").onclick = () => {
  $("agent-dialog").close();
  if (agentOpen) mention(agentOpen.name);
};
$("agent-dialog").addEventListener("close", async () => {
  const a = agentOpen;
  if ($("agent-dialog").returnValue !== "save" || !a) return;
  try {
    await call("/api/agent-choice", { id: a.id, room: agentRoom, ...roomPicker.value() });
  } catch (err) {
    alert(`Couldn't save ${a.name}'s model: ${err.message}`);
  }
});

// Settings: the models each new room starts with, one card per AI, saved as soon as they're changed.
async function drawDefaultModels() {
  const box = $("default-models");
  box.replaceChildren();
  const ready = state.agents.filter(usable);
  if (!ready.length) return box.append(el("p", "hint", "Connect an AI first (on the left)."));
  await Promise.all(ready.map(async (a) => {
    const card = el("div", "model-card");
    const saved = el("span", "saved");
    const head = el("div", "model-card-head");
    const who = el("div", "who");
    who.append(el("strong", null, a.name), el("span", "hint", a.maker));
    head.append(avatar(a.name, a.color), who, saved);
    const field = (label, control) => {
      const f = el("label", "field");
      f.append(label, control);
      return f;
    };
    const model = el("select");
    const effort = el("select");
    const context = el("select");
    const grid = el("div", "model-card-grid");
    grid.append(field("Model", model), field("Effort", effort), field("Context window", context));
    const credits = el("span", "credits");
    const heavy = el("span", "credits");
    const hint = el("p", "hint", CONTEXT_HINT[a.id] ?? "");
    card.append(head, grid, credits, heavy, hint);
    box.append(card);
    const p = picker({ model, effort, credits, heavy, context, onChange: async () => {
      saved.textContent = "Saving…";
      saved.className = "saved";
      try {
        await call("/api/agent-choice", { id: a.id, ...p.value() });
        saved.textContent = "Saved ✓";
      } catch (err) {
        saved.textContent = `Couldn't save: ${err.message}`;
        saved.className = "saved bad";
      }
    } });
    p.loading();
    try {
      const { models, choice } = await call("/api/models", { id: a.id });
      p.fill(a, models, choice);
    } catch (err) {
      saved.textContent = `Couldn't look up ${a.name}'s models: ${err.message}`;
      saved.className = "saved bad";
    }
  }));
}
function showSettingsTab(name) {
  for (const t of document.querySelectorAll(".settings-tabs [data-tab]")) t.setAttribute("aria-selected", String(t.dataset.tab === name));
  for (const p of document.querySelectorAll(".settings-pane")) p.hidden = p.dataset.pane !== name;
}
for (const t of document.querySelectorAll(".settings-tabs [data-tab]")) t.onclick = () => showSettingsTab(t.dataset.tab);
$("settings").onclick = () => openSettings();
function openSettings(tab) {
  if (tab) showSettingsTab(tab);
  if (!$("settings-dialog").open) $("settings-dialog").showModal();
  drawDefaultModels();
  drawDefaultOpen();
  drawRules();
  drawMics();
  drawLanguages();
  drawVoices();
  drawLook();
  drawSettingsLive();
}

$("auto-update").onchange = (e) => updates({ action: "auto", on: e.target.checked });
$("check-now").onclick = () => updates({ action: state.updates?.status === "ready" ? "install" : "check" });
$("update-restart").onclick = () => {
  const answering = state.rooms.some((r) => Object.values(r.activity ?? {}).some((s) => s === "thinking" || s === "compacting"));
  if (answering && !confirm("An AI is answering right now.\n\nUpdating closes CrossTalk, which stops it. Update anyway?")) return;
  updates({ action: "install" });
};
$("update-later").onclick = () => {
  laterFor = state.updates?.newVersion ?? null;
  drawUpdates();
};

function connect() {
  const events = new EventSource("/api/events");
  events.addEventListener("state", (e) => {
    state = JSON.parse(e.data);
    $("banner").hidden = true;
    draw();
  });
  events.onerror = () => {
    $("banner").textContent = "Lost touch with CrossTalk. Is it still running? Trying again…";
    $("banner").hidden = false;
  };
}

function grow() {
  text.style.height = "auto";
  text.style.height = `${Math.min(text.scrollHeight, 220)}px`;
}

// ---------- attaching pictures, files and folders ----------

let pending = []; // what goes with the next message: { key, kind, name, id?, path?, size?, uploading?, preview? }
const tray = $("tray");

function drawTray() {
  tray.replaceChildren();
  tray.hidden = !pending.length;
  for (const p of pending) {
    const chip = el("div", `pending${p.uploading ? " uploading" : ""}`);
    if (p.preview) {
      const img = el("img");
      img.src = p.preview;
      img.alt = "";
      chip.append(img);
    } else chip.append(el("span", "icon-text", p.kind === "folder" ? "📁" : "📄"));
    chip.append(el("span", "pending-name", p.uploading ? `${p.name} (adding…)` : p.name));
    chip.title = p.path ?? p.name;
    const x = el("button", "unshare", "×");
    x.type = "button";
    x.title = "Remove";
    x.onclick = () => {
      if (p.preview) URL.revokeObjectURL(p.preview);
      pending = pending.filter((q) => q !== p);
      drawTray();
    };
    chip.append(x);
    tray.append(chip);
  }
}

function showError(message) {
  $("error").textContent = message;
  $("error").hidden = false;
}

async function attachFiles(files) {
  $("error").hidden = true;
  for (const file of files) {
    const p = { key: Math.random(), kind: "file", name: file.name || "pasted-picture.png", uploading: true };
    if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) p.preview = URL.createObjectURL(file);
    pending.push(p);
    drawTray();
    try {
      const res = await fetch("/api/upload", {
        method: "POST",
        headers: { "X-Crosstalk-Secret": secret, "X-File-Name": encodeURIComponent(p.name), "Content-Type": "application/octet-stream" },
        body: file,
      });
      if (!res.ok) throw new Error(await res.text());
      Object.assign(p, await res.json(), { uploading: false });
    } catch (err) {
      pending = pending.filter((q) => q !== p);
      showError(err.message);
    }
    drawTray();
  }
}

async function shareFolder() {
  $("error").hidden = true;
  try {
    const r = await call("/api/pick-folder", {});
    if (r.cancelled) return;
    if (!pending.some((p) => p.path === r.path)) pending.push({ key: Math.random(), ...r });
    drawTray();
    if (!text.value.trim()) text.placeholder = "Say what you'd like the AIs to do with this folder…";
  } catch (err) {
    showError(err.message);
  }
}

const menu = $("attach-menu");
$("attach").onclick = (e) => {
  e.stopPropagation();
  menu.hidden = !menu.hidden;
};
document.addEventListener("click", () => (menu.hidden = true));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") menu.hidden = true;
});
$("pick-files").onclick = () => $("files").click();
$("pick-folder").onclick = shareFolder;
$("files").onchange = (e) => {
  attachFiles([...e.target.files]);
  e.target.value = "";
};
text.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (files.length) {
    e.preventDefault();
    attachFiles(files);
  }
});
// Dropping files anywhere on the window attaches them. (A dropped folder can't be shared this way: the browser
// doesn't tell CrossTalk where it is, so "Share a folder…" opens the PC's own folder picker instead.)
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (![...(e.dataTransfer?.types ?? [])].includes("Files")) return;
  dragDepth++;
  $("drop").hidden = false;
});
window.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    $("drop").hidden = true;
  }
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  $("drop").hidden = true;
  const items = [...(e.dataTransfer?.items ?? [])];
  if (items.some((i) => i.webkitGetAsEntry?.()?.isDirectory)) showError('To share a folder, use + then "Share a folder…".');
  const files = items.filter((i) => i.kind === "file" && !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()).filter(Boolean);
  if (files.length) attachFiles(files);
});

let sending = false; // (Enter pressed again before the first send is done: sent once)
$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (sending) return;
  const value = text.value.trim();
  if (pending.some((p) => p.uploading)) return showError("Wait a moment: an attachment is still being added.");
  if (!value && !pending.length) return;
  $("send").disabled = true;
  sending = true;
  $("error").hidden = true;
  try {
    await call("/api/send", { room: room().id, text: value, attachments: pending.map((p) => (p.kind === "folder" ? { kind: "folder", path: p.path } : { id: p.id })) });
    text.value = "";
    for (const p of pending) if (p.preview) URL.revokeObjectURL(p.preview);
    pending = [];
    drawTray();
    text.placeholder = "Message everyone, or @mention one AI";
    grow();
  } catch (err) {
    $("error").textContent = err.message;
    $("error").hidden = false;
  } finally {
    sending = false;
    $("send").disabled = false;
    text.focus();
  }
});
text.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
});
text.addEventListener("input", grow);
$("pause").addEventListener("click", () => call("/api/pause", { paused: !state?.paused }).catch((err) => alert(err.message)));

// ---------- dictation (Whisper, running on this PC) ----------
//
// Click the mic, talk, click again (or press Enter): the words appear in the message box to check before sending.
// Escape throws the recording away. The first time, Whisper is downloaded once (about 1 GB).

const mic = $("mic");
const note = $("voice-note");
let rec = null; // { stream, context, chunks, timer, started }
let hearingNow = false;
let wantToRecord = false; // (clicked while Whisper was still downloading: start once it's ready)

function drawVoice() {
  const v = state.voice ?? { status: "not-downloaded" };
  mic.classList.toggle("recording", Boolean(rec));
  mic.classList.toggle("busy", hearingNow || v.status === "downloading" || v.status === "loading");
  let message = "";
  if (rec) message = `Listening… ${clock((Date.now() - rec.started) / 1000)}. Click the mic or press Enter when you're done, Esc to cancel.`;
  else if (hearingNow) message = "Turning your words into text…";
  else if (v.status === "downloading") message = `Getting dictation ready (one-time download, about 1 GB): ${v.progress}%`;
  else if (v.status === "loading") message = "Getting dictation ready…";
  else if (v.status === "error") message = v.error;
  note.textContent = message;
  note.hidden = !message;
  note.classList.toggle("bad", !rec && !hearingNow && v.status === "error");
  if (wantToRecord && (v.status === "ready" || v.status === "downloaded")) {
    wantToRecord = false;
    startRecording();
  }
}
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

// ---------- which microphone ----------
//
// Picked in Settings or with the arrow next to the mic button, and remembered on this PC. "" is Windows' default
// microphone. If the picked one is unplugged, dictation uses the default and says so.

const MIC_KEY = "crosstalk-mic";
const micChoice = () => localStorage.getItem(MIC_KEY) ?? "";
// (until the mic has been allowed once, the browser hides the microphones' names and ids: then there's nothing to
// pick from, only a way to allow it)
let micsHidden = false;
async function microphones() {
  try {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
    micsHidden = all.some((d) => !d.deviceId || !d.label);
    return all.filter((d) => d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
  } catch {
    return [];
  }
}
async function showMics() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch {
    showError("CrossTalk can't use the microphone. Allow it for this page (the icon in the address bar), and check Windows' microphone privacy settings.");
  }
  drawMics();
}
const micName = (d, i) => d.label || `Microphone ${i + 1}`;
function pickMic(id) {
  if (id) localStorage.setItem(MIC_KEY, id);
  else localStorage.removeItem(MIC_KEY);
  drawMics();
}
async function drawMics() {
  const mics = await microphones();
  const now = micChoice();
  const gone = now && !mics.some((d) => d.deviceId === now);
  // Settings
  const box = $("mic-source");
  box.replaceChildren(option("", "Windows' default microphone"), ...mics.map((d, i) => option(d.deviceId, micName(d, i))));
  if (gone) box.append(option(now, "The microphone you picked (not plugged in)"));
  box.value = now;
  $("mic-show").hidden = !micsHidden;
  $("mic-hint").textContent = micsHidden
    ? "To see your microphones here, allow CrossTalk to use the microphone: click Show my microphones, or use dictation once."
    : "";
  // the menu next to the mic button
  const menu = $("mic-menu");
  menu.replaceChildren(el("div", "menu-title", "Microphone"));
  for (const [id, name] of [["", "Windows' default"], ...mics.map((d, i) => [d.deviceId, micName(d, i)])]) {
    const b = el("button", id === now ? "picked" : null, `${id === now ? "✓ " : ""}${name}`);
    b.type = "button";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", String(id === now));
    b.onclick = () => {
      menu.hidden = true;
      pickMic(id);
    };
    menu.append(b);
  }
  menu.append(el("div", "menu-sep"), el("div", "menu-title", "Language you speak"));
  const lang = dictationLang();
  for (const code of [...new Set([lang, "en", "es"])]) {
    const b = el("button", code === lang ? "picked" : null, `${code === lang ? "✓ " : ""}${langName(code)}`);
    b.type = "button";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", String(code === lang));
    b.onclick = () => {
      menu.hidden = true;
      setDictationLang(code);
    };
    menu.append(b);
  }
  const more = el("button", null, "More languages…");
  more.type = "button";
  more.onclick = () => {
    menu.hidden = true;
    openSettings("voice");
  };
  menu.append(more, el("div", "menu-sep"));
  const auto = el("button", speakAuto() ? "picked" : null, `${speakAuto() ? "✓ " : ""}Read answers aloud`);
  auto.type = "button";
  auto.setAttribute("role", "menuitemcheckbox");
  auto.setAttribute("aria-checked", String(speakAuto()));
  auto.onclick = () => {
    menu.hidden = true;
    setSpeakAuto(!speakAuto());
  };
  menu.append(auto);
  if (micsHidden) {
    const b = el("button", null, "Show my microphones…");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.onclick = () => {
      menu.hidden = true;
      showMics();
    };
    menu.append(b);
  }
  $("mic-more").title = `Microphone, language and reading aloud (now: ${now ? (mics.find((d) => d.deviceId === now)?.label || (gone ? "not plugged in, using the default" : "picked")) : "Windows' default mic"}, ${langName(dictationLang())})`;
}
$("mic-source").onchange = (e) => pickMic(e.target.value);
$("mic-show").onclick = () => showMics();
$("mic-more").onclick = async (e) => {
  e.stopPropagation();
  const menu = $("mic-menu");
  if (!menu.hidden) return (menu.hidden = true);
  await drawMics();
  menu.hidden = false;
};
document.addEventListener("click", (e) => {
  if (!e.target.closest?.(".mic-group")) $("mic-menu").hidden = true;
});
navigator.mediaDevices?.addEventListener?.("devicechange", () => drawMics());

async function startRecording() {
  $("error").hidden = true;
  $("mic-menu").hidden = true;
  const sound = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const want = micChoice();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: want ? { ...sound, deviceId: { exact: want } } : sound });
  } catch (err) {
    // (the picked microphone is unplugged or gone: the default one instead, with a word about it)
    if (want && (err.name === "OverconstrainedError" || err.name === "NotFoundError" || err.name === "NotReadableError")) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: sound });
        showError("The microphone you picked isn't available, so dictation is using Windows' default one. Pick another with the arrow next to the mic.");
      } catch {}
    }
    if (!stream) return showError("CrossTalk can't use the microphone. Allow it for this page (the icon in the address bar), and check Windows' microphone privacy settings.");
  }
  drawMics(); // (now that the mic has been used, the microphones have their names)
  // (the browser turns the mic's sound into the 16 kHz Whisper listens at)
  const context = new AudioContext({ sampleRate: 16000 });
  const chunks = [];
  try {
    await context.audioWorklet.addModule("/mic-worklet.js");
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "crosstalk-mic");
    node.port.onmessage = (e) => chunks.push(e.data);
    source.connect(node);
  } catch (err) {
    // (the mic is let go, not left on)
    stream.getTracks().forEach((t) => t.stop());
    context.close().catch(() => {});
    return showError(`Dictation couldn't start: ${err.message}`);
  }
  rec = { stream, context, chunks, started: Date.now() };
  rec.timer = setInterval(() => {
    if (Date.now() - rec.started > 5 * 60 * 1000) stopRecording(true); // (5 minutes at most)
    else drawVoice();
  }, 250);
  drawVoice();
}

async function stopRecording(keep) {
  if (!rec) return;
  const { stream, context, chunks, timer } = rec;
  rec = null;
  clearInterval(timer);
  stream.getTracks().forEach((t) => t.stop());
  await context.close();
  drawVoice();
  if (!keep) return;
  const samples = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    samples.set(c, at);
    at += c.length;
  }
  hearingNow = true;
  drawVoice();
  try {
    const lang = dictationLang();
    const res = await fetch(`/api/transcribe?lang=${encodeURIComponent(lang)}`, { method: "POST", headers: { "X-Crosstalk-Secret": secret, "Content-Type": "application/octet-stream" }, body: samples.buffer });
    if (!res.ok) throw new Error(await res.text());
    const { text: heard } = await res.json();
    if (!heard) showError("Didn't catch any words. Try again, a little closer to the mic.");
    else insertText(heard);
  } catch (err) {
    showError(err.message);
  } finally {
    hearingNow = false;
    drawVoice();
  }
}

// The words go where the cursor is (or at the end), with a space between them and what's already there.
function insertText(words) {
  const start = text.selectionStart ?? text.value.length;
  const end = text.selectionEnd ?? start;
  const before = text.value.slice(0, start);
  const after = text.value.slice(end);
  const glue = before && !/\s$/.test(before) ? " " : "";
  text.value = before + glue + words + (after && !/^\s/.test(after) ? " " : "") + after;
  const cursor = (before + glue + words).length;
  text.setSelectionRange(cursor, cursor);
  text.focus();
  grow();
}

mic.addEventListener("click", async () => {
  if (rec) return stopRecording(true);
  if (hearingNow) return;
  const v = state?.voice ?? { status: "not-downloaded" };
  if (v.status === "downloading" || v.status === "loading") return;
  if (v.status === "not-downloaded" || v.status === "error") {
    const ok = confirm("Dictation uses OpenAI's Whisper speech recognition, running on this PC: your voice never leaves it.\n\nIt needs a one-time download of about 1 GB. Download it now?");
    if (!ok) return;
    wantToRecord = true;
    return call("/api/voice-setup", {}).catch((err) => showError(err.message));
  }
  if (v.status === "downloaded") call("/api/voice-setup", {}).catch(() => {}); // (loads Whisper while you talk)
  startRecording();
});
document.addEventListener("keydown", (e) => {
  if (!rec) return;
  if (e.key === "Escape") {
    e.preventDefault();
    stopRecording(false);
  } else if (e.key === "Enter") {
    e.preventDefault();
    e.stopPropagation();
    stopRecording(true);
  }
}, true);

// ---------- rooms: making and deleting ----------

const dialog = $("room-dialog");
let newRoom = { folder: null, session: null };

function drawDialog(conversations = null) {
  $("room-folder").textContent = newRoom.folder ?? "None (a plain chat)";
  $("room-folder").title = newRoom.folder ?? "";
  $("room-unpick").hidden = !newRoom.folder;
  $("room-pick").textContent = newRoom.folder ? "Change…" : "Choose…";
  $("room-warning").hidden = !newRoom.folder;
  if (conversations === null) return;
  const list = $("history");
  list.replaceChildren();
  $("history-box").hidden = !conversations.length;
  const option = (id, title, detail) => {
    const li = el("li");
    const label = el("label");
    const radio = el("input");
    radio.type = "radio";
    radio.name = "history";
    radio.checked = newRoom.session === id;
    radio.onchange = () => (newRoom.session = id);
    label.append(radio, el("span", "history-title", title));
    if (detail) label.append(el("span", "history-detail", detail));
    li.append(label);
    list.append(li);
  };
  option(null, "No, start fresh", null);
  for (const c of conversations) option(c.id, c.title, `${new Date(c.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} · ${sizeText(c.size)}`);
}

$("new-room").onclick = () => {
  newRoom = { folder: null, session: null };
  $("room-name-input").value = "";
  $("room-error").hidden = true;
  $("history-box").hidden = true;
  drawDialog();
  dialog.showModal();
  $("room-name-input").focus();
};
$("room-cancel").onclick = () => dialog.close();
$("room-unpick").onclick = () => {
  newRoom = { folder: null, session: null };
  $("history-box").hidden = true;
  drawDialog();
};
$("room-pick").onclick = async () => {
  $("room-error").hidden = true;
  try {
    const r = await call("/api/pick-folder", {});
    if (r.cancelled) return;
    newRoom = { folder: r.path, session: null };
    drawDialog();
    const { conversations } = await call("/api/claude-history", { folder: r.path });
    drawDialog(conversations);
  } catch (err) {
    $("room-error").textContent = err.message;
    $("room-error").hidden = false;
  }
};
$("room-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("room-create").disabled = true;
  try {
    const { id } = await call("/api/rooms/create", { name: $("room-name-input").value, folder: newRoom.folder, claudeSession: newRoom.session });
    dialog.close();
    openRoom(id);
  } catch (err) {
    $("room-error").textContent = err.message;
    $("room-error").hidden = false;
  } finally {
    $("room-create").disabled = false;
  }
});
// Export: the server makes the file; the window saves it (the app asks where).
const exportMenu = $("export-menu");
$("export").onclick = (e) => {
  e.stopPropagation();
  exportMenu.hidden = !exportMenu.hidden;
};
document.addEventListener("click", () => (exportMenu.hidden = true));
for (const b of exportMenu.querySelectorAll("button")) {
  b.onclick = async () => {
    exportMenu.hidden = true;
    try {
      const res = await fetch("/api/export", { method: "POST", headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": secret }, body: JSON.stringify({ room: room().id, format: b.dataset.format }) });
      if (!res.ok) throw new Error(await res.text());
      const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? `CrossTalk chat.${b.dataset.format}`;
      const url = URL.createObjectURL(await res.blob());
      const a = el("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      alert(`Couldn't export the chat: ${err.message}`);
    }
  };
}

$("delete-room").onclick = () => {
  const r = room();
  const ok = confirm(`Delete the room "${r.name}" and its chat history in CrossTalk?${r.folder ? `\n\nThe project folder itself (${r.folder}) isn't touched${r.claudeFrom ? ", and neither is your original Claude Code conversation" : ""}.` : ""}\n\nThis can't be undone.`);
  if (ok) call("/api/rooms/delete", { room: r.id }).catch((err) => alert(err.message));
};


// ---------- plan limits and usage alerts ----------
//
// The server reads how much of each AI's plan is used (from each AI's own app) after it answers. Past the level set
// in Settings → Usage, CrossTalk says so once per limit, until that limit resets: a note here and a Windows one.

const LIMIT_NAMES = { "5-hour": "5-hour", Week: "weekly" };
const limitName = (w) => LIMIT_NAMES[w.name] ?? w.name;
// (the fullest of an AI's limits right now)
function highest(id) {
  const ws = state.limits?.[id]?.windows ?? [];
  const top = ws.reduce((a, b) => (b.used > (a?.used ?? -1) ? b : a), null);
  return top && { used: top.used, name: limitName(top) };
}
const resetText = (r) => {
  if (r == null) return "";
  if (typeof r === "string") return `resets ${r}`;
  const d = new Date(r);
  const soon = d - Date.now() < 24 * 3600_000;
  return `resets ${soon ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
};

const ALERTED = "crosstalk-alerted";
function checkAlerts() {
  const a = state.settings?.alerts;
  if (!a?.on) return;
  const done = JSON.parse(localStorage.getItem(ALERTED) || "{}");
  let changed = false;
  for (const [id, info] of Object.entries(state.limits ?? {})) {
    for (const w of info.windows ?? []) {
      if (w.used < a.at) continue;
      // (once per limit until it resets: the reset time, to the nearest 10 minutes, tells one window from the next)
      const when = typeof w.resets === "number" ? Math.round(w.resets / 600_000) : (w.resets ?? "");
      const key = `${id}|${w.name}|${when}|${a.at}`;
      if (done[key]) continue;
      done[key] = Date.now();
      changed = true;
      const name = agentById(id)?.name ?? id;
      const message = `${name} has used ${w.used}% of its ${limitName(w)} limit${w.resets != null ? ` (${resetText(w.resets)})` : ""}.`;
      toast(message);
      try {
        if (window.Notification?.permission === "granted") new Notification("CrossTalk: usage alert", { body: message, icon: "/icon.png", tag: key });
      } catch {}
    }
  }
  if (changed) {
    for (const [k, t] of Object.entries(done)) if (Date.now() - t > 9 * 24 * 3600_000) delete done[k];
    localStorage.setItem(ALERTED, JSON.stringify(done));
  }
}
function toast(message) {
  const t = el("div", "toast");
  t.append(el("span", null, "⚠"), el("span", null, message));
  const x = el("button", null, "×");
  x.type = "button";
  x.title = "Close";
  x.onclick = () => t.remove();
  t.append(x);
  $("toasts").append(t);
}
const askToNotify = () => {
  if (window.Notification && Notification.permission === "default") Notification.requestPermission().catch(() => {});
};

function drawLimits() {
  const box = $("limits");
  box.replaceChildren();
  const at = state.settings.alerts.at;
  const ready = state.agents.filter(usable);
  if (!ready.length) return box.append(el("p", "hint", "Connect an AI first (on the left)."));
  for (const a of ready) {
    const info = state.limits?.[a.id];
    const card = el("div", "limit-card");
    card.append(avatar(a.name, a.color), el("span", "limit-name", `${a.name}  ·  ${a.maker}`));
    if (info?.windows?.length) {
      for (const w of info.windows) {
        const row = el("div", "limit-row");
        const bar = el("span", `bar${w.used >= at ? " full" : w.used >= at * 0.75 ? " half" : ""}`);
        const fill = el("span");
        fill.style.width = `${Math.max(1, w.used)}%`;
        bar.append(fill);
        row.append(el("span", null, w.name === "Week" ? "Week" : w.name), bar, el("span", "pct", `${w.used}%`));
        row.title = `${w.used}% of ${a.name}'s ${limitName(w)} limit used${w.resets != null ? `; ${resetText(w.resets)}` : ""}`;
        card.append(row);
      }
      const resets = info.windows.map((w) => w.resets != null && `${w.name === "Week" ? "Week" : w.name}: ${resetText(w.resets)}`).filter(Boolean).join(" · ");
      card.append(el("span", "limit-reset", `${resets}${resets ? " · " : ""}checked ${time(info.at)}`));
    } else {
      card.append(el("span", "limit-none", info?.unavailable ?? info?.error ?? "Not checked yet: it's checked after this AI answers, or click Check now."));
    }
    box.append(card);
  }
}
$("limits-check").onclick = async () => {
  $("limits-check").disabled = true;
  $("limits-status").textContent = "Checking…";
  try {
    await call("/api/limits", {});
    $("limits-status").textContent = "";
  } catch (err) {
    $("limits-status").textContent = err.message;
  } finally {
    $("limits-check").disabled = false;
  }
};
const settings = (change) => call("/api/settings", change);
$("alerts-at").replaceChildren(...[50, 60, 70, 75, 80, 85, 90, 95].map((n) => option(String(n), `${n}%`)));
$("alerts-on").onchange = (e) => {
  if (e.target.checked) askToNotify();
  settings({ alerts: { on: e.target.checked } }).catch((err) => alert(err.message));
};
$("alerts-at").onchange = (e) => settings({ alerts: { at: Number(e.target.value) } }).catch((err) => alert(err.message));

// (the parts of Settings that follow the live state: drawn whenever it changes while Settings is open)
let speechWas = null;
function drawSettingsLive() {
  // (the natural voices' download: its progress, and the picker once they're ready)
  if (state.speech?.status !== speechWas) (speechWas = state.speech?.status), drawVoices();
  else drawSpeechStatus();
  drawLimits();
  $("alerts-on").checked = state.settings.alerts.on;
  $("alerts-at").value = String(state.settings.alerts.at);
  $("alerts-at").disabled = !state.settings.alerts.on;
  if (document.activeElement !== $("keep-days")) $("keep-days").value = String(state.settings.keepDays);
  const d = state.desktop;
  $("start-windows").checked = Boolean(d?.startWithWindows);
  $("start-min").checked = Boolean(d?.startMinimized);
  $("start-windows").disabled = !d?.installed;
  $("start-min").disabled = !d?.installed || !d?.startWithWindows;
  $("close-min").checked = Boolean(d?.closeMinimizes);
  $("close-min").disabled = !d;
  $("quit-app").disabled = !d;
  $("close-hint").textContent = !d
    ? "This comes with the CrossTalk app (this copy was started with npm start)."
    : "CrossTalk keeps running in the taskbar, and AIs that are answering carry on. Turn this off and the close button quits CrossTalk.";
  $("start-hint").textContent = !d
    ? "These come with the installed CrossTalk app (this copy was started with npm start)."
    : !d.installed
      ? "Only the installed CrossTalk app can start with Windows (this is a test copy)."
      : "Minimized only when Windows starts it. Opening CrossTalk yourself always opens it full size.";
}

// ---------- who answers messages without an @ (the default for new rooms) ----------

function drawDefaultOpen() {
  const box = $("default-open");
  box.replaceChildren();
  for (const a of state.agents.filter(usable)) {
    const label = el("label", "toggle");
    const box1 = el("input");
    box1.type = "checkbox";
    box1.checked = !state.settings.quiet.includes(a.id);
    box1.onchange = () => {
      const quiet = new Set(state.settings.quiet);
      if (box1.checked) quiet.delete(a.id);
      else quiet.add(a.id);
      settings({ quiet: [...quiet] }).catch((err) => alert(err.message));
    };
    label.append(box1, a.name);
    box.append(label);
  }
}

// ---------- custom instructions ----------
//
// For every AI and for each one (Settings), and for each room (the Instructions button). Saved as you type.

let rulesTimer = null;
function saveRulesSoon(who, value) {
  $("rules-saved").textContent = "Saving…";
  clearTimeout(rulesTimer?.[who]);
  rulesTimer = { ...(rulesTimer ?? {}), [who]: setTimeout(async () => {
    try {
      await settings({ instructions: { [who]: value } });
      $("rules-saved").textContent = "Saved ✓";
    } catch (err) {
      $("rules-saved").textContent = `Couldn't save: ${err.message}`;
    }
  }, 500) };
}
function drawRules() {
  const all = $("rules-all");
  all.value = state.settings.instructions.all ?? "";
  all.oninput = () => saveRulesSoon("all", all.value);
  const box = $("rules-each");
  box.replaceChildren();
  const examples = { claude: "For example: You're the reviewer. Point out problems in the others' plans.", codex: "For example: You write the plan, step by step.", gemini: "For example: Look for other ways to do it.", grok: "For example: Keep it short and to the point." };
  for (const a of state.agents.filter(usable)) {
    const f = el("label", "field");
    const t = el("textarea", "rules");
    t.rows = 2;
    t.maxLength = 4000;
    t.placeholder = examples[a.id] ?? "For example: …";
    t.value = state.settings.instructions[a.id] ?? "";
    t.oninput = () => saveRulesSoon(a.id, t.value);
    f.append(`For ${a.name} only`, t);
    box.append(f);
  }
  $("rules-saved").textContent = "";
}
let rulesRoom = null;
$("room-rules").onclick = () => {
  rulesRoom = room().id;
  $("rules-room").textContent = room().name;
  $("rules-text").value = room().instructions ?? "";
  $("rules-dialog").returnValue = "";
  $("rules-dialog").showModal();
  $("rules-text").focus();
};
$("rules-dialog").addEventListener("close", () => {
  if ($("rules-dialog").returnValue !== "save") return;
  call("/api/room-instructions", { room: rulesRoom, text: $("rules-text").value }).catch((err) => alert(`Couldn't save the instructions: ${err.message}`));
});
function drawRulesButton() {
  const has = Boolean(room().instructions?.trim());
  $("room-rules").classList.toggle("on", has);
  $("room-rules").textContent = has ? "Instructions ✓" : "Instructions";
}

// ---------- search across every room ----------

let searchTimer = null;
let searchSeq = 0;
const search = $("search");
search.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 250);
});
search.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    search.value = "";
    $("search-panel").hidden = true;
    text.focus();
  } else if (e.key === "Enter") {
    clearTimeout(searchTimer);
    runSearch();
  }
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K" || ((e.key === "f" || e.key === "F") && e.shiftKey))) {
    e.preventDefault();
    search.focus();
    search.select();
  }
});
async function runSearch() {
  const q = search.value.trim();
  const panel = $("search-panel");
  if (!q) return (panel.hidden = true);
  const seq = ++searchSeq;
  let results;
  try {
    ({ results } = await call("/api/search", { q }));
  } catch (err) {
    results = [];
    $("search-count").textContent = err.message;
  }
  if (seq !== searchSeq) return;
  for (const [p, b] of [["files-panel", "files-button"], ["project-panel", "project-button"]]) {
    $(p).hidden = true;
    $(b).classList.remove("on");
  }
  panel.hidden = false;
  $("search-count").textContent = `${results.length}${results.length === 200 ? "+" : ""} ${results.length === 1 ? "message" : "messages"}`;
  const list = $("search-list");
  list.replaceChildren();
  if (!results.length) list.append(el("p", "files-empty", "No messages with those words."));
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  for (const r of results) {
    const hit = el("button", "hit");
    hit.type = "button";
    const meta = el("div", "hit-meta");
    const who = r.from === "owner" ? "You" : r.from === "system" ? "CrossTalk" : agentById(r.from)?.name ?? r.from;
    meta.append(el("strong", null, who), el("span", null, `in ${r.roomName}`), el("span", null, `· ${new Date(r.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`));
    hit.append(meta, highlight(r.text, words));
    hit.onclick = () => (r.recent ? showInChat({ room: r.room, message: r.id }) : alert("That message is too far back to show in the chat; the search shows the part with your words."));
    list.append(hit);
  }
}
// (the words searched for, marked: as text, never HTML)
function highlight(textValue, words) {
  const box = el("div", "hit-text");
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  for (const part of textValue.split(re)) {
    if (!part) continue;
    box.append(words.includes(part.toLowerCase()) ? el("mark", null, part) : document.createTextNode(part));
  }
  return box;
}
$("search-close").onclick = () => {
  $("search-panel").hidden = true;
  search.value = "";
};

// ---------- reading answers aloud (natural voices or Windows' own, both on this PC) ----------
//
// The voice picked is kept as "kokoro:<id>" for a natural voice (Kokoro, made by CrossTalk on this PC, a sentence or
// two at a time while the one before plays) or as a Windows voice's id.

const speakAuto = () => localStorage.getItem("crosstalk-speak") === "on";
function setSpeakAuto(on) {
  if (on) localStorage.setItem("crosstalk-speak", "on");
  else localStorage.removeItem("crosstalk-speak");
  if (!on) stopSpeaking();
  $("speak-auto").checked = on;
  drawMics();
}
let speaking = null; // (the message being read)
let speakQueue = [];
const localVoices = () => (window.speechSynthesis?.getVoices() ?? []).filter((v) => v.localService);
const naturalReady = () => ["ready", "downloaded"].includes(state.speech?.status);
// (the natural voice picked, if one is; once they're downloaded, Heart unless a Windows voice was picked)
// (each AI can have its own voice, "crosstalk-voice-<id>"; with none, the main one)
const voiceOf = (from) => (from && localStorage.getItem(`crosstalk-voice-${from}`)) || localStorage.getItem("crosstalk-voice");
function pickNatural(from) {
  const want = voiceOf(from);
  if (want?.startsWith("kokoro:")) return want.slice(7);
  if (!want && naturalReady()) return state.speech.voices[0]?.id ?? null;
  return null;
}
function pickVoice(from) {
  const voices = localVoices();
  const want = voiceOf(from);
  return voices.find((v) => v.voiceURI === want) ?? voices.find((v) => v.lang?.toLowerCase().startsWith(dictationLang())) ?? voices.find((v) => v.default) ?? voices[0] ?? null;
}
// (what's worth hearing: code and links are named, not read out)
const sayable = (s) =>
  s
    .replace(/```[\s\S]*?(```|$)/g, " (code) ")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/https?:\/\/\S+/g, " (a link) ")
    .replace(/[*_#>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
// (long answers in pieces of a sentence or so: some voices stop partway through a very long one)
function pieces(s) {
  const out = [];
  for (const sentence of s.match(/[^.!?¡¿]+[.!?]*\s*/g) ?? [s]) {
    if (out.length && (out.at(-1) + sentence).length < 220) out[out.length - 1] += sentence;
    else out.push(sentence);
  }
  return out.filter((x) => x.trim());
}
function speak(items, withNames = false) {
  if (!window.speechSynthesis && !pickNatural(items[0]?.from)) return showError("This window can't read aloud.");
  if (!withNames) stopSpeaking();
  speakQueue.push(...items);
  if (!speaking) nextSpeech();
}
function nextSpeech() {
  const item = speakQueue.shift();
  if (!item) {
    speaking = null;
    drawMessages();
    return;
  }
  speaking = item.id;
  drawMessages();
  const rate = Number(localStorage.getItem("crosstalk-rate") || "1");
  const parts = pieces(`${item.who ? `${item.who}: ` : ""}${sayable(item.text)}`);
  const natural = pickNatural(item.from);
  if (natural && parts.length) return void speakNatural(item.id, parts, natural, rate);
  const voice = pickVoice(item.from);
  parts.forEach((p, i) => {
    const u = new SpeechSynthesisUtterance(p);
    if (voice) (u.voice = voice), (u.lang = voice.lang);
    u.rate = rate;
    if (i === parts.length - 1) u.onend = u.onerror = () => speaking === item.id && nextSpeech();
    speechSynthesis.speak(u);
  });
  if (!parts.length) nextSpeech();
}
// A natural voice: each piece made on this PC (asked for while the one before plays), then played in order.
let audioCtx = null;
let playing = null; // (the piece playing now)
let speechRun = 0; // (changes when reading stops, so pieces still being made are dropped)
function makePiece(text, voice, rate) {
  return fetch("/api/speak", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": secret },
    body: JSON.stringify({ text, voice, speed: rate }),
  }).then(async (res) => {
    if (!res.ok) throw new Error((await res.text()) || "Couldn't read that aloud.");
    return res.arrayBuffer();
  });
}
async function speakNatural(id, parts, voice, rate) {
  const run = ++speechRun;
  audioCtx ??= new AudioContext();
  if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});
  let next = makePiece(parts[0], voice, rate);
  try {
    for (let i = 0; i < parts.length; i++) {
      const bytes = await next;
      if (run !== speechRun) return;
      if (i + 1 < parts.length) next = makePiece(parts[i + 1], voice, rate);
      const buffer = await audioCtx.decodeAudioData(bytes);
      if (run !== speechRun) return;
      await new Promise((done) => {
        const src = audioCtx.createBufferSource();
        src.buffer = buffer;
        src.connect(audioCtx.destination);
        src.onended = done;
        playing = src;
        src.start();
      });
      playing = null;
    }
  } catch (err) {
    if (run === speechRun) showError(err.message);
  }
  if (run === speechRun && speaking === id) nextSpeech();
}
function stopSpeaking() {
  speakQueue = [];
  const was = speaking;
  speaking = null;
  speechRun++;
  try {
    playing?.stop();
  } catch {}
  playing = null;
  window.speechSynthesis?.cancel();
  if (was) drawMessages();
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && speaking && !rec) stopSpeaking();
});
// New answers in the room on screen, read when "Read each new answer aloud" is on. (Only ones that arrive while
// CrossTalk is open: never the whole history when it opens or when you switch rooms.)
const heard = {};
let heardRoom = null; // (the room whose new answers are being followed: another room's backlog isn't read on return)
function readNew() {
  const r = room();
  const last = r.messages.at(-1)?.id ?? null;
  if (r.id !== heardRoom || !(r.id in heard)) return void ((heardRoom = r.id), (heard[r.id] = last));
  const i = r.messages.findIndex((m) => m.id === heard[r.id]);
  const fresh = i < 0 && heard[r.id] ? [] : r.messages.slice(i + 1);
  heard[r.id] = last;
  if (!speakAuto()) return;
  const answers = fresh.filter((m) => m.from !== "owner" && m.from !== "system" && m.text);
  if (answers.length) speak(answers.map((m) => ({ id: m.id, text: m.text, from: m.from, who: agentById(m.from)?.name })), true);
}
// (the voices to pick from: the natural ones, then Windows' own)
function voiceOptions() {
  const voices = localVoices();
  const natural = el("optgroup");
  natural.label = naturalReady() ? "Natural voices (English)" : "Natural voices (English, about 160 MB to download)";
  natural.append(...(state.speech?.voices ?? []).map((v) => option(`kokoro:${v.id}`, `${v.name} · ${v.accent} ${v.who}`)));
  const windows = el("optgroup");
  windows.label = "Windows voices";
  windows.append(...voices.map((v) => option(v.voiceURI, `${v.name.replace(/^Microsoft\s+/, "").replace(/\s+-\s+/, " · ")}`)));
  if (!voices.length) windows.append(Object.assign(option("", "No Windows voices found on this PC"), { disabled: true }));
  return [natural, windows];
}
// (a natural voice picked before they're downloaded: asks first, then downloads them. False if the owner says no.)
function okNatural(v) {
  if (!v.startsWith("kokoro:") || naturalReady() || state.speech?.status === "downloading" || state.speech?.status === "loading") return true;
  const ok = confirm("Natural voices are made on this PC by Kokoro, an open voice model, so what's read never leaves it.\n\nThey need a one-time download of about 160 MB. Download them now?");
  if (ok) call("/api/speech-setup", {}).catch((err) => showError(err.message));
  return ok;
}
// Each AI's own voice (or the main one).
function drawVoiceEach() {
  const box = $("voice-each");
  box.replaceChildren();
  const ais = state.agents.filter(usable);
  if (!ais.length) return box.append(el("p", "hint", "Connect an AI first (on the left)."));
  for (const a of ais) {
    const row = el("div", "voice-row");
    const pick = el("select");
    pick.setAttribute("aria-label", `${a.name}'s voice`);
    pick.append(option("", "Same as above"), ...voiceOptions());
    const own = localStorage.getItem(`crosstalk-voice-${a.id}`) ?? "";
    pick.value = own;
    if (pick.value !== own) pick.value = ""; // (a Windows voice that's gone from this PC)
    pick.onchange = () => {
      if (!okNatural(pick.value)) return drawVoiceEach();
      if (pick.value) localStorage.setItem(`crosstalk-voice-${a.id}`, pick.value);
      else localStorage.removeItem(`crosstalk-voice-${a.id}`);
    };
    const test = el("button", null, "Try");
    test.type = "button";
    test.title = `Hear ${a.name}'s voice`;
    test.onclick = () => speak([{ id: `test-${a.id}`, text: `Hi, I'm ${a.name}. This is how my answers sound.`, from: a.id }]);
    const who = el("span", "voice-who", a.name);
    who.style.color = a.color;
    row.append(who, pick, test);
    box.append(row);
  }
}
// A different voice for each AI: natural ones (a mix of women and men, American and British), or Windows' own.
const MIX = ["am_michael", "af_heart", "bf_emma", "am_fenrir", "af_bella", "bm_george", "af_nicole", "am_puck"];
$("voice-mix").onclick = () => {
  const ais = state.agents.filter(usable);
  const windows = localVoices().map((v) => v.voiceURI);
  let pool = MIX.filter((id) => state.speech?.voices?.some((v) => v.id === id)).map((id) => `kokoro:${id}`);
  if (!naturalReady() && windows.length >= Math.min(2, ais.length)) pool = windows;
  else if (!okNatural(pool[0] ?? "")) return;
  if (!pool.length) return showError("There are no voices to pick from on this PC yet.");
  ais.forEach((a, i) => localStorage.setItem(`crosstalk-voice-${a.id}`, pool[i % pool.length]));
  drawVoiceEach();
};
function drawVoices() {
  const box = $("speak-voice");
  const voices = localVoices();
  box.replaceChildren(...voiceOptions());
  const nat = pickNatural();
  box.value = nat ? `kokoro:${nat}` : (pickVoice()?.voiceURI ?? "");
  drawSpeechStatus();
  $("speak-rate").replaceChildren(...[0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75].map((r) => option(String(r), r === 1 ? "Normal" : `${r}×`)));
  $("speak-rate").value = localStorage.getItem("crosstalk-rate") || "1";
  $("speak-auto").checked = speakAuto();
  drawVoiceEach();
  // (no Windows voice for the language you speak: say how to add one)
  const lang = dictationLang();
  const missing = !nat && voices.length && !voices.some((v) => v.lang?.toLowerCase().startsWith(lang));
  const englishOnly = nat && lang !== "en";
  $("speak-hint").hidden = !missing && !englishOnly;
  $("speak-hint").textContent = englishOnly
    ? `Natural voices speak English only, so answers in ${langName(lang)} are best read with a Windows voice.`
    : missing
      ? `This PC has no ${langName(lang)} voice yet, so answers are read with another one. To add one: Windows Settings → Time & language → Speech → Add voices, then reopen CrossTalk.`
      : "";
}
// (the natural voices' download, while it happens)
function drawSpeechStatus() {
  const sp = state.speech;
  const line = $("speech-status");
  line.textContent =
    sp?.status === "downloading"
      ? `Downloading the natural voices: ${sp.progress}%`
      : sp?.status === "loading"
        ? "Getting the natural voices ready…"
        : sp?.status === "error"
          ? sp.error
          : pickNatural() && sp?.device
            ? `Natural voices run on this PC (${sp.device === "dml" ? "graphics card" : "processor"}).`
            : "";
  line.hidden = !line.textContent;
}
window.speechSynthesis?.addEventListener?.("voiceschanged", () => $("settings-dialog").open && drawVoices());
$("speak-voice").onchange = (e) => {
  const v = e.target.value;
  if (!okNatural(v)) return drawVoices();
  localStorage.setItem("crosstalk-voice", v);
  drawVoices();
};
$("speak-rate").onchange = (e) => localStorage.setItem("crosstalk-rate", e.target.value);
$("speak-auto").onchange = (e) => setSpeakAuto(e.target.checked);
$("speak-test").onclick = () => speak([{ id: "test", text: langSample() }]);

// ---------- dictation language ----------
//
// Whisper (on this PC) needs to be told the language: it can't tell by itself here. It starts as Windows' language.

const LANGS = "en es fr de it pt nl pl ru uk tr ar he hi bn ur fa zh yue ja ko vi th id ms tl sv no nn da fi is et lv lt cs sk sl hr sr bs mk bg ro hu el sq hy ka az kk uz tg tk mn ky be ca gl eu oc br cy ga mt lb fo af sw so yo ha ln sn am mg ta te kn ml mr gu pa ne si my km lo bo sa sd ps as ht la haw mi jw su ba tt yi".split(" ");
const langNames = (() => {
  try {
    return new Intl.DisplayNames([navigator.language || "en"], { type: "language" });
  } catch {
    return null;
  }
})();
const langName = (code) => ({ jw: "Javanese" }[code] ?? langNames?.of(code) ?? code);
function dictationLang() {
  const saved = localStorage.getItem("crosstalk-dictation-lang");
  if (saved && LANGS.includes(saved)) return saved;
  const pc = (navigator.language || "en").slice(0, 2).toLowerCase();
  return LANGS.includes(pc) ? pc : "en";
}
function setDictationLang(code) {
  localStorage.setItem("crosstalk-dictation-lang", code);
  drawLanguages();
  drawVoices();
  drawMics();
}
function drawLanguages() {
  const box = $("dictation-lang");
  const sorted = [...LANGS].sort((a, b) => langName(a).localeCompare(langName(b)));
  box.replaceChildren(option("en", langName("en")), option("es", langName("es")), Object.assign(el("option", null, "──────────"), { disabled: true }), ...sorted.filter((c) => c !== "en" && c !== "es").map((c) => option(c, langName(c))));
  box.value = dictationLang();
}
$("dictation-lang").onchange = (e) => setDictationLang(e.target.value);
const langSample = () => (dictationLang() === "es" ? "Hola, así suenan las respuestas cuando se leen en voz alta." : "Hi, this is how answers sound when they're read aloud.");

// ---------- appearance ----------

function setLook(key, value) {
  if (value === "" || value == null) localStorage.removeItem(`crosstalk-${key}`);
  else localStorage.setItem(`crosstalk-${key}`, value);
  window.crosstalkLook?.();
  drawLook();
}
function drawLook() {
  const get = (k, d) => localStorage.getItem(`crosstalk-${k}`) ?? d;
  for (const [id, key, def] of [["theme", "theme", "dark"], ["text-size", "text-size", "15"], ["side-place", "side-place", "left"]]) {
    for (const b of $(id).querySelectorAll("button")) {
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(b.dataset.value === get(key, def)));
      b.onclick = () => setLook(key, b.dataset.value);
    }
  }
  $("side-tight").checked = Boolean(get("side-tight", ""));
}
$("side-tight").onchange = (e) => setLook("side-tight", e.target.checked ? "on" : "");
// The sidebar's edge: drag to resize, double-click to reset.
const edge = $("side-resize");
edge.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  edge.setPointerCapture(e.pointerId);
  edge.classList.add("dragging");
  const right = document.documentElement.dataset.side === "right";
  const move = (ev) => {
    const w = Math.min(480, Math.max(200, right ? window.innerWidth - ev.clientX : ev.clientX));
    document.documentElement.style.setProperty("--side-w", `${w}px`);
    localStorage.setItem("crosstalk-side-width", String(Math.round(w)));
  };
  const up = () => {
    edge.classList.remove("dragging");
    edge.removeEventListener("pointermove", move);
    edge.removeEventListener("pointerup", up);
  };
  edge.addEventListener("pointermove", move);
  edge.addEventListener("pointerup", up);
});
edge.addEventListener("dblclick", () => setLook("side-width", ""));

// ---------- data: back up, restore, delete old messages ----------

$("backup").onclick = async () => {
  $("data-status").textContent = "Choose where to put the backup…";
  try {
    const r = await call("/api/backup", {});
    $("data-status").textContent = r.cancelled ? "" : `Backed up to ${r.saved}`;
  } catch (err) {
    $("data-status").textContent = `Couldn't back up: ${err.message}`;
  }
};
$("restore").onclick = async () => {
  const ok = confirm("Restore a backup?\n\nEvery room, chat, shared file and setting in CrossTalk is replaced with the backup's. What's here now is saved first, in a folder named before-restore in CrossTalk's data folder, in case you pick the wrong one.\n\nAny AI that's answering is stopped.");
  if (!ok) return;
  $("data-status").textContent = "Choose the backup folder (the one named \"CrossTalk backup …\")…";
  try {
    const r = await call("/api/restore", {});
    $("data-status").textContent = r.cancelled ? "" : `Restored. What was here before is in ${r.safety}`;
  } catch (err) {
    $("data-status").textContent = `Couldn't restore: ${err.message}`;
  }
};
$("keep-days").onchange = async (e) => {
  const days = Number(e.target.value);
  if (days && !confirm(`Delete messages older than ${e.target.selectedOptions[0].textContent.toLowerCase()} in every room, now and from now on?\n\nThe files that came with them are deleted too. This can't be undone: back up first if you might want them.`)) {
    e.target.value = String(state.settings.keepDays);
    return;
  }
  try {
    await settings({ keepDays: days });
  } catch (err) {
    alert(err.message);
  }
};

// ---------- starting up (the installed app) ----------

$("start-windows").onchange = (e) => call("/api/desktop", { startWithWindows: e.target.checked }).catch((err) => alert(err.message));
$("start-min").onchange = (e) => call("/api/desktop", { startMinimized: e.target.checked }).catch((err) => alert(err.message));
$("close-min").onchange = (e) => call("/api/desktop", { closeMinimizes: e.target.checked }).catch((err) => alert(err.message));
$("quit-app").onclick = () => call("/api/quit", {}).catch((err) => alert(err.message));

connect();
text.focus();

// ---------- feedback (a new issue on CrossTalk's GitHub page, posted by the person with their own account) ----------

$("feedback").onclick = () => {
  $("feedback-dialog").returnValue = "";
  $("feedback-dialog").showModal();
  $("feedback-title").focus();
};
$("feedback-dialog").addEventListener("close", () => {
  if ($("feedback-dialog").returnValue !== "send") return;
  const kind = $("feedback-kind").value;
  const title = $("feedback-title").value.trim() || kind;
  let body = $("feedback-text").value.trim();
  if ($("feedback-info").checked) {
    const windows = /Windows NT 10\.0/.test(navigator.userAgent) ? "Windows 10 or 11" : (navigator.userAgent.match(/\(([^;)]+)/)?.[1] ?? "unknown");
    body += `\n\n---\nCrossTalk ${state.version} · ${windows}`;
  }
  const url = `https://github.com/${state.github}/issues/new?title=${encodeURIComponent(`[${kind}] ${title}`)}&body=${encodeURIComponent(body)}`;
  window.open(url, "_blank", "noopener"); // (the desktop app opens it in the browser)
  $("feedback-title").value = "";
  $("feedback-text").value = "";
});
