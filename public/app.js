// CrossTalk's window: shows the chat live (the server sends it whenever anything changes) and sends the user's
// messages. Text is always put on the page as text, never as HTML, so nothing in a message can run in the window.

const secret = document.querySelector('meta[name="crosstalk-secret"]').content;
const $ = (id) => document.getElementById(id);
const log = $("log");
const text = $("text");
let state = null;
let shown = ""; // the last message drawn, to know when to scroll
const drawn = new Map(); // message id → { as, row }: what it was drawn from, so only what changed is drawn again
let past = null; // an earlier page, separate from the live messages used for notifications and speech
let jump = 0;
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
  if (past && body.room === past.room && (route === "/api/send" || (route === "/api/answer" && !body.close))) backToLatest();
  return res.json();
}

// ---------- drawing ----------

const agentById = (id) => state.agents.find((a) => a.id === id);
const time = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// Keep file names and @mentions working inside lists, tables and emphasis too.
function richText(s) {
  if (!viewers) return el("div", "text", s);
  return viewers.drawChat(s, {
    code(spot, name) {
      spot.textContent = name;
      fileName(spot, name);
    },
    words(part) {
      return part.split(/((?<![\w.])@[A-Za-z][\w-]*)/).flatMap((bit, i) => {
        if (!bit) return [];
        const name = bit.slice(1).toLowerCase();
        if (i % 2 && (state.agents.some((a) => a.name.toLowerCase() === name) || ["everyone", "all", "chatgpt", "gpt"].includes(name))) return [el("span", "mention", bit)];
        return withFiles(bit);
      });
    },
  });
}

// Files and folders named in the chat: a click shows them in File Explorer, or opens a web page here. CrossTalk says which of the names are really
// in this room's folders, and only those become links.
const EXPLORER = /mac/i.test(navigator.platform) ? "Finder" : /win/i.test(navigator.platform) ? "File Explorer" : "its folder";
const isThere = new Map(); // "room|name" → { yes, at }
let asking = null; // the names being asked about: { room, spots: name → the elements that show it }
const showFile = (what) => call("/api/show-file", { room: room().id, ...what }).catch((err) => alert(err.message));
const isPage = (name) => /\.html?$/i.test(name);
function linkFile(spot, name) {
  const open = () => (isPage(name) ? openPage(name) : showFile({ name }));
  spot.classList.add("file-link");
  spot.title = isPage(name) ? `Open ${name}` : `Show in ${EXPLORER}`;
  // (in CrossTalk's own note of what an AI added, a page also gets a button)
  if (isPage(name) && spot.note && spot.note.children.length < 2) {
    const b = el("button", "view3d page-open", "Open");
    b.type = "button";
    b.setAttribute("aria-label", `Open ${name}`);
    b.onclick = open;
    spot.note.append(b);
  }
  spot.tabIndex = 0;
  spot.setAttribute("role", "button");
  spot.onclick = (e) => {
    e.stopPropagation();
    if (String(getSelection())) return; // (the owner was selecting the name, not clicking it)
    open();
  };
  spot.onkeydown = (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    open();
  };
}
// (a file that isn't there yet can be made later: names without a link are looked up again as the chat goes on)
const unlinked = new Map(); // where it's written → the name
function linkAgain() {
  for (const [spot, name] of [...unlinked]) {
    unlinked.delete(spot);
    if (!spot.isConnected) continue;
    const known = isThere.get(`${room().id}|${name}`);
    if (known && !known.yes && Date.now() - known.at < 20_000) unlinked.set(spot, name);
    else fileName(spot, name);
  }
}
function fileName(spot, name) {
  const r = room();
  if (!(r.folder || r.shared.length) || name.length > 400) return spot;
  const known = isThere.get(`${r.id}|${name}`);
  if (known?.yes) return linkFile(spot, name), spot;
  if (known && Date.now() - known.at < 20_000) return unlinked.set(spot, name), spot;
  if (asking?.room !== r.id) {
    const batch = (asking = { room: r.id, spots: new Map() });
    setTimeout(async () => {
      if (asking === batch) asking = null;
      const all = [...batch.spots.keys()];
      for (let i = 0; i < all.length; i += 100) {
        const names = all.slice(i, i + 100);
        const { found } = await call("/api/find-files", { room: batch.room, names }).catch(() => ({ found: null }));
        for (const n of names) if (found) isThere.set(`${batch.room}|${n}`, { yes: found.includes(n), at: Date.now() });
        for (const n of names) for (const s of batch.spots.get(n)) found?.includes(n) ? linkFile(s, n) : unlinked.set(s, n);
      }
    }, 60);
  }
  asking.spots.set(name, [...(asking.spots.get(name) ?? []), spot]);
  return spot;
}
// (names in plain words: this room's folders, with what's in them, and anything that looks like a file's name)
const NAMES = /(?:[A-Za-z]:[\\/])?[\w@~()+-][\w@~()+.-]*(?:[\\/][\w@~()+.-]+)*\.[A-Za-z0-9]{1,8}(?![\w])/;
const LISTED = /(, | and |; |: | added | changed | deleted | as | in )/; // (how CrossTalk's own notes list files, which may have spaces)
function withFiles(words, listed = false) {
  const r = room();
  if (!(r.folder || r.shared.length)) return [document.createTextNode(words)];
  const roots = [r.folder, ...r.shared.map((f) => f.path)].filter(Boolean).sort((a, b) => b.length - a.length).map((p) => `${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[\\\\/][^\\s,;:*?"<>|]*[^\\s,;:*?"<>|.)])?`);
  const spot = (name) => {
    const s = el("span", null, name);
    if (!listed || !isPage(name)) return fileName(s, name);
    s.note = el("span");
    s.note.append(s);
    fileName(s, name);
    return s.note;
  };
  return words.split(new RegExp(`(${roots.join("|")})`, "i")).flatMap((bit, i) => {
    if (i % 2) return [spot(bit)];
    return (listed ? bit.split(LISTED) : [bit]).flatMap((part) => {
      if (listed && /^[^\n]{1,200}\.\w{1,8}\.?$/.test(part)) return part.endsWith(".") ? [spot(part.slice(0, -1)), document.createTextNode(".")] : [spot(part)];
      return part.split(new RegExp(`(${NAMES.source})`)).map((x, j) => (j % 2 ? spot(x) : document.createTextNode(x)));
    });
  });
}

// Each AI's own icon, drawn for CrossTalk (not its company's logo): a book, code braces, twin peaks and a lightning bolt.
const FACES = {
  claude: "M12 7.2C10 5.6 7.4 5 3.8 5v12.6c3.6 0 6.2.6 8.2 2.2 2-1.6 4.6-2.2 8.2-2.2V5c-3.6 0-6.2.6-8.2 2.2zM12 7.2v12.6",
  codex: "M9 4.5c-2.1 0-3 .9-3 2.9v1.8c0 1.6-.7 2.4-2.2 2.8C5.3 12.4 6 13.2 6 14.8v1.8c0 2 .9 2.9 3 2.9M15 4.5c2.1 0 3 .9 3 2.9v1.8c0 1.6.7 2.4 2.2 2.8-1.5.4-2.2 1.2-2.2 2.8v1.8c0 2-.9 2.9-3 2.9M12 11.6v.8",
  gemini: "M2.5 18.8 8.2 8.8l3 5.2M8.6 18.8 15.3 5.5l6.4 13.3zM2.5 18.8h7",
  grok: "M13.6 3 5.5 13.6h5.7L10.2 21l8.3-10.9h-5.8z",
};
function faceIcon(id) {
  const [svg, path] = ["svg", "path"].map((tag) => document.createElementNS("http://www.w3.org/2000/svg", tag));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", FACES[id]);
  svg.append(path);
  return svg;
}
function avatar(name, color, status) {
  const agent = state?.agents.find((x) => x.name === name);
  const a = el("div", "avatar", FACES[agent?.id] ? "" : name[0]);
  if (FACES[agent?.id]) a.append(faceIcon(agent.id));
  a.style.setProperty("--ink", color);
  // (the picture the owner chose for this AI, instead of its icon)
  const picture = agent?.picture;
  if (picture) {
    const img = el("img");
    img.src = picture;
    img.alt = "";
    img.decoding = "sync"; // (the panel is drawn again often: no blink)
    img.draggable = false;
    a.classList.add("has-picture");
    a.replaceChildren(img);
  }
  if (status) a.append(el("span", `dot ${status}`));
  return a;
}

// Pictures show as thumbnails (click for full size); files are links that download; folders show where they are.
const fileUrl = (a) => `/files/${a.id}/${encodeURIComponent(a.name)}`;
const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
// Files the window can show itself (public/files.js): a card with a small preview, which opens the whole file. A card
// is made once and kept, as the chat is drawn again on every change.
let viewers = null;
import("/files.js").then((m) => {
  viewers = m;
  if (state) draw();
});
const cards = new Map(); // file id → its card
const cardWatch = new IntersectionObserver(
  (seen) => {
    for (const s of seen) {
      if (!s.isIntersecting) continue;
      cardWatch.unobserve(s.target);
      s.target.fill();
    }
  },
  { root: log, rootMargin: "300px" },
);
// (CrossTalk's own copy of a file shared in the chat, in File Explorer)
function folderButton(a) {
  const b = el("button", "in-folder", "📂");
  b.type = "button";
  b.title = `Show in ${EXPLORER}`;
  b.setAttribute("aria-label", `Show ${a.name} in ${EXPLORER}`);
  b.onclick = () => showFile({ id: a.id, name: a.name });
  return b;
}
function fileCard(a, how) {
  if (cards.has(a.id)) return cards.get(a.id);
  const plays = how.as === "audio" || how.as === "video";
  const card = el("div", `file-card as-${how.as}`);
  const look = el(plays ? "div" : "button", "file-look");
  if (!plays) {
    look.type = "button";
    look.title = `Open ${a.name}`;
    look.onclick = () => openDoc(a);
  }
  const foot = el("div", "file-foot");
  const name = el("span", "file-card-name", `${how.icon} ${a.name}`);
  name.title = a.name;
  const note = el("span", "size", sizeText(a.size));
  foot.append(name, note);
  if (!plays) {
    const open = el("button", "view3d", "Open");
    open.type = "button";
    open.onclick = () => openDoc(a);
    foot.append(open);
  }
  const save = el("a", "size", "Download");
  save.href = fileUrl(a);
  save.download = a.name;
  foot.append(save, folderButton(a));
  card.append(look, foot);
  card.fill = async () => {
    try {
      const shown = await viewers.preview(a);
      for (const link of shown.querySelectorAll?.("a") ?? []) link.removeAttribute("href"); // (the whole preview is one button)
      look.replaceChildren(shown);
      if (shown.note) note.textContent = `${shown.note} · ${sizeText(a.size)}`;
    } catch {
      look.replaceChildren(el("span", "file-none", "No preview for this one"));
    }
  };
  cardWatch.observe(card);
  cards.set(a.id, card);
  return card;
}
// ---------- videos the AIs write ----------

// An AI writes a video as a drawing in code, and this window makes the .mp4 (film.js), one at a time.
const FILMER = crypto.randomUUID();
let filming = null; // { id, done: 0…1 }
const filmNow = (id) => (filming?.id === id ? `Making the video… ${Math.round(filming.done * 100)}%` : "Waiting to be made");
function filmCard(a) {
  const card = el("div", "file-card as-film");
  const look = el("div", "file-look");
  const foot = el("div", "file-foot");
  foot.append(el("span", "file-card-name", `🎬 ${a.name}`));
  if (a.film === "failed") {
    look.append(el("span", "file-none", `Couldn't be made: ${a.why}`));
    const again = el("button", "view3d", "Try again");
    again.type = "button";
    again.onclick = () => call("/api/film", { id: a.id, action: "retry" }).catch((err) => showError(err.message));
    foot.append(again);
  } else {
    const now = el("span", "file-none", filmNow(a.id));
    now.dataset.film = a.id;
    look.append(now);
  }
  const code = el("a", "size", "Code");
  code.href = fileUrl({ id: a.id, name: a.source });
  code.download = a.source;
  code.title = "Download the drawing as the AI wrote it";
  foot.append(code);
  card.append(look, foot);
  return card;
}
let filmLater = 0;
async function makeFilms() {
  if (filming) return;
  const a = state.rooms.flatMap((r) => r.messages).flatMap((m) => m.attachments ?? []).find((x) => x.film === "waiting");
  if (!a) return;
  clearTimeout(filmLater);
  const say = (action, more) => call("/api/film", { id: a.id, by: FILMER, action, ...more });
  const mine = (filming = { id: a.id, done: 0 });
  const show = () => {
    for (const e of document.querySelectorAll(`[data-film="${CSS.escape(a.id)}"]`)) e.textContent = filmNow(a.id);
  };
  let alive = 0;
  let wait = 0;
  try {
    if (!(await say("start")).ok) return;
    alive = setInterval(() => say("going").catch(() => {}), 5000);
    show();
    const { makeFilm } = await import("/film.js");
    const code = await fetch(fileUrl({ id: a.id, name: a.source }));
    if (!code.ok) throw new Error("its code isn't there anymore");
    const { data, silent } = await makeFilm(await code.text(), (done) => {
      mine.done = done;
      show();
    });
    const res = await fetch(`/api/film-made?${new URLSearchParams({ id: a.id, by: FILMER, silent })}`, { method: "POST", headers: { "X-Crosstalk-Secret": secret }, body: data });
    if (!res.ok) throw new Error(await res.text());
  } catch (err) {
    // (another window is making it, or CrossTalk can't be reached: looked at again later)
    if (!alive || !(await say("failed", { why: err.message }).catch(() => null))) wait = 15_000;
  } finally {
    clearInterval(alive);
    filming = null;
    show();
    filmLater = setTimeout(makeFilms, wait || 200);
  }
}
function attachmentsView(list) {
  const box = el("div", "attachments");
  for (const a of list) {
    if (a.film) box.append(filmCard(a));
    else if (a.kind === "picture") {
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
        svg.download = a.source;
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
      save.download = a.name;
      card.append(view, save, folderButton(a));
      box.append(card);
    } else if (a.kind === "folder") {
      const chip = el("span", "file folder", `📁 ${a.name}`);
      fileName(chip, a.path);
      chip.title = `Shared folder: ${a.path}`;
      box.append(chip);
    } else if (viewers?.showing(a)) {
      box.append(fileCard(a, viewers.showing(a)));
    } else {
      const link = el("a", "file", `📄 ${a.name}`);
      link.href = fileUrl(a);
      link.download = a.name;
      link.title = `${a.name} (${sizeText(a.size)}), click to download`;
      link.append(el("span", "size", sizeText(a.size)));
      box.append(link);
    }
  }
  return box;
}

const oneLine = (s) => s.replace(/\s+/g, " ").trim();
const nameOf = (from) => (from === "owner" ? "You" : agentById(from)?.name ?? from);

// What a reply is about: click it to go to that message.
function quoteView(q) {
  const b = el("button", "quote");
  b.type = "button";
  b.title = "Show that message";
  b.append(el("strong", null, nameOf(q.from)), el("span", null, oneLine(q.text).slice(0, 300)));
  b.onclick = () => showInChat({ room: room().id, message: q.id });
  return b;
}

// An AI's question with choices: a button for each, one for writing your own answer, and × to put it away. Once it's
// answered, the buttons stay to show what was picked.
let answering = null; // (the question being answered now, so a second click doesn't send twice)
function askView(m) {
  const { options, question, answer } = m.ask;
  const box = el("div", `ask${answer === undefined ? "" : " done"}`);
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", question);
  const here = room().id;
  const send = async (body) => {
    if (answering === m.id) return;
    answering = m.id;
    for (const b of box.querySelectorAll("button")) b.disabled = true;
    try {
      await call("/api/answer", { room: here, id: m.id, ...body });
      if (body.close) m.ask.answer = "closed";
    } catch (err) {
      showError(err.message);
    } finally {
      answering = null;
      drawn.delete(m.id); // (its buttons work again if that didn't go through)
      drawMessages();
    }
  };
  options.forEach((label, i) => {
    const b = el("button", `${i === 0 ? "first" : ""}${answer === i ? " picked" : ""}`.trim(), `${answer === i ? "✓ " : ""}${label}`);
    b.type = "button";
    b.disabled = answer !== undefined || answering === m.id;
    b.onclick = () => send({ option: i });
    box.append(b);
  });
  const own = el("button", `own${answer === "own" ? " picked" : ""}`, answer === "own" ? "✓ You wrote your own answer" : "Write my own…");
  own.type = "button";
  own.disabled = answer !== undefined || answering === m.id;
  own.onclick = () => answerOwn(m);
  if (answer === undefined || answer === "own") box.append(own);
  if (answer === undefined) {
    const x = el("button", "close", "×");
    x.type = "button";
    x.title = "Put this question away without answering";
    x.setAttribute("aria-label", x.title);
    x.onclick = () => send({ close: true });
    box.append(x);
  }
  return box;
}
// (what's read aloud: the choices too, while there's still one to pick)
const toSay = (m) => (m.ask && m.ask.answer === undefined ? `${m.text}\n\nYour choices: ${m.ask.options.map((o) => o.replace(/[.!?]+$/, "")).join(". ")}. Or say your own answer.` : m.text);

// The buttons on a message (they show when the mouse is on it): Reply, Ask for a review, Pin.
function messageActions(m) {
  const box = el("span", "actions");
  const action = (label, title, fn) => {
    const b = el("button", null, label);
    b.type = "button";
    b.title = title;
    b.onmousedown = (e) => e.preventDefault(); // (what's selected in the message stays selected)
    b.onclick = fn;
    box.append(b);
  };
  action("Reply", "Reply to this message (select part of it first to reply to just that)", () => replyTo(m));
  if (m.from !== "owner" && reviewers(m).length) action("Ask for a review", "Ask another AI to check this answer", (e) => askReview(m, e.currentTarget));
  const pinned = room().pins.some((p) => p.id === m.id);
  action(pinned ? "Unpin" : "Pin", pinned ? "Take this out of Pinned" : "Keep this in the room's Pinned list", () => pin(m.id, !pinned));
  return box;
}

