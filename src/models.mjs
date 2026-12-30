// Choosing each AI's model and effort (how hard it thinks). The owner picks them by clicking an AI in the AI panel; they're
// kept in ~/.crosstalk/agents.json and passed to that AI's tool on every run.
//
// Each AI only offers its own company's models: Antigravity (Gemini) and Grok Build can also run other companies'
// models, but in CrossTalk "Gemini" is always Gemini and "Grok" is always Grok. For those two CrossTalk names the model
// on every run, even when the owner hasn't picked one, so a model chosen in the Antigravity or Grok app can't change it.
//
// Where the lists come from (as of 2026-12-23): Claude Code takes a model alias ("opus" is always its newest Opus) and
// says which version that is when it's asked how it's set up, before any message (so no model runs, and it uses nothing
// of the plan); Codex keeps the models of the signed-in account in ~/.codex/models_cache.json, with each one's effort
// levels; `agy models` and `grok models` print theirs. Antigravity's model names end with their effort
// ("gemini-4-neon-high").

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTool } from "./agents.mjs";
import { readJson, writeJson } from "./store.mjs";

const SAFE = /^\w[\w.:-]{0,79}$/; // (a model or effort goes on the tool's command line: only plain names)
const EFFORT_END = /-(none|low|medium|high|xhigh|max)$/;
const EFFORT_NAMES = { none: "None", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra", persistent: "Persistent" };
export const effortName = (e) => EFFORT_NAMES[e] ?? e;
export const tokensText = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

// Models that are paid with usage credits (money on top of the plan), with where to buy them: CrossTalk can't buy
// credits, and a run on one of these fails if there are none. As of 2026-12-15 only Claude's Fable is known to need
// them (on Pro, from the first message; on Max and Ultra, after half of the weekly limit). Codex lists none in its
// model list, Antigravity puts all its Gemini models in the plan's limits, and nothing is confirmed for Grok.
// Add a model here when that changes: CREDITS[agent id][model id].
export const CREDITS = {
  claude: {
    fable: {
      when: "On a Pro plan, every Fable message uses usage credits. On Max and Ultra, Fable is included up to half of your weekly limit, then uses usage credits.",
      buy: "Buy usage credits in Claude first (claude.ai: Settings, then Usage, or /usage-credits in Claude Code). CrossTalk can't buy them, and without credits Claude can't answer with Fable.",
    },
  },
};

// (the names without a version are for when Claude Code can't say which one it uses)
const CLAUDE = [
  { id: "opus", name: "Opus" },
  { id: "fable", name: "Fable" },
  { id: "sonnet", name: "Sonnet" },
  { id: "haiku", name: "Haiku" },
].map((m) => ({ ...m, efforts: ["low", "medium", "high", "xhigh", "max"] }));

const ASK_CLAUDE = `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`;

// Claude Code's answer to that: { value: "opus", resolvedModel: "claude-opus-5-6", supportedEffortLevels } per model.
// (Only the models are read: the answer also has the account in it, which is none of CrossTalk's business.)
export function parseClaudeModels(out) {
  for (const line of out.split(/\r?\n/)) {
    if (!line.includes('"control_response"')) continue;
    let list;
    try {
      list = JSON.parse(line).response?.response?.models;
    } catch {}
    if (!Array.isArray(list) || !list.some((x) => CLAUDE.some((m) => m.id === x?.value))) continue; // (nothing to go by)
    return CLAUDE.map((m) => {
      const now = list.find((x) => x?.value === m.id);
      const [, major, minor] = String(now?.resolvedModel ?? "").match(new RegExp(`^claude-${m.id}-(\\d+)(?:-(\\d{1,2}))?(?!\\d)`)) ?? [];
      // (a model without effort levels has an empty list, or none while the others say they have them)
      const says = now?.supportedEffortLevels ?? (now && list.some((x) => x?.supportsEffort) ? [] : null);
      const efforts = Array.isArray(says) ? says.filter((e) => typeof e === "string" && SAFE.test(e)) : m.efforts;
      return { ...m, name: major ? `${m.name} ${major}${minor ? `.${minor}` : ""}` : m.name, efforts };
    });
  }
  return [];
}

function codexModels(home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  const file = path.join(home, "models_cache.json");
  if (!fs.existsSync(file)) return []; // (Codex writes its list the first time it's used)
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  return (j.models ?? [])
    .filter((m) => SAFE.test(m.slug ?? ""))
    .map((m) => ({
      id: m.slug,
      hidden: m.visibility === "hide", // (not offered anymore, but it still works where it was picked before)
      name: m.display_name ?? m.slug,
      efforts: (m.supported_reasoning_levels ?? []).map((x) => x.effort ?? x).filter((e) => SAFE.test(e)),
      def: m.default_reasoning_level,
      // (how much of the conversation it can hold: the usual size, and the larger one Codex can be set to)
      contexts: [m.context_window, m.max_context_window].filter((c, i, all) => Number.isInteger(c) && c > 0 && all.indexOf(c) === i),
    }));
}

// `agy models`: "gemini-4-neon-high<tab>Gemini 4 Neon (High)" per line. Only Gemini's, grouped by model.
export function parseAgyModels(out) {
  const byBase = new Map();
  for (const line of out.split(/\r?\n/)) {
    const [id, label = id] = line.split("\t").map((s) => s.trim());
    // (the "Orchestrator" entries aren't chat models: they run multi-step tasks with helper agents)
    if (!id || !/^gemini-/.test(id) || /orchestrator/i.test(id) || !SAFE.test(id)) continue;
    const effort = id.match(EFFORT_END)?.[1] ?? null;
    const base = effort ? id.replace(EFFORT_END, "") : id;
    // (its names can leave out the version that's in the id: "Gemini Neon" is Gemini 4 Neon)
    const version = base.match(/^gemini-(\d[\d.]*)-/)?.[1];
    const plain = label.replace(/\s*\([^)]*\)\s*$/, "");
    const name = version && !/\d/.test(plain) ? plain.replace(/^Gemini\b/, `Gemini ${version}`) : plain;
    const m = byBase.get(base) ?? { id: base, name, efforts: [], ids: {} };
    if (effort) m.efforts.push(effort);
    m.ids[effort ?? ""] = id;
    byBase.set(base, m);
  }
  const order = ["none", "low", "medium", "high", "xhigh", "max"];
  return [...byBase.values()].map((m) => ({ ...m, efforts: m.efforts.sort((a, b) => order.indexOf(a) - order.indexOf(b)) }));
}

