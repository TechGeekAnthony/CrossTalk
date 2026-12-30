// When an AI's plan has run out: its tool says so in its own words, as an error. CrossTalk tells that apart from other
// errors, says it once in plain words, and leaves the AI alone until the owner clicks Try again (see app.mjs). It
// never tries to get around a limit: it stops asking.
//
//   Claude   "You've hit your limit · resets 3pm (America/Chicago)", "Claude AI usage limit reached", "Credit balance is
//            too low", "You've hit your org's monthly spend limit", "Your org is out of usage"
//   Codex    "You've hit your usage limit. ... try again in 2 hours 5 minutes.", "You hit your spend cap set in your workspace"
//   Gemini   "Individual quota reached. Resets in 3h12m.", "You have exhausted your quota on this model."
//   Grok     "API error (status 402 Payment Required): Grok Build usage balance exhausted", "You've reached your free
//            Grok Build usage limit for now"

const CREDITS = /\b402\b[^\n]{0,40}payment required|payment required|(usage |credit )?balance (is )?(exhausted|too low|empty)|insufficient (credits?|balance|funds)|out of (extra usage|(usage )?credits)/i;
const YOURS = /\b(hit|reached) your [^\n.!?]{0,60}?(limit|spend(ing)? cap)\b|exhausted your (current )?(quota|capacity)|out of usage\b/i;
const LIMIT = /(usage|session|weekly|5-hour|five-hour|daily|monthly|plan) limit (has been )?(reached|exceeded|hit)|usage_limit_(reached|exceeded)|quota (limit )?(has been )?(reached|exceeded|exhausted)|exceeded your (current )?quota/i;
// (a busy moment at the company, not the owner's plan: worth asking again by itself the next time)
const PACE = /rate limit|per[- ]minute|requests per/i;
const BUSY = /overloaded|at capacity|capacity (is )?(exhausted|exceeded)|temporarily|per[- ]minute|requests per|too many requests/i;

// null, or { kind: "credits" | "limit", resets: "3pm" | "in 2 hours 5 minutes" | null }
export function outOfUsage(message) {
  const text = String(message ?? "");
  const kind = CREDITS.test(text) ? "credits" : (YOURS.test(text) && !PACE.test(text)) || (LIMIT.test(text) && !BUSY.test(text)) ? "limit" : null;
  if (!kind) return null;
  const again = text.match(/try again (in [\w ,]{2,40}?|at [\w :,]{2,40}?)(?=[.\n"(]|$)/i) ?? text.match(/resets? ((?:in|after) [\w ,]{2,40}?|(?:at )?[\w :,]{2,40}?)(?=[.\n"(]|$)/i);
  return { kind, resets: again ? again[1].trim().replace(/^at /i, "").replace(/^after /i, "in ") : null };
}

// What the room is told, once.
export function outText(name, { kind, resets }) {
  const why = kind === "credits" ? `${name}'s usage balance ran out. Top it up in ${name}'s own app.` : `${name} reached its plan's usage limit${resets ? ` (it resets ${resets})` : ""}.`;
  return `${why} CrossTalk won't ask ${name} again until you click Try again next to it in the AI panel.`;
}
