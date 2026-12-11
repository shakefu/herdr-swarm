/**
 * A level as something to run here: the model table (`data/tiers.json`,
 * built into the bundle) against what the installed agents offered at
 * their last start (`~/.herdr/swarm/agents/<agent>.json`).
 *
 * A pick names an agent, the model as that agent spells it, and an effort.
 * The effort is always set where the agent has one: an agent asked for its
 * default gives the level last saved in it. An entry the benchmarks ran
 * with no effort stated is run at the model's API default
 * (`tiers/efforts.ts`), not at its highest: the top level costs several
 * times more for little.
 */
import { readFileSync } from "node:fs";

import bundled from "../data/tiers.json" with { type: "json" };

import { listAgents, modelEfforts, readAgentCache, type AgentCache } from "./agents.ts";
import { limitOn, limitsOf, type Limit } from "./limits.ts";
import { findConfigOption } from "./state.ts";
import { formatTable } from "./util.ts";
import type { TierEntry, TiersFile } from "./tiers/build.ts";
import { DEFAULTS } from "./tiers/efforts.ts";
import { modelKey } from "./tiers/fit.ts";
import {
  LEVELS,
  levelsOf,
  parseLevel,
  select,
  type LevelName,
  type Request,
} from "./tiers/select.ts";

/** The table: `HERDR_SWARM_TIERS` names a file to read in its place. */
export function loadTiers(): TiersFile {
  const file = process.env["HERDR_SWARM_TIERS"];
  return file ? (JSON.parse(readFileSync(file, "utf8")) as TiersFile) : (bundled as TiersFile);
}

/** A model an agent offers that the table knows. */
export interface Offer {
  agent: string;
  /** The model as the agent spells it: what `--model` takes. */
  value: string;
  /** The table's key for it. */
  model: string;
  /** The efforts the agent offers on this model (on its default model, until it has run this one); empty when it has none. */
  efforts: string[];
  /** false: the agent reaches the model through a reseller (`openrouter/…`), paid by the token. */
  direct: boolean;
}

/**
 * The table's key for a model an agent offers, or null. An agent spells a
 * model its own way: `gpt-6.1-terra`, `zai-coding-plan/glm-5.3`,
 * `kimi-code/k3.1-pro`, or an alias (`opus`) whose name says which model
 * it is ("Opus 5.5"). The value and the name are tried, without their
 * provider path or a `:free` tail: as a key, then as the end of exactly
 * one key (`opus-5-5` is `claude-opus-5-5`), the name before the value
 * since an alias is a word that many keys end in. Only a spelling with a
 * version in it is matched by its end, and two keys ending alike match
 * neither.
 */
export function tableModel(
  option: { value: string; name?: string },
  known: ReadonlySet<string>,
): string | null {
  const last = (text: string): string =>
    modelKey(text.slice(text.lastIndexOf("/") + 1).replace(/:[a-z]+$/, ""));
  const value = last(option.value);
  const name = last(option.name ?? "");
  for (const key of [value, name]) if (key && known.has(key)) return key;
  for (const key of [name, value]) {
    if (!/\d/.test(key)) continue;
    const ending = [...known].filter((model) => model.endsWith(`-${key}`));
    if (ending.length === 1 && ending[0]) return ending[0];
  }
  return null;
}

/** What each of `caches` offers that the table knows, in the order given. */
export function offersOf(file: TiersFile, caches: AgentCache[]): Offer[] {
  const known = new Set(file.entries.map((entry) => entry.model));
  const offers: Offer[] = [];
  for (const cache of caches) {
    // An agent lists a model under two spellings (`default` and `opus`): the first stands. A
    // plan and a reseller are two ways to the model and both stand, whichever is listed first.
    const seen = new Set<string>();
    for (const option of findConfigOption(cache.config, "model")?.options ?? []) {
      const model = tableModel(option, known);
      const way = `${model}|${/(^|\/)openrouter\//.test(option.value)}`;
      if (!model || seen.has(way)) continue;
      seen.add(way);
      offers.push({
        agent: cache.agent,
        value: option.value,
        model,
        efforts: modelEfforts(cache, option.value),
        direct: !/(^|\/)openrouter\//.test(option.value),
      });
    }
  }
  return offers;
}

/**
 * The offers of the agents installed here that have run at least once,
 * less those of an agent, or of one plan of an agent, that is out of
 * tokens (`limits.ts`).
 */
export function localOffers(file: TiersFile): Offer[] {
  return offersOf(
    file,
    listAgents()
      .filter((agent) => agent.installed)
      .map((agent) => readAgentCache(agent.name))
      .filter((cache): cache is AgentCache => cache !== null),
  ).filter((offer) => !limitOn(offer.agent, offer.value));
}

