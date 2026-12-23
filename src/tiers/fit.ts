/**
 * The arithmetic behind `data/tiers.json`: one ability score and one
 * relative cost per (model, effort) from benchmark results that each cover
 * a different subset of models. Pure functions: `sources.ts` feeds them, `build.ts` writes
 * what they return.
 */

/** One benchmark result of one model at one effort, as a source published it. */
export interface Observation {
  /** `modelKey` of the model's name. */
  model: string;
  /** `low`, `high`, `max`, ...; `unknown` when the source does not say (the model's default). */
  effort: string;
  /** Benchmark id, unique across sources. */
  bench: string;
  /** A share in 0..1, or with `raw` a number on the benchmark's own scale where higher is better. */
  score: number;
  /**
   * `score` is a rating or an index, not a share: it is compared within its
   * benchmark as it is, and is nobody's pass rate.
   */
  raw?: boolean;
  /** US dollars for one task, when the source measured it. */
  cost?: number;
  /** Seconds for one task, when the source measured it. */
  latency?: number;
  /**
   * With an `unknown` effort: the source ran this at a setting it does not
   * name and that is known not to be the one its other rows are pinned to,
   * so the effort stays unstated.
   */
  unpinned?: boolean;
}

/** `model|effort`: what a tier is given to. */
export function unitKey(model: string, effort: string): string {
  return `${model}|${effort}`;
}

/** The efforts a source may append to a model name. */
export const EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "promax",
  "adaptive",
  "unknown",
]);

/**
 * One spelling for a model across sources: lower case, no vendor prefix
 * (`anthropic/`, `OpenAI: `), `.` and `_` as `-`, no trailing snapshot date.
 * `openai/gpt-6.2-astra`, `GPT-6.2 Astra` and `gpt-6.2-astra-2026-11-17`
 * all give `gpt-6-2-astra`.
 *
 * A four-digit tail is a snapshot only when it reads as a month and a day
 * (`deepseek-v4-pro-0813`): Mistral's `mistral-medium-2604` and `-2508`
 * are a year and a month, and two releases with different results. A
 * Claude named without its family (`Opus 5.5`, as Terminal-Bench does) is
 * given it, or its results join no other source's.
 */
