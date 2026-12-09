/**
 * The benchmark sources behind `data/tiers.json`: where each is fetched
 * from and how its files become `Observation`s. A source is kept whole in
 * the cache directory, so a build can run again without the network
 * (`--offline`) and a parser can be tested on a saved file.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { EFFORTS, labKey, modelKey, splitEffort, type Observation } from "./fit.ts";

export interface SourceInfo {
  name: string;
  url: string;
  license: string;
}

export const SOURCES = {
  epoch: {
    name: "Epoch AI Benchmarking Hub",
    url: "https://epoch.ai/data/benchmark_data.zip",
    license: "CC BY 4.0",
  },
  vals: {
    name: "Vals AI",
    url: "https://www.vals.ai/benchmarks",
    license: "CC BY 4.0",
  },
  benchlm: {
    name: "BenchLM",
    url: "https://benchlm.ai/data",
    license: "CC BY-NC 4.0",
  },
  tbench: {
    name: "Terminal-Bench",
    url: "https://www.tbench.ai/leaderboard/terminal-bench/2.0",
    license: "not stated",
  },
  livebench: {
    name: "LiveBench",
    url: "https://livebench.ai",
    license: "not stated",
  },
} satisfies Record<string, SourceInfo>;

/** What a result set also says about its models. */
export interface Loaded {
  observations: Observation[];
  /** `modelKey` → release date (`YYYY-MM-DD`), where the source gives one. */
  released: Map<string, string>;
  /** `modelKey` → the name as the source spells it. */
  names: Map<string, string>;
  /** `modelKey` → `labKey` of who made it. */
  labs: Map<string, string>;
}

