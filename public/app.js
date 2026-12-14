// Crosstalk's window: shows the chat live (the server sends it whenever anything changes) and sends the user's
// messages. Text is always put on the page as text, never as HTML, so nothing in a message can run in the window.

const secret = document.querySelector('meta[name="crosstalk-secret"]').content;
const $ = (id) => document.getElementById(id);
const log = $("log");
const text = $("text");
let state = null;
let shown = ""; // the last message drawn, to know when to scroll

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

function drawMessages() {
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.replaceChildren();
  if (!state.messages.length) {
    const empty = el("div", "empty");
    empty.append(el("h2", null, "Start the conversation"));
    empty.append(el("p", null, "Say something to everyone, or @mention an AI (like @Claude or @Codex) to bring it in. AIs can @mention each other too."));
    log.append(empty);
    return;
  }
  for (const m of state.messages) {
    if (m.from === "system") {
      log.append(el("div", "msg system", m.text));
      continue;
    }
    const a = m.from === "owner" ? { name: "You", color: "#7c8cff" } : agentById(m.from) ?? { name: m.from, color: "#888" };
    const row = el("div", `msg ${m.from === "owner" ? "owner" : "ai"}`);
    const body = el("div", "body");
    const meta = el("div", "meta");
    const name = el("span", "name", a.name);
    if (m.from !== "owner") name.style.color = a.color;
    meta.append(name, el("span", "time", time(m.at)));
    body.append(meta, richText(m.text));
    row.append(avatar(a.name, a.color), body);
    log.append(row);
  }
  const last = state.messages.at(-1).id;
  if (atBottom || last !== shown) log.scrollTop = log.scrollHeight;
  shown = last;
}

const STATUS = { ready: "Ready", thinking: "Thinking…", error: "Had a problem", missing: "Not set up yet", soon: "Coming later" };

function drawAgents() {
  const list = $("agents");
  list.replaceChildren();
  for (const a of state.agents) {
    const li = el("li", `agent${a.status === "missing" || a.status === "soon" ? " dim" : ""}`);
    const who = el("div", "who");
    who.append(el("span", null, a.name), el("span", "state", `${a.maker} · ${STATUS[a.status] ?? a.status}`));
    li.append(avatar(a.name, a.color, a.status), who);
    if (a.status === "soon") li.title = `${a.name} can join in a later version of Crosstalk`;
    else {
      li.title = a.status === "missing" ? "Click to see how to set it up" : `Click to @mention ${a.name}`;
      li.onclick = () => (a.status === "missing" ? showSetup(a) : mention(a.name));
    }
    list.append(li);
  }
  const chips = $("chips");
  chips.replaceChildren();
  for (const a of state.agents.filter((x) => x.status !== "soon")) {
    const c = el("button", "chip", `@${a.name}`);
    c.type = "button";
    c.onclick = () => mention(a.name);
    chips.append(c);
  }
  const thinking = state.agents.filter((a) => a.status === "thinking").map((a) => a.name);
  $("typing").textContent = thinking.length ? `${thinking.join(" and ")} ${thinking.length > 1 ? "are" : "is"} thinking…` : "";
  const pause = $("pause");
  pause.textContent = state.paused ? "Paused: click to resume" : "Pause all AIs";
  pause.classList.toggle("on", state.paused);
}

function showSetup(a) {
  const box = $("setup");
  box.replaceChildren(el("div", null, `To add ${a.name}, run these in PowerShell, then restart Crosstalk:`), el("code", null, a.install), el("code", null, a.login));
  box.hidden = false;
}

function mention(name) {
  const at = `@${name} `;
  if (!text.value.includes(at)) text.value = (text.value && !text.value.endsWith(" ") ? text.value + " " : text.value) + at;
  text.focus();
  grow();
}

// ---------- live updates and sending ----------

function connect() {
  const events = new EventSource("/api/events");
  events.addEventListener("state", (e) => {
    state = JSON.parse(e.data);
    $("banner").hidden = true;
    drawAgents();
    drawMessages();
  });
  events.onerror = () => {
    $("banner").textContent = "Lost touch with Crosstalk. Is it still running? Trying again…";
    $("banner").hidden = false;
  };
}

function grow() {
  text.style.height = "auto";
  text.style.height = `${Math.min(text.scrollHeight, 220)}px`;
}

$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const value = text.value.trim();
  if (!value) return;
  $("send").disabled = true;
  $("error").hidden = true;
  try {
    await call("/api/send", { text: value });
    text.value = "";
    grow();
  } catch (err) {
    $("error").textContent = err.message;
    $("error").hidden = false;
  } finally {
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

connect();
text.focus();