/** The agents here that are out of tokens now, for telling a caller why a level is thin. */
export function localLimits(): Limit[] {
  return listAgents().flatMap((agent) => limitsOf(agent.name));
}

/** `claude-acp until 2026-12-11 15:00 UTC`, per mark. */
export function formatLimits(limits: Limit[]): string {
  return limits
    .map(
      (limit) =>
        `${limit.agent}${limit.scope ? ` (${limit.scope})` : ""} until ${new Date(limit.until).toISOString().slice(0, 16).replace("T", " ")} UTC`,
    )
    .join(", ");
}

/**
 * The effort to set on `offer`'s agent to run `entry`: a value, null when
 * the agent has no effort to set, undefined when it cannot run the entry.
 * A stated effort must be one the agent offers. An unstated one is the
 * model's API default, or `medium` then `high` where the default is not
 * known or not offered; an agent with no effort option runs at the
 * provider's default and so runs only the unstated entry.
 */
export function effortFor(entry: TierEntry, offer: Offer): string | null | undefined {
  if (entry.model !== offer.model) return undefined;
  if (entry.effort !== "unknown")
    return offer.efforts.includes(entry.effort) ? entry.effort : undefined;
  if (!offer.efforts.length) return null;
  const preferred = [DEFAULTS[entry.model]?.api, "medium", "high"];
  return preferred.find(
    (effort): effort is string => typeof effort === "string" && offer.efforts.includes(effort),
  );
}

/** A model to run: what `spawn` needs, and the entry it was picked at. */
export interface Run {
  agent: string;
  /** The model as the agent spells it. */
  model: string;
  /** The effort to set; null when the agent has none. */
  effort: string | null;
  /** The table's key, name and lab of the model, and what it was picked on. */
  key: string;
  name: string;
  lab: string | null;
  /** The effort of the entry picked: `unknown` when the benchmarks did not state one. */
  measuredAt: string;
  ability: number;
  error: number | null;
  /** Dollars of a task against the median model's (1 is the median); null when no benchmark priced it. */
  cost: number | null;
}

export interface PickRequest extends Pick<Request, "level" | "count" | "fast" | "random"> {
  /** Models to pick unlike: a table name, or a model as one of the agents spells it. */
  avoid?: string[];
  /** Only these agents. */
  agents?: string[];
  /** Never a model like one to avoid: fewer picks instead. */
  strict?: boolean;
  /**
   * Also models an agent reaches through a reseller. Off by default: those
   * are paid by the token, and a level is for spreading work over the
   * plans already paid for.
   */
  resellers?: boolean;
}

export interface Picked {
  runs: Run[];
  /** How many fewer than `count` there are: the level holds no more models that can be run here. */
  short: number;
  /** true: every model left was like one to avoid, so one of those was picked. */
  avoidIgnored: boolean;
  /** true: the unlike models ran out, so two of the picks are alike. */
  alikeRepeated: boolean;
}

function runOf(entry: TierEntry, offer: Offer, effort: string | null): Run {
  return {
    agent: offer.agent,
    model: offer.value,
    effort,
    key: entry.model,
    name: entry.name,
    lab: entry.lab,
    measuredAt: entry.effort,
    ability: entry.ability,
    error: entry.error,
    cost: entry.successCost ?? entry.cost,
  };
}

/**
 * Picks at a level among what `offers` can run. The level counts down from
 * the best of those. Of the agents that can run a pick, one that reaches
 * the model directly is taken before one that resells it, and among equals
 * one at random, which is what spreads the work over the plans here.
 */
export function pickRuns(file: TiersFile, offers: Offer[], request: PickRequest): Picked {
  const random = request.random ?? Math.random;
  const allowed = offers.filter(
    (offer) =>
      (request.resellers || offer.direct) &&
      (!request.agents || request.agents.includes(offer.agent)),
  );
  const ways = (entry: TierEntry): Array<{ offer: Offer; effort: string | null }> =>
    allowed.flatMap((offer) => {
      const effort = effortFor(entry, offer);
      return effort === undefined ? [] : [{ offer, effort }];
    });
  // A name to avoid may be any spelling of the model: an agent's, or a vendor's (`GPT-6.1 Sol`).
  const known = new Set(file.entries.map((entry) => entry.model));
  const avoid = (request.avoid ?? []).map(
    (name) =>
      offers.find((offer) => offer.value === name)?.model ??
      tableModel({ value: name }, known) ??
      name,
  );
  const selection = select(file, {
    level: request.level,
    ...(request.count !== undefined ? { count: request.count } : {}),
    ...(request.fast ? { fast: true } : {}),
    ...(request.strict ? { strict: true } : {}),
    avoid,
    available: (entry) => ways(entry).length > 0,
    random,
  });
  const runs = selection.picks.flatMap((entry) => {
    const all = ways(entry);
    const direct = all.filter((way) => way.offer.direct);
    const from = direct.length ? direct : all;
    const way = from[Math.floor(random() * from.length)];
    return way ? [runOf(entry, way.offer, way.effort)] : [];
  });
  return {
    runs,
    short: selection.short,
    avoidIgnored: selection.avoidIgnored,
    alikeRepeated: selection.alikeRepeated,
  };
}