function drawMessages() {
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const r = room();
  if (past && (past.room !== r.id || past.firstMessage !== r.firstMessage || r.messageCount < past.total)) past = null;
  const messages = past?.messages ?? r.messages;
  $("chat-history").hidden = !past;
  if (past) {
    const end = past.start + messages.length;
    $("history-range").textContent = `Messages ${past.start + 1}–${end} of ${r.messageCount}`;
    $("history-older").disabled = !past.start;
    $("history-newer").disabled = end >= r.messageCount;
    const added = r.messageCount - past.total;
    $("history-latest").textContent = added ? `${added} new · Back to latest ↓` : "Back to latest ↓";
  }
  if (!messages.length) {
    const empty = el("div", "empty");
    empty.append(el("h2", null, "Start the conversation"));
    empty.append(el("p", null, "Write to everyone and each AI answers if it has something to add, or @mention one (like @Claude or @Codex) to talk to just that AI. AIs can @mention each other too."));
    drawn.clear();
    log.replaceChildren(empty);
    $("to-latest").hidden = true;
    return;
  }
  // A message is drawn again only when something in it changed, so what's selected in the others stays selected (and a
  // sound playing in one goes on).
  const around = JSON.stringify([r.id, r.folder, r.shared, r.muted, Boolean(viewers), state.agents.map((a) => [a.id, a.name, a.color, usable(a), a.out, a.picture])]);
  if (around !== drawn.around) drawn.clear(), (drawn.around = around);
  const rows = messages.map((m) => {
    const review = m.memoryProposal && r.memoryPending?.some((p) => p.id === m.memoryProposal.id);
    const as = JSON.stringify([m, r.pins.some((p) => p.id === m.id), speaking === m.id, answering === m.id, review]);
    const was = drawn.get(m.id);
    return [m.id, was?.as === as ? was : { as, row: messageRow(m) }];
  });
  drawn.clear();
  for (const [id, it] of rows) drawn.set(id, it);
  const want = rows.map(([, it]) => it.row);
  if (!past && r.messageCount > messages.length) {
    const older = el("button", "older-messages", "Show earlier messages");
    older.type = "button";
    older.onclick = () => showInChat({ room: r.id, message: messages[0].id }, "before");
    want.unshift(older);
  }
  const keep = new Set(want);
  for (const c of [...log.children]) if (!keep.has(c)) c.remove();
  want.forEach((row, i) => log.children[i] !== row && log.insertBefore(row, log.children[i] ?? null));
  linkAgain();
  if (past) return void ($("to-latest").hidden = true);
  // To the newest message: when the owner was there already, just opened the room, or just wrote something. Reading
  // further up, they stay where they are, with a button to go down.
  const last = messages.at(-1).id;
  const before = messages.findIndex((m) => m.id === shown);
  const follow = atBottom || before < 0 || messages.slice(before + 1).some((m) => m.from === "owner");
  if (follow) log.scrollTop = log.scrollHeight;
  if (follow || last !== shown) $("to-latest").hidden = follow;
  shown = last;
  if (seen[r.id] !== last) {
    seen[r.id] = last;
    localStorage.setItem("crosstalk-seen", JSON.stringify(seen));
  }
}
$("to-latest").onclick = () => (log.scrollTop = log.scrollHeight);
log.addEventListener("scroll", () => {
  if (log.scrollHeight - log.scrollTop - log.clientHeight < 80) $("to-latest").hidden = true;
});

// One message, as it shows in the chat.
function messageRow(m) {
  if (m.from === "system") {
    const note = el("div", "msg system");
    const words = el("span");
    words.append(...withFiles(m.text, true));
    note.append(words);
    note.dataset.id = m.id;
    return note;
  }
  const a = m.from === "owner" ? { name: "You", color: "#7c8cff" } : agentById(m.from) ?? { name: m.from, color: "#888" };
  const row = el("div", `msg ${m.from === "owner" ? "owner" : "ai"}`);
  const body = el("div", "body");
  const meta = el("div", "meta");
  const name = el("span", "name", a.name);
  if (m.from !== "owner") name.style.setProperty("--ink", a.color);
  meta.append(name, el("span", "time", time(m.at)));
  if (m.voice) meta.append(el("span", "time", "by voice"));
  if (room().pins.some((p) => p.id === m.id)) {
    const mark = el("span", "pin-mark", "📌");
    mark.title = "Pinned";
    meta.append(mark);
  }
  if (m.from !== "owner" && m.text) {
    const say = el("button", `speak${speaking === m.id ? " on" : ""}`, speaking === m.id ? "■" : "🔊");
    say.type = "button";
    say.title = speaking === m.id ? "Stop reading" : "Read this aloud";
    say.onclick = () => (speaking === m.id ? stopSpeaking() : speak([{ id: m.id, text: toSay(m), from: m.from }]));
    meta.append(say);
  }
  meta.append(messageActions(m));
  body.append(meta);
  if (m.replyTo) body.append(quoteView(m.replyTo));
  if (m.text) body.append(richText(m.text));
  if (m.attachments?.length) body.append(attachmentsView(m.attachments));
  if (m.ask && m.ask.answer !== "closed") body.append(askView(m));
  if (m.memoryProposal) {
    const suggestion = room().memoryPending?.find((p) => p.id === m.memoryProposal.id);
    if (suggestion) body.append(teamButton("Review memory suggestion", () => {
      openTeam("review");
      reviewSuggestion(room(), suggestion);
    }, "p-small tm-review"));
  }
  // (the AIs that read it and stayed quiet, so nobody wonders whether they're stuck)
  const quiet = (m.passed ?? []).map((id) => agentById(id)?.name).filter(Boolean);
  if (quiet.length) body.append(el("div", "passed", `${[quiet.slice(0, -1).join(", "), quiet.at(-1)].filter(Boolean).join(" and ")} read this and had nothing to add`));
  row.dataset.id = m.id;
  row.append(avatar(a.name, a.color), body);
  return row;
}

const STATUS = {
  ready: "Ready",
  out: "Out of usage",
  thinking: "Thinking…",
  waiting: "Waiting for its turn",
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
const statusHere = (a) => (a.status === "ready" ? room().activity[a.id] ?? (a.out ? "out" : "ready") : a.status);

// The two sidebars become drawers when there isn't enough room beside the chat.
const smallRooms = matchMedia("(max-width: 760px)");
const smallTeam = matchMedia("(max-width: 1100px)");
function showRooms(on) {
  $("navigation").hidden = !on;
  $("side-resize").hidden = !on;
  $("nav-open").hidden = on;
}
function showPeople(on) {
  $("people").hidden = !on;
  $("team-toggle").setAttribute("aria-expanded", String(on));
}
function resetRooms() {
  showRooms(!smallRooms.matches && localStorage.getItem("crosstalk-hide-rooms") !== "yes");
}
function resetPeople() {
  showPeople(!document.querySelector(".main[data-panel]") && !smallTeam.matches && localStorage.getItem("crosstalk-hide-team") !== "yes");
}
smallRooms.onchange = resetRooms;
smallTeam.onchange = resetPeople;
resetRooms();
resetPeople();
function toggleRooms(on) {
  showRooms(on);
  if (!smallRooms.matches) localStorage.setItem("crosstalk-hide-rooms", on ? "no" : "yes");
}
$("nav-close").onclick = () => {
  toggleRooms(false);
  $("nav-open").focus();
};
$("nav-open").onclick = () => {
  toggleRooms(true);
  $("nav-close").focus();
};
$("team-toggle").onclick = () => {
  const on = $("people").hidden;
  if (on) {
    showPanel(null);
    makeRoom();
  }
  showPeople(on);
  if (on && smallTeam.matches) $("team-close").focus();
  if (!smallTeam.matches) localStorage.setItem("crosstalk-hide-team", on ? "no" : "yes");
};
$("team-close").onclick = () => {
  showPeople(false);
  $("team-toggle").focus();
};
$("room-details").onclick = $("team-settings").onclick = () => $("project-button").click();
$("view-files").onclick = () => $("files-button").click();
$("team-switch").onclick = async () => {
  const r = room();
  $("team-switch").disabled = true;
  try {
    await call("/api/room-team", { room: r.id, team: !r.team });
  } catch (err) {
    showError(err.message);
  } finally {
    $("team-switch").disabled = false;
  }
};

function disclosure(button, panel, prepare) {
  const set = (on) => {
    $(panel).hidden = !on;
    if (!on && panel === "room-actions") $("export-menu").hidden = true;
    $(button).setAttribute("aria-expanded", String(on));
  };
  $(button).onclick = () => {
    if ($(panel).hidden) prepare?.();
    set($(panel).hidden);
  };
  document.addEventListener("click", (e) => {
    if ($(panel).hidden || $(button).contains(e.target)) return;
    if (panel === "room-actions" && $("export").contains(e.target)) return;
    set(false);
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$(panel).hidden) {
      set(false);
      $(button).focus();
    }
  });
}
disclosure("room-more", "room-actions");
disclosure("mention-toggle", "chips");
disclosure("attach", "attach-menu");
disclosure("mic-more", "mic-menu", drawMics);

document.addEventListener("click", (e) => {
  if (smallRooms.matches && !e.target.closest("#navigation, #nav-open, #room-search")) showRooms(false);
  if (smallTeam.matches && !e.target.closest("#people, #team-toggle")) showPeople(false);
}, true);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
  if (smallRooms.matches) showRooms(false);
  if (smallTeam.matches) showPeople(false);
});

function keyboardClick(item) {
  item.tabIndex = 0;
  item.onkeydown = (e) => {
    if (e.target === item && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      item.click();
    }
  };
}

// A picture for an AI: the owner clicks its circle and picks one. It becomes a small square here, so what's sent is
// always a plain little PNG, whatever kind of picture it was.
const PICTURE_SIDE = 192;
let pictureFor = null;
function changePicture(a) {
  pictureFor = a.id;
  if (!a.picture) return $("picture-file").click();
  $("picture-title").textContent = `${a.name}'s picture`;
  $("picture-now").replaceChildren(avatar(a.name, a.color));
  $("picture-dialog").showModal();
}
async function smallPicture(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const [w, h] = [img.naturalWidth || PICTURE_SIDE, img.naturalHeight || PICTURE_SIDE];
    const side = Math.min(w, h); // (the middle of it, as a square)
    const canvas = el("canvas");
    canvas.width = canvas.height = PICTURE_SIDE;
    const draw = canvas.getContext("2d");
    draw.imageSmoothingQuality = "high";
    draw.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, PICTURE_SIDE, PICTURE_SIDE);
    return canvas.toDataURL("image/png").split(",")[1];
  } finally {
    URL.revokeObjectURL(url);
  }
}
$("picture-file").onchange = async (e) => {
  const file = e.target.files[0];
  const id = pictureFor;
  e.target.value = ""; // (so the same picture can be picked again)
  if (!file || !id) return;
  const picture = await smallPicture(file).catch(() => null);
  if (!picture) return alert(`CrossTalk couldn't open ${file.name} as a picture. Try a PNG or JPG.`);
  call("/api/agent-picture", { id, picture }).catch((err) => alert(err.message));
};
$("picture-choose").onclick = () => {
  $("picture-dialog").close();
  $("picture-file").click();
};
$("picture-remove").onclick = () => {
  $("picture-dialog").close();
  call("/api/agent-picture", { id: pictureFor, picture: null }).catch((err) => alert(err.message));
};

// Only attachments in the current chat. Older files stay available through All files.
function drawRecent(r) {
  const list = $("recent-list");
  const seen = new Set();
  list.replaceChildren();
  for (let i = r.messages.length - 1; i >= 0 && seen.size < 3; i--) {
    for (const a of r.messages[i].attachments ?? []) {
      if (a.kind === "folder" || seen.has(a.id)) continue;
      seen.add(a.id);
      const item = el("button");
      item.type = "button";
      item.title = a.name;
      const ext = a.name.split(".").at(-1).slice(0, 4).toUpperCase();
      item.append(el("span", "file-type", ext), el("span", "room-label", a.name));
      item.onclick = () => {
        if (smallTeam.matches) showPeople(false);
        if (a.kind === "model") openModel(a);
        else if (a.kind === "file" && viewers?.showing(a)) openDoc(a);
        else showInChat({ room: r.id, message: r.messages[i].id });
      };
      list.append(item);
      if (seen.size === 3) break;
    }
  }
  $("recent-files").hidden = !seen.size;
}

function drawRooms() {
  $("rooms").replaceChildren();
  $("projects").replaceChildren();
  for (const r of state.rooms) {
    const li = el("li", `room${r.id === room().id ? " on" : ""}`);
    const icon = r.folder ? document.querySelector("#files-button svg").cloneNode(true) : el("span", "room-icon", "#");
    li.append(icon, el("span", "room-label", r.name));
    keyboardClick(li);
    li.setAttribute("role", "button");
    if (r.id === room().id) li.setAttribute("aria-current", "true");
    const busy = Object.values(r.activity).includes("thinking");
    const fresh = r.id !== room().id && r.messages.length && seen[r.id] !== r.messages.at(-1).id;
    if (busy) li.append(el("span", "dot thinking"));
    else if (fresh) li.append(el("span", "new-dot"));
    if (r.id !== room().id && drafts[r.id]?.text?.trim()) {
      const d = el("span", "draft-mark", "✎");
      d.title = "You have a message here you haven't sent";
      li.append(d);
    }
    li.title = r.folder ?? r.name;
    li.onclick = () => openRoom(r.id);
    li.oncontextmenu = (e) => {
      e.preventDefault();
      showRoomMenu(r, e.clientX, e.clientY);
    };
    $(r.folder ? "projects" : "rooms").append(li);
  }
  $("projects-label").hidden = !$("projects").childElementCount;
  const r = room();
  $("team-switch").setAttribute("aria-checked", String(Boolean(r.team)));
  drawRecent(r);
  $("room-name").textContent = r.name;
  $("room-info").replaceChildren(...(r.folder ? [fileName(el("span", null, r.folder), r.folder)] : []), [r.folder && r.claudeFrom && " · ", r.claudeFrom && `Claude carried on "${r.claudeFrom}"`].filter(Boolean).join(""));
  $("delete-room").hidden = r.id === "general";
}

function openRoom(id) {
  if (smallRooms.matches) showRooms(false);
  jump++;
  past = null;
  current = id;
  localStorage.setItem("crosstalk-room", id);
  shown = "";
  draw();
  text.focus();
}

// ---------- what the AIs are doing right now ----------
//
// A line above the message box for each one at work: its step (as its own tool reports it), and for how long. Click it
// for the steps so far and the message it's answering.

const STEP = {
  start: () => "Starting up",
  think: () => "Thinking",
  read: (w) => `Reading ${w || "a file"}`,
  list: (w) => `Looking through ${w || "the folder"}`,
  search: (w) => (w ? `Searching for “${w}”` : "Searching the files"),
  edit: (w) => `Editing ${w || "a file"}`,
  write: (w) => `Writing ${w || "a file"}`,
  run: (w) => `Running ${w || "a command"}`,
  note: (w) => `“${w}”`,
  answer: () => "Writing its answer",
  tool: (w) => `Using ${w || "a tool"}`,
};
const stepText = (s) => `${(STEP[s.do] ?? STEP.think)(s.what)}${s.chars ? ` · ${s.chars.toLocaleString()} character${s.chars === 1 ? "" : "s"}` : ""}`;
function lasted(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n) => String(n).padStart(2, "0");
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${two(s % 60)}s` : `${Math.floor(s / 3600)}h ${two(Math.floor(s / 60) % 60)}m`;
}
const openWork = new Set(); // "room|agent" → its steps are showing
// (said after two minutes with nothing from an AI: it may be busy with something long, or stuck)
const quietText = (last) => (Date.now() - last > 120_000 ? `nothing new for ${lasted(Date.now() - last)}` : "");
// (the lines are drawn again several times a second, and a click must land on the button it started on)
let pressing = false;
$("typing").addEventListener("pointerdown", () => (pressing = true));
for (const e of ["pointerup", "pointercancel"]) window.addEventListener(e, () => pressing && setTimeout(() => ((pressing = false), drawWork())));
let workClock = null;
const clockFrom = (cls, since) => {
  const t = el("span", cls, lasted(Date.now() - since));
  t.dataset.since = since;
  return t;
};
function drawWork() {
  if (pressing) return;
  const box = $("typing");
  const log = $("log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const focused = document.activeElement?.dataset?.work ?? document.activeElement?.dataset?.stop;
  const onStop = Boolean(document.activeElement?.dataset?.stop);
  const scrolled = Object.fromEntries([...box.querySelectorAll(".work-steps")].map((x) => [x.dataset.steps, x.scrollHeight - x.scrollTop - x.clientHeight < 20 ? null : x.scrollTop]));
  box.replaceChildren();
  const r = room();
  for (const a of state.agents) {
    const here = statusHere(a);
    if (here !== "thinking" && here !== "waiting") continue;
    const id = `${r.id}|${a.id}`;
    const p = here === "thinking" ? r.progress?.[a.id] : null;
    const line = el(p ? "button" : "div", "work-line");
    line.append(el("span", `dot ${here}`), el("span", "work-name", a.name), el("span", "work-step", p?.look ? "Having a quick look at the chat" : p ? stepText(p.steps.at(-1)) : here === "waiting" ? "Waiting for its turn" : "Thinking"));
    const more = r.queued?.[a.id];
    if (more) {
      const q = el("span", "work-more", `+${more} waiting`);
      q.title = `${a.name} has ${more} more message${more === 1 ? "" : "s"} to answer after this one`;
      line.append(q);
    }
    const top = el("div", "work-top");
    const stop = el("button", "work-stop", "Stop");
    stop.type = "button";
    stop.title = `Stop ${a.name} (the others carry on)`;
    stop.setAttribute("aria-label", `Stop ${a.name}`);
    stop.dataset.stop = id;
    stop.onclick = () => {
      stop.disabled = true;
      call("/api/agent-stop", { room: r.id, id: a.id }).catch((err) => alert(err.message));
    };
    top.append(line, stop);
    box.append(top);
    if (onStop && focused === id) stop.focus({ preventScroll: true });
    if (!p) continue;
    const quiet = el("span", "work-quiet", quietText(p.last));
    quiet.dataset.last = p.last;
    line.append(quiet, clockFrom("work-time", p.since), el("span", "work-arrow", openWork.has(id) ? "▾" : "▸"));
    line.type = "button";
    line.dataset.work = id;
    line.title = openWork.has(id) ? "Hide the steps" : "Show the steps";
    line.setAttribute("aria-expanded", String(openWork.has(id)));
    line.onclick = () => {
      openWork.has(id) ? openWork.delete(id) : openWork.add(id);
      drawWork();
    };
    if (!onStop && focused === id) line.focus({ preventScroll: true });
    if (!openWork.has(id)) continue;
    const more2 = el("div", "work-steps");
    more2.dataset.steps = id;
    if (p.about?.text) more2.append(el("div", "work-about", `${p.look ? "Looking at what came in, up to" : "Answering"} ${p.about.from === "owner" ? "you" : nameOf(p.about.from)}: “${p.about.text}”`));
    if (p.earlier) more2.append(el("div", "work-about", `${p.earlier} earlier step${p.earlier === 1 ? "" : "s"}`));
    p.steps.forEach((s, i) => {
      const next = p.steps[i + 1];
      const row = el("div", `work-row${next ? "" : " now"}`);
      row.append(el("span", "work-what", stepText(s)), next ? el("span", "work-time", lasted(next.at - s.at)) : clockFrom("work-time", s.at));
      more2.append(row);
    });
    const minutes = Math.round(p.limit / 60000);
    const until = el("div", "work-about", minutes ? `CrossTalk stops it if it isn't done after ${minutes === 60 ? "1 hour" : `${minutes} minutes`}.` : p.limit ? "" : "There's no time limit: it goes on until it's done, or you click Stop.");
    if (!p.look) {
      const change = el("button", "work-change", "Change");
      change.type = "button";
      change.onclick = () => (openSettings("models"), $("time-limit").scrollIntoView({ block: "center" }), $("time-limit").focus());
      until.append(" ", change);
    }
    more2.append(until);
    box.append(more2);
    more2.scrollTop = scrolled[id] ?? more2.scrollHeight;
  }
  if (atBottom) log.scrollTop = log.scrollHeight; // (the lines take some of the chat's height)
  const ticking = box.querySelector("[data-since]");
  if (ticking && !workClock) workClock = setInterval(() => document.querySelectorAll("#typing [data-since]").forEach((t) => (t.textContent = lasted(Date.now() - t.dataset.since))) || document.querySelectorAll("#typing [data-last]").forEach((t) => (t.textContent = quietText(Number(t.dataset.last)))), 1000);
  if (!ticking) clearInterval(workClock), (workClock = null);
}

