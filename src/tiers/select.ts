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
  const named = LEVELS.indexOf(String(level).toLowerCase() as LevelName);
  const n = named >= 0 ? named : typeof level === "number" ? level : Number(level || NaN);
  return Number.isInteger(n) && n >= 0 && n < LEVELS.length ? n : null;
}

export interface Request {
  /** A number or a name from `LEVELS`. */
  level: number | LevelName;
  /** How many models, each of a different lab while labs last. Default 1. */
  count?: number;
  /** Model names whose labs are passed over: "not the one that wrote this". */
  avoid?: string[];
  /** Which entries can be run here (an agent offers the model, its plan has tokens). Default: all. */
  available?: (entry: TierEntry) => boolean;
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
  /** true: every model at the level was of a lab to avoid, so those labs were not passed over. */
  avoidIgnored: boolean;
  /** true: the labs ran out before the picks did, so two picks share one. */
  labRepeated: boolean;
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
  return own.reduce((a, b) => (floor(b) > floor(a) ? b : a));
}

/**
 * What an entry costs, for weighing. One no benchmark priced takes the
 * dearest price known for its model (a guess on the safe side: an unpriced
 * effort of a dear model is not a bargain), or the median when the model
 * has none.
 */
function pricer(file: TiersFile): (entry: TierEntry) => number {
  const dearest = new Map<string, number>();
  for (const e of file.entries)
    if (e.cost !== null) dearest.set(e.model, Math.max(dearest.get(e.model) ?? 0, e.cost));
  return (entry) => entry.cost ?? dearest.get(entry.model) ?? 1;
}

/** The time an entry takes, for weighing: its own, or its model's slowest known, or the median. */
function timer(file: TiersFile): (entry: TierEntry) => number {
  const slowest = new Map<string, number>();
  for (const e of file.entries)
    if (e.latency !== null) slowest.set(e.model, Math.max(slowest.get(e.model) ?? 0, e.latency));
  return (entry) => entry.latency ?? slowest.get(entry.model) ?? 1;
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
 * no model leads on four results, and the highest draws win. At the levels
 * under it an entry clears the bar or not on the model's draw, each model
 * stands with its cheapest entry that cleared (a frontier model at low
 * effort can be the bargain), and the pick among models is weighted by
 * cost. At `weak` it is the entries that fall under the floor that stand.
 */
export function select(file: TiersFile, request: Request): Selection {
  const random = request.random ?? Math.random;
  const wanted = request.count ?? 1;
  const level = parseLevel(request.level);
  const none = { picks: [], short: wanted, avoidIgnored: false, labRepeated: false };
  if (level === null) throw new Error(`level: ${LEVELS.join(", ")} or 0..${LEVELS.length - 1}`);
  const costOf = pricer(file);
  const timeOf = timer(file);
  const speedPull = request.fast ? 2 : 0;
  // What a pick is weighed by under the frontier: lower is better.
  const burden = (e: TierEntry): number =>
    costOf(e) ** (request.costPull ?? 1) * timeOf(e) ** speedPull;
  const entries = field(file, request);
  if (!entries.length) return none;
  const models = new Map<string, TierEntry[]>();
  for (const entry of entries) models.set(entry.model, [...(models.get(entry.model) ?? []), entry]);
  // The frontier is the best solid entry there is, and the bars count down from it.
  const leader = Math.max(...[...models.values()].map((own) => solid(own).ability));
  const last = LEVELS.indexOf("cheap");
  // With no floor in the table, a level is one step, as far as the benchmarks can tell apart.
  const floor = file.method.floor ?? leader - last * file.method.step;
  const bar = level > last ? floor : leader - (level * (leader - floor)) / last;
  const byModel = new Map<string, { entry: TierEntry; draw: number }>();
  for (const [model, own] of models) {
    const off = normal(0, 1, random);
    const drawOf = (e: TierEntry): number => e.ability + (e.error ?? 0) * off;
    if (level === 0) {
      const held = solid(own);
      byModel.set(model, { entry: held, draw: drawOf(held) });
      continue;
    }
    // Under the floor a model is weak only if all of it is: its best entry decides.
    const standing =
      level > last
        ? own.every((e) => drawOf(e) < bar)
          ? own
          : []
        : own.filter((e) => drawOf(e) >= bar);
    if (!standing.length) continue;
    const cheapest = standing.reduce((a, b) => (burden(b) < burden(a) ? b : a));
    byModel.set(model, { entry: cheapest, draw: drawOf(cheapest) });
  }
  const avoided = new Set((request.avoid ?? []).map(modelKey));
  const avoidedLabs = new Set(
    file.entries.flatMap((e) => (avoided.has(e.model) && e.lab ? [e.lab] : [])),
  );
  let pool = [...byModel.values()].filter((c) => !avoided.has(c.entry.model));
  // Passing over a lab is a preference: with no other lab left, its other models will do.
  const others = pool.filter((c) => !c.entry.lab || !avoidedLabs.has(c.entry.lab));
  const avoidIgnored = pool.length > 0 && others.length === 0;
  if (others.length) pool = others;
  const picks: TierEntry[] = [];
  let labRepeated = false;
  while (picks.length < wanted && pool.length) {
    const taken = new Set(picks.flatMap((p) => (p.lab ? [p.lab] : [])));
    const fresh = pool.filter((c) => !c.entry.lab || !taken.has(c.entry.lab));
    if (!fresh.length) labRepeated = true;
    const from = fresh.length ? fresh : pool;
    let chosen = from[0];
    if (level > 0) {
      const weights = from.map((c) => 1 / burden(c.entry));
      let at = random() * weights.reduce((a, b) => a + b, 0);
      chosen = from.find((_, i) => (at -= weights[i] ?? 0) < 0) ?? from.at(-1);
    } else chosen = from.reduce((a, b) => (b.draw > a.draw ? b : a));
    if (!chosen) break;
    picks.push(chosen.entry);
    pool = pool.filter((c) => c !== chosen);
  }
  return { picks, short: wanted - picks.length, avoidIgnored, labRepeated };
}

/** What a level holds, for a caller that wants to see before it picks. */
export interface Standing {
  model: string;
  name: string;
  lab: string | null;
  /** The share of picks, of `trials`, in which it was the first one picked. */
  share: number;
  /** The entry it was most often picked at. */
  effort: string;
  ability: number;
  cost: number | null;
}

/**
 * How `select` answers `request` over many draws: each model's share of
 * first picks, the likeliest first. It is the same code as a pick, so what
 * a caller is shown is what it would get.
 */
export function standings(file: TiersFile, request: Request, trials = 2000): Standing[] {
  const seen = new Map<string, { count: number; efforts: Map<string, number>; entry: TierEntry }>();
  for (let trial = 0; trial < trials; trial++) {
    const first = select(file, { ...request, count: 1 }).picks[0];
    if (!first) continue;
    const row = seen.get(first.model) ?? {
      count: 0,
      efforts: new Map<string, number>(),
      entry: first,
    };
    row.count++;
    row.efforts.set(first.effort, (row.efforts.get(first.effort) ?? 0) + 1);
    seen.set(first.model, row);
  }
  return [...seen.values()]
    .map(({ count, efforts, entry }) => {
      const effort = [...efforts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? entry.effort;
      const at = file.entries.find((e) => e.model === entry.model && e.effort === effort) ?? entry;
      return {
        model: entry.model,
        name: entry.name,
        lab: entry.lab,
        share: count / trials,
        effort,
        ability: at.ability,
        cost: at.cost,
      };
    })
    .sort((a, b) => b.share - a.share);
}
