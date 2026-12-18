// A question with choices: an AI that needs the owner to pick something ends its answer with a block:
//
//   ```ask
//   Which database should we use?
//   - SQLite
//   - Postgres
//   ```
//
// The question stays in the message as text (so it's searched, read aloud and exported like the rest), and the window
// shows the choices as buttons under it, with one more for writing their own answer. A click sends exactly what the
// button says, from the owner, to the AI that asked. Nothing is ever picked without the owner.
//
// On the message: ask = { question, options, answer }, where answer is the number of the option picked, "own" when
// the owner wrote one, or "closed" when they put the question away.

export const MAX_OPTIONS = 6;
const MAX_OPTION = 120; // characters on one button
const MAX_QUESTION = 400;

const BLOCK = /^ {0,3}(`{3,})ask[ \t]*\n([\s\S]*?)(?:\n {0,3}\1`*[ \t]*$|(?![\s\S]))/m;
// (control characters, and the invisible ones that can make a button read differently from what it sends)
const tidy = (s) => s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
// (CrossTalk has its own last choice for these)
const OTHER = /^(other|others|something else|none of these|custom( answer)?|write (my|your) own( answer)?)[\s.…:!?]*(\([^)]*\))?[\s.…]*$/i;

// The message without its question block, and the question. One that can't be buttons (no choices, or too many or too
// long ones) stays in the message as plain text.
export function extractAsk(text) {
  const said = String(text ?? "").replace(/\r\n/g, "\n");
  const found = BLOCK.exec(said);
  if (!found) return { text: said, ask: null };
  const without = (middle) => [said.slice(0, found.index).trimEnd(), middle, said.slice(found.index + found[0].length).trim()].filter(Boolean).join("\n\n");
  const question = [];
  const options = [];
  for (const line of found[2].split("\n")) {
    const option = /^\s*(?:[-*•]|\d{1,2}[.)])\s+(.+)$/.exec(line);
    if (option) options.push(tidy(option[1].replace(/\*\*|__|`/g, "")));
    else if (!options.length) question.push(line);
    else if (line.trim()) options[options.length - 1] = tidy(`${options.at(-1)} ${line}`); // (an option that went on to the next line)
  }
  const asked = tidy(question.join(" ").replace(/\*\*|__/g, ""));
  const seen = new Set();
  const own = options.filter((o) => o && !OTHER.test(o) && !seen.has(o.toLowerCase()) && seen.add(o.toLowerCase()));
  if (!asked || asked.length > MAX_QUESTION || !own.length || own.length > MAX_OPTIONS || own.some((o) => o.length > MAX_OPTION)) return { text: without(found[2].trim()), ask: null };
  return { text: without(""), ask: { question: asked, options: own } };
}

// The choices in words, for the other AIs and for an exported chat.
export function choicesText(ask) {
  if (!ask) return "";
  const picked = typeof ask.answer === "number" ? `; the owner picked "${ask.options[ask.answer]}"` : ask.answer === "own" ? "; the owner wrote their own answer" : "";
  return `(Choices: ${ask.options.map((o, i) => `${i + 1}. ${o}`).join("  ")}${picked})`;
}