const ACCESS_LINE = { both: "Can read and write in this room's folder", write: "Can add files to this room's folder" };
function drawAgents() {
  $("agent-count").textContent = state.agents.length;
  const list = $("agents");
  list.replaceChildren();
  for (const a of state.agents) {
    const muted = room().muted?.includes(a.id);
    const li = el("li", `agent${usable(a) ? "" : " dim"}${muted && usable(a) ? " muted" : ""}`);
    const who = el("div", "who");
    const here = statusHere(a);
    const heading = el("span", "agent-heading");
    const status = el("span", "state", muted && here === "ready" ? "Muted" : STATUS[here] ?? here);
    status.classList.toggle("available", here === "ready" && !muted);
    heading.append(el("strong", null, a.name), status);
    who.append(heading);
    li.style.setProperty("--ink", a.color);
    heading.title = a.maker;
    if (usable(a) && a.out?.resets) who.append(el("span", "only-at", `Resets ${a.out.resets}`));
    if (usable(a) && !muted && room().quiet?.includes(a.id)) who.append(el("span", "only-at", "Answers only when @mentioned"));
    const high = usable(a) && highest(a.id);
    const choice = room()?.choices?.[a.id];
    who.append(el("span", "choice", usable(a) && choice ? choice : a.maker));
    if (usable(a)) who.append(...planBars(a));
    if (high && high.used >= state.settings.alerts.at && high.resets != null && !a.out?.resets) who.append(el("span", "limit-warn", `⚠ Its ${high.name} limit ${resetText(high.resets)}`));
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
    const reads = room().coding ? (a.codes ? "Writes code in its own copy of this project" : "Reads and reviews the code (can't write it)") : ACCESS_LINE[room().folder ? accessOf(room(), a.id) : "read"] ?? a.reads;
    if (usable(a) && reads && here !== "out") who.append(el("span", "reads", reads));
    const face = avatar(a.name, a.color, BUSY.has(here) || here === "compacting" ? "thinking" : here);
    face.classList.add("face");
    face.title = a.picture ? `Change ${a.name}'s picture` : `Choose a picture for ${a.name}`;
    face.setAttribute("role", "button");
    face.setAttribute("aria-label", face.title);
    keyboardClick(face);
    face.onclick = (e) => {
      e.stopPropagation(); // (the rest of the row opens its model)
      changePicture(a);
    };
    li.append(face, who);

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
      if (a.out) {
        const b = el("button", "connect", "Try again");
        b.type = "button";
        b.title = `Ask ${a.name} again once it has usage (it answers what it missed in this room)`;
        b.onclick = (e) => {
          e.stopPropagation();
          call("/api/agent-retry", { id: a.id, room: room().id }).catch((err) => alert(err.message));
        };
        li.append(b);
      }
      li.title = `Click to choose ${a.name}'s model and effort`;
      keyboardClick(li);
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
    if (a.status === "signing-in") {
      const note = el("li", "connect-note", `A sign-in page for ${a.maker} opened in your browser. Sign in there, then come back.`);
      const stop = el("button", "connect", "Closed the page?");
      stop.type = "button";
      stop.title = "Stops waiting for this sign-in, so you can start it again";
      stop.onclick = () => call("/api/connect", { id: a.id, stop: true }).catch((err) => alert(err.message));
      note.append(stop);
      list.append(note);
    }
  }
  const chips = $("chips");
  chips.replaceChildren();
  for (const a of state.agents.filter((a) => usable(a) && !room().muted?.includes(a.id))) {
    const c = el("button", "chip", `@${a.name}`);
    c.type = "button";
    c.onclick = () => mention(a.name);
    chips.append(c);
  }
  $("mention-toggle").disabled = !chips.childElementCount;
  drawWork();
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
  if (draftRoom !== room().id) showDraft();
  drawRooms();
  drawAgents();
  drawTeamHub();
  drawMessages();
  makeFilms();
  drawVoice();
  drawUpdates();
  drawToolUpdates();
  drawRulesButton();
  drawPins();
  if (!$("files-panel").hidden) loadFiles(), loadPages();
  if (!$("project-panel").hidden) {
    if (projectFor !== room().id) loadProject();
    else {
      drawMemory();
      drawTeam();
      // (while AIs write code here, what they've done is looked at again as they answer)
      if (!projectBusy && !typingInProject() && projectWatch(room()) !== projectKey) loadProject();
    }
  }
  if ($("settings-dialog").open) drawSettingsLive();
  checkAlerts();
  notifyNew();
  readNew();
  callStep();
}

// ---------- the 3D viewer ----------

let closeModel = null;
let opening = 0; // (which file was asked for last: one that loads slowly doesn't land on top of the next)
// A document, table, web page or text file, opened in the same window as the 3D models.
async function openDoc(a) {
  viewerFor(null);
  const host = $("model-view");
  const mine = ++opening;
  closeModel?.();
  closeModel = null;
  host.replaceChildren();
  host.classList.add("docs");
  $("model-name").textContent = a.name;
  $("model-download").href = fileUrl(a);
  $("model-download").download = a.name; // (or a sound or a video would open in place of CrossTalk)
  $("model-note").textContent = "Loading…";
  $("model-dialog").showModal();
  try {
    const inside = host.appendChild(el("div", "doc-host")); // (its own box, so closing it late can't empty another file's)
    const close = await viewers.openFile(a, inside, (note) => mine === opening && ($("model-note").textContent = note), { sealed: Boolean(state.desktop) });
    if ($("model-dialog").open && mine === opening) closeModel = close;
    else close();
  } catch (err) {
    if (mine === opening) $("model-note").textContent = `Couldn't show this file: ${err.message}. You can still download it.`;
  }
}
// A web page in this room's folder, with the files it uses there. It fills most of the window, and can be loaded again
// while the AIs work on it.
let pageOpen = null; // { room, name }
function viewerFor(page) {
  pageOpen = page;
  $("model-dialog").classList.toggle("page", Boolean(page));
  $("model-reload").hidden = $("model-folder").hidden = !page;
  $("model-download").hidden = Boolean(page);
}
async function openPage(name, id = room().id, again = false) {
  const mine = ++opening;
  const wanted = () => mine === opening && (!again || $("model-dialog").open); // (closed while it loaded again: it stays closed)
  try {
    const { page, name: called, online } = await call("/api/open-page", { room: id, name });
    if (!wanted()) return;
    viewerFor({ room: id, name });
    closeModel?.();
    const host = $("model-view");
    host.classList.add("docs");
    $("model-name").textContent = called;
    $("model-note").textContent = online ? "It asks for files from the internet, which don't load here. If something's missing, ask an AI to save them in the folder" : `Runs closed off: it can't ${state.desktop ? "go online" : "load anything from the internet"}, reach your chats or change your files`;
    host.replaceChildren(viewers.pageFrame(called, page));
    closeModel = () => host.replaceChildren();
    if (!$("model-dialog").open) $("model-dialog").showModal();
  } catch (err) {
    if (wanted()) alert(err.message);
  }
}
$("model-reload").onclick = () => pageOpen && openPage(pageOpen.name, pageOpen.room, true);
$("model-folder").textContent = `Show in ${EXPLORER}`;
$("model-folder").onclick = () => pageOpen && showFile(pageOpen);
async function openModel(a) {
  viewerFor(null);
  const mine = ++opening;
  closeModel?.();
  closeModel = null;
  $("model-view").replaceChildren();
  $("model-view").classList.remove("docs");
  const dialog = $("model-dialog");
  $("model-name").textContent = a.name;
  $("model-download").href = fileUrl(a);
  $("model-download").download = a.name; // (or a sound or a video would open in place of CrossTalk)
  $("model-note").textContent = "Loading…";
  dialog.showModal();
  try {
    const { showModel } = await import("/viewer.js");
    if (mine !== opening) return;
    const close = await showModel($("model-view"), fileUrl(a), a.name);
    if (!$("model-dialog").open || mine !== opening) return close();
    closeModel = close;
    $("model-note").textContent = "Drag to turn · scroll to zoom · right-drag to move";
  } catch (err) {
    if (mine === opening) $("model-note").textContent = `Couldn't show this model: ${err.message}`;
  }
}
$("model-close").onclick = () => $("model-dialog").close();
$("model-dialog").addEventListener("close", () => {
  if ($("model-dialog").open) return; // (this can come late, when the next file is already open)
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
const PAGES_FIRST = 12; // (the newest ones; the rest after a click, so they don't bury what's shared in the chat)
let pagesHere = { key: "", list: [] }; // the web pages in this room's folder, looked for again after each message
async function loadPages() {
  const r = room();
  const key = `${r.id}|${r.folder}|${r.messages.at(-1)?.id}`;
  if (pagesHere.key === key) return;
  pagesHere = pagesHere.key.startsWith(`${r.id}|`) ? { ...pagesHere, key } : { key, list: [] };
  const { pages, total, partial } = r.folder ? await call("/api/pages", { room: r.id }).catch(() => ({ pages: [] })) : { pages: [] };
  if (pagesHere.key !== key) return;
  Object.assign(pagesHere, { list: pages, missing: Boolean(partial) || total > pages.length });
  drawFiles();
}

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
  // (the web pages in this room's folder come first: they aren't in the chat, but they open here too)
  const pages = here && ["all", "code"].includes(type) && who.value === "all" && pagesHere.key.startsWith(`${room().id}|`) ? pagesHere.list.filter((p) => p.name.toLowerCase().includes(q)) : [];
  const count = list.length + pages.length;
  $("files-count").textContent = `${count} ${count === 1 ? "item" : "items"}`;
  const shown = q || pagesHere.all ? pages : pages.slice(0, PAGES_FIRST);
  for (const p of shown) {
    const item = el("div", "file-item");
    const info = el("div", "file-info");
    const actions = el("div", "file-actions");
    for (const [label, fn] of [["Open", () => openPage(p.name)], [`Show in ${EXPLORER}`, () => showFile({ name: p.name })]]) {
      const b = el("button", null, label);
      b.type = "button";
      b.onclick = fn;
      actions.append(b);
    }
    info.append(el("div", "file-name", p.name), el("div", "file-meta", `Web page in this room's folder · ${new Date(p.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} · ${sizeText(p.size)}`), actions);
    item.append(el("div", "file-thumb", "🌐"), info);
    item.title = p.name;
    box.append(item);
  }
  if (pages.length > shown.length) {
    const more = el("button", "files-more", `Show ${pages.length - shown.length} older web page${pages.length - shown.length === 1 ? "" : "s"}`);
    more.type = "button";
    more.onclick = () => ((pagesHere.all = true), drawFiles());
    box.append(more);
  } else if (pages.length && pagesHere.missing) box.append(el("p", "files-note", "This folder has a lot in it, so some web pages aren't listed. They still open when you click their name in the chat."));
  if (!count) box.append(el("p", "files-empty", allFiles.length ? "Nothing matches these filters." : "Pictures, 3D models and files shared in the chat show up here."));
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
    else if (f.kind === "file" && viewers?.showing(f)) action("Open", () => openDoc(f));
    else if (f.kind === "picture") action("Open", () => window.open(fileUrl(f), "_blank", "noopener"));
    if (f.kind !== "folder") action("Download", () => {
      const a = el("a");
      a.href = fileUrl(f);
      a.download = f.name;
      a.click();
    });
    action(`Show in ${EXPLORER}`, () => showFile(f.kind === "folder" ? { room: f.room, name: f.path } : { id: f.id, name: f.name }));
    action("Show in chat", () => showInChat(f));
    info.append(actions);
    item.append(thumb, info);
    item.title = f.path ?? f.name;
    box.append(item);
  }
}

function backToLatest() {
  jump++;
  past = null;
  shown = "";
  drawMessages();
}
$("history-latest").onclick = backToLatest;
$("history-older").onclick = () => showInChat({ room: past.room, message: past.messages[0].id }, "before");
$("history-newer").onclick = () => showInChat({ room: past.room, message: past.messages.at(-1).id }, "after");

async function showInChat({ room: id, message }, side) {
  if (!state.rooms.some((r) => r.id === id)) return showError("That room is no longer here.");
  if (id !== room().id) openRoom(id);
  if (document.querySelector(".main").clientWidth < 880) showPanel(null);
  const mine = ++jump;
  if (side || !(past?.messages ?? room().messages).some((m) => m.id === message)) {
    if (!side && room().messages.some((m) => m.id === message)) past = null;
    else {
      try {
        const page = await call("/api/history", { room: id, id: message, side });
        if (mine !== jump || id !== room().id) return;
        if (!page.messages.length || page.firstMessage !== room().firstMessage) return showError("The chat changed. Try again.");
        past = { ...page, room: id, total: room().messageCount };
      } catch (err) {
        if (mine === jump) showError(err.message);
        return;
      }
    }
    drawMessages();
  }
  requestAnimationFrame(() => {
    if (mine !== jump || id !== room().id) return;
    if (side) {
      log.scrollTop = side === "before" ? log.scrollHeight : 0;
      return;
    }
    const row = log.querySelector(`[data-id="${CSS.escape(message)}"]`);
    if (!row) return showError("That message is no longer here.");
    row.scrollIntoView({ block: row.offsetHeight > log.clientHeight ? "start" : "center" });
    row.classList.add("flash");
    setTimeout(() => row.classList.remove("flash"), 1800);
  });
}

$("files-button").onclick = () => {
  showPanel("files-panel");
  if (!$("files-panel").hidden) (pagesHere.key = ""), loadFiles(), loadPages();
};
$("files-close").onclick = () => $("files-button").click();
for (const id of ["files-search", "files-type", "files-who", "files-scope"]) $(id).addEventListener("input", drawFiles);

// ---------- the Project settings panel: the room's code (what changed, branches, GitHub), its instructions and memory ----------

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

// What the AIs can do in this room's own folder (the same choice as in New room).
function drawAccess(box) {
  const r = room();
  if (!r.folder || project.folder !== r.folder) return;
  const s = pSection("What the AIs can do here");
  if (r.coding) s.append(el("p", "p-hint", "While \"AIs writing code\" is on, they work in their own copies and only read this folder."));
  else {
    const note = el("p", "p-hint access-note", accessNote(r));
    // (changes go one after another, so two quick ones can't land in the wrong order)
    let saving = Promise.resolve();
    const pick = (now) => {
      saving = saving
        .then(() => call("/api/room-access", { room: r.id, ...now }))
        .then(() => (note.textContent = accessNote({ ...r, ...now, sameTime: room().sameTime })))
        .catch((err) => {
          alert(err.message);
          if (room().id === r.id) drawProject();
        });
    };
    s.append(accessChoice("access-here", r, pick, true), note);
  }
  box.append(s);
}

// How the AIs work together in a room: teamwork, and whether Claude and Codex take turns in its folder. The same
// choices are in Project settings and in the New room window. `pick` gets { team } or { sameTime }.
function drawTeamOptions(box, r, pick) {
  const on = box.contains(document.activeElement) ? document.activeElement.dataset.team : null;
  box.replaceChildren();
  const option = (id, type, checked, label, hint, change) => {
    const row = el("label", "p-toggle");
    const input = el("input");
    Object.assign(input, { type, checked, name: `${box.id}-${type === "radio" ? "turns" : id}` });
    input.dataset.team = id;
    input.onchange = change;
    const words = el("span");
    words.append(label, el("span", "team-what", hint));
    row.append(input, words);
    box.append(row);
    if (on === id) input.focus({ preventScroll: true });
  };
  option("team", "checkbox", r.team, "Teamwork", "The AIs divide shared jobs, start their parts and can read new replies as they work. You can ask for a plan first. Each AI can also take up to two extra looks per message from you. This uses more of your plans.", (e) => pick({ team: e.target.checked }));
  option("private", "checkbox", Boolean(r.private), "Private room", "Keep activity separate from other rooms. Notes for every room still apply.", (e) => pick({ private: e.target.checked }));
  if (!r.folder || r.coding) return;
  if (!bothWriters(r))
    return void box.append(el("div", "team-title", "When Claude and Codex can both read and write in the folder, you can also pick whether they take turns there or work at the same time."));
  box.append(el("div", "team-title", "When Claude and Codex both change files here"));
  option("turns", "radio", !r.sameTime, "Take turns", "One waits while the other works. Best for changing files that are already there.", () => pick({ sameTime: false }));
  option("same", "radio", r.sameTime, "Work at the same time", "Nobody waits. CrossTalk saves their files, so Codex can't run programs here, and big files take longer to change. If a file changed meanwhile, theirs is saved next to it.", () => pick({ sameTime: true }));
}
function drawTeam() {
  const r = room();
  const note = document.querySelector("#project-code .access-note");
  if (note) note.textContent = accessNote(r); // (Codex runs commands only while they take turns)
  drawTeamOptions($("team-options"), r, (now) => call("private" in now ? "/api/room-privacy" : "/api/room-team", { room: r.id, ...now }).catch((err) => (alert(err.message), drawTeam())));
}

