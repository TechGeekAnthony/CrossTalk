// Who a message calls on: "@Claude", "@claude code", "@ChatGPT", ... An "@" in the middle of a word (an email address)
// doesn't count. "@everyone" (or "@all") calls every AI in the chat.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function findMentions(text, agents) {
  if (/(^|[^\w@.])@(everyone|all)(?![\w-])/i.test(text)) return agents.map((a) => a.id);
  return agents
    .filter((a) => a.handles.some((h) => new RegExp(`(^|[^\\w@.])@${escape(h)}(?![\\w-])`, "i").test(text)))
    .map((a) => a.id);
}