export function modelKey(name: string): string {
  const hadSlash = name.includes("/");
  const stripped = name
    .toLowerCase()
    // A provider path (`openrouter/anthropic/x`), a tag behind (`x:free`, `x:thinking`), a
    // vendor in front (`OpenAI: x`, `xai:x`), without stripping a size/quant tag (`qwen3:31b`).
    .replace(/^.*\//, "")
    .replace(/:(free|thinking|tee|beta|extended|nitro|online|floor|exacto|latest)$/, "");
  const unprefixed =
    /:\s+/.test(stripped) ||
    (!hadSlash && !/:(?:\d+(?:\.\d+)?[bmk]\b|q\d|fp\d|int\d)/i.test(stripped))
      ? stripped.replace(/^[^:]*:\s*/, "")
      : stripped.replaceAll(":", "-");
  return (
    unprefixed
      // A mode in brackets is the model's name where the sources also write it with a hyphen
      // (`claude-opus-4-5-thinking`); any other bracket is a note.
      .replace(/\(\s*(?:extended\s+)?thinking\s*\)/g, "-thinking")
      .replace(/\(.*?\)/g, "")
      .replace(/\+/g, "-plus")
      .trim()
      .replace(/[._\s]+/g, "-")
      .replace(/-(20\d\d-?\d\d-?\d\d|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/, "")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .replace(/^(opus|sonnet|haiku|fable|mythos)-(?=\d)/, "claude-$1-")
      // One model under two orders or spellings: `claude-4-1-opus`, `kimi-3-1-pro`, `deepseek-v3p2`.
      .replace(/^claude-(\d+(?:-\d+)?)-(opus|sonnet|haiku|fable|mythos)\b/, "claude-$2-$1")
      .replace(/^kimi-(?=\d)/, "kimi-k")
      .replace(/^doubao-(?=seed-)/, "")
      .replace(/(\d)p(\d)/g, "$1-$2")
      // Mistral's `5.0` is its `5`: some sources write the zero (`mistral-5.0-flash`).
      .replace(/^(mistral-(?:[a-z]+-)?\d+)-0(?=-|$)/, "$1")
  );
}

/** Epoch's `Model version` (`gemini-4-neon_xhigh`) as a model name and an effort. */
export function splitEffort(version: string): { name: string; effort: string } {
  const at = version.lastIndexOf("_");
  const effort = at < 0 ? "" : version.slice(at + 1).toLowerCase();
  return EFFORTS.has(effort)
    ? { name: version.slice(0, at), effort }
    : { name: version, effort: "unknown" };
}

/** Log-odds of a share, clipped so a perfect or a zero score stays finite. */
export function logit(share: number): number {
  const p = Math.min(Math.max(share, 0.01), 0.99);
  return Math.log(p / (1 - p));
}

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
const deviation = (xs: number[]): number => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

/** unit → bench → value. */
export type Table = Map<string, Map<string, number>>;

export interface FitOptions {
  /**
   * A benchmark that fewer models took is left out. Models, not units: one
   * run on three models at five efforts each has fifteen units and still
   * only says how three models compare, and its loading, fitted on those,
   * moves every ability with it.
   */
  minUnits: number;
  /** A unit with fewer of the remaining benchmarks is left out. */
  minBenches: number;
  /**
   * true: each benchmark is standardised and gets its own loading on the
   * factor, and the factor has mean 0 and deviation 1 (ability). false:
   * every loading is 1 and values keep their unit, so the factor is an
   * average offset from each benchmark's mean (log cost).
   */
  scaled: boolean;
  /**
   * Names the family of a benchmark: the same benchmark as several sources
   * publish it. Each stays its own column, with its own loading and
   * offset, so a copy that only strong models took is known to be hard
   * company and does not pull them down; a unit's cell counts 1/k where it
   * has k columns of the family, so a family is still one piece of
   * evidence. `minBenches` then counts families, and `residual` is by
   * family, the mean over its columns.
   */
  family?: (bench: string) => string;
  /**
   * How firmly each loading is held toward 1 before the results, as a
   * weight beside the spread of the benchmark's takers. Without it a
   * column that a narrow group took can take any loading, and one such
   * cluster then sets the scale for every unit: on simulated tables with
   * the real pattern of holes the fit lost the known abilities four to
   * seven times in twelve, and with 0.5 never (2026-12-14).
   */
  prior?: number;
}

export interface Fit {
  /** unit → factor. */
  score: Map<string, number>;
  /** bench → how strongly it follows the factor; 1 throughout when not scaled. */
  loading: Map<string, number>;
  /** unit → bench → what the factor does not explain of that result. */
  residual: Table;
  /** unit → bench → the ability that result alone puts the unit at. */
  reading: Table;
  /** unit → how firmly its results pin it: the summed squared loadings, a family counted once. */
  weight: Map<string, number>;
}

/** bench → how many models have a value for it, at any effort (a unit is `model|effort`). */
export function modelsPer(table: Table): Map<string, number> {
  const models = new Map<string, Set<string>>();
  for (const [unit, row] of table) {
    const model = unit.split("|")[0] ?? unit;
    for (const bench of row.keys()) models.set(bench, (models.get(bench) ?? new Set()).add(model));
  }
  return new Map([...models].map(([bench, own]) => [bench, own.size]));
}

/**
 * One factor under a table with holes: `value[unit][bench] ≈ loading[bench]
 * × score[unit] + offset[bench]`, by alternating least squares over the
 * cells that exist. This is what lets a model tested on SWE-bench only be
 * compared with one tested on Terminal-Bench only: both are placed by the
 * models that took both.
 */
export function fitFactor(table: Table, opts: FitOptions): Fit {
  // Until nothing more falls out: a unit dropped for too few benchmarks can leave a benchmark
  // with too few models, and that one gone can leave another unit with too few benchmarks.
  let cells: Table = table;
  const familyOf = opts.family ?? ((bench: string): string => bench);
  for (;;) {
    const count = modelsPer(cells);
    const next: Table = new Map();
    for (const [unit, row] of cells) {
      const kept = new Map([...row].filter(([bench]) => (count.get(bench) ?? 0) >= opts.minUnits));
      if (new Set([...kept.keys()].map(familyOf)).size >= opts.minBenches) next.set(unit, kept);
    }
    const cellsOf = (t: Table): number => [...t.values()].reduce((a, row) => a + row.size, 0);
    const same = next.size === cells.size && cellsOf(next) === cellsOf(cells);
    cells = next;
    if (same) break;
  }
  const benches = new Map<string, Array<[string, number]>>();
  for (const [unit, row] of cells)
    for (const [bench, value] of row) {
      const list = benches.get(bench) ?? [];
      list.push([unit, value]);
      benches.set(bench, list);
    }
  // Every benchmark on one scale first, so none dominates by its spread.
  for (const [bench, list] of benches) {
    const values = list.map(([, v]) => v);
    const m = mean(values);
    const d = opts.scaled ? deviation(values) || 1 : 1;
    for (const item of list) {
      item[1] = (item[1] - m) / d;
      cells.get(item[0])?.set(bench, item[1]);
    }
  }
  // A cell's share of its family, for the unit: 1 where the family has one column.
  const share = new Map<string, Map<string, number>>();
  for (const [unit, row] of cells) {
    const columns = new Map<string, number>();
    for (const bench of row.keys())
      columns.set(familyOf(bench), (columns.get(familyOf(bench)) ?? 0) + 1);
    share.set(
      unit,
      new Map([...row.keys()].map((bench) => [bench, 1 / (columns.get(familyOf(bench)) ?? 1)])),
    );
  }
  const score = new Map<string, number>();
  const weight = new Map<string, number>();
  for (const [unit, row] of cells) score.set(unit, mean([...row.values()]));
  const loading = new Map<string, number>();
  const offset = new Map<string, number>();
  for (const bench of benches.keys()) {
    loading.set(bench, 1);
    offset.set(bench, 0);
  }
  // Until the scores stop moving: a fixed two hundred rounds stopped some tables part-way.
  for (let round = 0, moved = Infinity; round < 5000 && moved > 1e-7; round++) {
    const before = new Map(score);
    for (const [bench, list] of benches) {
      const xs = list.map(([unit]) => score.get(unit) ?? 0);
      const ys = list.map(([, v]) => v);
      const mx = mean(xs);
      const my = mean(ys);
      let slope = 1;
      if (opts.scaled) {
        const spread = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
        const cross = xs.reduce((a, x, i) => a + (x - mx) * ((ys[i] ?? 0) - my), 0);
        // A benchmark that runs against the factor is noise here, not a reversed scale.
        const pull = opts.prior ?? 0;
        if (spread + pull > 1e-9) slope = Math.max((cross + pull) / (spread + pull), 0.05);
      }
      loading.set(bench, slope);
      offset.set(bench, my - slope * mx);
    }
    for (const [unit, row] of cells) {
      let top = 0;
      let bottom = 0;
      for (const [bench, value] of row) {
        const a = loading.get(bench) ?? 1;
        const w = share.get(unit)?.get(bench) ?? 1;
        top += w * a * (value - (offset.get(bench) ?? 0));
        bottom += w * a * a;
      }
      score.set(unit, top / bottom);
      weight.set(unit, bottom);
    }
    const all = [...score.values()];
    const m = mean(all);
    const d = opts.scaled ? deviation(all) || 1 : 1;
    for (const [unit, value] of score) score.set(unit, (value - m) / d);
    moved = 0;
    for (const [unit, value] of score)
      moved = Math.max(moved, Math.abs(value - (before.get(unit) ?? 0)));
  }
  const residual: Table = new Map();
  const reading: Table = new Map();
  for (const [unit, row] of cells) {
    const out = new Map<string, number>();
    reading.set(
      unit,
      new Map(
        [...row].map(([bench, value]) => [
          bench,
          (value - (offset.get(bench) ?? 0)) / (loading.get(bench) ?? 1),
        ]),
      ),
    );
    for (const [bench, value] of row) {
      const miss =
        value - (loading.get(bench) ?? 1) * (score.get(unit) ?? 0) - (offset.get(bench) ?? 0);
      const family = familyOf(bench);
      out.set(family, (out.get(family) ?? 0) + miss * (share.get(unit)?.get(bench) ?? 1));
    }
    residual.set(unit, out);
  }
  return { score, loading, residual, reading, weight };
}

/** A repeatable stream of numbers in [0, 1): the same seed gives the same build and the same test. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One draw from a normal distribution, from two of `random`'s numbers. */
export function normal(mean: number, deviation: number, random: () => number): number {
  const u = Math.max(random(), 1e-12);
  return mean + deviation * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

/**
 * One spelling for a lab across sources: `Google DeepMind`, `google/` and
 * `Google` are `google`. Two models of one lab are trained alike, which is
 * what a caller asking for different models wants to avoid.
 */
export function labKey(name: string): string {
  const first = name.toLowerCase().match(/[a-z0-9]+/g)?.[0] ?? "";
  return LAB_ALIASES[first] ?? first;
}

const LAB_ALIASES: Record<string, string> = {
  z: "zhipu",
  zai: "zhipu",
  kimi: "moonshot",
  moonshotai: "moonshot",
  grok: "xai",
  spacexai: "xai",
  x: "xai",
  qwen: "alibaba",
  liquidai: "liquid",
  mistralai: "mistral",
  // A model's family name, where a caller gives that for the lab.
  claude: "anthropic",
  gpt: "openai",
  gemini: "google",
};
