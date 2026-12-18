// Choosing each AI's model and effort (how hard it thinks). The owner picks them by clicking an AI on the left; they're
// kept in ~/.crosstalk/agents.json and passed to that AI's tool on every run.
//
// Each AI only offers its own company's models: Antigravity (Gemini) and Grok Build can also run other companies'
// models, but in CrossTalk "Gemini" is always Gemini and "Grok" is always Grok. For those two CrossTalk names the model
// on every run, even when the owner hasn't picked one, so a model chosen in the Antigravity or Grok app can't change it.
//
// Where the lists come from (as of 2026-12-15): Claude Code takes a model alias (it has no list command); Codex keeps
// the models of the signed-in account in ~/.codex/models_cache.json, with each one's effort levels; `agy models` and
// `grok models` print theirs. Antigravity's model names end with their effort ("gemini-4-neon-high").

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTool } from "./agents.mjs";

const SAFE = /^[\w.:-]{1,80}$/; // (a model or effort goes on the tool's command line: only plain names)
const EFFORT_END = /-(none|low|medium|high|xhigh|max)$/;
const EFFORT_NAMES = { none: "None", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra", persistent: "Persistent" };
export const effortName = (e) => EFFORT_NAMES[e] ?? e;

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

const CLAUDE = {
  models: [
    { id: "opus", name: "Opus" },
    { id: "fable", name: "Fable" },
    { id: "sonnet", name: "Sonnet" },
    { id: "haiku", name: "Haiku" },
  ].map((m) => ({ ...m, efforts: ["low", "medium", "high", "xhigh", "max"] })),
};

function codexModels(home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  const j = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"));
  return (j.models ?? [])
    .filter((m) => m.visibility !== "hide" && SAFE.test(m.slug ?? ""))
    .map((m) => ({
      id: m.slug,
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
    const m = byBase.get(base) ?? { id: base, name: label.replace(/\s*\([^)]*\)\s*$/, ""), efforts: [], ids: {} };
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

// The models an AI can use ({ models: [{ id, name, efforts }] }), looked up once per start.
const cache = new Map();
export async function listModels(agent) {
  if (cache.has(agent.id)) return cache.get(agent.id);
  let models = [];
  if (agent.id === "claude") models = CLAUDE.models;
  else if (agent.id === "codex") models = codexModels();
  else if (agent.exe && (agent.id === "gemini" || agent.id === "grok")) {
    const { code, out } = await runTool(agent.exe, ["models"], { timeoutMs: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    if (code !== 0) throw new Error(`${agent.name} couldn't list its models.`);
    models = agent.id === "gemini" ? parseAgyModels(out) : parseGrokModels(out);
  }
  models = models.map((m) => (CREDITS[agent.id]?.[m.id] ? { ...m, credits: CREDITS[agent.id][m.id] } : m));
  const result = { models };
  if (models.length) cache.set(agent.id, result);
  return result;
}
export const forgetModels = (id) => cache.delete(id);

// ---------- the owner's choices ----------

const file = (home) => path.join(home, "agents.json");
export function loadChoices(home) {
  try {
    return JSON.parse(fs.readFileSync(file(home), "utf8"));
  } catch {
    return {};
  }
}
export function saveChoices(home, choices) {
  fs.mkdirSync(home, { recursive: true });
  const tmp = `${file(home)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(choices, null, 2));
  fs.renameSync(tmp, file(home));
}

// Is this choice one the AI offers? ({ model, effort }, either may be null for "the default")
export function validChoice(models, { model = null, effort = null, context = null } = {}) {
  if (model !== null && !models.some((m) => m.id === model)) return false;
  if (context !== null) {
    const sizes = model ? (models.find((m) => m.id === model).contexts ?? []) : [...new Set(models.flatMap((m) => m.contexts ?? []))];
    if (sizes.length < 2 || !sizes.includes(context)) return false;
  }
  if (effort !== null) {
    const offered = model ? models.find((m) => m.id === model).efforts : [...new Set(models.flatMap((m) => m.efforts))];
    if (!offered.includes(effort)) return false;
  }
  return true;
}

// What goes on the command line for one run: { model, effort } (null where the tool's own default is fine).
// (`light`: a quick look, so Gemini and Grok, which think at length over the smallest thing, think as little as they can)
export async function runChoice(agent, choice = {}, known = null, light = false) {
  let { model = null, effort = null, context = null } = choice ?? {};
  if (agent.id !== "gemini" && agent.id !== "grok") return { model, effort, context: agent.id === "codex" ? context : null };
  let models = known ?? [];
  if (!known) {
    try {
      models = (await listModels(agent)).models;
    } catch {}
  }
  if (!models.length) return { model: null, effort: null }; // (couldn't list them: the tool decides, as before)
  // (no model picked, or one that's gone: Grok's own default if it's a Grok model, else the first one listed)
  const picked = models.find((m) => m.id === model) ?? models.find((m) => m.isDefault) ?? models[0];
  if (agent.id === "grok") return { model: picked.id, effort: light && picked.efforts.includes("low") ? "low" : picked.efforts.includes(effort) ? effort : null };
  // Gemini: the effort is part of the model's name; without one picked, High if it has it (Antigravity's own default)
  const e = light && picked.efforts.includes("low") ? "low" : picked.efforts.includes(effort) ? effort : picked.efforts.includes("high") ? "high" : (picked.efforts[0] ?? "");
  return { model: picked.ids[e] ?? picked.ids[""] ?? Object.values(picked.ids)[0], effort: null };
}

// A short label for the sidebar ("Opus · High"), or null for the defaults.
export function choiceLabel(models, { model = null, effort = null } = {}) {
  const name = model ? (models.find((m) => m.id === model)?.name ?? model) : null;
  const parts = [name, effort ? effortName(effort) : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}
