/**
 * Picking a model from `data/tiers.json`. There are no tiers in the table:
 * abilities run without a gap from the best model down, and the benchmarks
 * cannot tell neighbours apart. So a caller states a level, and a pick is
 * a draw that takes each model's error into account.
 *
 * Four levels span the models worth running as a coding agent, from the
 * best there is to the floor under which the long agentic benchmarks are
 * mostly failed (`method.floor`). `frontier` is the best model, whatever
 * it costs. `strong`, `standard` and `cheap` are bars a third, two thirds
 * and all the way down to the floor: "at least this good", where the
 * cheaper models that clear the bar are the likelier picks. A model can
 * clear a bar on one draw and miss it on the next, in proportion to how
 * sure its ability is, which is what makes the edge of a level soft and
 * what gives two picks at one level different models.
 *
 * `weak` is the other side of the floor, and only ever on request: a model
 * too weak for the work is sometimes the tool, as when a spec is handed to
 * one to see what it fails to carry.
 */
import type { TierEntry, TiersFile } from "./build.ts";
import { modelKey, normal } from "./fit.ts";

/** The levels by name; a level's number is its place here. */
export const LEVELS = ["frontier", "strong", "standard", "cheap", "weak"] as const;
export type LevelName = (typeof LEVELS)[number];

/** A level as a caller may write it: `0`..`4`, `"2"` or `"standard"`. null: not a level. */
export function parseLevel(level: number | string): number | null {
  if (typeof level === "number") {
    return Number.isInteger(level) && level >= 0 && level < LEVELS.length ? level : null;
  }
  const trimmed = level.trim().toLowerCase();
  if (!trimmed) return null;
  const named = LEVELS.indexOf(trimmed as LevelName);
  const n = named >= 0 ? named : Number(trimmed);
  return Number.isInteger(n) && n >= 0 && n < LEVELS.length ? n : null;
}

export interface Request {
  /** A number or a name from `LEVELS`. */
  level: number | LevelName;
  /** How many models, each unlike the ones before it while such models last. Default 1. */
  count?: number;
  /** Model names to pick unlike: "not the one that wrote this". */
  avoid?: string[];
  /** With `avoid`: never a model like one of those, where the default is to prefer unlike ones. */
  strict?: boolean;
  /** Which entries can be run here (an agent offers the model, its plan has tokens). Default: all. */
  available?: (entry: TierEntry) => boolean;
  /**
   * Of those, which may be picked. The levels still count down from the
   * best `available` entry: narrowing a pick to one agent must not turn
   * that agent's best model into the frontier.
   */
  eligible?: (entry: TierEntry) => boolean;
  /**
   * How hard cost pulls under the frontier: a pick's weight is `cost ** -pull`.
   * 0 picks evenly among the models that clear the bar. Default 1.
   */
  costPull?: number;
  /**
   * Prefer the quicker of the models that clear the bar: a pick's weight is
   * also `latency ** -speedPull` (2 with `fast`, so half the time per task
   * counts four times). Cost still weighs, so a mode that buys a little
   * speed for a lot of money does not win on speed alone. Not at the
   * frontier, where only ability counts.
   */
  fast?: boolean;
  /** Numbers in [0, 1); default `Math.random`. */
  random?: () => number;
}

/** What `select` picked, and where it could not do as asked. */
export interface Selection {
  /** The first pick first; fewer than `count` when fewer models are at the level. */
  picks: TierEntry[];
  /** How many picks short of `count` it is. */
  short: number;
  /** true: every model at the level was like one to avoid, so one of those was picked. */
  avoidIgnored: boolean;
  /** true: the unlike models ran out before the picks did, so two picks are alike. */
  alikeRepeated: boolean;
}

/** The entries a pick is made from: the ones `available` whose ability is sure enough. */
function field(file: TiersFile, request: Request): TierEntry[] {
  return file.entries.filter(
    (e) =>
      e.error !== null &&
      e.error <= file.method.maxError &&
      (request.available ? request.available(e) : true),
  );
}