// (a branch name or a link being typed: drawing the panel again would wipe it)
const typingInProject = () => projectFor === room().id && [...$("project-code").querySelectorAll(".p-input")].some((i) => i.value.trim() || i === document.activeElement);
function drawProject() {
  const box = $("project-code");
  box.replaceChildren();
  drawMemory();
  drawTeam();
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
  drawAccess(box);
  if (info?.problem) {
    const s = pSection("Changes and branches");
    s.append(info.noGit
      ? el("p", "p-hint", "To see changes and branches here, install Git from git-scm.com, then quit CrossTalk (Settings → App) and open it again. Chatting and the choices above work without it.")
      : el("p", "p-note error", info.problem));
    return box.append(s);
  }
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
  tick.onchange = () => {
    const turn = (more) => projectDo(tick.checked ? "Turning it on" : "Turning it off", "coding", { on: tick.checked, ...more }, ({ runs }) => {
      // (the project's own git settings start a program: the owner says whether that's fine)
      if (runs && confirm(`This project's git settings start a program when files are saved or copied:\n\n${runs.join("\n")}\n\nMaking the AIs' copies runs it on this PC. Go on if you know this project.`)) setTimeout(() => turn({ trust: true }));
    });
    turn();
  };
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

// Memory and recent work. Keep the editor separate from live chat updates so a reply can't erase a draft.
const categoryNames = { you: "About you", preferences: "Your preferences", ais: "About the AIs", general: "General" };
const scopeNames = { room: "This room", all: "Every room" };
const teamDialog = $("team-dialog");
const noteDialog = $("note-dialog");
let teamPage = "notes";
let teamFor, teamKey;

function teamButton(label, click, cls = "") {
  const b = el("button", cls, label);
  b.type = "button";
  b.onclick = async () => {
    if (b.disabled) return;
    b.disabled = true;
    try {
      await click();
    } catch (err) {
      teamFeedback(err.message);
    } finally {
      b.disabled = false;
    }
  };
  return b;
}

function teamFeedback(message) {
  if (!teamDialog.open) return alert(message);
  $("team-feedback").textContent = message;
  $("team-feedback").hidden = false;
}
function openTeam(page) {
  if ($("settings-dialog").open) $("settings-dialog").close();
  teamFor = room().id;
  teamPage = page;
  teamKey = null;
  $("team-feedback").hidden = true;
  drawTeamHub(true);
  if (!teamDialog.open) teamDialog.showModal();
  $("team-content").scrollTop = 0;
  $("team-" + page).focus();
}
$("team-done").onclick = () => teamDialog.close();
$("team-prefs").onclick = () => {
  teamDialog.close();
  openSettings("memory");
};
for (const page of ["notes", "review", "board"]) $("team-" + page).onclick = () => openTeam(page);
$("open-memory").onclick = $("manage-memory").onclick = $("settings-memory").onclick = () => openTeam(room().memoryPending.length ? "review" : "notes");
$("open-board").onclick = $("project-board").onclick = $("settings-board").onclick = () => openTeam("board");

function drawTeamHub(opening = false) {
  const r = room();
  const pending = r.memoryPending.length;
  $("memory-badge").hidden = !pending;
  $("memory-badge").textContent = pending;
  $("open-memory").title = pending ? `${pending} memory suggestions to review` : "Manage notes and suggestions";
  $("manage-memory").textContent = pending ? `Review (${pending})` : "Manage";
  if (!opening && !teamDialog.open) return;
  if (teamFor !== r.id) {
    noteDialog.close();
    teamDialog.close();
    return;
  }
  $("team-room").textContent = r.name;
  $("team-review").textContent = pending ? `Review (${pending})` : "Review";
  for (const page of ["notes", "review", "board"]) $("team-" + page).setAttribute("aria-pressed", String(teamPage === page));
  const shared = teamPage === "board" ? sharedWork(r, state.rooms, state.settings.shareActivity) : [];
  const key = JSON.stringify(teamPage === "notes" ? [r.memory, state.memory]
    : teamPage === "review" ? [r.memoryPending, r.memoryUndo, state.settings.memoryMode]
    : [shared, r.workLog, r.private, r.team, r.activity, r.muted, r.quiet, r.choices, r.accessFor, r.access, r.coding, r.folder,
        state.settings.shareActivity, state.agents.map((a) => [a.status, a.out]), Object.values(r.progress).map((p) => p.steps.at(-1))]);
  if (teamKey === key) return;
  teamKey = key;
  const box = $("team-content");
  box.replaceChildren();
  if (teamPage === "notes") showNotes(box, r);
  else if (teamPage === "review") showReviews(box, r);
  else showBoard(box, r, shared);
}

function teamLine(...parts) {
  const row = el("div", "tm-line");
  row.append(...parts);
  return row;
}
function teamCard(...parts) {
  const card = el("div", "tm-card");
  card.append(...parts);
  return card;
}
const teamHint = (s) => el("p", "hint", s);
const teamTime = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const noteAuthor = (id) => id === "owner" ? "You" : agentById(id)?.name ?? id;

function showNotes(box, r) {
  box.append(teamLine(
    teamButton("+ Add note", () => editNote(r), "tm-primary"),
    teamButton("Import", () => transferNotes(r, true)),
    teamButton("Export", () => transferNotes(r, false)),
  ));
  const groups = [["This room", r.memory, "room"]];
  for (const cat of state.memoryCategories) {
    groups.push([`Every room · ${categoryNames[cat]}`, state.memory.filter((n) => (n.category ?? "general") === cat), "all"]);
  }
  if (!state.memory.length && !r.memory.length) box.append(teamHint("Add a note here or ask an AI to remember something."));
  for (const [title, notes, scope] of groups) {
    if (!notes.length) continue;
    box.append(el("h3", null, `${title} · ${notes.length}`));
    for (const n of notes) {
      const actions = teamLine(
        teamButton("Edit", () => editNote(r, n, scope)),
        teamButton(scope === "room" ? "Move to every room" : "Move to this room", () => moveNote(r, n, scope)),
        teamButton("Remove", () => {
          if (confirm(`Remove this note from ${scope === "room" ? r.name : "every room"}?\n\n${n.text}`))
            return call("/api/memory", { room: r.id, scope, id: n.id, action: "remove" });
        }),
      );
      box.append(teamCard(el("div", "tm-copy", n.text), teamHint(`${noteAuthor(n.updatedBy ?? n.by)} · ${teamTime(n.updatedAt ?? n.at)}`), actions));
    }
  }
}

function field(label, control) {
  const wrap = el("label", "field", label);
  wrap.append(control);
  return wrap;
}
function noteSelect(values, selected, label) {
  const pick = el("select");
  pick.setAttribute("aria-label", label);
  for (const [v, name] of Object.entries(values)) pick.append(option(v, name));
  pick.value = selected;
  return pick;
}
function noteText(value = "") {
  const input = el("textarea", "tm-input");
  Object.assign(input, { rows: 3, maxLength: 500, value });
  return input;
}
function noteDestination(box, scope, category, allowMove) {
  const where = noteSelect(scopeNames, scope, "Who gets this note");
  const cat = noteSelect(categoryNames, category ?? "general", "Category");
  where.disabled = !allowMove;
  where.onchange = () => (cat.hidden = where.value !== "all");
  where.onchange();
  box.append(teamLine(where, cat));
  return () => ({ scope: where.value, category: where.value === "all" ? cat.value : "general" });
}
function noteForm(r, title, saveLabel, fill) {
  const fields = $("note-fields");
  fields.replaceChildren();
  $("note-title").textContent = title;
  $("note-error").hidden = true;
  const save = $("note-save");
  save.textContent = saveLabel;
  save.disabled = false;
  const submit = fill(fields);
  $("note-editor").onsubmit = async (e) => {
    e.preventDefault();
    if (save.disabled) return;
    save.disabled = $("note-cancel").disabled = true;
    try {
      if (r.id !== room().id) throw Error("The room changed. Open this again.");
      const result = await submit();
      noteDialog.close();
      if (result) teamFeedback(result);
    } catch (err) {
      $("note-error").textContent = err.message;
      $("note-error").hidden = false;
    } finally {
      save.disabled = $("note-cancel").disabled = false;
    }
  };
  noteDialog.showModal();
}
noteDialog.oncancel = (e) => { if ($("note-save").disabled) e.preventDefault(); };
$("note-cancel").onclick = () => noteDialog.close();

function editNote(r, note, scope = "room") {
  noteForm(r, note ? "Edit note" : "Add note", "Save note", (box) => {
    const input = noteText(note?.text);
    input.required = true;
    box.append(field("What should the AIs remember?", input));
    const destination = noteDestination(box, scope, note?.category, !note);
    return async () => {
      const text = input.value.trim();
      if (!text) throw Error("Write a note first.");
      const target = destination();
      const notes = target.scope === "room" ? room().memory : state.memory;
      if (notes.some((n) => n.id !== note?.id && n.text.toLowerCase() === text.toLowerCase())) throw Error("That note is already saved.");
      if (note && notes.find((n) => n.id === note.id)?.text !== note.text) throw Error("This note changed. Reopen it to see the latest version.");
      await call("/api/memory", { room: r.id, ...target, id: note?.id, text, action: note ? "edit" : "add" });
    };
  });
}
function moveNote(r, note, scope) {
  const global = scope === "room";
  noteForm(r, global ? "Move to every room" : `Move to ${r.name}`, "Move note", (box) => {
    box.append(el("div", "tm-copy", note.text), teamHint(global ? "All rooms will have this note, including private rooms." : "Other rooms will no longer have this note."));
    const category = noteSelect(categoryNames, "general", "Category");
    if (global) box.append(field("Category", category));
    return async () => {
      await call("/api/memory", { room: r.id, action: global ? "promote" : "demote", id: note.id, category: category.value });
    };
  });
}

function transferNotes(r, importing) {
  const action = importing ? "Import" : "Export";
  noteForm(r, `${action} memory`, action, (box) => {
    if (!importing) {
      const where = noteSelect({ ...scopeNames, both: "This room and shared notes" }, "both", "Notes to include");
      const format = noteSelect({ md: "Markdown", json: "JSON" }, "md", "File format");
      box.append(field("Include", where), field("Format", format));
      return async () => {
        const res = await fetch("/api/memory/export", {
          method: "POST", headers: { "Content-Type": "application/json", "X-Crosstalk-Secret": secret },
          body: JSON.stringify({ room: r.id, scope: where.value, format: format.value }),
        });
        if (!res.ok) throw Error(await res.text());
        const a = el("a");
        a.href = URL.createObjectURL(await res.blob());
        a.download = `CrossTalk Memory ${new Date().toISOString().slice(0, 10)}.${format.value}`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      };
    }
    const input = noteText();
    Object.assign(input, { rows: 7, maxLength: 200000, required: true, placeholder: "One note per line" });
    const file = Object.assign(el("input"), { type: "file", accept: ".txt,.md,.markdown" });
    file.onchange = async () => {
      const picked = file.files[0];
      if (!picked) return;
      try {
        if (picked.size > 800000) throw Error("Choose a smaller file.");
        const raw = await picked.text();
        if (raw.length > input.maxLength) throw Error("Import up to 200,000 characters at a time.");
        input.value = raw;
        $("note-error").hidden = true;
      } catch (err) {
        input.value = "";
        $("note-error").textContent = err.message;
        $("note-error").hidden = false;
      }
    };
    box.append(field("Choose Markdown or plain text", file), field("Or paste and review notes", input));
    const destination = noteDestination(box, "room", "general", true);
    box.append(teamHint("This room keeps all notes here. Every room shares them unless a heading or tag marks them as room notes. Duplicates are skipped."));
    return async () => {
      const result = await call("/api/memory/import", { room: r.id, ...destination(), text: input.value });
      return `Imported ${result.added} · Skipped ${result.skipped}${result.full.all || result.full.room ? " · Memory full" : ""}`;
    };
  });
}

function showReviews(box, r) {
  const pending = r.memoryPending;
  box.append(el("h3", null, "Waiting for you"));
  if (!pending.length) box.append(teamHint("No suggestions waiting in this room."));
  for (const p of pending) {
    const heading = teamLine(el("strong", null, noteAuthor(p.from)), teamHint(teamTime(p.at)));
    const card = teamCard(heading);
    for (const op of p.ops) card.append(el("div", "tm-copy", `${op.op === "remove" ? "Remove" : op.op === "add" ? "Add" : "Edit"} · ${op.text ?? op.previousText}`));
    card.append(teamLine(
      teamButton("Review", () => reviewSuggestion(r, p), "tm-primary"),
      teamButton("Dismiss", () => call("/api/memory/decide", { room: r.id, id: p.id, decision: "dismiss" })),
    ));
    box.append(card);
  }
  box.append(el("h3", null, "Recent automatic saves"));
  if (!r.memoryUndo.length) box.append(teamHint("No automatic saves to undo."));
  for (const u of [...r.memoryUndo].reverse()) {
    const info = `${noteAuthor(u.by)} · ${u.count} ${u.count === 1 ? "change" : "changes"}`;
    const undo = teamButton("Undo", async () => {
      if (!confirm(`Undo this automatic save?\n${info} · ${teamTime(u.at)}`)) return;
      const result = await call("/api/memory/undo", { room: r.id, id: u.id });
      teamFeedback(`Undid ${result.reverted} of ${u.count} changes.`);
    });
    box.append(teamCard(teamLine(el("strong", null, info), teamHint(teamTime(u.at)), undo)));
  }
}

// The server expects the original positions even when the owner skips some suggestions.
function reviewDecision(r, all, proposal, choices, mode) {
  const selected = [], overrides = {};
  choices.forEach((choice, i) => {
    if (!choice) return;
    const op = proposal.ops[i];
    if (op.op !== "add") {
      const notes = op.scope === "all" ? all : r.memory;
      if (notes.find((n) => n.id === op.targetId)?.text !== op.previousText)
        throw Error("A note changed. Uncheck it and review the other suggestions.");
    }
    if (op.op !== "remove") {
      if (!choice.text.trim()) throw Error("Fill in or uncheck the empty note.");
      overrides[i] = choice;
    }
    selected.push(i);
  });
  if (!selected.length) throw Error("Select a suggestion to save, or cancel and dismiss it.");
  return { room: r.id, id: proposal.id, decision: "approve", selected, overrides, mode };
}

function reviewSuggestion(r, p) {
  noteForm(r, `Review suggestions from ${noteAuthor(p.from)}`, "Save selected", (box) => {
    const read = p.ops.map((op) => {
      const action = { add: "Add note", update: "Update note", remove: "Remove note" }[op.op];
      const include = Object.assign(el("input"), { type: "checkbox", checked: true });
      const label = el("label", "p-toggle");
      label.append(include, action);
      const card = teamCard(label);
      box.append(card);
      if (op.previousText) card.append(el("div", "tm-copy", `${scopeNames[op.scope]} · ${op.previousText}`));
      if (op.op === "remove") return () => include.checked ? {} : null;
      const input = noteText(op.text);
      input.setAttribute("aria-label", action);
      card.append(input);
      const destination = noteDestination(card, op.scope, op.category, op.op === "add");
      return () => include.checked ? { ...destination(), text: input.value.trim() } : null;
    });
    const mode = noteSelect({ ask: "Ask me every time", auto: "Save automatically" }, "ask", "Future changes");
    if (state.needsMemoryChoice) box.append(field("Future AI changes in all rooms", mode));
    box.append(teamHint("Unchecked suggestions will be dismissed."));
    return async () => {
      const data = reviewDecision(room(), state.memory, p, read.map((fn) => fn()), mode.isConnected ? mode.value : undefined);
      const result = await call("/api/memory/decide", data);
      const saved = result.added.length + result.updated.length + result.removed.length;
      return `Applied ${saved} of ${data.selected.length} changes.${result.full.all || result.full.room ? " Memory is full." : ""}`;
    };
  });
}

function sharedWork(r, rooms, enabled) {
  if (!enabled || r.private) return [];
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recent = [];
  for (const other of rooms) {
    if (other.id === r.id || other.private) continue;
    for (const [agent, entry] of Object.entries(other.workLog)) {
      if (!entry.private && entry.at >= cutoff && !other.muted.includes(agent)) recent.push({ roomName: other.name, agent, entry });
    }
  }
  return recent.sort((a, b) => b.entry.at - a.entry.at).slice(0, 6);
}

function boardToggle(r, key, title) {
  const input = Object.assign(el("input"), { type: "checkbox", checked: r[key] });
  input.dataset.team = key;
  const label = el("label", "p-toggle");
  label.append(input, title);
  input.onchange = async () => {
    input.disabled = true;
    try {
      await call(key === "private" ? "/api/room-privacy" : "/api/room-team", { room: r.id, [key]: input.checked });
    } catch (err) {
      input.checked = r[key];
      teamFeedback(err.message);
    } finally {
      input.disabled = false;
    }
  };
  return label;
}

function showBoard(box, r, shared) {
  const sharing = state.settings.shareActivity && !r.private;
  box.append(teamLine(boardToggle(r, "team", "Teamwork"), boardToggle(r, "private", "Private room")),
    teamHint(sharing ? "Activity is shared with other non-private rooms. Change sharing in Settings." :
      "Activity stays in this room. Notes for every room still apply."));
  const clear = (a) => async () => {
    if (!confirm(`Clear ${a ? a.name + "’s last summary" : "all work summaries"} in ${r.name}? Chat messages and files stay in place.`)) return;
    await call("/api/memory", { room: r.id, action: "clear-work", agent: a?.id });
  };
  for (const a of state.agents) {
    const entry = r.workLog[a.id];
    const step = r.progress[a.id]?.steps.at(-1);
    const status = statusHere(a);
    const heading = teamLine(avatar(a.name, a.color), el("strong", null, a.name), teamHint(STATUS[status] ?? status));
    if (entry) heading.append(teamButton("Clear", clear(a)));
    const card = teamCard(heading);
    const details = [r.choices[a.id] || a.maker];
    if (r.muted.includes(a.id)) details.push("Muted");
    if (r.quiet.includes(a.id)) details.push("@mentions only");
    if (r.coding) details.push(a.codes ? "Writes in own copy" : "Read only");
    else if (r.folder) details.push(ACCESS_LINE[accessOf(r, a.id)] ?? "Read only");
    card.append(teamHint(details.join(" · ")));
    if (step) card.append(el("div", "tm-live", stepText(step)));
    if (entry) {
      if (entry.summary) card.append(el("div", "tm-copy", entry.summary));
      if (entry.branch || entry.files?.length) card.append(teamHint([entry.branch, ...(entry.files ?? [])].filter(Boolean).join(" · ")));
      card.append(teamHint(`Last reply · ${teamTime(entry.at)}`));
    } else if (!step) card.append(teamHint("No recent work here."));
    box.append(card);
  }
  if (Object.keys(r.workLog).length) box.append(teamLine(teamButton("Clear all summaries", clear())));
  if (shared.length) box.append(el("h3", null, "Recent work in other rooms"));
  for (const { roomName, agent, entry } of shared) {
    box.append(teamCard(teamLine(el("strong", null, roomName), teamHint(noteAuthor(agent) + " · " + teamTime(entry.at))),
      el("div", "tm-copy", entry.summary || entry.files?.join(", ") || entry.branch)));
  }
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
let diffSeq = 0; // (which file was asked for last)
async function openDiff(f, ai = null) {
  const mine = ++diffSeq;
  $("diff-name").textContent = ai ? `${f.path} · ${ai.name}'s branch` : f.path;
  $("diff-note").textContent = "Loading…";
  const view = $("diff-view");
  view.replaceChildren();
  $("diff-dialog").showModal();
  let d;
  try {
    d = await call(ai ? "/api/project/ai-diff" : "/api/project/diff", { room: room().id, folder: projectFolder, file: f.path, ...(ai ? { agent: ai.id } : {}) });
  } catch (err) {
    if (mine === diffSeq) $("diff-note").textContent = err.message;
    return;
  }
  if (mine !== diffSeq) return;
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

let committing = null; // (the room and folder the window was opened for: another room can open behind it)
function openCommit() {
  const info = project?.info;
  if (!info?.files.length) return;
  committing = { room: room().id, folder: projectFolder };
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
    const out = await call("/api/project/commit", { ...committing, message, files });
    $("commit-dialog").close();
    $("commit-message").value = "";
    const done = String(out.done ?? "").match(/^\[(\S+)[^\]]*\]\s*(.*)/);
    toast(done ? `Committed to ${done[1]}: ${done[2]}` : `Committed: ${message.split("\n")[0]}`);
    if (committing.room === room().id && !$("project-panel").hidden) loadProject();
  } catch (x) {
    err.textContent = x.message;
    err.hidden = false;
  } finally {
    $("commit-go").disabled = false;
  }
};

function showPanel(which) {
  if (smallRooms.matches) showRooms(false);
  for (const [panel, button] of [["files-panel", "files-button"], ["project-panel", "project-button"], ["pins-panel", "pins-button"], ["search-panel", null]]) {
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
const PANELS = ["files-panel", "project-panel", "pins-panel", "search-panel"];
function makeRoom() {
  const open = PANELS.map($).find((p) => !p.hidden);
  const main = document.querySelector(".main");
  if (open) {
    if (!$("people").hidden) showPeople(false);
    main.dataset.panel = open.id;
    main.style.setProperty("--panel-w", `${open.offsetWidth}px`);
    main.style.setProperty("--head-h", `${document.querySelector(".room-head").offsetHeight}px`);
    main.style.setProperty("--composer-h", `${$("composer").offsetHeight}px`);
  } else if (main.dataset.panel) {
    delete main.dataset.panel;
    resetPeople();
  }
}
const watchPanels = new MutationObserver(makeRoom);
for (const id of PANELS) watchPanels.observe($(id), { attributes: true, attributeFilter: ["hidden"] });
window.addEventListener("resize", makeRoom);
const sizes = new ResizeObserver(makeRoom);
sizes.observe($("composer")); // (the box grows as you type more lines)
sizes.observe(document.querySelector(".room-head"));
$("project-refresh").onclick = () => loadProject();
// (looking again when the window comes back: the owner may have changed files or committed in their editor)
window.addEventListener("focus", () => {
  if (!$("project-panel").hidden && !projectBusy && !typingInProject()) loadProject();
});

// ---------- settings and updates ----------

// New versions of the AIs' own tools: one notice at the top of the AI panel, however many there are.
const hiddenTools = new Set(); // "claude 2.1.358 available": what the owner closed, until something changes or CrossTalk opens again
const toolKey = (u) => `${u.id} ${u.newest} ${u.state}${u.slow ? " slow" : ""}`;
const TOOL_STATE = { waiting: "Waiting", updating: "Updating…", updated: "Updated", same: "No change" };
const SLOW = "The download may be on a slow connection. Try again starts it over on a new one, which often helps.";
const ONE_TOOL = {
  available: (n) => [`${n} has an update for its models`, "New versions bring its newest models and fixes."],
  waiting: (n) => [`${n} is about to update`, `It starts when ${n} is done with what it's doing.`],
  updating: (n, u) =>
    u.stopping ? [`Stopping ${n}'s update…`, "Just a moment."]
    : u.slow ? [`${n}'s update is taking longer than usual`, SLOW]
    : [`Updating ${n}…`, `You can keep chatting. ${n} answers again right after.`],
  updated: (n) => [`${n} is updated`, "Its newest models are in its list now: click its name to pick one."],
  same: (n) => [`${n}'s updater didn't find anything newer yet`, "CrossTalk tells you when there's another version."],
  failed: (n, u) => [`${n} couldn't update`, u.error],
};
const toolName = (id) => agentById(id)?.name ?? id;
const updateTools = (ids) => call("/api/tool-updates", { action: "update", ids }).catch((err) => alert(err.message));
function toolButton(label, ids, title) {
  const b = el("button", "p-small p-primary", label);
  b.type = "button";
  b.title = title;
  b.onclick = () => updateTools(ids);
  return b;
}
// (for one that's waiting or under way: Cancel, and when it's slow, Try again on a new connection)
function toolControls(u) {
  const button = (label, action, title, main) => {
    const b = el("button", `p-small${main ? " p-primary" : ""}`, label);
    b.type = "button";
    b.title = title;
    b.disabled = Boolean(u.stopping);
    b.onclick = () => call("/api/tool-updates", { action, id: u.id }).catch((err) => alert(err.message));
    return b;
  };
  const n = toolName(u.id);
  const box = el("div", "tool-controls");
  if (u.slow) box.append(button("Try again", "retry", `Stops this download and starts ${n}'s update over on a new connection`, true));
  box.append(button("Cancel", "cancel", `Stops this update. ${n} keeps the version it has, and you can update it later.`));
  return box;
}
let toolsDrawn = "";
function drawToolUpdates() {
  const all = state.toolUpdates?.list ?? [];
  const shown = all.some((u) => !hiddenTools.has(toolKey(u))) ? all : [];
  const box = $("tool-updates");
  box.hidden = !shown.length;
  $("team-toggle").classList.toggle("has-updates", shown.some((u) => u.state === "available" || u.slow));
  drawToolsStatus();
  const as = JSON.stringify([shown, shown.map((u) => toolName(u.id))]);
  if (as === toolsDrawn) return; // (so a button doesn't change under the mouse)
  toolsDrawn = as;
  box.replaceChildren();
  if (!shown.length) return;
  const close = el("button", "tool tools-close", "×");
  close.type = "button";
  close.title = "Hide this";
  close.setAttribute("aria-label", "Hide this");
  close.onclick = () => {
    for (const u of shown) hiddenTools.add(toolKey(u));
    drawToolUpdates();
  };
  const offer = (u, short) => toolButton(u.state === "failed" ? "Try again" : "Update", [u.id], `Updates ${toolName(u.id)}'s own tool from ${u.current} to ${u.newest}${short ? "" : ". CrossTalk stays open."}`);
  const canStart = (u) => u.state === "available" || u.state === "failed";
  const underWay = (u) => u.state === "waiting" || u.state === "updating";
  if (shown.length === 1) {
    const [u] = shown;
    const [title, more] = ONE_TOOL[u.state](toolName(u.id), u);
    box.append(close, el("strong", null, title), el("p", null, more));
    if (canStart(u)) box.append(offer(u));
    else if (underWay(u)) box.append(toolControls(u));
    return;
  }
  const left = shown.filter((u) => !["updated", "same"].includes(u.state));
  const failed = left.length > 0 && left.every((u) => u.state === "failed");
  const title = failed ? `${toolNames(left.map((u) => u.id))} couldn't update` : left.length > 1 ? `${left.length} AIs have updates for their models` : left.length ? `${toolName(left[0].id)} has an update for its models` : "Your AIs are up to date";
  box.append(close, el("strong", null, title), el("p", null, failed ? "The rest are up to date." : left.length ? "New versions bring their newest models and fixes." : "Their newest models are in their lists now: click a name to pick one."));
  const list = el("ul");
  for (const u of shown) {
    const row = el("li");
    row.append(el("span", null, toolName(u.id)));
    if (canStart(u)) row.append(offer(u, true));
    else {
      row.append(el("span", `tool-state ${u.state}`, u.stopping ? "Stopping…" : TOOL_STATE[u.state]));
      if (underWay(u) && !u.slow) row.append(toolControls(u));
      else if (u.slow) row.append(el("p", null, `Taking longer than usual. ${SLOW}`), toolControls(u));
    }
    if (u.state === "failed") row.append(el("p", "bad", `Couldn't update: ${u.error}`));
    list.append(row);
  }
  box.append(list);
  const ready = shown.filter((u) => u.state === "available").map((u) => u.id);
  if (ready.length > 1) box.append(toolButton("Update all", ready, "Updates them one after another. CrossTalk stays open."));
}
const toolNames = (ids) => ids.map(toolName).join(", ").replace(/, ([^,]+)$/, " and $1");
let toolsChecked = false; // (the owner clicked Check now: then it also says when there's nothing new)
function drawToolsStatus() {
  const t = state.toolUpdates;
  $("tools-check").disabled = !t || t.looking;
  $("tools-check").textContent = t?.looking ? "Checking…" : "Check now";
  const has = (t?.list ?? []).filter((u) => ["available", "failed"].includes(u.state)).map((u) => u.id);
  const doing = (t?.list ?? []).filter((u) => ["waiting", "updating"].includes(u.state)).map((u) => u.id);
  $("tools-status").textContent = t?.looking ? "" : [
    doing.length ? `Updating ${toolNames(doing)}.` : "",
    has.length ? `${toolNames(has)} ${has.length > 1 ? "have updates" : "has an update"}: see the top of the AI panel.` : "",
    toolsChecked && t.unknown.length ? `Couldn't check ${toolNames(t.unknown)}.` : "",
    toolsChecked && !has.length && !doing.length && !t.unknown.length ? "Your AIs have the newest versions." : "",
  ].filter(Boolean).join(" ");
}
$("tools-check").onclick = async () => {
  toolsChecked = true;
  hiddenTools.clear();
  await call("/api/tool-updates", { action: "check" }).catch((err) => alert(err.message));
};
$("update-tools").onchange = (e) => call("/api/settings", { updateTools: e.target.checked }).catch((err) => (alert(err.message), drawSettingsLive()));

let laterFor = null; // (the version whose update notice the user hid, until CrossTalk opens again)
function drawUpdates() {
  const u = state.updates;
  $("version").textContent = `version ${state.version}`;
  // (a small notice in the room header; CrossTalk never restarts by itself: the new version goes in when the user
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
// Clicking an AI in the AI panel picks its model and effort in the room you're in; Settings has the defaults that each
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
    $("agent-status").textContent = models.length ? "It applies from the next message. New rooms start with the models in Settings." : `${a.name}'s models show here after its first answer.`;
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
  if (!ready.length) return box.append(el("p", "hint", "Connect an AI first (in the AI panel)."));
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
      if (!models.length) saved.textContent = `${a.name}'s models show here after its first answer.`;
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
  drawPrompts();
  drawMics();
  drawLanguages();
  drawVoices();
  drawLook();
  drawSettingsLive();
}

$("auto-update").onchange = (e) => updates({ action: "auto", on: e.target.checked });
$("check-now").onclick = () => updates({ action: state.updates?.status === "ready" ? "install" : "check" });
$("update-restart").onclick = () => {
  const answering = state.rooms.some((r) => Object.values(r.activity ?? {}).some((s) => ["thinking", "waiting", "compacting"].includes(s)));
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
  // (just what one AI is doing now: the rest of the window stays as it is)
  events.addEventListener("steps", (e) => {
    const { room: id, agent, progress } = JSON.parse(e.data);
    const r = state?.rooms.find((x) => x.id === id);
    if (r?.activity[agent] !== "thinking" || !progress) return;
    r.progress = { ...r.progress, [agent]: progress };
    if (id === room().id) drawWork();
  });
  events.onerror = () => {
    $("banner").textContent = "Lost touch with CrossTalk. Is it still running? Trying again…";
    $("banner").hidden = false;
  };
}

function grow() {
  text.style.height = "auto";
  text.style.height = `${Math.min(text.scrollHeight, 220)}px`;
  keepDraft(); // (called whenever what's in the box changes)
}

// ---------- drafts: what's half-written in each room ----------
//
// Kept as you type, so switching rooms or restarting CrossTalk doesn't lose it: the text and the message it replies to
// on this PC, and what's attached for as long as the window is open.

const PLACEHOLDER = "Message everyone, or @mention one AI";
const DRAFTS = "crosstalk-drafts";
let drafts = {}; // room id → { text, reply }
try {
  drafts = JSON.parse(localStorage.getItem(DRAFTS) || "{}") ?? {};
} catch {}
const attachedIn = {}; // room id → what's attached there
let draftRoom = null; // (the room whose draft is in the box)
let reply = null; // what the message being written replies to: { id, from, text, part, at } (at: the @mention it put in the box)

function keepDraft() {
  if (!draftRoom) return;
  if (text.value || reply) drafts[draftRoom] = { text: text.value, reply };
  else delete drafts[draftRoom];
  // (rooms that are gone don't leave theirs behind)
  for (const id of Object.keys(drafts)) if (!state.rooms.some((r) => r.id === id)) delete drafts[id];
  try {
    localStorage.setItem(DRAFTS, JSON.stringify(drafts));
  } catch {} // (full: the draft still stays while the window is open)
}
// (another room is on screen: its own draft comes into the box)
function showDraft() {
  if (draftRoom) attachedIn[draftRoom] = pending;
  draftRoom = room().id;
  pending = attachedIn[draftRoom] ?? [];
  const d = drafts[draftRoom];
  text.value = d?.text ?? "";
  reply = d?.reply ?? null;
  text.placeholder = PLACEHOLDER;
  $("error").hidden = true;
  closePrompts();
  drawReply();
  drawTray();
  grow();
}

// ---------- replying to a message, and asking another AI to review an answer ----------

function replyTo(m) {
  // (part of the message selected: the reply is about that part)
  const picked = getSelection();
  const row = log.querySelector(`[data-id="${m.id}"] .text`);
  const part = row && !picked.isCollapsed && row.contains(picked.anchorNode) && row.contains(picked.focusNode) ? picked.toString().trim() : "";
  clearAt();
  reply = { id: m.id, from: m.from, text: oneLine(part || m.text || (m.attachments ?? []).map((a) => a.name).join(", ")).slice(0, 300), part: part.slice(0, 1500) };
  // (an AI's answer: the reply goes to that AI, unless something is written already)
  if (m.from !== "owner" && !text.value.trim()) {
    mention(nameOf(m.from));
    reply.at = text.value;
  }
  drawReply();
  keepDraft();
  text.focus();
}
// Writing your own answer to an AI's question: the message box, with the question above it.
function answerOwn(m) {
  clearAt();
  reply = { id: m.id, from: m.from, text: oneLine(m.ask.question).slice(0, 300), part: "", answers: true };
  if (!text.value.trim()) {
    mention(nameOf(m.from));
    reply.at = text.value;
  }
  drawReply();
  keepDraft();
  text.focus();
}
function drawReply() {
  $("reply-bar").hidden = !reply;
  if (!reply) return;
  $("reply-who").textContent = reply.answers ? `Your answer to ${nameOf(reply.from)}` : `Replying to ${reply.from === "owner" ? "your message" : nameOf(reply.from)}`;
  $("reply-text").textContent = reply.text;
}
// (the @mention a reply put in the box goes when the reply does, unless something was written after it)
function clearAt() {
  if (!reply?.at || text.value.trim() !== reply.at.trim()) return;
  text.value = "";
  grow();
}
function stopReply() {
  clearAt();
  reply = null;
  drawReply();
  keepDraft();
}
$("reply-cancel").onclick = () => {
  stopReply();
  text.focus();
};

// (the AIs that can check an answer: here, connected, with usage left, and not the one that wrote it)
const reviewers = (m) => state.agents.filter((a) => a.id !== m.from && usable(a) && !a.out && !room().muted.includes(a.id));
let reviewMenu = null;
function closeReview() {
  reviewMenu?.remove();
  reviewMenu = null;
}
function askReview(m, button) {
  closeReview();
  const here = room().id;
  const others = reviewers(m);
  const ask = (names) => {
    closeReview();
    const who = names.map((n) => `@${n}`).join(" and ");
    call("/api/send", { room: here, text: `${who}, please review ${nameOf(m.from)}'s answer. Say what's right, what's wrong or missing, and what you'd change.`, replyTo: { id: m.id } }).catch((err) => showError(err.message));
  };
  if (others.length === 1) return ask([others[0].name]);
  // (on the page itself, not in the message: the chat is drawn again whenever something changes)
  reviewMenu = el("div", "menu review-menu");
  reviewMenu.setAttribute("role", "menu");
  for (const [label, names] of [...others.map((a) => [`Ask ${a.name}`, [a.name]]), [others.length === 2 ? "Ask both" : `Ask all ${others.length}`, others.map((a) => a.name)]]) {
    const b = el("button", null, label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.onclick = () => ask(names);
    reviewMenu.append(b);
  }
  document.body.append(reviewMenu);
  const at = button.getBoundingClientRect();
  const size = reviewMenu.getBoundingClientRect();
  reviewMenu.style.left = `${Math.max(8, Math.min(at.left, innerWidth - size.width - 8))}px`;
  reviewMenu.style.top = `${at.bottom + size.height + 8 > innerHeight ? Math.max(8, at.top - size.height - 4) : at.bottom + 4}px`;
}
document.addEventListener("click", (e) => {
  if (reviewMenu && !reviewMenu.contains(e.target) && !e.target.closest?.(".actions")) closeReview();
});
document.addEventListener("keydown", (e) => e.key === "Escape" && closeReview());
log.addEventListener("wheel", closeReview, { passive: true });

// ---------- pinned messages ----------

const pin = (id, on) => call("/api/pin", { room: room().id, id, on }).catch((err) => showError(err.message));
function drawPins() {
  const pins = room().pins;
  $("pins-label").textContent = pins.length ? `Pinned (${pins.length})` : "Pinned";
  if ($("pins-panel").hidden) return;
  $("pins-count").textContent = `${pins.length} ${pins.length === 1 ? "message" : "messages"}`;
  const list = $("pins-list");
  list.replaceChildren();
  if (!pins.length) list.append(el("p", "files-empty", "Nothing pinned in this room. Put the mouse on a message and click Pin."));
  for (const p of [...pins].reverse()) {
    const item = el("div", "pin-item");
    const meta = el("div", "hit-meta");
    meta.append(el("strong", null, nameOf(p.from)), el("span", null, `· ${new Date(p.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`));
    const actions = el("div", "file-actions");
    const action = (label, fn) => {
      const b = el("button", null, label);
      b.type = "button";
      b.onclick = fn;
      actions.append(b);
    };
    action("Show in chat", () => showInChat({ room: room().id, message: p.id }));
    action("Unpin", () => pin(p.id, false));
    item.append(meta, el("div", "hit-text", p.text), actions);
    list.append(item);
  }
}
$("pins-button").onclick = () => {
  showPanel("pins-panel");
  drawPins();
};
$("pins-close").onclick = () => $("pins-button").click();

// ---------- quick prompts: type / and pick one ----------

let promptHits = [];
let promptAt = 0; // (the one picked with the arrow keys)
const promptMenu = $("prompt-menu");
// (the "/word" being typed, right before the cursor: at the start, or after a space)
function slashWord() {
  if (text.selectionStart !== text.selectionEnd || /^\S/.test(text.value.slice(text.selectionEnd))) return null;
  const m = text.value.slice(0, text.selectionStart).match(/(^|\s)\/([\p{L}\p{M}\p{N}_-]*)$/u);
  return m && { word: m[2].toLowerCase(), from: text.selectionStart - m[2].length - 1 };
}
function closePrompts() {
  promptHits = [];
  promptMenu.hidden = true;
}
function showPrompts() {
  const s = slashWord();
  if (!s || !state) return closePrompts();
  const all = state.settings.prompts;
  promptHits = [...all.filter((p) => p.name.startsWith(s.word)), ...all.filter((p) => !p.name.startsWith(s.word) && p.name.includes(s.word))].slice(0, 8);
  if (!promptHits.length) return closePrompts();
  promptAt = 0;
  drawPromptMenu();
}
function drawPromptMenu() {
  promptMenu.replaceChildren();
  promptHits.forEach((p, i) => {
    const b = el("button", i === promptAt ? "on" : null);
    b.type = "button";
    b.setAttribute("role", "option");
    b.setAttribute("aria-selected", String(i === promptAt));
    b.append(el("strong", null, `/${p.name}`), el("span", null, oneLine(p.text)));
    b.onmousedown = (e) => e.preventDefault(); // (the cursor stays in the box)
    b.onclick = () => usePrompt(p);
    promptMenu.append(b);
  });
  const edit = el("button", "prompt-edit", "Edit quick prompts…");
  edit.type = "button";
  edit.onmousedown = (e) => e.preventDefault();
  edit.onclick = () => {
    closePrompts();
    openSettings("prompts");
  };
  promptMenu.append(edit);
  promptMenu.hidden = false;
}
function usePrompt(p) {
  const s = slashWord();
  closePrompts();
  if (!s) return;
  const after = text.value.slice(text.selectionStart);
  text.value = text.value.slice(0, s.from) + p.text + after;
  text.setSelectionRange(s.from + p.text.length, s.from + p.text.length);
  text.focus();
  grow();
}
// (true: the key was for the list, not the message)
function promptKey(e) {
  if (promptMenu.hidden) return false;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    promptAt = (promptAt + (e.key === "ArrowDown" ? 1 : -1) + promptHits.length) % promptHits.length;
    drawPromptMenu();
  } else if ((e.key === "Enter" && !e.shiftKey) || (e.key === "Tab" && !e.shiftKey)) usePrompt(promptHits[promptAt]);
  else if (e.key === "Escape") closePrompts();
  else return false;
  e.preventDefault();
  return true;
}
text.addEventListener("blur", closePrompts);
// (the cursor moved away from the /word: the list goes too)
document.addEventListener("selectionchange", () => !promptMenu.hidden && !slashWord() && closePrompts());

// (Settings → Quick prompts: saved as you type; one without a name or text isn't kept)
let promptsTimer = null;
const promptName = (s) => s.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{M}\p{N}_-]/gu, "").slice(0, 24);
function savePromptsSoon() {
  $("prompts-saved").textContent = "Saving…";
  clearTimeout(promptsTimer);
  promptsTimer = setTimeout(savePrompts, 500);
}
async function savePrompts() {
  clearTimeout(promptsTimer);
  promptsTimer = null;
  const list = [...$("prompts").children].map((row) => ({ name: promptName(row.querySelector("input").value), text: row.querySelector("textarea").value }));
  const names = list.map((p) => p.name).filter(Boolean);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  try {
    await settings({ prompts: list });
    $("prompts-saved").textContent = list.some((p) => !p.name || !p.text.trim()) ? "A prompt needs a name and its text to be saved." : twice ? `Saved ✓ (two prompts are called /${twice})` : "Saved ✓";
  } catch (err) {
    $("prompts-saved").textContent = `Couldn't save: ${err.message}`;
  }
}
$("settings-dialog").addEventListener("close", () => promptsTimer && savePrompts());
function promptRow(p = { name: "", text: "" }) {
  const row = el("div", "prompt-row");
  const name = el("input");
  name.value = p.name;
  name.maxLength = 25;
  name.placeholder = "name";
  name.autocomplete = "off";
  name.setAttribute("aria-label", "The prompt's name");
  name.oninput = savePromptsSoon;
  name.onblur = () => (name.value = promptName(name.value)); // (one word, as it'll be typed)
  name.onkeydown = (e) => e.key === "Enter" && e.preventDefault(); // (or Enter would close Settings)
  const what = el("textarea", "rules");
  what.rows = 2;
  what.maxLength = 2000;
  what.value = p.text;
  what.placeholder = "What CrossTalk puts in the message box";
  what.setAttribute("aria-label", "The prompt's text");
  what.oninput = savePromptsSoon;
  const x = el("button", "unshare", "×");
  x.type = "button";
  x.title = "Delete this prompt";
  x.onclick = () => {
    row.remove();
    savePromptsSoon();
  };
  row.append(el("span", "slash", "/"), name, what, x);
  return row;
}
function drawPrompts() {
  if (promptsTimer) return void savePrompts(); // (opened again before the last edit was saved: what's there is the newest)
  $("prompts").replaceChildren(...state.settings.prompts.map(promptRow));
  $("prompts-saved").textContent = "";
}
$("prompt-add").onclick = () => {
  if ($("prompts").children.length >= 50) return void ($("prompts-saved").textContent = "There's room for 50 prompts. Delete one first.");
  const row = promptRow();
  $("prompts").append(row);
  row.querySelector("input").focus();
};

// ---------- attaching pictures, files and folders ----------

let pending = []; // what goes with the next message in the room on screen: { key, kind, name, id?, path?, size?, uploading?, preview? }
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
      dropPending(p);
      drawTray();
    };
    chip.append(x);
    tray.append(chip);
  }
}

