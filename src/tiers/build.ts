/**
 * `script/tiers`: fetch the benchmark sources, fit them and write
 * `data/tiers.json`, the table a tier is resolved against.
 *
 *   node src/tiers/build.ts [--offline] [--cache DIR] [--out FILE] [--since YYYY-MM-DD]
 *                           [--lags M,M,...] [--per-tenfold X]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  costShift,
  fitFactor,
  logit,
  median,
  tierOf,
  unitKey,
  type Observation,
  type Table,
} from "./fit.ts";
import { fetchSources, loadSources, SOURCES, type SourceInfo } from "./sources.ts";

/** One (model, effort) in `data/tiers.json`. */
export interface TierEntry {
  /** `modelKey` of the model: what a name an agent offers is matched against. */
  model: string;
  /** The name as the first source spells it. */
  name: string;
  /** `unknown`: the sources did not say, which in practice is the model's default. */
  effort: string;
  /**
   * 1 is the frontier. `abilityTier` moved by cost, but never into or out
   * of tier 1: the frontier is a fact about ability, not about price.
   */
  tier: number;
  /**
   * The tier by ability alone: 1 when it is at least as good as the best
   * model of `lags[0]` months ago, 2 for `lags[1]`, and so on. A unit on
   * under `minEvidence` benchmarks is never above 2.
   */
  abilityTier: number;
  /** The fitted factor: mean 0, deviation 1 over the units in the file. */
  ability: number;
  /** Cost per task against the median unit (0.1 is a tenth); null when under two benchmarks priced it. */
  cost: number | null;
  /** Seconds per task against the median unit; null when under three benchmarks timed it. */
  latency: number | null;
  /** How far its coding-agent results sit above (+) or below (−) its ability; null under two such results. */
  coding: number | null;
  /** How many benchmarks the ability rests on. Under 8 is thin. */
  benchmarks: number;
  released: string | null;
}

export interface TiersFile {
  generated: string;
  sources: Array<SourceInfo & { files: number }>;
  method: {
    /** Models released before this were not fitted. */
    since: string;
    /** How many months back each tier's bar was the best there was. */
    lags: number[];
    /** The lowest ability of each tier but the last: the frontier as of each lag. */
    bounds: number[];
    /** Tiers a tenfold cost difference is worth. */
    perTenfold: number;
    /** The benchmarks a unit needs to set a bar or to be in tier 1. */
    minEvidence: number;
  };
  entries: TierEntry[];
}

/** The benchmarks where an agent works in a repository or a terminal. */
const CODING =
  /^(epoch:(terminalbench|deepswe|cursorbench|frontierswe|swe_bench_verified|mirrorcode|gso)|vals:(terminal-bench|swebench|programbench|code-migration|vibe-code|srebench|skillsbench))/;

const round = (x: number, places = 3): number => Number(x.toFixed(places));

export interface BuildOptions {
  since: string;
  /** The build's date, `YYYY-MM-DD`: what the lags count back from. */
  now: string;
  lags: number[];
  perTenfold: number;
  minEvidence: number;
}

/** `date` less `months`, as `YYYY-MM-DD`. */
export function monthsBefore(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
}

function table(observations: Observation[], pick: (o: Observation) => number | undefined): Table {
  const out: Table = new Map();
  for (const o of observations) {
    const value = pick(o);
    if (value === undefined) continue;
    const unit = unitKey(o.model, o.effort);
    const row = out.get(unit) ?? new Map<string, number>();
    row.set(o.bench, value);
    out.set(unit, row);
  }
  return out;
}

/**
 * Ability, cost and tier for every unit released since `opts.since`.
 *
 * A tier is a distance behind the frontier in time, not a share of the
 * field: tier 1 is at least as good as the best model that existed
 * `lags[0]` months ago, tier 2 as the best of `lags[1]` months ago, and so
 * on. The field has a long tail of small and old models, so cuts by count
 * or by variance put dozens of models next to the few that lead; the best
 * of N months ago is a bar that does not move with how many weak models a
 * source lists, and it rises by itself as models are released.
 */