/**
 * The entry a model can best be held to: its ability less two errors. A
 * model's thin entry that measured high does not speak for the model.
 */
function solid(own: TierEntry[]): TierEntry {
  const floor = (e: TierEntry): number => e.ability - 2 * (e.error ?? 0);
  // On a tie, by effort name: not by where the entries happen to be in the file.
  return own.reduce((a, b) =>
    floor(b) > floor(a) || (floor(b) === floor(a) && b.effort < a.effort) ? b : a,
  );
}

/** A price as read from the table: a finite number, else null. */
const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * An entry's own price: `successCost` where it has one, else `cost`; null
 * when it has neither. Only a finite number counts: a table from
 * `HERDR_SWARM_TIERS` is not checked, and a NaN taken for a price would
 * weigh every pick of its model by NaN.
 */
export function ownCost(entry: TierEntry): number | null {
  return finite(entry.successCost) ?? finite(entry.cost);
}

export type CostBasis = "measured" | "model-dearest" | "median";

/**
 * What an entry costs, for weighing: what a passed task costs where the
 * coding-agent benchmarks priced it, else what a task costs. One no
 * benchmark priced takes the dearest price known for its model (a guess on
 * the safe side: an unpriced effort of a dear model is not a bargain), or
 * the median (1, the scale's unit) when the model has none. Exported so a
 * listing can say what an unpriced entry is weighed by.
 */
export function pricerDetail(
  file: TiersFile,
): (entry: TierEntry) => { weighedCost: number; basis: CostBasis } {
  const dearest = new Map<string, number>();
  for (const e of file.entries) {
    const price = ownCost(e);
    if (price !== null) dearest.set(e.model, Math.max(dearest.get(e.model) ?? 0, price));
  }
  // Never nothing: a price of zero would weigh a pick by a division by it.
  return (entry) => {
    const cost = ownCost(entry);
    return {
      weighedCost: Math.max(cost ?? dearest.get(entry.model) ?? 1, 1e-6),
      basis: cost !== null ? "measured" : dearest.has(entry.model) ? "model-dearest" : "median",
    };
  };
}

/** The numeric price used by existing selection callers. */
export function pricer(file: TiersFile): (entry: TierEntry) => number {
  const detail = pricerDetail(file);
  return (entry) => detail(entry).weighedCost;
}

/** At or over this two models count as alike: about where a lab's own two flagships sit. */
const ALIKE = 0.5;

/**
 * How alike two models are. Two of one lab are alike whatever they
 * measure: a pair's measured likeness rests on a few dozen results and is
 * too unsure to clear a model of being its sibling's kin. Across labs the
 * measure in `file.similarity` decides, so two labs' models that behave
 * as one are not taken for variety; a pair it does not cover counts as
 * unlike, which is what such pairs average to.
 */
function likeness(
  file: TiersFile,
): (a: TierEntry, b: { model: string; lab: string | null }) => number {
  const index = new Map(file.similarity.models.map((model, i) => [model, i]));
  return (a, b) => {
    if (a.model === b.model) return 1;
    const i = index.get(a.model);
    const j = index.get(b.model);
    const measured =
      i === undefined || j === undefined
        ? null
        : i > j
          ? file.similarity.rows[i]?.[j]
          : file.similarity.rows[j]?.[i];
    const kin = a.lab !== null && a.lab === b.lab;
    return kin ? Math.max(measured ?? ALIKE, ALIKE) : (measured ?? 0);
  };
}

/** The time an entry takes, for weighing: its own, or its model's slowest known, or the median. */
function timer(file: TiersFile): (entry: TierEntry) => number {
  const slowest = new Map<string, number>();
  for (const e of file.entries)
    if (e.latency !== null) slowest.set(e.model, Math.max(slowest.get(e.model) ?? 0, e.latency));
  return (entry) => Math.max(entry.latency ?? slowest.get(entry.model) ?? 1, 1e-6);
}