// (it may be in a room that isn't on screen anymore)
function dropPending(p) {
  for (const list of new Set([pending, ...Object.values(attachedIn)])) if (list.includes(p)) list.splice(list.indexOf(p), 1);
}

function showError(message) {
  $("error").textContent = message;
  $("error").hidden = false;
}

async function attachFiles(files) {
  $("error").hidden = true;
  const list = pending; // (the room they were added in, also when another one is opened meanwhile)
  for (const file of files) {
    const p = { key: Math.random(), kind: "file", name: file.name || "pasted-picture.png", uploading: true };
    if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) p.preview = URL.createObjectURL(file);
    list.push(p);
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
      dropPending(p);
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

$("pick-files").onclick = () => $("files").click();
$("pick-folder").onclick = shareFolder;
$("files").onchange = (e) => {
  attachFiles([...e.target.files]);
  e.target.value = "";
};
text.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  // (cells from Excel or words from Word also come with a picture of themselves: the words are what's wanted)
  const words = e.clipboardData?.getData("text/plain").trim();
  if (words && files.every((f) => f.type.startsWith("image/") && f.name !== words)) return;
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
  const typed = text.value;
  const value = typed.trim();
  if (pending.some((p) => p.uploading)) return showError("Wait a moment: an attachment is still being added.");
  if (!value && !pending.length) return;
  $("send").disabled = true;
  sending = true;
  $("error").hidden = true;
  closePrompts();
  const from = room().id;
  const sent = [...pending];
  const sentReply = reply;
  const remaining = (value) => value.startsWith(typed) ? value.slice(typed.length).trimStart() : value;
  if (state.settings.notify) askToNotify();
  try {
    await call("/api/send", { room: from, text: value, attachments: sent.map((p) => (p.kind === "folder" ? { kind: "folder", path: p.path } : { id: p.id })), ...(reply ? { replyTo: { id: reply.id, part: reply.part, answers: reply.answers } } : {}) });
    for (const p of sent) {
      if (p.preview) URL.revokeObjectURL(p.preview);
      dropPending(p);
    }
    if (draftRoom === from) {
      text.value = remaining(text.value);
      if (reply === sentReply) reply = null;
      drawReply();
      text.placeholder = PLACEHOLDER;
      grow();
    } else {
      // Switching rooms moves any follow-up text and its reply into the old room's draft.
      const draft = drafts[from];
      if (draft) {
        draft.text = remaining(draft.text);
        if (draft.reply === sentReply) draft.reply = null;
        if (!draft.text && !draft.reply) delete drafts[from];
      }
      keepDraft();
    }
    drawTray();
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
  if (e.isComposing) return; // (Enter picks a word in some languages' keyboards: it doesn't send)
  if (promptKey(e)) return;
  if (e.key === "Escape" && reply && !speaking && !rec) stopReply();
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
});
text.addEventListener("input", () => {
  grow();
  showPrompts();
});
$("pause").addEventListener("click", () => call("/api/pause", { paused: !state?.paused }).catch((err) => alert(err.message)));