/** Vals answers a browser-like agent only; nothing here identifies who is asking. */
const AGENT = "Mozilla/5.0 (compatible; benchmark-fetch)";

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { headers: { "user-agent": AGENT } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Fetch every source into `cache`; `unzip` must be on the PATH. */
export async function fetchSources(cache: string): Promise<void> {
  const epoch = path.join(cache, "epoch");
  mkdirSync(epoch, { recursive: true });
  const zip = path.join(cache, "epoch.zip");
  writeFileSync(zip, await download(SOURCES.epoch.url));
  execFileSync("unzip", ["-oq", zip, "-d", epoch]);

  const benchlm = path.join(cache, "benchlm");
  mkdirSync(benchlm, { recursive: true });
  for (const file of ["models.json", "benchmarks.json"])
    writeFileSync(path.join(benchlm, file), await download(`${SOURCES.benchlm.url}/${file}`));

  const tbench = path.join(cache, "tbench");
  mkdirSync(tbench, { recursive: true });
  writeFileSync(path.join(tbench, "leaderboard.html"), await download(SOURCES.tbench.url));

  // LiveBench names a folder per release; the newest is the largest date its script mentions.
  const livebench = path.join(cache, "livebench");
  mkdirSync(livebench, { recursive: true });
  const home = (await download(SOURCES.livebench.url)).toString("utf8");
  const script = /src="\.?\/?(static\/js\/main\.[^"]+\.js)"/.exec(home)?.[1];
  if (!script) throw new Error("livebench: no main script on the home page");
  const bundle = (await download(`${SOURCES.livebench.url}/${script}`)).toString("utf8");
  const release = [...bundle.matchAll(/\b20\d{6}\b/g)]
    .map((m) => m[0])
    .sort()
    .at(-1);
  if (!release) throw new Error("livebench: no release in its script");
  for (const file of ["table.csv", "llm_time.csv"])
    writeFileSync(
      path.join(livebench, file),
      await download(`${SOURCES.livebench.url}/data/${release}/${file}`),
    );

  const vals = path.join(cache, "vals");
  mkdirSync(vals, { recursive: true });
  const index = (await download(SOURCES.vals.url)).toString("utf8");
  const slugs = new Set(
    [...index.matchAll(/href="\/benchmarks\/([a-z0-9_.-]+)"/g)].map((m) => m[1]),
  );
  for (const slug of slugs) {
    if (!slug) continue;
    try {
      writeFileSync(path.join(vals, `${slug}.html`), await download(`${SOURCES.vals.url}/${slug}`));
    } catch (error) {
      // One page missing costs one benchmark; the build reports how many it read.
      console.error(`skip vals/${slug}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await new Promise((done) => setTimeout(done, 250));
  }
}

/** RFC 4180 rows as objects keyed by the header: quoted fields, `""`, newlines in quotes. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const header = (rows.shift() ?? []).map((h) => h.replace(/^\uFEFF/, ""));
  return rows
    .filter((r) => r.some((cell) => cell !== ""))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

function number(text: string | undefined): number | null {
  if (text === undefined || text.trim() === "") return null;
  const n = Number(text.replace(/[$,%]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** The columns Epoch's files use for the headline result and for a cost, most specific first. */
const SCORE = [
  "Score",
  "Accuracy",
  "Accuracy mean",
  "Pass@1",
  "Mean score",
  "Best score",
  "Average score",
];
const COST = [
  "Cost per task",
  "Mean cost (USD)",
  "Average cost (USD)",
  "Cost per test (USD)",
  "Cost per run",
  "Cost",
  "Total cost (USD)",
];

/**
 * One Epoch benchmark file. Its `Model version` is `<model>_<effort>`. A
 * file is used when it has one of the `SCORE` columns and every value is a
 * share (0..1) or a percentage (0..100): a rating or a time horizon has no
 * logit. Of several rows for one model and effort (one per agent harness),
 * the best counts, with that row's cost.
 */
export function parseEpoch(bench: string, text: string): Loaded {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  const rows = parseCsv(text);
  const first = rows[0];
  if (!first || !("Model version" in first)) return loaded;
  const scoreColumn = SCORE.find((c) => c in first);
  const costColumn = COST.find((c) => c in first);
  if (!scoreColumn) return loaded;
  const scores = rows.map((r) => number(r[scoreColumn])).filter((n) => n !== null);
  const top = Math.max(...scores);
  if (!scores.length || Math.min(...scores) < 0 || top > 100) return loaded;
  const scale = top <= 1 ? 1 : 100;
  const best = new Map<string, Observation>();
  for (const r of rows) {
    const version = r["Model version"];
    const score = number(r[scoreColumn]);
    if (!version || score === null) continue;
    const { name, effort } = splitEffort(version);
    const model = modelKey(name);
    if (r["Release date"]) loaded.released.set(model, r["Release date"]);
    if (!loaded.names.has(model)) loaded.names.set(model, name);
    if (r["Organization"]) loaded.labs.set(model, labKey(r["Organization"]));
    const key = `${model}|${effort}`;
    const share = score / scale;
    if ((best.get(key)?.score ?? -1) >= share) continue;
    const cost = costColumn ? number(r[costColumn]) : null;
    best.set(key, { model, effort, bench, score: share, ...(cost && cost > 0 ? { cost } : {}) });
  }
  loaded.observations = [...best.values()];
  return loaded;
}

/** Astro serialises a prop as `[type, value]`: 0 an object, 1 an array, else the value. */
function revive(node: unknown): unknown {
  if (Array.isArray(node) && node.length === 2 && typeof node[0] === "number") {
    const [type, value] = node as [number, unknown];
    if (type === 0 && value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v)]));
    if (type === 1 && Array.isArray(value)) return value.map(revive);
    return value;
  }
  return node;
}

function findOverall(node: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  const record = node as Record<string, unknown>;
  const overall = record["overall"];
  if (overall && typeof overall === "object" && !Array.isArray(overall))
    return overall as Record<string, unknown>;
  for (const value of Object.values(record)) {
    const found = findOverall(value);
    if (found) return found;
  }
  return null;
}

const ENTITIES: Record<string, string> = {
  quot: '"',
  amp: "&",
  lt: "<",
  gt: ">",
  apos: "'",
  "#39": "'",
};

/**
 * One Vals benchmark page. Vals has no export: the page carries its table
 * as an Astro island's `props` attribute, and the per-model results sit
 * under `tasks.overall`, keyed `<vendor>/<model>`. Accuracy is a
 * percentage; `cost_per_test` is dollars and `latency` seconds per test.
 * A page whose props change shape yields nothing, which the build reports.
 */
export function parseVals(slug: string, html: string): Loaded {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  let overall: Record<string, unknown> | null = null;
  let size = 0;
  for (const match of html.matchAll(/props="([^"]*)"/g)) {
    const raw = match[1] ?? "";
    if (raw.length <= size || !raw.includes("accuracy")) continue;
    try {
      const text = raw.replace(/&(#39|[a-z]+);/g, (whole, name: string) => ENTITIES[name] ?? whole);
      const found = findOverall(revive([0, JSON.parse(text)]));
      if (found) {
        overall = found;
        size = raw.length;
      }
    } catch {
      // Another island's props; the table is in one of the others.
    }
  }
  for (const [id, value] of Object.entries(overall ?? {})) {
    if (!value || typeof value !== "object") continue;
    const result = value as Record<string, unknown>;
    if (typeof result["accuracy"] !== "number") continue;
    const model = modelKey(id);
    const stated = result["reasoning_effort"] ?? result["compute_effort"];
    const cost = result["cost_per_test"];
    const latency = result["latency"];
    loaded.names.set(model, id.slice(id.indexOf("/") + 1));
    if (id.includes("/")) loaded.labs.set(model, labKey(id));
    loaded.observations.push({
      model,
      // Some pages give a number here (a sampling setting); only a named effort is one.
      effort:
        typeof stated === "string" && EFFORTS.has(stated.toLowerCase())
          ? stated.toLowerCase()
          : "unknown",
      bench: `vals:${slug}`,
      score: result["accuracy"] / 100,
      ...(typeof cost === "number" && cost > 0 ? { cost } : {}),
      ...(typeof latency === "number" && latency > 0 ? { latency } : {}),
    });
  }
  return loaded;
}

/**
 * BenchLM's `models.json`, with its `benchmarks.json` for the direction of
 * each benchmark. It collects results other people published, one per
 * model with no effort stated, as `benchmarks.<category>.<key>: number`.
 * Used: a benchmark where higher is better and every value is 0..100, read
 * as a percentage. Left out: what it restates from Vals (`vals*`, read
 * from Vals itself here) and counts that are not results (`*AvgTurns`).
 * BenchLM's own category and overall scores are not read: they average
 * whichever benchmarks a model happens to have.
 */
export function parseBenchlm(models: string, benchmarks: string): Loaded {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  type Item = Record<string, unknown>;
  const items = (text: string): Item[] => {
    const parsed = JSON.parse(text) as { items?: unknown };
    return Array.isArray(parsed.items) ? (parsed.items as Item[]) : [];
  };
  const reversed = new Set(
    items(benchmarks)
      .filter((b) => b["lowerIsBetter"] === true)
      .map((b) => String(b["benchmarkKey"])),
  );
  const results: Array<Observation & { key: string }> = [];
  const range = new Map<string, [number, number]>();
  for (const item of items(models)) {
    const slug = item["slug"];
    const groups = item["benchmarks"];
    if (typeof slug !== "string" || !groups || typeof groups !== "object") continue;
    const model = modelKey(slug);
    if (typeof item["releaseDate"] === "string") loaded.released.set(model, item["releaseDate"]);
    loaded.names.set(model, typeof item["model"] === "string" ? item["model"] : slug);
    if (typeof item["creator"] === "string") loaded.labs.set(model, labKey(item["creator"]));
    for (const group of Object.values(groups)) {
      if (!group || typeof group !== "object") continue;
      for (const [key, value] of Object.entries(group)) {
        if (typeof value !== "number" || reversed.has(key) || /^vals|AvgTurns$/.test(key)) continue;
        const [low, high] = range.get(key) ?? [value, value];
        range.set(key, [Math.min(low, value), Math.max(high, value)]);
        results.push({
          model,
          effort: "unknown",
          bench: `benchlm:${key}`,
          score: value / 100,
          key,
        });
      }
    }
  }
  loaded.observations = results
    .filter(({ key }) => {
      const [low, high] = range.get(key) ?? [0, 0];
      return low >= 0 && high <= 100;
    })
    .map(({ key: _key, ...observation }) => observation);
  return loaded;
}

/**
 * Terminal-Bench's leaderboard page. Its rows are in the page's data as an
 * escaped JSON array, one per agent, model and effort: accuracy as a
 * percentage, the dollars and the seconds of a trial. Of the agents that
 * ran one model at one effort the best counts, as in the other sources;
 * which harness a model does best in is not kept. A duration under five
 * minutes is dropped: some rows report two minutes for billions of
 * tokens, which is a reporting fault and not a fast model.
 */
export function parseTbench(html: string): Loaded {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  const text = html.replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  const start = text.indexOf('"rows":[');
  if (start < 0) return loaded;
  let depth = 0;
  let end = -1;
  let quoted = false;
  for (let i = start + 7; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "[" || c === "{") depth++;
    else if ((c === "]" || c === "}") && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  let rows: unknown;
  try {
    rows = JSON.parse(text.slice(start + 7, end));
  } catch {
    return loaded;
  }
  const best = new Map<string, Observation>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const { metadata, metrics } = row as {
      metadata?: Record<string, unknown>;
      metrics?: Record<string, unknown>;
    };
    const label = (metadata?.["model_display"] as { label?: unknown } | undefined)?.label;
    const accuracy = metrics?.["accuracy"];
    if (typeof label !== "string" || typeof accuracy !== "number") continue;
    const model = modelKey(label);
    const stated = String(metadata?.["reasoning_effort"] ?? "").toLowerCase();
    const effort = EFFORTS.has(stated) ? stated : "unknown";
    const key = `${model}|${effort}`;
    if ((best.get(key)?.score ?? -1) >= accuracy / 100) continue;
    const trials = metrics?.["n_trials"];
    const spent = metrics?.["total_cost_usd"];
    const seconds = metrics?.["avg_trial_duration_sec"];
    const cost =
      typeof spent === "number" && typeof trials === "number" && trials > 0 ? spent / trials : 0;
    if (!loaded.names.has(model)) loaded.names.set(model, label);
    const org = (metadata?.["model_org"] as { label?: unknown } | undefined)?.label;
    if (typeof org === "string") loaded.labs.set(model, labKey(org));
    if (typeof metadata?.["date"] === "string" && !loaded.released.has(model))
      loaded.released.set(model, metadata["date"]);
    best.set(key, {
      model,
      effort,
      bench: "tbench:terminal-bench",
      score: accuracy / 100,
      ...(cost > 0 ? { cost } : {}),
      ...(typeof seconds === "number" && seconds >= 300 ? { latency: seconds } : {}),
    });
  }
  // A row's date is when it was submitted, which is no model's release date.
  loaded.released.clear();
  loaded.observations = [...best.values()];
  return loaded;
}

/**
 * LiveBench's `table.csv` (a score out of 100 per category) with its
 * `llm_time.csv` (the seconds a model spent in its own calls per task of
 * the category; tool and retry time are not in it). An effort is written
 * onto the end of a model's name where there is one.
 */
export function parseLivebench(table: string, times: string): Loaded {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  const seconds = new Map(parseCsv(times).map((r) => [r["model"] ?? "", r]));
  for (const row of parseCsv(table)) {
    const name = row["model"];
    if (!name) continue;
    const tail = name.slice(name.lastIndexOf("-") + 1).toLowerCase();
    const stated = EFFORTS.has(tail) && tail !== "unknown";
    const model = modelKey(stated ? name.slice(0, name.lastIndexOf("-")) : name);
    loaded.names.set(model, stated ? name.slice(0, name.lastIndexOf("-")) : name);
    for (const [category, value] of Object.entries(row)) {
      const score = number(value);
      if (category === "model" || score === null || score < 0 || score > 100) continue;
      const latency = number(seconds.get(name)?.[category]);
      loaded.observations.push({
        model,
        effort: stated ? tail : "unknown",
        bench: `livebench:${category}`,
        score: score / 100,
        ...(latency && latency > 0 ? { latency } : {}),
      });
    }
  }
  return loaded;
}

/** Vals pages that restate other pages (its indexes) or rate something other than a model. */
const VALS_SKIP = /(_index$|^inference_provider$|^web_search$)/;

/**
 * Everything the cache holds, parsed. Epoch's dates also date the models
 * Vals lists; a model's name and lab are the first source's that has them,
 * with Vals last since it gives an id and a gateway's vendor prefix.
 */
export function loadSources(cache: string): Loaded & { files: Record<string, number> } {
  const all: Loaded = { observations: [], released: new Map(), names: new Map(), labs: new Map() };
  const files: Record<string, number> = { epoch: 0, vals: 0, benchlm: 0, tbench: 0, livebench: 0 };
  const merge = (part: Loaded, source: string): void => {
    if (!part.observations.length) return;
    files[source] = (files[source] ?? 0) + 1;
    all.observations.push(...part.observations);
    for (const [k, v] of part.released) all.released.set(k, v);
    for (const [k, v] of part.names) if (!all.names.has(k)) all.names.set(k, v);
    for (const [k, v] of part.labs) if (!all.labs.has(k)) all.labs.set(k, v);
  };
  const epoch = path.join(cache, "epoch");
  for (const file of existsSync(epoch) ? readdirSync(epoch).sort() : []) {
    if (!file.endsWith(".csv")) continue;
    const bench = file.slice(0, -4).replace(/_external$/, "");
    merge(parseEpoch(`epoch:${bench}`, readFileSync(path.join(epoch, file), "utf8")), "epoch");
  }
  const metadata = path.join(epoch, "model_metadata.csv");
  if (existsSync(metadata))
    for (const r of parseCsv(readFileSync(metadata, "utf8"))) {
      const model = modelKey(splitEffort(r["model_version"] ?? "").name);
      if (r["date"] && !all.released.has(model)) all.released.set(model, r["date"]);
    }
  const tbench = path.join(cache, "tbench", "leaderboard.html");
  if (existsSync(tbench)) merge(parseTbench(readFileSync(tbench, "utf8")), "tbench");
  const livebench = path.join(cache, "livebench");
  if (existsSync(path.join(livebench, "table.csv")))
    merge(
      parseLivebench(
        readFileSync(path.join(livebench, "table.csv"), "utf8"),
        readFileSync(path.join(livebench, "llm_time.csv"), "utf8"),
      ),
      "livebench",
    );
  const benchlm = path.join(cache, "benchlm");
  if (existsSync(path.join(benchlm, "models.json")))
    merge(
      parseBenchlm(
        readFileSync(path.join(benchlm, "models.json"), "utf8"),
        readFileSync(path.join(benchlm, "benchmarks.json"), "utf8"),
      ),
      "benchlm",
    );
  const vals = path.join(cache, "vals");
  for (const file of existsSync(vals) ? readdirSync(vals).sort() : []) {
    const slug = file.replace(/\.html$/, "");
    if (!file.endsWith(".html") || VALS_SKIP.test(slug)) continue;
    merge(parseVals(slug, readFileSync(path.join(vals, file), "utf8")), "vals");
  }
  return { ...all, files };
}