/** The entries of each model. */
function byModelOf(entries: TierEntry[]): Map<string, TierEntry[]> {
  const models = new Map<string, TierEntry[]>();
  for (const entry of entries) models.set(entry.model, [...(models.get(entry.model) ?? []), entry]);
  return models;
}

/** What an entry can be held to: its ability less two errors. */
const heldAt = (e: TierEntry): number => e.ability - 2 * (e.error ?? 0);

/**
 * What the levels are held to. The leader is the model that can be held
 * to the most (ability less two errors, each model at the entry it is best
 * held to), not the one that measured highest: a model on four results
 * with a wide error does not lead, nor set the bars for the rest. The
 * bars count down from the leader's ability to the floor: `bar(1)` a
 * third of the way, `bar(3)` the floor itself, which is also the bar
 * `weak` is under. `bar(0)` is one step under where the leader may be,
 * its ability less its own error, as near the best as the benchmarks can
 * tell: a new leader on twenty results that measures 0.3 over the next
 * lab's best has not yet shown that lab's best is a level down. It is
 * never under `bar(1)`: where the
 * best model here is within three steps of the floor the thirds are
 * narrower than a step. No bar is under the floor, so where every model
 * here is under it the levels over the floor hold nothing.
 *
 * `frontier(entry)`: whether an entry stands at the frontier. It must
 * measure over `bar(0)`, and be held to within a step of what the leader
 * is held to: one far under the best with a wide error would win a draw
 * now and then on the error alone.
 */
function bars(
  file: TiersFile,
  models: Map<string, TierEntry[]>,
): { leader: number; bar: (level: number) => number; frontier: (entry: TierEntry) => boolean } {
  const first = [...models.values()].map(solid).reduce((a, b) => (heldAt(b) > heldAt(a) ? b : a));
  const leader = first.ability;
  const last = LEVELS.indexOf("cheap");
  // With no floor in the table, a level is one step, as far as the benchmarks can tell apart.
  const floor = file.method.floor ?? leader - last * file.method.step;
  const bar = (level: number): number =>
    level > last
      ? floor
      : level === 0
        ? Math.max(leader - (first.error ?? 0) - file.method.step, bar(1))
        : Math.max(leader - (level * (leader - floor)) / last, floor);
  return {
    leader,
    bar,
    frontier: (entry) =>
      entry.ability >= bar(0) && heldAt(entry) >= heldAt(first) - file.method.step,
  };
}

/**
 * The level each entry measures at, for a table of what is where: a model
 * is listed once per effort, since `claude-opus-5-5` at `max` and at
 * `medium` are different candidates at different levels. It goes by the
 * measured ability alone, so it is where an entry sits and not a promise
 * of a pick: a draw moves an entry near a bar across it, and at `frontier`
 * a model is only ever picked at the one entry it can best be held to
 * (`held`), so an effort with a handful of results that measured high is
 * listed there and not picked there. With `available` the levels count
 * down from the best entry it passes, as a pick's do. null: the entry
 * cannot be picked, its ability too unsure or not `available`.
 */
export function levelsOf(
  file: TiersFile,
  available?: (entry: TierEntry) => boolean,
): Array<{ entry: TierEntry; level: LevelName | null; held: boolean }> {
  const pickable = field(file, { level: 0, ...(available ? { available } : {}) });
  if (!pickable.length) return file.entries.map((entry) => ({ entry, level: null, held: false }));
  const models = byModelOf(pickable);
  const { bar } = bars(file, models);
  const known = new Set(pickable);
  return file.entries.map((entry) => {
    if (!known.has(entry)) return { entry, level: null, held: false };
    const at = LEVELS.findIndex((_, level) => level > 3 || entry.ability >= bar(level));
    return {
      entry,
      level: LEVELS[at] ?? "weak",
      held: solid(models.get(entry.model) ?? [entry]) === entry,
    };
  });
}

