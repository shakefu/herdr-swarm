/**
 * What "no effort stated" was. Most benchmark rows name no reasoning
 * effort, and the word for that, default, means different things: the
 * level an API uses when a request sets none, the level a vendor's own
 * agent starts at, or the level a person last picked there. A benchmark
 * means the first, or it ran at the top and did not say.
 *
 * This table is kept by hand from the vendors' documentation (read
 * 2026-12-10): per model, the level its API uses when none is asked for,
 * and the highest level it has. `pinEffort` uses it to give a row with no
 * effort the level it was run at, where the source says how it runs
 * models. A model or a source not covered here keeps `unknown`.
 */
import type { Observation } from "./fit.ts";

interface Levels {
  /** The API's level when a request sets none; null where the documentation does not say. */
  api: string | null;
  /** The highest level the model has. */
  top: string | null;
}

const of = (api: string | null, top: string | null): Levels => ({ api, top });

/** By `modelKey`. */
export const DEFAULTS: Record<string, Levels> = {
  // Anthropic: "Most Claude models default to high effort… Opus 5.5 and Haiku 5.5 default to medium."
  "claude-fable-5-2": of("high", "max"),
  "claude-fable-5-1": of("high", "max"),
  "claude-fable-5": of("high", "max"),
  "claude-mythos-5-2": of("high", "max"),
  "claude-mythos-5": of("high", "max"),
  "claude-opus-5-5": of("medium", "max"),
  "claude-opus-5": of("high", "max"),
  "claude-sonnet-5-5": of("high", "max"),
  "claude-sonnet-5": of("high", "max"),
  "claude-haiku-5-5": of("medium", "max"),
  // Thinking is off on these unless asked for, so what a bare request ran at is not one of the levels.
  "claude-opus-4-8": of(null, "max"),
  "claude-opus-4-7": of(null, "max"),
  "claude-opus-4-6": of(null, "max"),
  "claude-sonnet-4-6": of(null, "max"),
  // OpenAI, from each model's page. No default is documented for the three left null.
  "gpt-6-2-astra": of(null, "max"),
  "gpt-6-2-sol": of(null, "max"),
  "gpt-6-astra": of(null, "max"),
  "gpt-6-1-sol": of("medium", "max"),
  "gpt-6-1-terra": of("medium", "max"),
  "gpt-6-sol": of("medium", "max"),
  "gpt-6-luna": of("medium", "max"),
  "gpt-5-6-sol": of("medium", "max"),
  "gpt-5-6-terra": of("medium", "max"),
  "gpt-5-6-luna": of("medium", "max"),
  "gpt-5-5": of("medium", "xhigh"),
  "gpt-5-5-pro": of("high", "xhigh"),
  "gpt-5-4": of("none", "xhigh"),
  "gpt-5-4-pro": of("medium", "xhigh"),
  "gpt-5-pro": of("high", "high"),
  // Google: thinking is always on; the default is per model.
  "gemini-4-neon": of("high", "xhigh"),
  "gemini-4-hydrogen": of("high", "xhigh"),
  "gemini-4-carbon": of("medium", "high"),
  "gemini-4-argon": of("medium", "high"),
  "gemini-3-8-flash": of("medium", "high"),
  "gemini-3-7-flash": of("medium", "high"),
  "gemini-3-6-flash": of("medium", "high"),
  "gemini-3-5-flash": of("medium", "high"),
  "gemini-3-5-flash-lite": of("minimal", "high"),
  "gemini-3-1-pro": of("high", "high"),
  "gemini-3-1-pro-preview": of("high", "high"),
  "gemini-3-pro": of("high", "high"),
  "gemini-3-pro-preview": of("high", "high"),
  "gemini-3-flash": of("high", "high"),
  "gemini-3-flash-preview": of("high", "high"),
  // xAI
  "grok-4-7": of("high", "xhigh"),
  "grok-4-6": of("high", "xhigh"),
  "grok-4-5": of("high", "high"),
  "grok-4-3": of("low", "medium"),
  // Meta: Wonder and Ember run at their top level when none is set.
  "muse-wonder": of("max", "max"),
  "muse-wonder-1-0": of("max", "max"),
  "muse-ember": of("max", "max"),
  "muse-ember-1-1": of("max", "max"),
  "muse-spark-1-3": of("high", "max"),
  "muse-spark-open": of("xhigh", "xhigh"),
  // Mistral
  "mistral-large-4": of("high", "high"),
  "mistral-large-4-0": of("high", "high"),
  "mistral-medium-3-5": of("none", "high"),
  // The same model as the sources key it: Epoch by its dated id, BenchLM by its size.
  "mistral-medium-2604": of("none", "high"),
  "mistral-medium-3-5-128b": of("none", "high"),
  // DeepSeek: "Thinking mode is enabled by default, with the default effort being high".
  "deepseek-v4-1-flash": of("high", "max"),
  "deepseek-v4-pro": of("high", "max"),
  "deepseek-v4-flash": of("high", "max"),
  // Alibaba
  "qwen4-max": of("high", "xhigh"),
  "qwen4-35b-a3b": of("high", "xhigh"),
  "qwen3-8-max": of("xhigh", "xhigh"),
  "qwen3-8-flash": of("xhigh", "xhigh"),
  "qwen3-8-27b": of("xhigh", "xhigh"),
  // Moonshot, Zhipu and MiniMax run at their top level when none is set.
  "kimi-k3-1-pro": of("max", "max"),
  "kimi-k3": of("max", "max"),
  "glm-5-4": of("max", "max"),
  "glm-5-3": of("max", "max"),
  "glm-5-3-flash": of("max", "max"),
  "glm-5-2": of("max", "max"),
  "minimax-m4": of("max", "max"),
  "minimax-m3-1-flash": of("max", "max"),
  // Tencent and ByteDance
  hy4: of("high", null),
  "hy4-flash": of("high", null),
  "seed-2-1-pro": of("high", "high"),
};

