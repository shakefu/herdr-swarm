/**
 * `script/tiers`: fetch the benchmark sources, fit them and write
 * `data/tiers.json`, the table `select.ts` picks a model from.
 *
 *   node src/tiers/build.ts [--offline] [--cache DIR] [--out FILE] [--since YYYY-MM-DD]
 *                           [--bootstrap N] [--floor-share X] [--strict]
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { CODING_FAMILIES, familyOf } from "./families.ts";
import {
  fitFactor,
  logit,
  median,
  modelsPer,
  seeded,
  unitKey,
  type Observation,
  type Table,
} from "./fit.ts";
import { fetchSources, loadSources, SOURCES, type Loaded, type SourceInfo } from "./sources.ts";

/** One (model, effort) in `data/tiers.json`. */
export interface TierEntry {
  /** `modelKey` of the model: what a name an agent offers is matched against. */
  model: string;
  /** The name as the first source spells it. */
  name: string;
  /** `labKey` of who made it; null when no source says. */
  lab: string | null;
  /** `unknown`: the sources did not say, which in practice is the model's default. */
  effort: string;
  /** The fitted factor: mean 0, deviation 1 over the units in the file. */
  ability: number;
  /**
   * The standard error of `ability`: its spread when the fit is run again on
   * benchmarks drawn with replacement, widened for a unit on few results.
   * Two units closer than this cannot be
   * told apart; a unit with a large one rests on too little to be trusted.
   * null: it fell out of most of those fits, which is as unsure as it gets.
   */
  error: number | null;
  /** Cost per task against the median unit (0.1 is a tenth); null when under two benchmarks priced it. */
  cost: number | null;
  /**
   * Cost per passed task on the coding-agent benchmarks, against the median
   * unit: a cheap model that fails four times in five is not cheap. null
   * when under two of those benchmarks priced it.
   */
  successCost: number | null;
  /** Seconds per task against the median unit; null when under three benchmarks timed it. */
  latency: number | null;
  /** How far its coding-agent results sit above (+) or below (−) its ability; null under two such results. */
  coding: number | null;
  /** How many benchmark families the ability rests on. */
  benchmarks: number;
  released: string | null;
}

export interface TiersFile {
  generated: string;
  sources: Array<SourceInfo & { files: number }>;
  method: {
    /** Models released before this were not fitted. */
    since: string;
    /** The fits the errors come from. */
    bootstrap: number;
    /**
     * The ability under which a model is not worth running as a coding
     * agent: where the pass rate on the current long agentic benchmarks
     * falls to `floorShare` of the best model's. The last level's bar. null
     * when too few of those benchmarks were read to say.
     */
    floor: number | null;
    floorShare: number;
    /** Twice the median error, about the smallest difference these benchmarks can tell apart. */
    step: number;
    /** A unit with a larger error is not picked: its ability is a guess. */
    maxError: number;
  };
  /** Best ability first. */
  entries: TierEntry[];
  /**
   * How alike two models are beyond their ability: the correlation of what
   * each does above and below its ability, over the families both took.
   * `rows[i][j]` is `models[i]` against `models[j]` for `j < i`; null where
   * they share too few. Models of one lab average 0.26 and of two labs
   * about zero (2026-12-08), and it is finer than the lab: two labs' models
   * can be alike, and a lab's small model need not be like its large one.
   */
  similarity: { models: string[]; rows: Array<Array<number | null>> };
}

/**
 * The benchmarks the floor is read from: long tasks in a terminal or a
 * repository that the best models do not yet saturate. A benchmark the
 * field has solved (SWE-bench Verified) falls off too slowly to show where
 * a model stops being useful.
 */
const LONG_AGENTIC =
  /^(vals:terminal-bench-4|benchlm:terminalBench4|tbench:|epoch:frontierswe|epoch:deepswe|vals:srebench|livebench:long_agentic)/;

const round = (x: number, places = 3): number => Number(x.toFixed(places));

/**
 * The ability at which the mean pass rate over the `LONG_AGENTIC`
 * benchmarks is `share` of what it is at `leader`. Each benchmark's rate
 * follows a line in `logit(score)` against ability, fitted on the units
 * that took it; a benchmark under twelve units is not used.
 */