// ---------- dictation (Whisper, running on this PC) ----------
//
// Click the mic, talk, click again (or press Enter): the words appear in the message box to check before sending.
// Escape throws the recording away. The first time, Whisper is downloaded once (about 1 GB).

const mic = $("mic");
const note = $("voice-note");
let rec = null; // { stream, context, chunks, timer, started }
let hearingNow = false;
let wantToRecord = null; // (what to start once Whisper is ready: "record" or "hands")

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
    const what = wantToRecord;
    wantToRecord = null;
    if (what === "hands") startHands();
    else startRecording();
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
navigator.mediaDevices?.addEventListener?.("devicechange", () => drawMics());

// Opens the microphone; onSound gets its sound (16 kHz) in small pieces. Null (with a word about why) if it can't.
async function openMic(onSound) {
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
    if (!stream) {
      showError("CrossTalk can't use the microphone. Allow it for this page (the icon in the address bar), and check Windows' microphone privacy settings.");
      return null;
    }
  }
  drawMics(); // (now that the mic has been used, the microphones have their names)
  // (the browser turns the mic's sound into the 16 kHz Whisper listens at)
  const context = new AudioContext({ sampleRate: 16000 });
  try {
    await context.audioWorklet.addModule("/mic-worklet.js");
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "crosstalk-mic");
    node.port.onmessage = (e) => onSound(e.data);
    source.connect(node);
  } catch (err) {
    // (the mic is let go, not left on)
    stream.getTracks().forEach((t) => t.stop());
    context.close().catch(() => {});
    showError(`The microphone couldn't start: ${err.message}`);
    return null;
  }
  return { stream, context };
}

// (what was said, as text, from Whisper on this PC)
async function hear(samples) {
  const res = await fetch(`/api/transcribe?lang=${encodeURIComponent(dictationLang())}`, { method: "POST", headers: { "X-Crosstalk-Secret": secret, "Content-Type": "application/octet-stream" }, body: samples.buffer });
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()).text;
}

let micOpening = false;
async function startRecording() {
  if (micOpening || rec || hands || handsOpening) return;
  $("error").hidden = true;
  $("mic-menu").hidden = true;
  const chunks = [];
  micOpening = true;
  const open = await openMic((c) => chunks.push(c)).finally(() => (micOpening = false));
  if (!open) return;
  rec = { ...open, chunks, started: Date.now(), room: room().id };
  rec.timer = setInterval(() => {
    if (Date.now() - rec.started > 5 * 60 * 1000) stopRecording(true); // (5 minutes at most)
    else drawVoice();
  }, 250);
  drawVoice();
}

async function stopRecording(keep) {
  if (!rec) return;
  const { stream, context, chunks, timer, room: saidIn } = rec;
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
    const heard = await hear(samples);
    if (!heard) showError("Didn't catch any words. Try again, a little closer to the mic.");
    else if (draftRoom === saidIn) insertText(heard);
    else {
      // (another room was opened meanwhile: the words go with the room they were said in)
      const was = drafts[saidIn]?.text ?? "";
      drafts[saidIn] = { reply: null, ...drafts[saidIn], text: was + (was && !/\s$/.test(was) ? " " : "") + heard };
      keepDraft();
      drawRooms();
    }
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
  if (hearingNow || hands) return;
  if (whisperReady("record")) startRecording();
});
// (Whisper, for dictation and hands-free: true when it can be used now; otherwise it's downloaded first, if the owner
// agrees, and what was asked for starts by itself once it's here)
function whisperReady(then) {
  const v = state?.voice ?? { status: "not-downloaded" };
  if (v.status === "downloading" || v.status === "loading") return false;
  if (v.status === "not-downloaded" || v.status === "error") {
    const ok = confirm("Dictation uses OpenAI's Whisper speech recognition, running on this PC: your voice never leaves it.\n\nIt needs a one-time download of about 1 GB. Download it now?");
    if (!ok) return false;
    wantToRecord = then;
    call("/api/voice-setup", {}).catch((err) => showError(err.message));
    return false;
  }
  if (v.status === "downloaded") call("/api/voice-setup", {}).catch(() => {}); // (loads Whisper while you talk)
  return true;
}
document.addEventListener("keydown", (e) => {
  if (!rec) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation(); // (only the recording: not the reply too)
    stopRecording(false);
  } else if (e.key === "Enter") {
    e.preventDefault();
    e.stopPropagation();
    stopRecording(true);
  }
}, true);

// ---------- hands-free: talk, hear the answer, talk again ----------
//
// The microphone stays open until End. When the talking stops, Whisper turns it into text (on this PC) and it's sent to
// the room; the answers are read aloud, each AI in its own voice; then it's the owner's turn again. What the microphone
// hears while the AIs think or talk is ignored, so they're never taken for the owner.

let hands = null; // { room, step: "listening" | "hearing" | "waiting", stream, context, listener, idle, silent }
let handsOpening = false;
const callPause = () => Number(localStorage.getItem("crosstalk-call-pause")) || 1.4;
$("call-pause").value = String(callPause());
$("call-pause").onchange = (e) => localStorage.setItem("crosstalk-call-pause", e.target.value);

$("call").onclick = () => {
  if (hands) return endHands();
  if (rec || hearingNow || micOpening || handsOpening) return;
  if (state.paused) return showError("The AIs are paused. Resume them first (in the AI panel).");
  if (!state.agents.some((a) => usable(a) && !a.out && !room().muted.includes(a.id))) return showError("There's no AI here to talk to right now.");
  if (whisperReady("hands")) startHands();
};
async function startHands() {
  if (hands || handsOpening || micOpening || rec) return;
  handsOpening = true;
  $("error").hidden = true;
  stopSpeaking();
  const here = room().id;
  try {
    const { createListener, callNames, saysGoodbye } = await import("/listen.js");
    const h = { room: here, step: "listening", idle: null, silent: 0, callNames, saysGoodbye };
    h.listener = createListener({
      pause: callPause(),
      onSpeech: (samples) => heardSpeech(h, samples),
      onLevel: (level, talking) => {
        $("call-level").style.width = `${Math.round(level * 100)}%`;
        $("call-bar").classList.toggle("talking", talking);
      },
    });
    const open = await openMic((chunk) => {
      if (hands !== h || h.step !== "listening") return;
      h.silent += chunk.length; // (since something was last said and understood)
      if (h.silent > (h.listener.talking() ? 10 : 5) * 60 * 16000) return endHands("Hands-free ended: nothing was said for 5 minutes.");
      h.listener.push(chunk);
    });
    if (!open) return;
    Object.assign(h, open);
    if (room().id !== here) {
      // (another room was opened while the microphone was starting)
      open.stream.getTracks().forEach((t) => t.stop());
      return void open.context.close().catch(() => {});
    }
    hands = h;
    open.stream.getTracks()[0].addEventListener("ended", () => hands === h && endHands("Hands-free ended: the microphone was disconnected."));
    if (state.speech?.status === "downloaded") call("/api/speech-setup", {}).catch(() => {}); // (so the first answer isn't slow to start)
    callStep();
  } catch (err) {
    showError(`Hands-free couldn't start: ${err.message}`);
  } finally {
    handsOpening = false;
  }
}
function endHands(why) {
  const h = hands;
  if (!h) return;
  hands = null;
  clearTimeout(h.idle);
  h.stream.getTracks().forEach((t) => t.stop());
  h.context.close().catch(() => {});
  if (!speakAuto()) stopSpeaking();
  drawHands();
  if (why) showError(why);
}
async function heardSpeech(h, samples) {
  if (hands !== h) return;
  h.step = "hearing";
  drawHands();
  try {
    const said = (await hear(samples)).trim();
    if (hands !== h) return;
    if (h.saysGoodbye(said)) return endHands();
    if (said) {
      const here = state.agents.filter((a) => usable(a) && !room().muted.includes(a.id));
      await call("/api/send", { room: h.room, text: h.callNames(said, here).slice(0, 8000), voice: true });
      if (hands !== h) return;
      h.step = "waiting";
      h.silent = 0;
    } else listenAgain(h);
  } catch (err) {
    if (hands !== h) return;
    showError(err.message);
    listenAgain(h);
  }
  callStep();
}
function listenAgain(h) {
  h.listener.reset();
  h.step = "listening";
}
const aiBusy = () => Boolean(speaking || speakQueue.length || Object.values(room().activity).some((s) => s === "thinking" || s === "waiting"));
// (called whenever something changes: whose turn is it?)
function callStep() {
  const h = hands;
  if (!h) return;
  if (room().id !== h.room) return endHands("Hands-free ended: you opened another room.");
  if (state.paused) return endHands("Hands-free ended: the AIs are paused.");
  if (h.step !== "hearing") {
    if (aiBusy()) {
      clearTimeout(h.idle);
      h.idle = null;
      h.step = "waiting";
    } else if (h.step === "waiting" && !h.idle) {
      // (a moment, in case one AI hands over to another)
      h.idle = setTimeout(() => {
        h.idle = null;
        if (hands !== h || h.step !== "waiting" || aiBusy()) return;
        listenAgain(h);
        drawHands();
      }, 900);
    }
  }
  drawHands();
}
function drawHands() {
  const h = hands;
  $("call").classList.toggle("recording", Boolean(h));
  $("call").title = h ? "End hands-free" : "Hands-free: talk, hear the answer, talk again";
  mic.disabled = Boolean(h);
  $("call-bar").hidden = !h;
  if (!h) return;
  const names = state.agents.filter((a) => room().activity[a.id] === "thinking").map((a) => a.name);
  const from = speaking && room().messages.find((m) => m.id === speaking)?.from;
  $("call-text").textContent =
    h.step === "listening"
      ? "Listening… just talk. Say a name first to talk to one AI."
      : h.step === "hearing"
        ? "Turning your words into text…"
        : speaking
          ? `${from ? nameOf(from) : "The AI"} is talking…`
          : names.length
            ? `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} thinking…`
            : "Your turn in a moment…";
  $("call-bar").dataset.step = h.step;
  if (h.step !== "listening") $("call-level").style.width = "0";
  $("call-skip").hidden = !speaking;
}
$("call-end").onclick = () => endHands();
$("call-skip").onclick = () => stopSpeaking();

// ---------- rooms: making and deleting ----------

const dialog = $("room-dialog");
const BLANK = { folder: null, session: null, access: "read", accessFor: {}, team: true, sameTime: false, past: [] };
let newRoom = { ...BLANK };

// What the AIs can do in a room's folder: picked here, and changed later in Project settings.
const ACCESS = [
  ["read", "Read only", "They can look at the files, but change nothing."],
  ["write", "Write only", "They can add new files, without reading what's there."],
  ["both", "Read and write", "They can read, add and change files in this folder."],
];
const ACCESS_NOTE = {
  read: "The AIs can read this whole folder. Claude is blocked from secret files like .env and keys; the other AIs can't be blocked, so they could read them.",
  write: "The AIs can only replace files they added themselves. Claude can't see what's in the folder; the other AIs are told not to look, but their tools can't be blocked from reading.",
  both: "The AIs can change or replace anything in this folder, and CrossTalk can't undo it: keep a copy of what matters, or use git. Codex can also run commands in it (no internet). Claude is blocked from secret files like .env and keys; the other AIs can't be blocked from reading them, or Codex from changing them (CrossTalk tells you if it does).",
};
const accessOf = (r, id) => r.accessFor?.[id] ?? r.access;
const bothWriters = (r) => ["claude", "codex"].every((id) => accessOf(r, id) === "both");
const accessAgents = () => state.agents.filter((a) => a.status !== "soon");
// What to know about what's picked: one note when it's the same for every AI, or what goes for each.
function accessNote(now) {
  const runs = !now.indirect && !(now.sameTime && bothWriters(now));
  const via = now.indirect && ["claude", "codex"].some((id) => accessOf(now, id) === "both")
    ? "This folder's name contains special characters. CrossTalk saves files for the AIs here, and Codex can't run programs that change files."
    : "";
  if (!Object.keys(now.accessFor ?? {}).length) {
    const note = ACCESS_NOTE[now.access];
    return runs ? note : [note.replace(" Codex can also run commands in it (no internet).", "").replace(", or Codex from changing them (CrossTalk tells you if it does)", ""), via].filter(Boolean).join(" ");
  }
  const who = (a) => accessAgents().filter((x) => accessOf(now, x.id) === a);
  const names = (list) => list.map((a) => a.name).join(", ").replace(/, ([^,]+)$/, " and $1");
  const codexEdits = runs && who("both").some((a) => a.id === "codex");
  const adds = who("write");
  const told = adds.filter((a) => a.id !== "claude");
  return [
    who("both").length && `${names(who("both"))} can change or replace anything in this folder, and CrossTalk can't undo it: keep a copy of what matters, or use git.`,
    codexEdits && "Codex can also run commands in it (no internet).",
    via,
    adds.length && `${names(adds)} can only replace files the AIs added.`,
    told.length && `${names(told)} ${told.length > 1 ? "are" : "is"} told not to look in the folder, but can't be blocked from reading it.`,
    `Claude is blocked from secret files like .env and keys; the other AIs can't be blocked from reading them${codexEdits ? ", or Codex from changing them (CrossTalk tells you if it does)" : ""}.`,
  ].filter(Boolean).join(" ");
}