/** A model at an effort that can be run here, with the level it measures at among those. */
export interface Runnable extends Run {
  level: LevelName;
}

/**
 * Everything that can be run here, the best first: each entry an agent can
 * run, once per agent, with its level among them. A table for a person or
 * an agent to read; a pick goes through `pickRuns`. Models reached through
 * a reseller only with `resellers`, as there.
 */
export function runnable(file: TiersFile, all: Offer[], resellers = false): Runnable[] {
  const offers = all.filter((offer) => resellers || offer.direct);
  const can = (entry: TierEntry): boolean =>
    offers.some((offer) => effortFor(entry, offer) !== undefined);
  const rows: Runnable[] = [];
  for (const { entry, level } of levelsOf(file, can)) {
    if (!level) continue;
    for (const offer of offers) {
      const effort = effortFor(entry, offer);
      if (effort !== undefined) rows.push({ ...runOf(entry, offer, effort), level });
    }
  }
  return rows.sort((a, b) => b.ability - a.ability);
}

/** What a caller gives to have a level picked for it. */
export interface LevelArgs {
  level: string | number;
  avoid?: string[];
  fast?: boolean;
  resellers?: boolean;
  strict?: boolean;
  /** Only this agent. */
  agent?: string;
  count?: number;
}

/** `args` as a pick over the agents here. Throws on a level that is not one. */
export function pickHere(args: LevelArgs, random?: () => number): Picked & { level: LevelName } {
  const at = parseLevel(args.level);
  const level = at === null ? undefined : LEVELS[at];
  if (!level) throw new Error(`level is one of ${LEVELS.join(", ")}, not ${String(args.level)}`);
  const file = loadTiers();
  const picked = pickRuns(file, localOffers(file), {
    level,
    ...(args.count !== undefined ? { count: args.count } : {}),
    ...(args.avoid?.length ? { avoid: args.avoid } : {}),
    ...(args.fast ? { fast: true } : {}),
    ...(args.resellers ? { resellers: true } : {}),
    ...(args.strict ? { strict: true } : {}),
    ...(args.agent ? { agents: [args.agent] } : {}),
    ...(random ? { random } : {}),
  });
  return { ...picked, level };
}

/**
 * One pick for `spawn`, with what to tell the caller where it is not what
 * was asked. Throws when nothing at the level can be run here, saying
 * what would help.
 */
export function pickForSpawn(
  args: LevelArgs,
  random?: () => number,
): { run: Run; level: LevelName; warnings: string[] } {
  const picked = pickHere({ ...args, count: 1 }, random);
  const run = picked.runs[0];
  if (!run) {
    const out = formatLimits(localLimits());
    throw new Error(
      `no model at level ${picked.level} can be run ${args.agent ? `by ${args.agent}` : "here"}` +
        (args.strict && args.avoid?.length ? " that is unlike the models to avoid" : "") +
        ": " +
        (out ? `out of tokens: ${out}; ` : "") +
        "an agent's models are known once it has run here (its record is written at session start)" +
        (args.resellers
          ? ""
          : "; resellers: true adds models an agent reaches through a reseller") +
        (args.agent ? "; leave agent out to let any agent take it" : ""),
    );
  }
  return {
    run,
    level: picked.level,
    warnings: picked.avoidIgnored
      ? [`every model at level ${picked.level} here is like one to avoid: ${run.key} was picked`]
      : [],
  };
}

const cell = (value: number | null, digits: number): string =>
  value === null ? "-" : value.toFixed(digits);

function runCells(run: Run): string[] {
  return [
    run.agent,
    run.model,
    run.effort ?? "-",
    run.key,
    run.measuredAt === "unknown" ? "unstated" : run.measuredAt,
    `${cell(run.ability, 2)} ±${cell(run.error, 2)}`,
    cell(run.cost, 2),
  ];
}

const RUN_HEAD = ["AGENT", "MODEL", "EFFORT", "KEY", "MEASURED AT", "ABILITY", "COST"];

/** Picks, one per line. */
export function formatRuns(runs: Run[]): string {
  return formatTable([RUN_HEAD, ...runs.map(runCells)]);
}

/** What can be run here, with its level. */
export function formatRunnable(rows: Runnable[]): string {
  return formatTable([["LEVEL", ...RUN_HEAD], ...rows.map((row) => [row.level, ...runCells(row)])]);
}