export function floorAbility(
  observations: Observation[],
  ability: Map<string, number>,
  leader: number,
  share: number,
): number | null {
  const points = new Map<string, Array<[number, number]>>();
  for (const o of observations) {
    const at = ability.get(unitKey(o.model, o.effort));
    if (at === undefined || o.raw || !LONG_AGENTIC.test(o.bench)) continue;
    points.set(o.bench, [...(points.get(o.bench) ?? []), [at, logit(o.score)]]);
  }
  const lines = [...points.values()]
    .filter((list) => list.length >= 12)
    .map((list) => {
      const mx = list.reduce((a, p) => a + p[0], 0) / list.length;
      const my = list.reduce((a, p) => a + p[1], 0) / list.length;
      const spread = list.reduce((a, p) => a + (p[0] - mx) ** 2, 0);
      const slope = spread ? list.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0) / spread : 0;
      return (x: number): number => 1 / (1 + Math.exp(-(my + slope * (x - mx))));
    });
  if (!lines.length) return null;
  const rate = (x: number): number => lines.reduce((a, line) => a + line(x), 0) / lines.length;
  const target = share * rate(leader);
  let high = leader;
  let low = leader - 8;
  if (rate(low) > target) return null;
  for (let i = 0; i < 50; i++) {
    const mid = (high + low) / 2;
    if (rate(mid) > target) high = mid;
    else low = mid;
  }
  return (high + low) / 2;
}

export interface BuildOptions {
  since: string;
  /** How many times the fit is run again for the errors. */
  bootstrap: number;
  /** Seeds the resampling, so the same sources give the same file. */
  seed: number;
  /** The share of the best model's pass rate that marks the floor. */
  floorShare: number;
}

/**
 * One observation per model, effort and benchmark: the mean of those a
 * source lists more than once (a snapshot beside the model's plain name,
 * two rows of one leaderboard), with the mean of the costs and times that
 * are there. Every use of the results then sees the same one: the fit
 * kept the last of them while the floor counted each.
 */
export function distinct(observations: Observation[]): Observation[] {
  const cells = new Map<string, Observation[]>();
  for (const o of observations) {
    const key = `${unitKey(o.model, o.effort)}|${o.bench}`;
    cells.set(key, [...(cells.get(key) ?? []), o]);
  }
  const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
  return [...cells.values()].map((same) => {
    const first = same[0]!;
    if (same.length === 1) return first;
    const costs = same.flatMap((o) => o.cost ?? []);
    const times = same.flatMap((o) => o.latency ?? []);
    const { cost: _cost, latency: _latency, ...rest } = first;
    return {
      ...rest,
      score: mean(same.map((o) => o.score)),
      ...(costs.length ? { cost: mean(costs) } : {}),
      ...(times.length ? { latency: mean(times) } : {}),
    };
  });
}