// `grok models`: "  * grok-4.7 (default)" / "  - grok-4.6". Only Grok's.
export function parseGrokModels(out) {
  const models = [];
  for (const [, mark, id] of out.matchAll(/^\s*([*-])\s+(\S+)/gm)) {
    if (!/^grok-/.test(id) || !SAFE.test(id)) continue;
    models.push({ id, name: id.replace(/^grok-/, "Grok ").replace(/-/g, " "), efforts: ["low", "medium", "high", "xhigh"], isDefault: mark === "*" });
  }
  return models;
}

async function lookUp(agent, { cwd, timeoutMs }) {
  if (agent.id === "codex") return codexModels();
  if (!agent.exe || !agent.modelArgs) return [];
  if (agent.id === "claude") return parseClaudeModels((await runTool(agent.exe, agent.modelArgs, { input: ASK_CLAUDE, cwd, timeoutMs: 15_000 })).out);
  const { code, out } = await runTool(agent.exe, agent.modelArgs, { timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
  if (code !== 0) throw new Error(`${agent.name} couldn't list its models.`);
  return agent.id === "gemini" ? parseAgyModels(out) : parseGrokModels(out);
}

// The models an AI can use ({ models: [{ id, name, efforts }] }). The list is kept, and looked up again once it's older
// than `maxAge`, so a new model shows up without starting CrossTalk again. If that fails, or gives nothing to go by, the
// last list stays.
const cache = new Map();
const looking = new Map(); // agent id → its look-up under way (asked for twice at once, it's still done once)
export async function listModels(agent, { maxAge = Infinity, cwd } = {}) {
  const had = cache.get(agent.id);
  if (had && Date.now() - had.at < maxAge) return had;
  if (!looking.has(agent.id)) {
    const mine = newList(agent, had, cwd)
      .then((list) => {
        if (list.models.length && looking.get(agent.id) === mine) cache.set(agent.id, list);
        return list;
      })
      .finally(() => looking.get(agent.id) === mine && looking.delete(agent.id));
    looking.set(agent.id, mine);
  }
  return looking.get(agent.id);
}
async function newList(agent, had, cwd) {
  let models = [];
  try {
    models = await lookUp(agent, { cwd, timeoutMs: had ? 10_000 : 60_000 });
  } catch (err) {
    if (!had && agent.id !== "claude") throw err;
  }
  if (!models.length && had) {
    had.at = Date.now();
    return had;
  }
  if (!models.length && agent.id === "claude") models = CLAUDE;
  return { models: models.map((m) => (CREDITS[agent.id]?.[m.id] ? { ...m, credits: CREDITS[agent.id][m.id] } : m)), at: Date.now() };
}
export const forgetModels = (id) => (cache.delete(id), looking.delete(id));

// ---------- the owner's choices ----------

const file = (home) => path.join(home, "agents.json");
export const loadChoices = (home, damaged) => readJson(file(home), { damaged }) ?? {};
export const saveChoices = (home, choices) => writeJson(file(home), choices, 2);

// What a pick comes down to with the models there are now: { m, effort, context }, each null for "the default", and what
// isn't offered (anymore) in `gone`. What's shown and what's run both come from here, so they can't disagree.
// (`named`: Gemini and Grok always run with a model named: without one picked, or with one that's gone, that's Grok's own
// default if it's a Grok model, else the first one listed)
const NAMED = ["gemini", "grok"];
function fit(models, choice, named = false) {
  const { model = null, effort = null, context = null } = choice ?? {};
  const found = models.find((x) => x.id === model) ?? null;
  const m = found ?? (named ? (models.find((x) => x.isDefault) ?? models[0] ?? null) : null);
  const offered = (what) => (m ? (m[what] ?? []) : [...new Set(models.filter((x) => !x.hidden).flatMap((x) => x[what] ?? []))]);
  const sizes = offered("contexts");
  const gone = [model !== null && !found && "model", effort !== null && !offered("efforts").includes(effort) && "effort", context !== null && (sizes.length < 2 || !sizes.includes(context)) && "context"].filter(Boolean);
  return { m, effort: gone.includes("effort") ? null : effort, context: gone.includes("context") ? null : context, gone };
}

// Is this choice one the AI offers? ({ model, effort }, either may be null for "the default")
export const validChoice = (models, choice) => !fit(models, choice).gone.length;

// What goes on the command line for one run: { model, effort } (null where the tool's own default is fine).
// (`light`: a quick look, so Gemini and Grok, which think at length over the smallest thing, think as little as they can)
export async function runChoice(agent, choice = {}, known = null, light = false) {
  const named = NAMED.includes(agent.id);
  let models = known ?? cache.get(agent.id)?.models ?? [];
  // (Claude's list isn't waited for: it takes a second, and it's asked for when CrossTalk starts)
  if (!known && !models.length && agent.id !== "claude") {
    try {
      models = (await listModels(agent)).models;
    } catch {}
  }
  if (!models.length) {
    // (couldn't list them: the pick goes along as it is, or for Gemini and Grok the tool decides)
    const { model = null, effort = null, context = null } = (named ? null : choice) ?? {};
    return named ? { model, effort } : { model, effort, context: agent.id === "codex" ? context : null };
  }
  const { m, effort, context } = fit(models, choice, named);
  if (!named) return { model: m?.id ?? null, effort, context: agent.id === "codex" ? context : null };
  const low = light && m.efforts.includes("low") ? "low" : null;
  if (agent.id === "grok") return { model: m.id, effort: low ?? effort };
  // Gemini: the effort is part of the model's name; without one picked, High if it has it (Antigravity's own default)
  const e = low ?? effort ?? (m.efforts.includes("high") ? "high" : (m.efforts[0] ?? ""));
  return { model: m.ids[e] ?? m.ids[""] ?? Object.values(m.ids)[0], effort: null };
}

// What to tell the owner when an AI doesn't offer (all of) their pick anymore, so it answers with something else:
// { text, model: is it another model }, or null. (undefined: there's no list yet to tell by)
export function goneFrom(agent, choice) {
  const models = cache.get(agent.id)?.models;
  if (!models) return undefined;
  const { m, gone } = fit(models, choice, NAMED.includes(agent.id));
  if (!gone.length) return null;
  const model = gone.includes("model");
  const usual = [gone.includes("effort") && "effort", gone.includes("context") && "context window"].filter(Boolean).join(" and ");
  const lost = [gone.includes("effort") && `the ${effortName(choice.effort)} effort`, gone.includes("context") && `a ${tokensText(choice.context)} context window`].filter(Boolean).join(" or ");
  const text = model
    ? `${agent.name} doesn't offer ${choice.label?.split(" · ")[0] ?? choice.model} anymore, so it answers with ${m?.name ?? "its default model"} here${usual ? `, with the usual ${usual}` : ""}.`
    : `${m?.name ?? `${agent.name}'s default model`} doesn't have ${lost}, so ${agent.name} answers with its usual ${usual} here.`;
  return { text: `${text} Click ${agent.name} in the AI panel to pick something else.`, model };
}

// A pick's label for the sidebar ("Opus 5.6 · High"), or null for the defaults: what the AI answers with now. "opus" is a
// newer Opus once Claude Code has updated itself. (The label saved with the pick is for when there's no list yet.)
export function choiceLabel(id, choice) {
  const models = cache.get(id)?.models;
  if (!choice || !models) return choice?.label ?? null;
  const { m, effort, context } = fit(models, choice, NAMED.includes(id));
  return [choice.model ? m?.name : null, effort && effortName(effort), context && `${tokensText(context)} context`].filter(Boolean).join(" · ") || null;
}