// Picking it: the same for every AI, or one for each. `pick` gets { access, accessFor }. (`live`: each pick takes
// effect at once, so going back to "the same for every AI" waits for the owner to say which.)
function accessChoice(name, given, pick, live = false) {
  const box = el("div", "access-choice");
  const agents = accessAgents();
  let now = { access: given.access, accessFor: { ...given.accessFor } };
  let each = Object.keys(now.accessFor).length > 0;
  const same = () => (agents.every((a) => accessOf(now, a.id) === accessOf(now, agents[0]?.id)) ? accessOf(now, agents[0]?.id) : null);
  const set = (next) => pick((now = next));
  const draw = () => {
    const tabs = el("div", "access-tabs");
    tabs.setAttribute("role", "group");
    for (const [on, label] of [[false, "Same for every AI"], [true, "Choose for each AI"]]) {
      const b = el("button", each === on ? "on" : "", label);
      b.type = "button";
      b.setAttribute("aria-pressed", String(each === on));
      b.onclick = () => {
        if (each === on) return;
        each = on;
        if (!live) set(on ? { access: "read", accessFor: Object.fromEntries(agents.map((a) => [a.id, now.access])) } : { access: same() ?? "read", accessFor: {} });
        draw();
        box.querySelectorAll(".access-tabs button")[Number(on)].focus();
      };
      tabs.append(b);
    }
    box.replaceChildren(tabs, each ? perAgent() : accessPicker(name, same(), (id) => set({ access: id, accessFor: {} })));
  };
  const perAgent = () => {
    const list = el("div", "access-list access-each");
    for (const a of agents) {
      const row = el("label", "access-one");
      const menu = el("select");
      menu.name = `${name}-${a.id}`;
      for (const [id, label, what] of ACCESS) {
        const o = el("option", null, label);
        o.value = id;
        o.title = what;
        menu.append(o);
      }
      menu.value = accessOf(now, a.id);
      menu.onchange = () => set({ access: "read", accessFor: { ...Object.fromEntries(agents.map((x) => [x.id, accessOf(now, x.id)])), [a.id]: menu.value } });
      row.append(avatar(a.name, a.color), el("span", "access-name", a.name), menu);
      list.append(row);
    }
    return list;
  };
  draw();
  return box;
}
function accessPicker(name, now, pick) {
  const list = el("div", "access-list");
  list.setAttribute("role", "radiogroup");
  for (const [id, label, what] of ACCESS) {
    const row = el("label", "access-row");
    const radio = el("input");
    radio.type = "radio";
    radio.name = name;
    radio.value = id;
    radio.checked = id === now;
    radio.onchange = () => pick(id);
    const words = el("span");
    words.append(el("strong", null, label), el("span", "access-what", what));
    row.append(radio, words);
    list.append(row);
  }
  return list;
}

