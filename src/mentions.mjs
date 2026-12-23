// Who a message calls on: "@Claude", "@claude code", "@ChatGPT", ... An "@" in the middle of a word (an email address)
// doesn't count, and neither does a package's name (@google/genai), but "@Claude/Codex" does. "@everyone" (or "@all")
// calls every AI in the chat.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function findMentions(text, agents) {
  const names = agents.flatMap((a) => a.handles).map(escape).join("|");
  const calls = (h) => new RegExp(`(^|[^\\w@.])@(?:${h})(?![\\w-])(?!/(?!(?:${names})(?![\\w-]))\\w)`, "i").test(text);
  if (calls("everyone|all")) return agents.map((a) => a.id);
  return agents
    .filter((a) => a.handles.some((h) => calls(escape(h))))
    .map((a) => a.id);
}
