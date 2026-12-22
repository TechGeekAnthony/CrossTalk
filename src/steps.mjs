// What an AI is doing while it works: the steps its own tool reports as it goes (each prints them as JSON lines), made
// into one short list the window can show: thinking, reading a file, writing its answer. Only what it's doing is kept,
// never what it's thinking: the tools' reasoning text is dropped here and goes nowhere.

import path from "node:path";

// (a name or a command is shown as plain text: no line breaks, and no invisible characters that could disguise it)
const tidy = (s, most = 90) => {
  const t = String(s ?? "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > most ? `${t.slice(0, most - 1)}…` : t;
};

// A file as the owner knows it: where it is in the folder the AI works in, or just its name when it's somewhere else.
function shortPath(file, cwd) {
  if (typeof file !== "string" || !file.trim()) return "";
  const rel = cwd ? path.relative(cwd, path.resolve(cwd, file)) : file;
  if (!rel) return ""; // (the folder itself)
  return tidy(rel.startsWith("..") || path.isAbsolute(rel) ? path.basename(file) : rel.replaceAll("\\", "/"));
}

// Codex does everything with commands, wrapped in the shell that runs them: the part that says something.
function shortCommand(command) {
  const all = Array.isArray(command) ? command.join(" ") : String(command ?? "");
  const inner = all.match(/(?:powershell|pwsh|bash|cmd|sh)(?:\.exe)?["']?\s+(?:-\w+\s+)*?(?:-command|-lc|-c|\/c)\s+([\s\S]+)$/i)?.[1] ?? all;
  const quoted = inner.trim().match(/^(["'])([\s\S]*)\1$/)?.[2];
  return tidy(quoted === undefined ? inner : quoted.replace(/\\(["\\])/g, "$1"));
}

// One of the AIs' tools, by its name, as a step. Their names differ (Read, read_file, view_file…).
function toolStep(name, input, cwd) {
  const tool = String(name ?? "").toLowerCase();
  const given = input && typeof input === "object" ? input : {};
  const pick = (re) => Object.entries(given).find(([k, v]) => re.test(k) && typeof v === "string")?.[1];
  const file = () => shortPath(pick(/path|file|dir/i), cwd);
  if (/replace|edit/.test(tool)) return ["edit", file()];
  if (/write|create/.test(tool)) return ["write", file()];
  if (/command|shell|bash|terminal/.test(tool)) return ["run", shortCommand(pick(/command/i))];
  if (/grep|glob|search|find/.test(tool)) return ["search", tidy(pick(/pattern|query/i), 60)];
  if (/list|^ls$/.test(tool)) return ["list", file()];
  if (/read|view/.test(tool)) return ["read", file()];
  return ["tool", tidy(name, 40)];
}

// Follows one answer. `line(e)` takes each JSON line its tool prints and returns false for the ones that only say what
// it's doing now (the answer is read from the rest, so a long one doesn't fill the memory with them). `onChange(steps)`
// hears about every change. A step is { do, what, at, chars }: what it does, to what, since when, how much it wrote.
// `onEdited(file)` hears about each file Claude or Codex just changed with its own tools.
export function followSteps(kind, { cwd = null, now = Date.now, onChange = () => {}, onEdited = () => {} } = {}) {
  const steps = [{ do: "start", what: "", at: now() }];
  const go = (what, about = "") => {
    let last = steps.at(-1);
    if (last.do === what && (last.what === about || (!about && what === "think"))) return;
    let at = now();
    // (a moment's thought between two steps isn't a step)
    if (last.do === "think" && what !== "think" && steps.length > 1 && at - last.at < 1000) {
      at = last.at;
      steps.pop();
      last = steps.at(-1);
    }
    // (the tool said it's reading before it said what)
    if (last.do === what && !last.what && about && what !== "start") last.what = about;
    else if (last.do !== what || last.what !== about) steps.push({ do: what, what: about, at });
    if (steps.length > 200) steps.splice(1, 1);
    onChange(steps);
  };
  const wrote = (text) => {
    if (typeof text !== "string" || !text) return;
    const last = steps.at(-1);
    last.chars = (last.chars ?? 0) + text.length;
    onChange(steps);
  };
  const tool = (name, input) => go(...toolStep(name, input, cwd));
  const answer = (text) => (go("answer"), wrote(text));
  const editing = new Map(); // Claude's edits that haven't finished: the tool's id → the file
  const edited = (file) => typeof file === "string" && file && onEdited(path.resolve(cwd ?? ".", file));

  const read = {
    // Claude Code: whole messages, and the pieces of each as it writes them (stream_event).
    claude(e) {
      if (e.type === "system" && e.subtype === "init") go("think");
      else if (e.type === "stream_event") {
        const block = e.event?.content_block;
        const delta = e.event?.delta;
        if (block?.type === "thinking") go("think");
        else if (block?.type === "text") go("answer");
        else if (block?.type === "tool_use") tool(block.name, {});
        else if (delta?.type === "text_delta") answer(delta.text);
        else if (delta?.type === "input_json_delta" && ["write", "edit"].includes(steps.at(-1).do)) wrote(delta.partial_json);
      } else if (e.type === "assistant") {
        for (const b of e.message?.content ?? []) if (b?.type === "tool_use") {
          tool(b.name, b.input);
          if (/edit|write/i.test(b.name)) editing.set(b.id, b.input?.file_path ?? b.input?.notebook_path);
        }
      } else if (e.type === "user") {
        go("think");
        for (const b of Array.isArray(e.message?.content) ? e.message.content : []) if (b?.type === "tool_result" && editing.has(b.tool_use_id)) {
          if (!b.is_error) edited(editing.get(b.tool_use_id));
          editing.delete(b.tool_use_id);
        }
      }
      return !["system", "stream_event", "assistant", "user", "rate_limit_event"].includes(e.type);
    },
    // Codex: "items", each started and completed. What it says along the way ("commentary") is a step too.
    codex(e) {
      const item = e.item;
      if (e.type === "turn.started") go("think");
      if (!item || !String(e.type).startsWith("item.")) return true;
      if (item.type === "agent_message") {
        if (item.phase === "commentary") go("note", tidy(item.text, 160));
        else answer(item.text);
        return true;
      }
      const done = e.type === "item.completed";
      if (item.type === "command_execution") done ? go("think") : go("run", shortCommand(item.command));
      else if (item.type === "file_change") {
        for (const c of item.changes ?? []) go("edit", shortPath(c?.path, cwd));
        if (done) {
          go("think");
          if (item.status !== "failed") for (const c of item.changes ?? []) edited(c?.path);
        }
      } else if (item.type === "reasoning") go("think");
      return false;
    },
    // Gemini (Antigravity): numbered steps, ACTIVE and then DONE.
    gemini(e) {
      const s = e.step_update;
      if (e.event === "init") go("think");
      if (e.event !== "step_update" || !s) return true;
      if (s.step_type === "tool") s.state === "ACTIVE" ? tool(s.tool_name ?? s.tool_info?.name, s.tool_info?.parameters) : go("think");
      else if (typeof s.text_delta === "string" && s.text_delta) answer(s.text_delta);
      return Boolean(s.usage) || typeof s.text_delta === "string";
    },
    // Grok: its answer, its thoughts and its tools, piece by piece.
    grok(e) {
      if (e.type === "thought") go("think");
      else if (e.type === "text") answer(e.data);
      else if (e.type === "tool_call") tool(e.toolName ?? e.title, e.rawInput);
      else if (e.type === "tool_call_update" && ["completed", "failed"].includes(e.status)) go("think");
      return !["thought", "tool_call_update", "available_commands", "usage", "plan"].includes(e.type);
    },
  }[kind];

  return {
    steps,
    line(e) {
      try {
        return read ? read(e) !== false : true;
      } catch {
        return true; // (a line that isn't as expected: the steps are a courtesy, the answer isn't)
      }
    },
  };
}