function drawNewTeam() {
  if (!bothWriters(newRoom)) newRoom.sameTime = false;
  $("room-warning").textContent = accessNote(newRoom);
  drawTeamOptions($("room-team"), newRoom, (now) => (Object.assign(newRoom, now), drawNewTeam()));
}
function drawDialog(conversations = null) {
  $("room-folder").textContent = newRoom.folder ?? "None (a plain chat)";
  $("room-folder").title = newRoom.folder ?? "";
  $("room-unpick").hidden = !newRoom.folder;
  $("room-pick").textContent = newRoom.folder ? "Change…" : "Choose…";
  $("room-warning").hidden = !newRoom.folder;
  drawNewTeam();
  $("access-box").hidden = !newRoom.folder;
  $("access").replaceChildren(
    accessChoice("access", newRoom, (now) => {
      Object.assign(newRoom, now);
      const blind = accessOf(newRoom, "claude") === "write";
      if (blind) newRoom.session = null; // (Claude's earlier conversation read the folder)
      drawNewTeam();
      $("history-box").hidden = blind || !newRoom.past.length;
      for (const r of document.getElementsByName("history")) r.checked = r.value === (newRoom.session ?? "");
    }),
  );
  if (conversations === null) return;
  newRoom.past = conversations;
  const list = $("history");
  list.replaceChildren();
  $("history-box").hidden = !conversations.length || accessOf(newRoom, "claude") === "write";
  const option = (id, title, detail) => {
    const li = el("li");
    const label = el("label");
    const radio = el("input");
    radio.type = "radio";
    radio.name = "history";
    radio.value = id ?? "";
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
  newRoom = { ...BLANK };
  $("room-name-input").value = "";
  $("room-error").hidden = true;
  $("history-box").hidden = true;
  drawDialog();
  dialog.showModal();
  $("room-name-input").focus();
};
$("room-cancel").onclick = () => dialog.close();
$("room-unpick").onclick = () => {
  newRoom = { ...BLANK, team: newRoom.team, private: newRoom.private };
  $("history-box").hidden = true;
  drawDialog();
};
$("room-pick").onclick = async () => {
  $("room-error").hidden = true;
  try {
    const r = await call("/api/pick-folder", {});
    if (r.cancelled) return;
    newRoom = { ...newRoom, folder: r.path, indirect: r.indirect, session: null, past: [] };
    $("history-box").hidden = true;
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
    const { id } = await call("/api/rooms/create", { name: $("room-name-input").value, folder: newRoom.folder, claudeSession: newRoom.session, access: newRoom.access, accessFor: newRoom.accessFor, team: newRoom.team, sameTime: newRoom.sameTime, private: Boolean(newRoom.private) });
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

$("delete-room").onclick = () => deleteRoom(room());
function deleteRoom(r) {
  const ok = confirm(`Delete the room "${r.name}", its chat and CrossTalk's copies of attachments used only here?${r.folder ? `\n\nThe project folder itself (${r.folder}) isn't touched${r.claudeFrom ? ", and neither is your original Claude Code conversation" : ""}.` : ""}\n\nThis can't be undone.`);
  if (ok) call("/api/rooms/delete", { room: r.id }).catch((err) => alert(err.message));
}

// Right-click a room in the list: its menu, where the mouse is. (On the page itself, not in the list: the list is drawn
// again whenever something changes.)
let roomMenu = null;
function closeRoomMenu() {
  roomMenu?.remove();
  roomMenu = null;
}
function showRoomMenu(r, x, y) {
  closeRoomMenu();
  roomMenu = el("div", "menu room-menu");
  roomMenu.setAttribute("role", "menu");
  const b = el("button", "bad", r.id === "general" ? "General can't be deleted" : "Delete room");
  b.type = "button";
  b.setAttribute("role", "menuitem");
  b.disabled = r.id === "general"; // (there's always one room)
  b.onclick = () => {
    closeRoomMenu();
    deleteRoom(r);
  };
  roomMenu.append(b);
  document.body.append(roomMenu);
  const size = roomMenu.getBoundingClientRect();
  roomMenu.style.left = `${Math.max(8, Math.min(x, innerWidth - size.width - 8))}px`;
  roomMenu.style.top = `${Math.max(8, Math.min(y, innerHeight - size.height - 8))}px`;
}
document.addEventListener("pointerdown", (e) => roomMenu && !roomMenu.contains(e.target) && closeRoomMenu());
document.addEventListener("keydown", (e) => e.key === "Escape" && closeRoomMenu());
document.addEventListener("wheel", closeRoomMenu, { passive: true });
window.addEventListener("blur", closeRoomMenu);


// ---------- plan limits and usage alerts ----------
//
// The server reads how much of each AI's plan is used (from each AI's own app) after it answers. Past the level set
// in Settings → Usage, CrossTalk says so once per limit, until that limit resets: a note here and a Windows one.

const LIMIT_NAMES = { "5-hour": "5-hour", Week: "weekly" };
const limitName = (w) => LIMIT_NAMES[w.name] ?? w.name;
// (an AI's limits right now: one whose reset time has passed since the last check starts from 0 again)
const limitsNow = (id) => (state.limits?.[id]?.windows ?? []).map((w) => (typeof w.resets === "number" && w.resets <= Date.now() ? { ...w, used: 0, resets: null } : w));
const limitBar = (used, at) => {
  const bar = el("span", `bar${used >= at ? " full" : used >= at * 0.75 ? " half" : ""}`);
  const fill = el("span");
  fill.style.width = `${Math.max(1, used)}%`;
  bar.append(fill);
  return bar;
};
// The same limits as small bars under each AI in the AI panel (Grok's tool doesn't report any).
function planBars(a) {
  const at = state.settings.alerts.at;
  return limitsNow(a.id).map((w) => {
    const row = el("span", "plan-row");
    row.append(el("span", null, w.name), limitBar(w.used, at), el("span", "pct", `${w.used}%`));
    row.title = `${w.used}% of ${a.name}'s ${limitName(w)} limit used${w.resets != null ? `; ${resetText(w.resets)}` : ""}. Checked ${time(state.limits[a.id].at)}.`;
    return row;
  });
}
// (the fullest of an AI's limits right now)
function highest(id) {
  const ws = limitsNow(id);
  const top = ws.reduce((a, b) => (b.used > (a?.used ?? -1) ? b : a), null);
  return top && { used: top.used, name: limitName(top), resets: top.resets };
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
// A new answer while the owner isn't looking (CrossTalk is minimized or behind another window, or the answer is in
// another room): a Windows notification, and a click on it goes to the answer.
const told = {}; // room id → the last message there when it was last looked at
function notifyNew() {
  for (const r of state.rooms) {
    const last = r.messages.at(-1)?.id ?? null;
    const was = told[r.id];
    const known = r.id in told;
    told[r.id] = last;
    if (!known || was === last || !state.settings.notify) continue; // (nothing from before the window opened)
    const i = r.messages.findIndex((m) => m.id === was);
    if (i < 0 && was) continue;
    const looking = document.visibilityState === "visible" && document.hasFocus() && r.id === room().id;
    if (looking || hands?.room === r.id || window.Notification?.permission !== "granted") continue; // (hands-free: it's being read aloud)
    for (const m of r.messages.slice(i + 1)) {
      const a = agentById(m.from);
      if (!a) continue;
      try {
        const n = new Notification(m.ask ? `${a.name} has a question in ${r.name}` : `${a.name} answered in ${r.name}`, { body: oneLine(m.ask?.question ?? m.text).slice(0, 180) || "Shared a file.", icon: "/icon.png", tag: `answer|${r.id}|${a.id}`, renotify: true });
        n.onclick = () => {
          n.close();
          window.focus();
          call("/api/show-window", {}).catch(() => {});
          if (state.rooms.some((x) => x.id === r.id)) showInChat({ room: r.id, message: m.id });
        };
      } catch {}
    }
  }
}
const askToNotify = () => {
  if (window.Notification && Notification.permission === "default") Notification.requestPermission().catch(() => {});
};

function drawLimits() {
  const box = $("limits");
  box.replaceChildren();
  const at = state.settings.alerts.at;
  const ready = state.agents.filter(usable);
  if (!ready.length) return box.append(el("p", "hint", "Connect an AI first (in the AI panel)."));
  for (const a of ready) {
    const info = state.limits?.[a.id];
    const card = el("div", "limit-card");
    card.append(avatar(a.name, a.color), el("span", "limit-name", `${a.name}  ·  ${a.maker}`));
    if (info?.windows?.length) {
      for (const w of limitsNow(a.id)) {
        const row = el("div", "limit-row");
        row.append(el("span", null, w.name), limitBar(w.used, at), el("span", "pct", `${w.used}%`));
        row.title = `${w.used}% of ${a.name}'s ${limitName(w)} limit used${w.resets != null ? `; ${resetText(w.resets)}` : ""}`;
        card.append(row);
      }
      const resets = limitsNow(a.id).map((w) => w.resets != null && `${w.name === "Week" ? "Week" : w.name}: ${resetText(w.resets)}`).filter(Boolean).join(" · ");
      card.append(el("span", "limit-reset", `${resets}${resets ? " · " : ""}checked ${time(info.at)}`));
    } else {
      card.append(el("span", "limit-none", info?.unavailable ?? info?.error ?? "Not checked yet: it's checked after this AI answers, or click Check now."));
    }
    box.append(card);
  }
}
// (looking again when the owner comes back to the window: they may have used an AI outside CrossTalk. The server checks
// each AI at most every few minutes)
window.addEventListener("focus", () => state && call("/api/limits", { quiet: true }).catch(() => {}));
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
$("memory-mode").onchange = (e) => settings({ memoryMode: e.target.value }).catch((err) => (alert(err.message), drawSettingsLive()));
$("share-activity").onchange = (e) => settings({ shareActivity: e.target.checked }).catch((err) => (alert(err.message), drawSettingsLive()));
$("notify-on").onchange = (e) => {
  if (e.target.checked) askToNotify();
  settings({ notify: e.target.checked }).catch((err) => alert(err.message));
};
$("notify-allow").onclick = () => Notification.requestPermission().then(drawSettingsLive).catch(() => {});
$("alerts-at").replaceChildren(...[50, 60, 70, 75, 80, 85, 90, 95].map((n) => option(String(n), `${n}%`)));
$("alerts-on").onchange = (e) => {
  if (e.target.checked) askToNotify();
  settings({ alerts: { on: e.target.checked } }).catch((err) => alert(err.message));
};
$("time-limit").onchange = (e) => settings({ timeLimit: Number(e.target.value) }).catch((err) => alert(err.message));
$("alerts-at").onchange = (e) => settings({ alerts: { at: Number(e.target.value) } }).catch((err) => alert(err.message));

// (the parts of Settings that follow the live state: drawn whenever it changes while Settings is open)
let speechWas = null;
function drawSettingsLive() {
  $("memory-mode").value = state.settings.memoryMode === "auto" ? "auto" : "ask";
  $("share-activity").checked = state.settings.shareActivity;
  $("update-tools").checked = state.settings.updateTools;
  // (the natural voices' download: its progress, and the picker once they're ready)
  if (state.speech?.status !== speechWas) (speechWas = state.speech?.status), drawVoices();
  else drawSpeechStatus();
  drawLimits();
  $("notify-on").checked = state.settings.notify;
  $("time-limit").value = String(state.settings.timeLimit);
  $("notify-allow-row").hidden = window.Notification?.permission !== "default";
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
$("room-search").onclick = () => {
  toggleRooms(true);
  search.focus();
  search.select();
};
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
    if (smallRooms.matches && search.value.trim()) showRooms(false);
    runSearch();
  }
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K" || ((e.key === "f" || e.key === "F") && e.shiftKey))) {
    e.preventDefault();
    $("room-search").click();
  }
});
async function runSearch() {
  const q = search.value.trim();
  const panel = $("search-panel");
  if (!q) return (panel.hidden = true);
  const seq = ++searchSeq;
  let results = [];
  let failed = "";
  try {
    ({ results } = await call("/api/search", { q }));
  } catch (err) {
    failed = `Couldn't search: ${err.message}`;
  }
  if (seq !== searchSeq || search.value.trim() !== q) return;
  for (const [p, b] of [["files-panel", "files-button"], ["project-panel", "project-button"], ["pins-panel", "pins-button"]]) {
    $(p).hidden = true;
    $(b).classList.remove("on");
  }
  panel.hidden = false;
  $("search-count").textContent = failed ? "" : `${results.length}${results.length === 200 ? "+" : ""} ${results.length === 1 ? "message" : "messages"}`;
  const list = $("search-list");
  list.replaceChildren();
  if (!results.length) list.append(el("p", "files-empty", failed || "No messages with those words."));
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  for (const r of results) {
    const hit = el("button", "hit");
    hit.type = "button";
    const meta = el("div", "hit-meta");
    const who = r.from === "owner" ? "You" : r.from === "system" ? "CrossTalk" : agentById(r.from)?.name ?? r.from;
    meta.append(el("strong", null, who), el("span", null, `in ${r.roomName}`), el("span", null, `· ${new Date(r.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`));
    hit.append(meta, highlight(r.text, words));
    hit.onclick = () => showInChat({ room: r.room, message: r.id });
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
    callStep();
    return;
  }
  speaking = item.id;
  drawMessages();
  callStep(); // (hands-free stops listening while something is read)
  const rate = Number(localStorage.getItem("crosstalk-rate") || "1");
  const parts = viewers?.pieces(`${item.who ? `${item.who}: ` : ""}${viewers.sayable(item.text)}`) ?? [];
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
  callStep();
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
  if (!speakAuto() && hands?.room !== r.id) return; // (hands-free reads the answers in its room either way)
  const answers = fresh.filter((m) => m.from !== "owner" && m.from !== "system" && m.text);
  if (answers.length) speak(answers.map((m) => ({ id: m.id, text: toSay(m), from: m.from, who: agentById(m.from)?.name })), true);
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
  if (!ais.length) return box.append(el("p", "hint", "Connect an AI first (in the AI panel)."));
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
    $("data-status").textContent = r.cancelled ? "" : `Restored. Deleting old messages is off now, so the restored chats stay. What was here before is in ${r.safety}`;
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

// ---------- New Year's decoration above the chat box (January 1–5, local time) ----------

// Miniature neighborhood props and firework builders so the street scales smoothly to any screen width.
const NY_PROPS = {
  cottage: {
    w: 24,
    svg: (x, d) =>
      `<g transform="translate(${x} 0)"><g class="ny-house ny-d-${d}">`
      + `<rect x="17.5" y="29.5" width="2.8" height="6" />`
      + `<polygon points="0,36.5 12,28.5 24,36.5" />`
      + `<rect x="2" y="36.5" width="20" height="10.5" />`
      + `<rect class="ny-win" x="6" y="39.5" width="3.5" height="3.5" rx="0.5" />`
      + `<rect class="ny-win" x="14.5" y="39.5" width="3.5" height="3.5" rx="0.5" />`
      + `</g></g>`,
  },
  townhouse: {
    w: 26,
    svg: (x, d) =>
      `<g transform="translate(${x} 0)"><g class="ny-house ny-d-${d}">`
      + `<polygon points="0,33 13,25.5 26,33" />`
      + `<rect x="2" y="33" width="22" height="14" />`
      + `<rect class="ny-win" x="5.5" y="35.5" width="3.4" height="3" rx="0.5" />`
      + `<rect class="ny-win" x="17.1" y="35.5" width="3.4" height="3" rx="0.5" />`
      + `<rect class="ny-win" x="5.5" y="41" width="3.4" height="3.4" rx="0.5" />`
      + `<rect class="ny-win ny-door" x="11.5" y="41.5" width="3" height="5.5" rx="0.4" />`
      + `<rect class="ny-win" x="17.1" y="41" width="3.4" height="3.4" rx="0.5" />`
      + `</g></g>`,
  },
  gable: {
    w: 26,
    svg: (x, d) =>
      `<g transform="translate(${x} 0)"><g class="ny-house ny-d-${d}">`
      + `<polygon points="0,34 13,26 26,34" />`
      + `<rect x="2" y="34" width="22" height="13" />`
      + `<circle class="ny-win" cx="13" cy="31" r="1.45" />`
      + `<rect class="ny-win" x="5.5" y="36.5" width="3.4" height="3" rx="0.5" />`
      + `<rect class="ny-win" x="17.1" y="36.5" width="3.4" height="3" rx="0.5" />`
      + `<rect class="ny-win ny-door" x="11.5" y="41.5" width="3" height="5.5" rx="0.4" />`
      + `</g></g>`,
  },
  bungalow: {
    w: 28,
    svg: (x, d) =>
      `<g transform="translate(${x} 0)"><g class="ny-house ny-d-${d}">`
      + `<rect x="5" y="30" width="2.8" height="6" />`
      + `<polygon points="0,36 14,29 28,36" />`
      + `<rect x="2" y="36" width="24" height="11" />`
      + `<rect class="ny-win" x="5.5" y="39" width="3.5" height="3.4" rx="0.5" />`
      + `<rect class="ny-win ny-door" x="12.5" y="41.5" width="3" height="5.5" rx="0.4" />`
      + `<rect class="ny-win" x="19" y="39" width="3.5" height="3.4" rx="0.5" />`
      + `</g></g>`,
  },
  rowhouse: {
    w: 20,
    svg: (x, d) =>
      `<g transform="translate(${x} 0)"><g class="ny-house ny-d-${d}">`
      + `<rect x="1" y="30.5" width="18" height="2" rx="0.4" />`
      + `<rect x="2" y="32.5" width="16" height="14.5" />`
      + `<rect class="ny-win" x="5" y="35" width="3.4" height="3.2" rx="0.5" />`
      + `<rect class="ny-win" x="11.6" y="35" width="3.4" height="3.2" rx="0.5" />`
      + `<rect class="ny-win" x="5" y="40.5" width="3.4" height="3.2" rx="0.5" />`
      + `<rect class="ny-win" x="11.6" y="40.5" width="3.4" height="3.2" rx="0.5" />`
      + `</g></g>`,
  },
  chalet: {
    w: 24,
    svg: (x, d) =>
      `<g transform="translate(${x} 0)"><g class="ny-house ny-d-${d}">`
      + `<rect x="17" y="28" width="2.6" height="5.5" />`
      + `<polygon points="0,34.5 12,26.5 24,34.5" />`
      + `<rect x="2" y="34.5" width="20" height="12.5" />`
      + `<rect class="ny-win" x="5.8" y="37" width="3.3" height="2.9" rx="0.5" />`
      + `<rect class="ny-win" x="14.9" y="37" width="3.3" height="2.9" rx="0.5" />`
      + `<rect class="ny-win" x="10.3" y="41.5" width="3.4" height="3.4" rx="0.5" />`
      + `</g></g>`,
  },
  pine: {
    w: 10,
    svg: (x, d) => `<g transform="translate(${x} 0)"><path class="ny-tree ny-d-${d}" d="M5 35L0 47H10ZM5 31L1.5 39H8.5Z" /></g>`,
  },
  tree: {
    w: 9,
    svg: (x, d) => `<g transform="translate(${x} 0)"><path class="ny-tree ny-d-${d}" d="M4.5 37L0.5 47H8.5Z" /></g>`,
  },
  lamp: {
    w: 6,
    svg: (x, d) =>
      `<g transform="translate(${x} 0)"><g class="ny-lamp-wrap ny-d-${d}">`
      + `<line class="ny-lamp-post" x1="3" y1="39.5" x2="3" y2="47" />`
      + `<circle class="ny-lamp" cx="3" cy="39" r="1.4" />`
      + `</g></g>`,
  },
};
const NY_PATTERNS = {
  left: ["pine", "cottage", "townhouse", "lamp", "tree", "bungalow", "chalet", "pine", "gable", "lamp", "rowhouse", "tree"],
  right: ["lamp", "tree", "cottage", "gable", "lamp", "pine", "townhouse", "bungalow", "tree", "chalet", "lamp", "rowhouse"],
};
const NY_PALETTES = [
  ["gold", "coral"],
  ["blue", "gold"],
  ["coral", "gold"],
  ["violet", "gold"],
  ["mint", "blue"],
  ["gold", "blue"],
  ["coral", "mint"],
];
const NY_BURSTS = [
  {
    flash: 2.2,
    rays: "M0 -2.8V-9M0 2.8V9M-2.8 0H-9M2.8 0H9M-2.1 -2.1L-6.4 -6.4M2.1 -2.1L6.4 -6.4M-2.1 2.1L-6.4 6.4M2.1 2.1L6.4 6.4",
    sparks: [[0, -11, 1], [7.8, -7.8, 0.9], [11, 0, 1], [7.8, 7.8, 0.9], [0, 11, 1], [-7.8, 7.8, 0.9], [-11, 0, 1], [-7.8, -7.8, 0.9]],
  },
  {
    flash: 2.3,
    rays: "M0 -2.5V-8.5M0 2.5V8.5M-2.5 0H-8.5M2.5 0H8.5M-2 -2L-6 -6M2 -2L6 -6M-2 2L-6 6M2 2L6 6",
    sparks: [[4, -9.5, 0.9], [9.5, -4, 0.9], [9.5, 4, 0.9], [4, 9.5, 0.9], [-4, 9.5, 0.9], [-9.5, 4, 0.9], [-9.5, -4, 0.9], [-4, -9.5, 0.9]],
  },
  {
    flash: 2,
    rays: "M0 -2V-7.2M0 2V7.2M-2 0H-7.2M2 0H7.2M-1.5 -1.5L-5 -5M1.5 -1.5L5 -5M-1.5 1.5L-5 5M1.5 1.5L5 5",
    sparks: [[0, -9, 0.85], [6.4, -6.4, 0.85], [9, 0, 0.85], [6.4, 6.4, 0.85], [0, 9, 0.85], [-6.4, 6.4, 0.85], [-9, 0, 0.85], [-6.4, -6.4, 0.85]],
  },
];

const NY_TIMING_COUNT = 16;

// Pick a fresh angled trajectory within [minX, maxX] so each firework shoots in a varied direction.
function nyTrajectory(baseX, minX, maxX, rand = Math.random) {
  const dir = rand() < 0.5 ? -1 : 1;
  const spread = 4 + rand() * 16; // noticeable diagonal angle left or right
  const drift = dir * spread;
  const startX = +Math.max(minX, Math.min(maxX, baseX - drift * 0.45)).toFixed(1);
  const endX = +Math.max(minX, Math.min(maxX, startX + drift)).toFixed(1);
  const endY = +(8.5 + rand() * 8.5).toFixed(1);
  const bow = (rand() - 0.5) * 6;
  const midX = +((startX + endX) / 2 + bow).toFixed(1);
  const midY = +(46 - (46 - endY) * 0.58).toFixed(1);
  return { d: `M${startX} 46 Q${midX} ${midY} ${endX} ${+(endY + 1).toFixed(1)}`, endX, endY };
}

function nyFireworkSvg(baseX, minX, maxX, idx, timingSlot, sideOffset, rand = Math.random) {
  const [main, tip] = NY_PALETTES[(idx + sideOffset) % NY_PALETTES.length];
  const burst = NY_BURSTS[(idx + sideOffset) % NY_BURSTS.length];
  const { d, endX, endY } = nyTrajectory(baseX, minX, maxX, rand);
  const tClass = `ny-t-${timingSlot % NY_TIMING_COUNT}`;
  const dots = burst.sparks.map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" />`).join("");
  return (
    `<g class="ny-fw" data-base="${+baseX.toFixed(1)}" data-min="${+minX.toFixed(1)}" data-max="${+maxX.toFixed(1)}">`
    + `<path class="ny-rocket ny-c-${main} ${tClass}" pathLength="100" d="${d}" />`
    + `<g class="ny-burst-pos" transform="translate(${endX} ${endY})"><g class="ny-burst-wrap ${tClass}">`
    + `<circle class="ny-flash ny-c-${main} ${tClass}" r="${burst.flash}" />`
    + `<g class="ny-rays ny-c-${main}"><path d="${burst.rays}" /></g>`
    + `<g class="ny-sparks ny-c-${tip}">${dots}</g>`
    + `</g></g></g>`
  );
}

// Re-aim a firework at the invisible start of each cycle so it keeps launching in fresh random directions.
function reaimNewYearFirework(rocket, rand = Math.random) {
  const group = rocket?.closest?.(".ny-fw");
  const pos = group?.querySelector?.(".ny-burst-pos");
  if (!group || !pos) return;
  const baseX = Number(group.dataset.base);
  const minX = Number(group.dataset.min);
  const maxX = Number(group.dataset.max);
  if (!Number.isFinite(baseX) || !Number.isFinite(minX) || !Number.isFinite(maxX)) return;
  const { d, endX, endY } = nyTrajectory(baseX, minX, maxX, rand);
  rocket.setAttribute("d", d);
  pos.setAttribute("transform", `translate(${endX} ${endY})`);
}

// Build one left or right street wing scaled to vw coordinate units at height 48.
function buildNewYearWing(vw, side, rand = Math.random) {
  const width = Math.max(0, Math.round(vw));
  if (width < 28) return "";
  const sideOffset = side === "left" ? 0 : 3;
  const parts = [];
  // Subtle twinkling sky stars across the full wing width.
  const twinkles = ["a", "b", "c"];
  const starCount = Math.max(1, Math.floor(width / 62));
  for (let i = 0; i < starCount; i++) {
    const sx = +(10 + ((i + 0.5) * (width - 20)) / starCount).toFixed(1);
    const sy = +(5.5 + ((i * 3 + sideOffset) % 5) * 1.2).toFixed(1);
    const sr = i % 2 === 0 ? "0.95" : "0.85";
    parts.push(`<circle class="ny-sky-star ny-twinkle-${twinkles[(i + sideOffset) % 3]}" cx="${sx}" cy="${sy}" r="${sr}" />`);
  }
  // Staggered fireworks scaled with available width, with randomized timings & launch directions.
  if (width >= 44) {
    const count = Math.max(1, Math.round(width / 88));
    const padL = Math.min(16, width * 0.25);
    const padR = side === "right" ? Math.min(26, width * 0.3) : padL;
    const minX = Math.min(14, width * 0.25);
    const maxX = Math.max(minX, width - (side === "right" ? 24 : 14));
    const span = Math.max(10, width - padL - padR);
    const band = span / count;
    // Shuffle the 16 CSP-safe timing slots so no two neighboring fireworks launch together.
    const slots = Array.from({ length: NY_TIMING_COUNT }, (_, n) => n);
    for (let i = slots.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [slots[i], slots[j]] = [slots[j], slots[i]];
    }
    for (let i = 0; i < count; i++) {
      const jitter = band > 36 ? (rand() - 0.5) * Math.min(16, band * 0.32) : 0;
      const baseX = Math.max(minX, Math.min(maxX, padL + band * (i + 0.5) + jitter));
      parts.push(nyFireworkSvg(baseX, minX, maxX, i, slots[(i + sideOffset) % slots.length], sideOffset, rand));
    }
  }
  // Pack whole miniature houses, trees, and lamps cleanly across the street without slicing any house.
  const pattern = NY_PATTERNS[side] || NY_PATTERNS.left;
  const minGap = 5;
  const usable = width - 8;
  const items = [];
  let sumW = 0;
  for (let i = 0; i < 120; i++) {
    const key = pattern[i % pattern.length];
    const prop = NY_PROPS[key];
    const nextW = sumW + (items.length ? minGap : 0) + prop.w;
    if (nextW > usable) {
      // Fill any small leftover yard space with a pine or lamp if it fits.
      for (const small of ["pine", "tree", "lamp"]) {
        const sp = NY_PROPS[small];
        if (sumW + (items.length ? minGap : 0) + sp.w <= usable) {
          items.push(sp);
          sumW += (items.length > 1 ? minGap : 0) + sp.w;
          break;
        }
      }
      break;
    }
    items.push(prop);
    sumW = nextW;
  }
  const extra = Math.max(0, usable - sumW);
  const gap = items.length > 1 ? minGap + Math.min(12, extra / (items.length - 1)) : 0;
  const totalUsed = items.reduce((a, p) => a + p.w, 0) + gap * Math.max(0, items.length - 1);
  let cursor = (width - totalUsed) / 2;
  const street = [`<line class="ny-ground" x1="2" y1="47.2" x2="${width - 2}" y2="47.2" />`];
  const wave = [0, 2, 1, 3];
  items.forEach((prop, idx) => {
    street.push(prop.svg(+cursor.toFixed(1), wave[(idx + sideOffset) % wave.length]));
    cursor += prop.w + gap;
  });
  parts.push(`<g class="ny-street">${street.join("")}</g>`);
  const align = side === "left" ? "xMaxYMax" : "xMinYMax";
  return `<svg class="ny-scene" viewBox="0 0 ${width} 48" fill="none" preserveAspectRatio="${align} meet">${parts.join("")}</svg>`;
}

function renderNewYearSky(box, force = false) {
  if (!box || box.hidden || box.classList?.contains("ny-hiding") || typeof box.querySelector !== "function") return;
  for (const side of ["left", "right"]) {
    const wing = box.querySelector(`.ny-${side}`);
    if (!wing) continue;
    const h = wing.clientHeight || 48;
    const w = wing.clientWidth || 0;
    const vw = Math.round(w * (48 / h));
    const prev = Number(wing.dataset?.vw || 0);
    if (!force && prev && Math.abs(vw - prev) < 18) continue;
    if (wing.dataset) wing.dataset.vw = String(vw);
    wing.innerHTML = buildNewYearWing(vw, side);
  }
}

// Remember the choice for this season only.
const SEASON_DISMISSED_KEY = "crosstalk-season-dismissed";

function newYearFor(now = new Date()) {
  return now.getMonth() === 0 && now.getDate() <= 5 ? now.getFullYear() : null;
}
function seasonIdForNewYear(year) {
  return year == null ? null : `new-year-${year}`;
}
let unsavedDismissal;
function saveDismissedSeason(id) {
  try {
    if (id) localStorage.setItem(SEASON_DISMISSED_KEY, id);
    else localStorage.removeItem(SEASON_DISMISSED_KEY);
    unsavedDismissal = undefined;
  } catch {
    unsavedDismissal = id;
  }
}
function isSeasonDismissed(id) {
  if (!id) return false;
  if (unsavedDismissal !== undefined) return unsavedDismissal === id;
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(SEASON_DISMISSED_KEY) === id;
  } catch {
    return false;
  }
}
const NY_TRANSITION_MS = 900;
function reduceNewYearMotion() {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function dismissNewYear(now = new Date(), { animate = false } = {}) {
  const id = seasonIdForNewYear(newYearFor(now));
  const box = $("new-year-decor");
  if (!id || !box || box.hidden || box.classList?.contains("ny-hiding")) return;
  saveDismissedSeason(id);
  box.classList?.remove("ny-showing");
  if (!animate || reduceNewYearMotion() || !box.classList) {
    drawNewYear(now);
    return;
  }
  box.classList.add("ny-hiding");
  setTimeout(() => {
    box.classList.remove("ny-hiding");
    drawNewYear();
  }, NY_TRANSITION_MS);
}
function restoreNewYear() {
  const now = new Date();
  if (newYearFor(now) == null) return drawNewYear(now);
  saveDismissedSeason(null);
  const box = $("new-year-decor");
  if (!reduceNewYearMotion()) {
    box.classList.add("ny-showing");
    setTimeout(() => box.classList.remove("ny-showing"), NY_TRANSITION_MS);
  }
  drawNewYear(now);
}
function drawNewYear(now = new Date()) {
  const box = $("new-year-decor");
  if (!box || box.classList?.contains("ny-hiding")) return;
  const year = newYearFor(now);
  const id = seasonIdForNewYear(year);
  const show = year != null && !isSeasonDismissed(id);
  $("new-year-restore").hidden = year == null || show;
  const wasHidden = box.hidden;
  box.hidden = !show;
  if (show) {
    $("new-year-label").textContent = "Happy New Year";
    if (wasHidden) renderNewYearSky(box, true);
  }
}
// Aim for the next local midnight, and recheck the PC clock if its time zone changes.
let newYearTimer;
function syncNewYear() {
  clearTimeout(newYearTimer);
  const now = new Date();
  drawNewYear(now);
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  newYearTimer = setTimeout(syncNewYear, Math.min(60_000, midnight - now));
}
function watchNewYear() {
  syncNewYear();
  const close = $("new-year-close");
  if (close) close.onclick = () => dismissNewYear(new Date(), { animate: true });
  $("new-year-restore").onclick = restoreNewYear;
  const box = $("new-year-decor");
  if (box) {
    box.addEventListener("animationiteration", (e) => {
      if (e.target?.classList?.contains("ny-rocket")) reaimNewYearFirework(e.target);
    });
  }
  if (box && typeof ResizeObserver === "function") {
    let settle;
    new ResizeObserver(() => {
      if (box.hidden || box.classList?.contains("ny-hiding") || box.classList?.contains("ny-showing")) return;
      renderNewYearSky(box, false);
      clearTimeout(settle);
      settle = setTimeout(() => renderNewYearSky(box, true), 140);
    }).observe(box);
  }
}
watchNewYear();
document.addEventListener("visibilitychange", () => !document.hidden && syncNewYear());
window.addEventListener("focus", syncNewYear);

// ---------- feedback (a new issue on CrossTalk's GitHub page, posted by the person with their own account) ----------

$("feedback").onclick = () => {
  $("feedback-dialog").returnValue = "";
  $("feedback-dialog").showModal();
  $("feedback-title").focus();
};
function copyText(words) {
  const box = el("textarea");
  box.value = words;
  document.body.append(box);
  box.select();
  const copied = document.execCommand("copy");
  box.remove();
  return copied;
}
$("feedback-cancel").onclick = () => $("feedback-dialog").close();
$("feedback-dialog").addEventListener("close", () => {
  if ($("feedback-dialog").returnValue !== "send") return;
  const kind = $("feedback-kind").value;
  const title = $("feedback-title").value.trim() || kind;
  let body = $("feedback-text").value.trim();
  if ($("feedback-info").checked) {
    const windows = /Windows NT 10\.0/.test(navigator.userAgent) ? "Windows 10 or 11" : (navigator.userAgent.match(/\(([^;)]+)/)?.[1] ?? "unknown");
    body += `\n\n---\nCrossTalk ${state.version} · ${windows}`;
  }
  const link = (words) => `https://github.com/${state.github}/issues/new?title=${encodeURIComponent(`[${kind}] ${title}`)}&body=${encodeURIComponent(words)}`;
  let url = link(body);
  // (Windows can't open an address this long: the words are copied, to paste on the page)
  if (url.length > 2000) {
    if (!copyText(body)) {
      $("feedback-dialog").showModal();
      return showError("That's too long to send to GitHub in one go. Make it shorter, or copy it and paste it there yourself.");
    }
    url = link("(CrossTalk copied what you wrote: paste it here with Ctrl+V)");
    toast("That was too long for a link, so it's copied. Paste it on the GitHub page.");
  }
  window.open(url, "_blank", "noopener"); // (the desktop app opens it in the browser)
  $("feedback-title").value = "";
  $("feedback-text").value = "";
});