/**
 * How a source runs a model it names no effort for, where it says. Vals:
 * "we generally run models on their highest setting", but "Gemini's
 * leaderboard runs set no effort level". LiveBench states an effort for
 * each model in its page's script, which its parser reads; a model that
 * has none there ran with none set, at the API's level. The other sources
 * do not say, and stay unknown: OpenRouter's leaderboard export has no
 * effort field, and its harness defaults to `high` but can be set per run.
 */
function policy(bench: string, model: string): keyof Levels | null {
  const source = bench.slice(0, bench.indexOf(":"));
  if (source === "vals") return model.startsWith("gemini") ? "api" : "top";
  if (source === "livebench") return "api";
  return null;
}

/** `observation` with the effort it was run at in place of `unknown`, where that is known. */
export function pinEffort(observation: Observation): Observation {
  if (observation.effort !== "unknown" || observation.unpinned) return observation;
  const which = policy(observation.bench, observation.model);
  const effort = which ? DEFAULTS[observation.model]?.[which] : null;
  return effort ? { ...observation, effort } : observation;
}

/**
 * Listed by the sources and not a model: Sakana's Fugu is trained to call
 * other vendors' models from a pool, so its results are a system's over
 * models that are in the table themselves.
 */
export const NOT_MODELS = new Set(["sakana-fugu", "sakana-fugu-ultra"]);

/**
 * Models nobody here can run, by `modelKey`: kept out of the table so that
 * none can be picked, or lead it. Limited to vetted organisations (Claude
 * Mythos, the GPT Cyber models), or a build its lab tested and did not
 * ship. `loadSources` adds the models Epoch marks "Unreleased" or "Limited
 * access".
 */
const UNRUNNABLE = [/^claude-mythos\b/, /-cyber$/, /-pre-release$/, /-internal$/];

/** Whether `model` is one of those, or not a model at all. */
export function unrunnable(model: string): boolean {
  return NOT_MODELS.has(model) || UNRUNNABLE.some((pattern) => pattern.test(model));
}
