/**
 * Picking a model from `data/tiers.json`. There are no tiers in the table:
 * abilities run without a gap from the best model down, and the benchmarks
 * cannot tell neighbours apart. So a caller states a level, and a pick is
 * a draw that takes each model's error into account.
 *
 * Level 0 is the frontier: the best model, whatever it costs. Level n is
 * "at least as good as n steps under the best", and there the cheaper
 * models that clear the bar are the likelier picks. A model can clear a bar
 * on one draw and miss it on the next, in proportion to how sure its
 * ability is, which is what makes the edge of a level soft and what gives
 * two picks at one level different models.
 */
import type { TierEntry, TiersFile } from "./build.ts";
import { modelKey, normal } from "./fit.ts";

export interface Request {
  /** 0: the best there is. n: n steps under it or better, cheaper first. */
  level: number;
  /** How many models, each of a different lab while labs last. Default 1. */
  count?: number;
  /** Model names whose labs are passed over: "not the one that wrote this". */
  avoid?: string[];
  /** Which entries can be run here (an agent offers the model, its plan has tokens). Default: all. */
  available?: (entry: TierEntry) => boolean;
  /**
   * How hard cost pulls under level 0: a pick's weight is `cost ** -pull`.
   * 0 picks evenly among the models that clear the bar. Default 1.
   */
  costPull?: number;
  /** Numbers in [0, 1); default `Math.random`. */
  random?: () => number;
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

/**
 * `request.count` entries, the first pick first; fewer when fewer clear the
 * bar.
 *
 * Each model gets one draw of how far off its measured ability is, shared
 * by its entries: the efforts of a model are tested on much the same
 * benchmarks, so they are wrong together, and a draw per entry would give
 * a model with many thin entries that many chances at a lucky one.
 *
 * At level 0 a model stands with the entry it can best be held to (its
 * ability less two errors), so no model leads on four results, and the
 * highest draws win. Under level 0 an entry clears the bar or not on the
 * model's draw, each model stands with its cheapest entry that cleared (a
 * frontier model at low effort can be the bargain), and the pick among
 * models is weighted by cost.
 */
export function select(file: TiersFile, request: Request): TierEntry[] {
  const random = request.random ?? Math.random;
  const costOf = pricer(file);
  const entries = field(file, request);
  if (!entries.length) return [];
  const models = new Map<string, TierEntry[]>();
  for (const entry of entries) models.set(entry.model, [...(models.get(entry.model) ?? []), entry]);
  // Level 0 is the best solid entry there is, and the levels count down from it.
  const leader = Math.max(...[...models.values()].map((own) => solid(own).ability));
  const bar = leader - request.level * file.method.step;
  const byModel = new Map<string, { entry: TierEntry; draw: number }>();
  for (const [model, own] of models) {
    const off = normal(0, 1, random);
    const drawOf = (e: TierEntry): number => e.ability + (e.error ?? 0) * off;
    if (request.level <= 0) {
      const held = solid(own);
      byModel.set(model, { entry: held, draw: drawOf(held) });
      continue;
    }
    const cleared = own.filter((e) => drawOf(e) >= bar);
    if (!cleared.length) continue;
    const cheapest = cleared.reduce((a, b) => (costOf(b) < costOf(a) ? b : a));
    byModel.set(model, { entry: cheapest, draw: drawOf(cheapest) });
  }
  const avoided = new Set((request.avoid ?? []).map(modelKey));
  const avoidedLabs = new Set(
    file.entries.flatMap((e) => (avoided.has(e.model) && e.lab ? [e.lab] : [])),
  );
  let pool = [...byModel.values()].filter((c) => !avoided.has(c.entry.model));
  // Passing over a lab is a preference: with no other lab left, its other models will do.
  const others = pool.filter((c) => !c.entry.lab || !avoidedLabs.has(c.entry.lab));
  if (others.length) pool = others;
  const picks: TierEntry[] = [];
  const pull = request.costPull ?? 1;
  while (picks.length < (request.count ?? 1) && pool.length) {
    const taken = new Set(picks.flatMap((p) => (p.lab ? [p.lab] : [])));
    const fresh = pool.filter((c) => !c.entry.lab || !taken.has(c.entry.lab));
    const from = fresh.length ? fresh : pool;
    let chosen = from[0];
    if (request.level > 0) {
      const weights = from.map((c) => costOf(c.entry) ** -pull);
      let at = random() * weights.reduce((a, b) => a + b, 0);
      chosen = from.find((_, i) => (at -= weights[i] ?? 0) < 0) ?? from.at(-1);
    } else chosen = from.reduce((a, b) => (b.draw > a.draw ? b : a));
    if (!chosen) break;
    picks.push(chosen.entry);
    pool = pool.filter((c) => c !== chosen);
  }
  return picks;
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
    const first = select(file, { ...request, count: 1 })[0];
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