/**
 * A pick at `request.level`.
 *
 * Each model gets one draw of how far off its measured ability is, shared
 * by its entries: the efforts of a model are tested on much the same
 * benchmarks, so they are wrong together, and a draw per entry would give
 * a model with many thin entries that many chances at a lucky one.
 *
 * At the frontier a model stands with the entry it can best be held to, so
 * no model leads on four results; only a model that measures within one
 * step of the best stands at all; and the highest draws win. At the levels
 * under it an entry clears the bar or not on the model's draw, each model
 * stands with its cheapest entry that cleared (a frontier model at low
 * effort can be the bargain), and the pick among models is weighted by
 * cost. At `weak` it is the entries that fall under the floor that stand.
 */
export function select(file: TiersFile, request: Request): Selection {
  const random = request.random ?? Math.random;
  const wanted = request.count ?? 1;
  const level = parseLevel(request.level);
  const none = { picks: [], short: wanted, avoidIgnored: false, alikeRepeated: false };
  if (level === null) throw new Error(`level: ${LEVELS.join(", ")} or 0..${LEVELS.length - 1}`);
  const costOf = pricer(file);
  const timeOf = timer(file);
  const speedPull = request.fast ? 2 : 0;
  // What a pick is weighed by under the frontier: lower is better.
  const burden = (e: TierEntry): number =>
    costOf(e) ** (request.costPull ?? 1) * timeOf(e) ** speedPull;
  const entries = field(file, request);
  if (!entries.length) return none;
  const models = byModelOf(entries);
  const avoided = new Set((request.avoid ?? []).map(modelKey));
  const like = likeness(file);
  // A model to avoid that the table does not list still has no lab to go by.
  const references: Array<{ model: string; lab: string | null }> = [...avoided].map((model) => ({
    model,
    lab: file.entries.find((e) => e.model === model)?.lab ?? null,
  }));
  /** How like the closest of `others` an entry is: under `ALIKE` it brings something different. */
  const closest = (entry: TierEntry, others: typeof references): number =>
    others.reduce((most, other) => Math.max(most, like(entry, other)), -1);
  // At the frontier a model that cannot be picked does not set the bar: with the leader ruled
  // out (and, with `strict`, its kin), the best is the best of the rest, not nothing.
  const out = (own: TierEntry[]): boolean =>
    own.some((e) => avoided.has(e.model) || (request.strict && closest(e, references) >= ALIKE));
  const ranked = level === 0 ? new Map([...models].filter(([, own]) => !out(own))) : models;
  const { bar: barOf, frontier } = bars(file, ranked.size ? ranked : models);
  const last = LEVELS.indexOf("cheap");
  const bar = barOf(level);
  const byModel = new Map<string, { entry: TierEntry; draw: number }>();
  for (const [model, all] of models) {
    const off = normal(0, 1, random);
    const drawOf = (e: TierEntry): number => e.ability + (e.error ?? 0) * off;
    const own = request.eligible ? all.filter(request.eligible) : all;
    if (!own.length) continue;
    if (level === 0) {
      const held = solid(own);
      if (frontier(held)) byModel.set(model, { entry: held, draw: drawOf(held) });
      continue;
    }
    // Under the floor it is each entry for itself, as over it: a model at `low` may be under
    // the floor while it is over it at `max`, and it is the entry under it that is weak.
    const standing = own.filter((e) => (level > last ? drawOf(e) < bar : drawOf(e) >= bar));
    if (!standing.length) continue;
    // By what it is weighed by, then by cost: with cost left out of the weighing
    // (`costPull: 0`) every effort weighs the same, and the cheaper one is still the one to
    // run. Then the lower ability: the level is a bar cleared, and under the floor the point.
    // Between the efforts of one model, by one kind of price: what a passed task costs where
    // every one of them has that, else what a task costs. One of each kind does not compare
    // (a passed task costs more than a task), and the dearest effort would pass for the cheapest.
    const dearest = Math.max(...all.flatMap((e) => finite(e.cost) ?? []));
    const kind = standing.every((e) => finite(e.successCost) !== null)
      ? (e: TierEntry): number => finite(e.successCost) ?? 1
      : Number.isFinite(dearest)
        ? // An effort no benchmark priced is taken for the model's dearest, as between models.
          (e: TierEntry): number => finite(e.cost) ?? dearest
        : costOf;
    const price = (e: TierEntry): number => Math.max(kind(e), 1e-6);
    const order = (e: TierEntry): [number, number, number] => [
      price(e) ** (request.costPull ?? 1) * timeOf(e) ** speedPull,
      price(e),
      e.ability,
    ];
    const cheapest = standing.reduce((a, b) => {
      const [x, y] = [order(a), order(b)];
      const at = x.findIndex((value, i) => value !== y[i]);
      return at >= 0 && (y[at] ?? 0) < (x[at] ?? 0) ? b : a;
    });
    byModel.set(model, { entry: cheapest, draw: drawOf(cheapest) });
  }
  let pool = [...byModel.values()].filter(
    (c) =>
      !avoided.has(c.entry.model) && !(request.strict && closest(c.entry, references) >= ALIKE),
  );
  const picks: TierEntry[] = [];
  let avoidIgnored = false;
  let alikeRepeated = false;
  while (picks.length < wanted && pool.length) {
    // Unlike what to avoid and what is picked, while such models last; then unlike the picks; then any.
    const all = [...references, ...picks];
    const fresh = pool.filter((c) => closest(c.entry, all) < ALIKE);
    const unpicked = pool.filter((c) => closest(c.entry, picks) < ALIKE);
    const from = fresh.length ? fresh : unpicked.length ? unpicked : pool;
    // Among those, the less like the others a model is the more it is worth: a quarter as likely at 0.3 as at -0.4.
    const variety = (c: { entry: TierEntry }): number =>
      all.length ? ((1 - Math.min(closest(c.entry, all), 0.99)) / 2) ** 2 : 1;
    let chosen = from[0];
    if (level > 0) {
      const weights = from.map((c) => variety(c) / burden(c.entry));
      let at = random() * weights.reduce((a, b) => a + b, 0);
      chosen = from.find((_, i) => (at -= weights[i] ?? 0) < 0) ?? from.at(-1);
    } else chosen = from.reduce((a, b) => (b.draw > a.draw ? b : a));
    if (!chosen) break;
    // Said of the pick that was made, not of what it was made from.
    if (references.length && closest(chosen.entry, references) >= ALIKE) avoidIgnored = true;
    if (picks.length && closest(chosen.entry, picks) >= ALIKE) alikeRepeated = true;
    picks.push(chosen.entry);
    pool = pool.filter((c) => c !== chosen);
  }
  return { picks, short: wanted - picks.length, avoidIgnored, alikeRepeated };
}

/** What a level holds, for a caller that wants to see before it picks. */
export interface Standing {
  model: string;
  name: string;
  lab: string | null;
  /** The effort the model was picked at: a model has a row for each effort that was. */
  effort: string;
  /** The share of picks, of `trials`, in which it was the first one picked. */
  share: number;
  ability: number;
  cost: number | null;
}

/**
 * How `select` answers `request` over many draws: the share of first picks
 * of each model at each effort, the likeliest first. It is the same code
 * as a pick, so what a caller is shown is what it would get.
 */
export function standings(file: TiersFile, request: Request, trials = 2000): Standing[] {
  const seen = new Map<TierEntry, number>();
  for (let trial = 0; trial < trials; trial++) {
    const first = select(file, { ...request, count: 1 }).picks[0];
    if (first) seen.set(first, (seen.get(first) ?? 0) + 1);
  }
  return [...seen]
    .map(([entry, count]) => ({
      model: entry.model,
      name: entry.name,
      lab: entry.lab,
      effort: entry.effort,
      share: count / trials,
      ability: entry.ability,
      cost: entry.cost,
    }))
    .sort((a, b) => b.share - a.share);
}