export function buildEntries(
  observations: Observation[],
  released: Map<string, string>,
  names: Map<string, string>,
  opts: BuildOptions,
): { entries: TierEntry[]; bounds: number[] } {
  // A model no source dates cannot be told from an old one, so it is left out.
  const recent = observations.filter((o) => (released.get(o.model) ?? "") >= opts.since);
  const ability = fitFactor(
    table(recent, (o) => logit(o.score)),
    { minUnits: 8, minBenches: 4, scaled: true },
  );
  const offsets = { minUnits: 6, scaled: false };
  const cost = fitFactor(
    table(recent, (o) => (o.cost ? Math.log10(o.cost) : undefined)),
    { ...offsets, minBenches: 2 },
  );
  const latency = fitFactor(
    table(recent, (o) => (o.latency ? Math.log10(o.latency) : undefined)),
    { ...offsets, minBenches: 3 },
  );
  const units = [...ability.score.keys()];
  const evidence = (unit: string): number => ability.residual.get(unit)?.size ?? 0;
  const modelOf = (unit: string): string => unit.slice(0, unit.indexOf("|"));
  // The best there was on a date: only a unit with enough benchmarks sets a bar.
  const frontier = (date: string): number =>
    Math.max(
      ...units
        .filter((u) => evidence(u) >= opts.minEvidence && (released.get(modelOf(u)) ?? "") <= date)
        .map((u) => ability.score.get(u) ?? -Infinity),
    );
  const bounds = opts.lags
    .map((months) => frontier(monthsBefore(opts.now, months)))
    .filter((bound) => Number.isFinite(bound));
  const width =
    bounds.length > 1 ? ((bounds[0] ?? 0) - (bounds.at(-1) ?? 0)) / (bounds.length - 1) : 1;
  const against = (fit: typeof cost): number =>
    median(units.flatMap((u) => (fit.score.has(u) ? [fit.score.get(u) ?? 0] : [])));
  const costMedian = against(cost);
  const latencyMedian = against(latency);
  const entries = units.map((unit): TierEntry => {
    const [model = "", effort = "unknown"] = unit.split("|");
    const score = ability.score.get(unit) ?? 0;
    const logCost = cost.score.has(unit) ? (cost.score.get(unit) ?? 0) - costMedian : null;
    const logLatency = latency.score.has(unit)
      ? (latency.score.get(unit) ?? 0) - latencyMedian
      : null;
    const residual = ability.residual.get(unit) ?? new Map<string, number>();
    const coding = [...residual].filter(([bench]) => CODING.test(bench)).map(([, r]) => r);
    const abilityTier = Math.max(tierOf(score, bounds), residual.size < opts.minEvidence ? 2 : 1);
    const shifted = score + (logCost === null ? 0 : costShift(logCost, width, opts.perTenfold));
    return {
      model,
      name: names.get(model) ?? model,
      effort,
      tier: abilityTier === 1 ? 1 : Math.max(tierOf(shifted, bounds), 2),
      abilityTier,
      ability: round(score),
      cost: logCost === null ? null : round(10 ** logCost),
      latency: logLatency === null ? null : round(10 ** logLatency),
      coding:
        coding.length >= 2 ? round(coding.reduce((a, b) => a + b, 0) / coding.length, 2) : null,
      benchmarks: residual.size,
      released: released.get(model) ?? null,
    };
  });
  entries.sort(
    (a, b) => a.tier - b.tier || b.ability - a.ability || a.model.localeCompare(b.model),
  );
  return { entries, bounds: bounds.map((b) => round(b)) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      offline: { type: "boolean" },
      cache: { type: "string", default: ".cache/tiers" },
      out: { type: "string", default: "data/tiers.json" },
      since: { type: "string" },
      lags: { type: "string", default: "2,5,8,12" },
      "per-tenfold": { type: "string", default: "0.5" },
    },
  });
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const lags = values.lags.split(",").map(Number);
  // Half a year past the last lag, so the oldest bar has models under it.
  const since = values.since ?? monthsBefore(today, Math.max(...lags) + 6);
  if (!values.offline) await fetchSources(values.cache);
  const loaded = loadSources(values.cache);
  const opts = {
    since,
    now: today,
    lags,
    perTenfold: Number(values["per-tenfold"]),
    minEvidence: 8,
  };
  const built = buildEntries(loaded.observations, loaded.released, loaded.names, opts);
  if (built.entries.length < 50)
    throw new Error(
      `only ${built.entries.length} entries from ${JSON.stringify(loaded.files)}: a source changed shape`,
    );
  const file: TiersFile = {
    generated: today,
    sources: Object.entries(SOURCES).map(([id, info]) => ({
      ...info,
      files: loaded.files[id] ?? 0,
    })),
    method: {
      since,
      lags,
      bounds: built.bounds,
      perTenfold: opts.perTenfold,
      minEvidence: opts.minEvidence,
    },
    entries: built.entries,
  };
  mkdirSync(path.dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(file, null, 1)}\n`);
  const sizes = Array.from(
    { length: built.bounds.length + 1 },
    (_, i) => built.entries.filter((e) => e.tier === i + 1).length,
  );
  const leaders = [...new Set(built.entries.filter((e) => e.tier === 1).map((e) => e.model))];
  console.log(
    `${values.out}: ${built.entries.length} entries since ${since}, tiers ${sizes.join("/")}, ` +
      `files ${JSON.stringify(loaded.files)}\ntier 1: ${leaders.join(", ")}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