export function table(
  observations: Observation[],
  pick: (o: Observation) => number | undefined,
): Table {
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
 * `table` with one column per family in place of one per benchmark. Each
 * benchmark is first put on one scale (less its mean; over its deviation
 * when `scaled`), since two versions of a benchmark differ in how hard
 * they are; a unit's value for a family is then the mean over the family's
 * benchmarks it took. A benchmark under `minUnits` models is left out, as
 * it would be from the fit.
 */
export function byFamily(source: Table, scaled: boolean, minUnits: number): Table {
  const columns = new Map<string, number[]>();
  for (const row of source.values())
    for (const [bench, value] of row) columns.set(bench, [...(columns.get(bench) ?? []), value]);
  const scale = new Map<string, [number, number]>();
  const models = modelsPer(source);
  for (const [bench, values] of columns) {
    if ((models.get(bench) ?? 0) < minUnits) continue;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const spread = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
    scale.set(bench, [mean, scaled ? spread || 1 : 1]);
  }
  const out: Table = new Map();
  for (const [unit, row] of source) {
    const sums = new Map<string, [number, number]>();
    for (const [bench, value] of row) {
      const [mean, spread] = scale.get(bench) ?? [0, 0];
      if (!spread) continue;
      const [total, count] = sums.get(familyOf(bench)) ?? [0, 0];
      sums.set(familyOf(bench), [total + (value - mean) / spread, count + 1]);
    }
    if (sums.size)
      out.set(unit, new Map([...sums].map(([family, [total, count]]) => [family, total / count])));
  }
  return out;
}

export const ABILITY = {
  minUnits: 8,
  minBenches: 4,
  scaled: true,
  family: familyOf,
  prior: 0.5,
};

/**
 * The spread of each unit's ability over `opts.bootstrap` fits, each on as
 * many families as there are, drawn with replacement: how much the answer
 * depends on which benchmarks happened to be run. A unit that drops out of
 * a round (too few of its families drawn, or one family only) has no value
 * for that round.
 */
export function errors(benches: Table, opts: BuildOptions): Map<string, number> {
  const names = [
    ...new Set([...benches.values()].flatMap((row) => [...row.keys()].map(familyOf))),
  ].sort();
  // A drawn family brings all its columns; drawn twice, it is two families of the same columns.
  const again = {
    ...ABILITY,
    family: (bench: string): string =>
      familyOf(bench.replace(/#\d+$/, "")) + bench.slice(bench.lastIndexOf("#")),
  };
  const random = seeded(opts.seed);
  const draws = new Map<string, number[]>();
  for (let round = 0; round < opts.bootstrap; round++) {
    const drawn = names.map(() => names[Math.floor(random() * names.length)] ?? "");
    const resampled: Table = new Map();
    for (const [unit, row] of benches) {
      const copy = new Map<string, number>();
      const mine = new Set([...row.keys()].map(familyOf));
      drawn.forEach((family, i) => {
        if (!mine.has(family)) return;
        for (const [bench, value] of row)
          if (familyOf(bench) === family) copy.set(`${bench}#${i}`, value);
      });
      // A family drawn four times is still one family, and a unit placed by one family alone
      // can land anywhere: the scale is set over all units, so a few such moved every ability.
      const distinct = new Set(drawn.filter((family) => mine.has(family))).size;
      if (distinct >= 2) resampled.set(unit, copy);
    }
    for (const [unit, value] of fitFactor(resampled, again).score)
      draws.set(unit, [...(draws.get(unit) ?? []), value]);
  }
  const out = new Map<string, number>();
  for (const [unit, values] of draws) {
    if (values.length < opts.bootstrap / 2) continue;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    out.set(unit, Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length));
  }
  return out;
}

/**
 * How alike each pair of models is in what the ability does not explain.
 * A model stands with its unit on the most families, and needs fifteen; a
 * pair needs ten in common.
 */
export function similarity(residual: Table): TiersFile["similarity"] {
  const widest = new Map<string, string>();
  // In the order of their names, so a tie between two efforts does not go by the input's order.
  for (const [unit, row] of [...residual].sort(([a], [b]) => a.localeCompare(b))) {
    const model = unit.slice(0, unit.indexOf("|"));
    if (row.size >= 15 && row.size > (residual.get(widest.get(model) ?? "")?.size ?? 0))
      widest.set(model, unit);
  }
  const models = [...widest.keys()].sort();
  const rows = models.map((model, i) => {
    const mine = residual.get(widest.get(model) ?? "") ?? new Map<string, number>();
    return models.slice(0, i).map((other) => {
      const theirs = residual.get(widest.get(other) ?? "") ?? new Map<string, number>();
      const shared = [...mine.keys()].filter((family) => theirs.has(family));
      if (shared.length < 10) return null;
      const xs = shared.map((family) => mine.get(family) ?? 0);
      const ys = shared.map((family) => theirs.get(family) ?? 0);
      const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
      const my = ys.reduce((a, b) => a + b, 0) / ys.length;
      const cross = xs.reduce((a, x, k) => a + (x - mx) * ((ys[k] ?? 0) - my), 0);
      const spread = Math.sqrt(
        xs.reduce((a, x) => a + (x - mx) ** 2, 0) * ys.reduce((a, y) => a + (y - my) ** 2, 0),
      );
      return spread ? round(cross / spread, 2) : null;
    });
  });
  return { models, rows };
}

/** Ability, its error and cost for every unit released since `opts.since`. */
export function buildEntries(
  loaded: Pick<Loaded, "observations" | "released" | "names" | "labs">,
  opts: BuildOptions,
): {
  entries: TierEntry[];
  step: number;
  maxError: number;
  floor: number | null;
  similarity: TiersFile["similarity"];
} {
  const { released, names, labs } = loaded;
  // A model no source dates cannot be told from an old one, so it is left out.
  const recent = distinct(
    loaded.observations.filter((o) => (released.get(o.model) ?? "") >= opts.since),
  );
  const scores = table(recent, (o) => (o.raw ? o.score : logit(o.score)));
  const ability = fitFactor(scores, ABILITY);
  const offsets = { minUnits: 6, scaled: false };
  const priced = (pick: (o: Observation) => number | undefined, from = recent): Table =>
    byFamily(table(from, pick), false, offsets.minUnits);
  const cost = fitFactor(
    priced((o) => (o.cost ? Math.log10(o.cost) : undefined)),
    { ...offsets, minBenches: 2 },
  );
  // What a passed task costs. A score of zero would make it infinite; 2% is the least it counts as.
  const successCost = fitFactor(
    priced(
      (o) => (o.cost && !o.raw ? Math.log10(o.cost / Math.max(o.score, 0.02)) : undefined),
      recent.filter((o) => CODING_FAMILIES.has(familyOf(o.bench))),
    ),
    { ...offsets, minBenches: 2 },
  );
  const latency = fitFactor(
    priced((o) => (o.latency ? Math.log10(o.latency) : undefined)),
    { ...offsets, minBenches: 3 },
  );
  // Of the units the fit placed, and no others: one it left out for too few families would
  // still enter a resampled fit, and move every other unit's place in it.
  const spread = errors(
    new Map(
      [...scores].flatMap(([unit, row]): Array<[string, Map<string, number>]> =>
        ability.score.has(unit)
          ? [[unit, new Map([...row].filter(([bench]) => ability.loading.has(bench)))]]
          : [],
      ),
    ),
    opts,
  );
  const units = [...ability.score.keys()];
  // What one result scatters around its unit's ability, over every result there is.
  const misses = [...ability.residual.values()].flatMap((row) => [...row.values()]);
  const scatter = misses.reduce((a, r) => a + r * r, 0) / Math.max(misses.length, 1);
  /**
   * Two things make an ability unsure. Which benchmarks were run: the
   * spread over the resampled fits. And how few: a unit on four results is
   * pinned no better than four noisy readings allow, however well those
   * four agree with each other across resamples. The error is the larger
   * of the two, not their sum: both measure the same noise in the results,
   * and summed they came out a third too wide against held-out results.
   */
  const errorOf = (unit: string): number | null => {
    const resampled = spread.get(unit);
    if (resampled === undefined) return null;
    const weight = ability.weight.get(unit) ?? 0;
    return Math.max(resampled, Math.sqrt(scatter / Math.max(weight, 1e-9)));
  };
  const against = (fit: typeof cost): number =>
    median(units.flatMap((u) => (fit.score.has(u) ? [fit.score.get(u) ?? 0] : [])));
  const costMedian = against(cost);
  // A passed task costs more than a task, by more for weak models: against its own median it
  // would not compare with `cost`, and a pick weighs whichever an entry has. So it is set on
  // the cost scale: over the units that have both, the median of the two is the same.
  const both = units.filter((u) => cost.score.has(u) && successCost.score.has(u));
  const successMedian =
    costMedian +
    median(both.map((u) => (successCost.score.get(u) ?? 0) - (cost.score.get(u) ?? 0)));
  const latencyMedian = against(latency);
  const entries = units.map((unit): TierEntry => {
    const [model = "", effort = "unknown"] = unit.split("|");
    const logCost = cost.score.has(unit) ? (cost.score.get(unit) ?? 0) - costMedian : null;
    const logLatency = latency.score.has(unit)
      ? (latency.score.get(unit) ?? 0) - latencyMedian
      : null;
    const logSuccess = successCost.score.has(unit)
      ? (successCost.score.get(unit) ?? 0) - successMedian
      : null;
    const residual = ability.residual.get(unit) ?? new Map<string, number>();
    const coding = [...residual]
      .filter(([family]) => CODING_FAMILIES.has(family))
      .map(([, r]) => r);
    return {
      model,
      name: names.get(model) ?? model,
      lab: labs.get(model) ?? null,
      effort,
      ability: round(ability.score.get(unit) ?? 0),
      error: ((e) => (e === null ? null : round(e)))(errorOf(unit)),
      // To three figures, not three places: a model at a thousandth of the median is not free.
      cost: logCost === null ? null : Number((10 ** logCost).toPrecision(3)),
      successCost: logSuccess === null ? null : Number((10 ** logSuccess).toPrecision(3)),
      latency: logLatency === null ? null : Number((10 ** logLatency).toPrecision(3)),
      coding:
        coding.length >= 2 ? round(coding.reduce((a, b) => a + b, 0) / coding.length, 2) : null,
      benchmarks: residual.size,
      released: released.get(model) ?? null,
    };
  });
  entries.sort(
    (a, b) =>
      b.ability - a.ability || a.model.localeCompare(b.model) || a.effort.localeCompare(b.effort),
  );
  const typical = median(entries.flatMap((e) => (e.error === null ? [] : [e.error])));
  const maxError = round(2 * typical);
  // The best ability a model can be held to: the same reading `select` takes.
  const leader = entries
    .filter((e) => e.error !== null && e.error <= maxError)
    .reduce(
      (best, e) =>
        e.ability - 2 * (e.error ?? 0) > best.held
          ? { held: e.ability - 2 * (e.error ?? 0), at: e.ability }
          : best,
      { held: -Infinity, at: 0 },
    ).at;
  const floor = floorAbility(recent, ability.score, leader, opts.floorShare);
  return {
    entries,
    step: maxError,
    maxError,
    floor: floor === null ? null : round(floor),
    similarity: similarity(ability.residual),
  };
}

/**
 * The sources that gave fewer files than the table before was built from,
 * as `name now of then`. By name: a source taken out of `SOURCES`, or put
 * in, must not set the others' counts against each other's.
 */
export function shortSources(
  before: TiersFile["sources"],
  files: Record<string, number>,
): string[] {
  const ids = new Map(Object.entries(SOURCES).map(([id, info]) => [info.name, id]));
  return before
    .flatMap((source) => {
      const id = ids.get(source.name);
      return id === undefined ? [] : [{ source, id }];
    })
    .filter(({ source, id }) => (files[id] ?? 0) < source.files)
    .map(({ source, id }) => `${source.name} ${files[id] ?? 0} of ${source.files}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      offline: { type: "boolean" },
      cache: { type: "string", default: ".cache/tiers" },
      out: { type: "string", default: "data/tiers.json" },
      since: { type: "string" },
      bootstrap: { type: "string", default: "100" },
      "floor-share": { type: "string", default: "0.13" },
      strict: { type: "boolean" },
    },
  });
  const now = new Date();
  // Eighteen months: every model an agent still offers, and enough of them to fit.
  const since =
    values.since ??
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 18, now.getUTCDate()))
      .toISOString()
      .slice(0, 10);
  // Before anything is fetched or written: an entry's error comes from these rounds, an entry
  // with none is never picked, and so a build with too few of them is a table nothing is in.
  const rounds = Number(values.bootstrap);
  if (!Number.isInteger(rounds) || rounds < 20)
    throw new Error(`--bootstrap must be a whole number of at least 20, not ${values.bootstrap}`);
  const floorShare = Number(values["floor-share"]);
  if (!(floorShare > 0 && floorShare < 1))
    throw new Error(`--floor-share must be between 0 and 1, not ${values["floor-share"]}`);
  if (!values.offline) await fetchSources(values.cache);
  const loaded = loadSources(values.cache);
  const opts = {
    since,
    bootstrap: rounds,
    seed: 1,
    floorShare,
  };
  const built = buildEntries(loaded, opts);
  // Counted as a pick counts them: entries whose ability is sure enough to be picked.
  const usable = built.entries.filter((e) => e.error !== null && e.error <= built.maxError);
  if (usable.length < 50)
    throw new Error(
      `only ${usable.length} entries that can be picked (of ${built.entries.length}) from ${JSON.stringify(loaded.files)}: a source changed shape`,
    );
  // Unattended, a source that came up short must not quietly thin the table: the table stays.
  if (values.strict && existsSync(values.out)) {
    const before = (JSON.parse(readFileSync(values.out, "utf8")) as TiersFile).sources;
    const short = shortSources(before, loaded.files);
    if (short.length)
      throw new Error(`fewer files read than ${values.out} was built from: ${short.join(", ")}`);
  }
  const head = {
    generated: now.toISOString().slice(0, 10),
    sources: Object.entries(SOURCES).map(([id, info]) => ({
      ...info,
      files: loaded.files[id] ?? 0,
    })),
    method: {
      since,
      bootstrap: opts.bootstrap,
      floor: built.floor,
      floorShare: opts.floorShare,
      step: built.step,
      maxError: built.maxError,
    },
  } satisfies Omit<TiersFile, "entries" | "similarity">;
  // One entry and one row of the similarity to a line: a rebuild then reads as a diff.
  const lines = (items: unknown[]): string =>
    items.map((item) => `  ${JSON.stringify(item)}`).join(",\n");
  mkdirSync(path.dirname(values.out), { recursive: true });
  writeFileSync(
    values.out,
    `${JSON.stringify(head, null, 1).slice(0, -2)},\n "entries": [\n${lines(built.entries)}\n ],\n` +
      ` "similarity": {\n  "models": ${JSON.stringify(built.similarity.models)},\n` +
      `  "rows": [\n${lines(built.similarity.rows)}\n  ]\n }\n}\n`,
  );
  const steady = usable;
  console.log(
    `${values.out}: ${built.entries.length} entries since ${since} (${steady.length} within the error limit), ` +
      `floor ${built.floor}, step ${built.step}, files ${JSON.stringify(loaded.files)}`,
  );
}

// As URLs of the real path: a space is written differently in each, and node gives this
// module's path with links followed (`/tmp` on a Mac) and the argument as it was typed.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  await main();
