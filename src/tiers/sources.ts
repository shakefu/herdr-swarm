/**
 * The benchmark sources behind `data/tiers.json`: where each is fetched
 * from and how its files become `Observation`s. A source is kept whole in
 * the cache directory, so a build can run again without the network
 * (`--offline`) and a parser can be tested on a saved file.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { pinEffort, unrunnable } from "./efforts.ts";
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
  arena: {
    name: "Arena",
    url: "https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset",
    license: "CC BY 4.0",
  },
  rebench: {
    name: "SWE-rebench",
    url: "https://swe-rebench.com",
    license: "not stated",
  },
  openrouter: {
    name: "OpenRouter",
    url: "https://openrouter.ai/api/v1/datasets/exports/benchmark-leaderboard/latest.json",
    license: "CC BY 4.0",
  },
  tau: {
    name: "tau-bench",
    url: "https://sierra-tau-bench-public.s3.us-west-2.amazonaws.com/submissions",
    license: "not stated",
  },
  vectara: {
    name: "Vectara hallucination leaderboard",
    url: "https://raw.githubusercontent.com/vectara/hallucination-leaderboard/main/README.md",
    license: "Apache-2.0",
  },
  mazur: {
    name: "Lech Mazur's writing benchmark",
    url: "https://raw.githubusercontent.com/lechmazur/writing/main/data/leaderboard.csv",
    license: "not stated",
  },
  simplebench: {
    name: "SimpleBench",
    url: "https://simple-bench.com/static/js/leaderboard-data.js",
    license: "not stated",
  },
} satisfies Record<string, SourceInfo>;

/**
 * What is read of Arena: `[config, category]`. Its text board has a
 * category per language and per industry as well; those are one crowd's
 * votes cut finer, and are left.
 */
const ARENA: Array<[string, string]> = [
  ...[
    "overall",
    "coding",
    "creative_writing",
    "instruction_following",
    "hard_prompts",
    "expert",
    "multi_turn",
    "longer_query",
    "math",
  ].map((category): [string, string] => ["text", category]),
  ["webdev", "overall"],
  ["agent", "overall"],
  ["agent_bash_reliability", "overall"],
  ["agent_steerability", "overall"],
  ["agent_task_outcome", "overall"],
  ["agent_tool_hallucination", "overall"],
];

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

/** BenchLM's page for a model, as Markdown: `<this>/<slug>.md`. */
const BENCHLM_PAGES = "https://benchlm.ai/md/models";
/** Pages are fetched for models released in this many days: a little over what `--since` fits. */
const BENCHLM_PAGES_DAYS = 600;

async function download(url: string): Promise<Buffer> {
  // A site that accepts the connection and says nothing must not hold the build for good.
  const response = await fetch(url, {
    headers: { "user-agent": AGENT },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** A tau-bench submission id that is a file name and nothing else: the manifest is someone else's. */
const tauId = (id: unknown): id is string =>
  typeof id === "string" && /^[\w-][\w.-]*$/.test(id) && !id.includes("..");

/**
 * Remove the files of `folder` ending in `ending` that a refresh no longer
 * lists: the cache is also what the build reads, and a benchmark its
 * source has dropped must not be fitted from last month's file. A file
 * that is listed and failed to download stays as it was.
 */
function prune(folder: string, ending: string, listed: ReadonlySet<string>): void {
  // An index that lists nothing is a page that failed to say (a challenge page, an empty
  // answer), not a source that dropped everything: the cache stays.
  if (![...listed].some((file) => file.endsWith(ending) && file !== "manifest.json")) return;
  for (const file of readdirSync(folder))
    if (file.endsWith(ending) && !listed.has(file))
      rmSync(path.join(folder, file), { force: true });
}

/**
 * Fetch every source into `cache`; `unzip` must be on the PATH. A source
 * that fails is reported and left as the cache has it: one site being
 * down should cost that site's results for a week, not the build. The
 * build counts what it read of each and refuses to write a thin table.
 */
export async function fetchSources(cache: string): Promise<void> {
  // First of all: on a new checkout, or a CI runner, there is no cache to write the first file into.
  mkdirSync(cache, { recursive: true });
  const dir = (name: string): string => {
    mkdirSync(path.join(cache, name), { recursive: true });
    return path.join(cache, name);
  };
  const save = async (file: string, url: string): Promise<void> =>
    writeFileSync(file, await download(url));
  const steps: Record<keyof typeof SOURCES, () => Promise<void>> = {
    epoch: async () => {
      const zip = path.join(cache, "epoch.zip");
      await save(zip, SOURCES.epoch.url);
      // Into an empty folder: a benchmark Epoch no longer ships must not stay in the build.
      // Unpacked beside the old one first, so a bad archive leaves the cache as it was.
      const fresh = path.join(cache, "epoch.new");
      rmSync(fresh, { recursive: true, force: true });
      execFileSync("unzip", ["-oq", zip, "-d", dir("epoch.new")]);
      if (!readdirSync(fresh).some((file) => file.endsWith(".csv")))
        throw new Error("no benchmark files in the archive");
      rmSync(path.join(cache, "epoch"), { recursive: true, force: true });
      renameSync(fresh, path.join(cache, "epoch"));
    },
    benchlm: async () => {
      // Both, and both read, before either is kept: one new beside one old, or an error page
      // in place of either, is not a pair the build can read.
      const pair = await Promise.all(
        ["models.json", "benchmarks.json"].map(async (file) => {
          const body = await download(`${SOURCES.benchlm.url}/${file}`);
          JSON.parse(body.toString("utf8"));
          return [file, body] as const;
        }),
      );
      for (const [file, body] of pair) writeFileSync(path.join(dir("benchlm"), file), body);
      // A page per model, for the results by effort that the JSON leaves out. Six at a time.
      const listed = JSON.parse(readFileSync(path.join(dir("benchlm"), "models.json"), "utf8")) as {
        items?: Array<{ slug?: unknown; releaseDate?: unknown }>;
      };
      const since = new Date(Date.now() - BENCHLM_PAGES_DAYS * 86_400_000).toISOString();
      const slugs = (listed.items ?? [])
        .filter((item) => typeof item.releaseDate === "string" && item.releaseDate >= since)
        .map((item) => item.slug)
        .filter((slug): slug is string => typeof slug === "string" && /^[a-z0-9._-]+$/.test(slug));
      const pages = dir(path.join("benchlm", "models"));
      let missed = 0;
      const next = async (): Promise<void> => {
        for (let slug = slugs.pop(); slug; slug = slugs.pop())
          try {
            await save(path.join(pages, `${slug}.md`), `${BENCHLM_PAGES}/${slug}.md`);
          } catch {
            // One page missing costs one model's results by effort; its other results are in the JSON.
            missed++;
          }
      };
      const listedPages = new Set(slugs.map((slug) => `${slug}.md`));
      await Promise.all(Array.from({ length: 6 }, next));
      if (missed) console.error(`benchlm: ${missed} model pages not fetched`);
      prune(pages, ".md", listedPages);
    },
    tbench: () => save(path.join(dir("tbench"), "leaderboard.html"), SOURCES.tbench.url),
    livebench: async () => {
      // LiveBench names a folder per release; the newest is the largest date its script mentions.
      const home = (await download(SOURCES.livebench.url)).toString("utf8");
      const script = /src="\.?\/?(static\/js\/main\.[^"]+\.js)"/.exec(home)?.[1];
      if (!script) throw new Error("no main script on the home page");
      const bundle = (await download(`${SOURCES.livebench.url}/${script}`)).toString("utf8");
      // Newest first, and only what reads as a date not after today: the script also holds
      // model snapshot dates and other numbers of eight digits. A date with no folder is
      // passed over for the next.
      const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");
      const dates = [...new Set([...bundle.matchAll(/\b20\d{6}\b/g)].map((m) => m[0]))]
        .filter(
          (d) =>
            d <= today &&
            !Number.isNaN(Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`)),
        )
        .sort()
        .reverse();
      let release: string | undefined;
      let tableBuf: Buffer | undefined;
      for (const date of dates.slice(0, 20)) {
        try {
          tableBuf = await download(`${SOURCES.livebench.url}/data/${date}/table.csv`);
          release = date;
          break;
        } catch {
          // Not a release folder.
        }
      }
      if (!release || !tableBuf) throw new Error("no release in its script");
      const timeBuf = await download(`${SOURCES.livebench.url}/data/${release}/llm_time.csv`);
      writeFileSync(path.join(dir("livebench"), "table.csv"), tableBuf);
      writeFileSync(path.join(dir("livebench"), "llm_time.csv"), timeBuf);
      // The script names the effort each model was run at; the CSVs do not.
      writeFileSync(path.join(dir("livebench"), "main.js"), bundle);
    },
    vals: async () => {
      const index = (await download(SOURCES.vals.url)).toString("utf8");
      const slugs = new Set(
        [...index.matchAll(/href="\/benchmarks\/([a-z0-9_.-]+)"/g)].map((m) => m[1]),
      );
      for (const slug of slugs) {
        if (!slug) continue;
        try {
          await save(path.join(dir("vals"), `${slug}.html`), `${SOURCES.vals.url}/${slug}`);
        } catch (error) {
          // One page missing costs one benchmark; the build reports how many it read.
          console.error(
            `skip vals/${slug}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        await pause(250);
      }
      prune(dir("vals"), ".html", new Set([...slugs].map((slug) => `${slug}.html`)));
    },
    arena: async () => {
      // The dataset is Parquet; Hugging Face's viewer serves the same rows as JSON, a hundred at a time.
      const rows =
        "https://datasets-server.huggingface.co/filter?dataset=lmarena-ai/leaderboard-dataset";
      for (const [config, category] of ARENA) {
        const all: unknown[] = [];
        for (let offset = 0; ; offset += 100) {
          const where = encodeURIComponent(`"category"='${category}'`);
          const page = JSON.parse(
            (
              await download(
                `${rows}&config=${config}&split=latest&where=${where}&offset=${offset}&length=100`,
              )
            ).toString("utf8"),
          ) as { rows?: Array<{ row: unknown }>; num_rows_total?: number };
          all.push(...(page.rows ?? []).map((r) => r.row));
          if (!page.rows?.length || all.length >= (page.num_rows_total ?? 0)) break;
          await pause(150);
        }
        // An answer with no rows is the server's trouble, not an empty board: the cache stays.
        if (all.length)
          writeFileSync(path.join(dir("arena"), `${config}-${category}.json`), JSON.stringify(all));
      }
    },
    rebench: () => save(path.join(dir("rebench"), "index.html"), SOURCES.rebench.url),
    openrouter: async () => {
      const body = await download(SOURCES.openrouter.url);
      JSON.parse(body.toString("utf8"));
      writeFileSync(path.join(dir("openrouter"), "leaderboard.json"), body);
    },
    tau: async () => {
      const manifest = await download(`${SOURCES.tau.url}/manifest.json`);
      // Read before it is kept: an error page or empty manifest must not replace the last good one.
      const { submissions } = JSON.parse(manifest.toString("utf8")) as { submissions?: string[] };
      const ids = (submissions ?? []).filter(tauId);
      if (!ids.length) throw new Error("manifest listed no submissions");
      writeFileSync(path.join(dir("tau"), "manifest.json"), manifest);
      for (const id of ids)
        try {
          const body = await download(`${SOURCES.tau.url}/${id}/submission.json`);
          JSON.parse(body.toString("utf8"));
          writeFileSync(path.join(dir("tau"), `${id}.json`), body);
        } catch {
          // One submission missing costs that one; the count says so.
        }
      prune(dir("tau"), ".json", new Set(["manifest.json", ...ids.map((id) => `${id}.json`)]));
    },
    vectara: () => save(path.join(dir("vectara"), "README.md"), SOURCES.vectara.url),
    mazur: () => save(path.join(dir("mazur"), "leaderboard.csv"), SOURCES.mazur.url),
    simplebench: () =>
      save(path.join(dir("simplebench"), "leaderboard-data.js"), SOURCES.simplebench.url),
  };
  for (const [name, step] of Object.entries(steps)) {
    try {
      await step();
    } catch (error) {
      console.error(`skip ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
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
  // A cell that is only a sign (`%`, `$`) is empty, not zero.
  const digits = (text ?? "").replace(/[$,%]/g, "").trim();
  if (digits === "") return null;
  const n = Number(digits);
  return Number.isFinite(n) ? n : null;
}

/** The columns Epoch's files use for the headline result and for a cost, most specific first. */
const SCORE = [
  "Score",
  "Accuracy",
  "Accuracy mean",
  "Pass@1",
  "Pass@1 score",
  "Best score (across scorers)",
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
 * The model an Epoch version is: Epoch's own group for it where the
 * version's name is that group's with something added
 * (`gpt-5.5-pre-release` is GPT-5.5, `claude-opus-4-5-20251101-16k` is
 * Claude Opus 4.5 at a thinking budget, `…-fallback` a run with one), else
 * the version's own name. A group spelt another way than the id ("Qwen
 * 3.8 Max" for `qwen3.8-max`) is not taken: the id is what the other
 * sources' names agree with.
 */
export function epochModel(id: string, group: string | undefined): string {
  const own = modelKey(id);
  const grouped = modelKey(group ?? "");
  return grouped && own.startsWith(`${grouped}-`) ? grouped : own;
}

/**
 * One Epoch benchmark file. Its `Model version` is `<model>_<effort>`. The
 * score is in `column` (what Epoch's `benchmark_metadata.csv` names as the
 * file's headline: GPQA Diamond, SWE-bench Verified and FrontierMath keep
 * it under "Best score (across scorers)"), else in the first of `SCORE`
 * the file has. `groups` is Epoch's `model_metadata.csv`, version to
 * model: several versions of one model at one effort (thinking budgets, a
 * run with a fallback) are then one unit, the best of them, as harnesses
 * are. A
 * file is used when it has such a column and every value is a
 * share (0..1) or a percentage (0..100): a rating or a time horizon has no
 * logit. Of several rows for one model and effort (one per agent harness),
 * the best counts, with that row's cost.
 */
export function parseEpoch(
  bench: string,
  text: string,
  column?: string,
  groups?: ReadonlyMap<string, string>,
): Loaded {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  const rows = parseCsv(text);
  const first = rows[0];
  if (!first || !("Model version" in first)) return loaded;
  const scoreColumn = column && column in first ? column : SCORE.find((c) => c in first);
  const costColumn = COST.find((c) => c in first);
  if (!scoreColumn) return loaded;
  const scores = rows.map((r) => number(r[scoreColumn])).filter((n) => n !== null);
  const top = Math.max(...scores);
  if (!scores.length || Math.min(...scores) < 0 || top > 100) return loaded;
  // Values written with a percent sign are percentages however small: a hard benchmark where
  // every model is under 1% is not one where they score 50% and 80%.
  const scale = top <= 1 && !rows.some((r) => (r[scoreColumn] ?? "").includes("%")) ? 1 : 100;
  const best = new Map<string, Observation>();
  for (const r of rows) {
    const version = r["Model version"];
    const score = number(r[scoreColumn]);
    if (!version || score === null) continue;
    const { name: id, effort } = splitEffort(version);
    const group = groups?.get(version);
    const model = epochModel(id, group);
    const name = group !== undefined && model === modelKey(group) ? group : id;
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

/** Models whose own name ends in `-max`, which a leaderboard would otherwise read as an effort. */
export const NAMED_MAX = /(?:qwen[\w.-]*|codex|drex)[-_]max$/i;

/** The efforts a leaderboard writes onto a model's name to list a second run of it. */
const VARIANT_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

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
  // The table's `overall`, not a summary's of the same name: one whose values are results.
  if (
    overall &&
    typeof overall === "object" &&
    !Array.isArray(overall) &&
    Object.values(overall).some(
      (value) =>
        value !== null &&
        typeof value === "object" &&
        typeof (value as Record<string, unknown>)["accuracy"] === "number",
    )
  )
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
  // A model listed again with an effort on its name (`muse_spark_1_3` and `muse_spark_1_3_max`)
  // is one model run twice: the second at that effort, and the first then not at its highest.
  const keys = new Set(Object.keys(overall ?? {}).map(modelKey));
  const variant = (key: string): { model: string; effort: string } | null => {
    const at = key.lastIndexOf("-");
    const effort = key.slice(at + 1);
    return at > 0 &&
      VARIANT_EFFORTS.has(effort) &&
      keys.has(key.slice(0, at)) &&
      !NAMED_MAX.test(key)
      ? { model: key.slice(0, at), effort }
      : null;
  };
  const varied = new Set([...keys].flatMap((key) => variant(key)?.model ?? []));
  // A percentage on every page seen; a page of shares would have none over 1.
  const accuracies = Object.values(overall ?? {}).flatMap((value) => {
    const accuracy = (value as Record<string, unknown> | null)?.["accuracy"];
    return typeof accuracy === "number" ? [accuracy] : [];
  });
  const scale = accuracies.length && Math.max(...accuracies) <= 1 ? 1 : 100;
  for (const [id, value] of Object.entries(overall ?? {})) {
    if (!value || typeof value !== "object") continue;
    const result = value as Record<string, unknown>;
    if (typeof result["accuracy"] !== "number") continue;
    const named = variant(modelKey(id));
    const model = named?.model ?? modelKey(id);
    const stated = named?.effort ?? result["reasoning_effort"] ?? result["compute_effort"];
    const cost = result["cost_per_test"];
    const latency = result["latency"];
    if (!named || !loaded.names.has(model)) loaded.names.set(model, id.slice(id.indexOf("/") + 1));
    if (id.includes("/")) loaded.labs.set(model, labKey(id));
    // Some pages give a number here (a sampling setting); only a named effort is one.
    const effort =
      typeof stated === "string" && EFFORTS.has(stated.toLowerCase())
        ? stated.toLowerCase()
        : "unknown";
    // A setting the page does give, in words that are no effort here (`off`, `default`), is
    // not the highest setting either.
    const other = typeof stated === "string" && Number.isNaN(Number(stated));
    loaded.observations.push({
      model,
      effort,
      ...(effort === "unknown" && (varied.has(model) || other) ? { unpinned: true } : {}),
      bench: `vals:${slug}`,
      score: result["accuracy"] / scale,
      ...(typeof cost === "number" && cost > 0 ? { cost } : {}),
      ...(typeof latency === "number" && latency > 0 ? { latency } : {}),
    });
  }
  return loaded;
}

/**
 * BenchLM benchmarks whose value is a count and not a percentage, with
 * what it is out of: Bug Hunt Bench reports planted bugs fixed, of 105.
 */
const BENCHLM_TOTALS: Record<string, number> = { "bug-hunt-bench": 105 };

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
    if (typeof item["releaseDate"] === "string" && /^\d{4}-\d\d-\d\d/.test(item["releaseDate"]))
      loaded.released.set(model, item["releaseDate"]);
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
          score: value / (BENCHLM_TOTALS[key] ?? 100),
          key,
        });
      }
    }
  }
  loaded.observations = results
    .filter(({ key }) => {
      const [low, high] = range.get(key) ?? [0, 0];
      return low >= 0 && high <= (BENCHLM_TOTALS[key] ?? 100);
    })
    .map(({ key: _key, ...observation }) => observation);
  return loaded;
}

/**
 * The "Scores by reasoning effort" sections of BenchLM's pages for models:
 * a table per benchmark that its publisher ran at several efforts, of the
 * score and what a task cost at each. These are the only results BenchLM
 * states an effort for; of its other rows about one in two hundred says
 * in a note how the model was run. The JSON carries one of a table's
 * rows for the benchmark, without saying which, so `loadSources` drops
 * that one where a table is read.
 *
 * A benchmark is named by BenchLM's key for it where its link leads to
 * one key, and by the link otherwise, and is read like the JSON's: a
 * percentage when every value is 0..100, else left out. Voice benchmarks
 * and tables that link elsewhere are not read; a second table of one
 * benchmark on a page (another harness) is not either.
 */
export function parseBenchlmEfforts(
  pages: Array<{ slug: string; text: string }>,
  benchmarks: string,
): Loaded {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  const keys = new Map<string, Map<string, string>>();
  const plain = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const listed = JSON.parse(benchmarks) as { items?: Array<Record<string, unknown>> };
  for (const item of Array.isArray(listed.items) ? listed.items : []) {
    const link = /\/benchmarks\/([^/?#]+)\/?$/.exec(String(item["url"] ?? ""))?.[1];
    if (!link || typeof item["benchmarkKey"] !== "string") continue;
    const own = keys.get(link) ?? new Map<string, string>();
    keys.set(link, own.set(plain(String(item["name"] ?? "")), item["benchmarkKey"]));
  }
  const reversed = new Set(
    (Array.isArray(listed.items) ? listed.items : [])
      .filter((b) => b["lowerIsBetter"] === true)
      .map((b) => String(b["benchmarkKey"])),
  );
  // Versions of a benchmark share a link (Terminal-Bench 4.0 and 4.1): the heading says which.
  const keyOf = (link: string, title: string): string => {
    const own = keys.get(link);
    if (!own) return link;
    return own.get(plain(title)) ?? (own.size === 1 ? ([...own.values()][0] ?? link) : link);
  };
  const results: Array<Observation & { key: string }> = [];
  const range = new Map<string, [number, number]>();
  for (const { slug, text } of pages) {
    const model = modelKey(slug);
    const section = /^## Scores by reasoning effort$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1];
    if (!section) continue;
    const seen = new Set<string>();
    for (const table of section.split(/^### /m).slice(1)) {
      const [, title, link] = /^\[([^\]]*)\]\(\/benchmarks\/([^)/?#]+)\)/.exec(table) ?? [];
      if (!link) continue;
      const key = keyOf(link, title ?? "");
      // As for the JSON: nothing where lower is better, that Vals publishes itself, or that counts turns.
      if (seen.has(key) || reversed.has(key) || /^vals|AvgTurns$/.test(key)) continue;
      seen.add(key);
      for (const line of table.split("\n")) {
        const cells = line.split("|").map((cell) => cell.trim());
        const effort = (cells[1] ?? "").toLowerCase();
        const value = /^(-?\d+(?:\.\d+)?)%?$/.exec(cells[2] ?? "")?.[1];
        if (!line.startsWith("|") || !EFFORTS.has(effort) || value === undefined) continue;
        const cost = Number(/^\$([\d,]+(?:\.\d+)?)$/.exec(cells[3] ?? "")?.[1]?.replace(/,/g, ""));
        const [low, high] = range.get(key) ?? [Number(value), Number(value)];
        range.set(key, [Math.min(low, Number(value)), Math.max(high, Number(value))]);
        results.push({
          model,
          effort,
          bench: `benchlm:${key}`,
          score: Number(value) / (BENCHLM_TOTALS[key] ?? 100),
          ...(cost > 0 ? { cost } : {}),
          key,
        });
      }
    }
  }
  loaded.observations = results
    .filter(({ key }) => {
      const [low, high] = range.get(key) ?? [0, 0];
      return low >= 0 && high <= (BENCHLM_TOTALS[key] ?? 100);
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
  // The first list of rows that holds any: an empty one before it is another table's.
  const start = text.indexOf('"rows":[{');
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
    if (!row || typeof row !== "object") continue;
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
 * the category; tool and retry time are not in it). The effort a model
 * was run at is in the page's script, `script`, as `"<model>": {…, effort:
 * "xhigh", …}` (all 68 models on 2026-12-11, most at `max`); an effort
 * written onto the end of a model's name counts too. A model with neither
 * is left `unknown`.
 */
export function parseLivebench(table: string, times: string, script = ""): Loaded {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  const seconds = new Map(parseCsv(times).map((r) => [r["model"] ?? "", r]));
  const ran = new Map<string, string>();
  // A key is quoted where it must be (`"claude-fable-5.2"`) and bare where it need not (`hy4`).
  for (const [, quoted, bare, rest] of script.matchAll(
    /(?:"([^"{}]+)"|([A-Za-z_$][\w$]*)):\{displayName:"[^"]*"((?:[^{}]|\{[^{}]*\})*?)\}/g,
  )) {
    const id = quoted ?? bare;
    const effort = /\beffort:"([a-z]+)"/.exec(rest ?? "")?.[1];
    if (id && effort && EFFORTS.has(effort) && effort !== "unknown") ran.set(id, effort);
  }
  for (const row of parseCsv(table)) {
    const name = row["model"];
    if (!name) continue;
    const tail = name.slice(name.lastIndexOf("-") + 1).toLowerCase();
    // What the script says the model ran at comes first; a name's own `-max` is no effort.
    const stated =
      EFFORTS.has(tail) && tail !== "unknown" && !ran.has(name) && !NAMED_MAX.test(name);
    const model = modelKey(stated ? name.slice(0, name.lastIndexOf("-")) : name);
    loaded.names.set(model, stated ? name.slice(0, name.lastIndexOf("-")) : name);
    for (const [category, value] of Object.entries(row)) {
      const score = number(value);
      if (category === "model" || score === null || score < 0 || score > 100) continue;
      const latency = number(seconds.get(name)?.[category]);
      loaded.observations.push({
        model,
        effort: stated ? tail : (ran.get(name) ?? "unknown"),
        bench: `livebench:${category}`,
        score: score / 100,
        ...(latency && latency > 0 ? { latency } : {}),
      });
    }
  }
  return loaded;
}

/**
 * A model name with an effort written onto it, as the leaderboards do:
 * `Opus 5 [high]`, `Claude Fable 5.2 (Max)`, `gpt-5.5-2026-04-23-xhigh`.
 * Anything else in brackets (`(Thinking)`, `(preview)`) is left to `modelKey`.
 */
export function nameEffort(name: string): { name: string; effort: string } {
  const match = /^(.*?)(?:\s*[[(]([A-Za-z]+)[\])]|-([a-z]+))$/.exec(name.trim());
  const effort = (match?.[2] ?? match?.[3] ?? "").toLowerCase();
  // `-max` is the end of some models' own names: `qwen4-max` is not Qwen4 at max.
  if (match?.[3] && NAMED_MAX.test(name.trim())) return { name: name.trim(), effort: "unknown" };
  return match && EFFORTS.has(effort) && effort !== "unknown"
    ? { name: (match[1] ?? "").trim(), effort }
    : { name: name.trim(), effort: "unknown" };
}

/** A parser's result under construction: the best result per model and effort, and what it says of the models. */
function collector(bench: string) {
  const loaded: Loaded = {
    observations: [],
    released: new Map(),
    names: new Map(),
    labs: new Map(),
  };
  const best = new Map<string, Observation>();
  return {
    loaded,
    add(
      label: string,
      score: number,
      more: {
        lab?: unknown;
        released?: unknown;
        cost?: unknown;
        latency?: unknown;
        raw?: boolean;
        effort?: unknown;
      } = {},
    ): void {
      const split = nameEffort(label);
      const stated = typeof more.effort === "string" ? more.effort.toLowerCase() : "";
      const effort = EFFORTS.has(stated) && stated !== "unknown" ? stated : split.effort;
      let model = modelKey(split.name);
      // Some boards drop the family name: `Opus 5` is `claude-opus-5` everywhere else.
      if (/^(opus|sonnet|haiku|fable|mythos)-/.test(model)) model = `claude-${model}`;
      if (!model || !Number.isFinite(score)) return;
      if (!loaded.names.has(model)) loaded.names.set(model, split.name);
      if (typeof more.lab === "string" && more.lab) loaded.labs.set(model, labKey(more.lab));
      if (typeof more.released === "string" && /^\d{4}-\d\d-\d\d/.test(more.released))
        loaded.released.set(model, more.released.slice(0, 10));
      const key = `${model}|${effort}`;
      if ((best.get(key)?.score ?? -Infinity) >= score) return;
      best.set(key, {
        model,
        effort,
        bench,
        score,
        ...(more.raw ? { raw: true } : {}),
        ...(typeof more.cost === "number" && more.cost > 0 ? { cost: more.cost } : {}),
        ...(typeof more.latency === "number" && more.latency > 0 ? { latency: more.latency } : {}),
      });
    },
    done(): Loaded {
      loaded.observations = [...best.values()];
      return loaded;
    },
  };
}

type Row = Record<string, unknown>;

/** `JSON.parse`, with null for text that is not JSON: a page that moved is not an error here. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
const rowsOf = (value: unknown): Row[] =>
  Array.isArray(value) ? value.filter((r): r is Row => !!r && typeof r === "object") : [];

/**
 * One board of Arena (`lmarena-ai/leaderboard-dataset`): a rating from
 * people's votes between two answers, or a measure from real agent
 * sessions. None is a pass rate, so every value is `raw`; a board where
 * rank 1 has the lowest value (a rate of faults) is turned over. The
 * agent board also has the median dollars of a task.
 */
export function parseArena(config: string, category: string, json: string): Loaded {
  const out = collector(`arena:${config}-${category}`);
  const rows = rowsOf(parsed(json));
  const value = (r: Row): number | null => {
    const v = r["rating"] ?? r["index_score"] ?? r["score"];
    return typeof v === "number" ? v : null;
  };
  const ranked = rows.filter((r) => value(r) !== null && typeof r["rank"] === "number");
  const first = ranked.reduce<Row | null>(
    (a, r) => (!a || Number(r["rank"]) < Number(a["rank"]) ? r : a),
    null,
  );
  const last = ranked.reduce<Row | null>(
    (a, r) => (!a || Number(r["rank"]) > Number(a["rank"]) ? r : a),
    null,
  );
  const sign = first && last && (value(first) ?? 0) < (value(last) ?? 0) ? -1 : 1;
  for (const r of ranked)
    out.add(String(r["model_name"] ?? ""), sign * (value(r) ?? 0), {
      raw: true,
      lab: r["organization"],
      cost: r["cost_per_task_p50"],
    });
  return out.done();
}

/** The JSON value that starts at `text[at]`, an array or an object; null when it does not close. */
function jsonAt(text: string, at: number): unknown {
  let depth = 0;
  let quoted = false;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "[" || c === "{") depth++;
    else if ((c === "]" || c === "}") && --depth === 0) {
      try {
        return JSON.parse(text.slice(at, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * SWE-rebench's page: GitHub issues newer than the models, so a model
 * cannot have seen them. Its page data holds an item per model and agent
 * with results per window of task dates; the window read is the item's
 * whole one. Products entered as agents are left out.
 */
export function parseRebench(html: string): Loaded {
  const out = collector("rebench:swe-rebench");
  const text = html.replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  const start = text.indexOf('"items":[{"modelId"');
  for (const item of rowsOf(start < 0 ? null : jsonAt(text, start + 8))) {
    const meta = (item["meta"] ?? {}) as Row;
    const range = (item["taskRangeTimestamp"] ?? {}) as Row;
    const all = ((item["rangeStats"] ?? {}) as Row)["all"] as Row | undefined;
    const stats = all?.[`${String(range["from"])}:${String(range["to"])}`] as Row | undefined;
    if (meta["instance_type"] !== "model" || typeof stats?.["resolvedRate"] !== "number") continue;
    out.add(String(item["modelName"] ?? ""), stats["resolvedRate"] / 100, {
      lab: meta["developer"],
      released: (item["release"] as Row | undefined)?.["date"],
      cost: stats["instanceCosts"],
    });
  }
  return out.done();
}

/**
 * OpenRouter's benchmark leaderboard export: its own runs of two
 * benchmarks through each provider of a model, with the dollars and the
 * seconds of a task. Of a model's providers the best run counts.
 */
export function parseOpenrouter(json: string): Loaded {
  const boards = new Map<string, ReturnType<typeof collector>>();
  const rows = rowsOf((parsed(json) as Row | null)?.["rows"]);
  for (const r of rows) {
    const benchmark = r["benchmark"];
    const slug = r["model_slug"];
    if (
      typeof benchmark !== "string" ||
      typeof slug !== "string" ||
      typeof r["accuracy"] !== "number"
    )
      continue;
    const board = boards.get(benchmark) ?? collector(`openrouter:${benchmark}`);
    boards.set(benchmark, board);
    const duration = r["avg_duration_per_task_ms"];
    board.add(slug, r["accuracy"], {
      lab: slug.split("/")[0],
      cost: r["avg_cost_per_task_usd"],
      latency: typeof duration === "number" ? duration / 1000 : undefined,
    });
  }
  return mergeLoaded([...boards.values()].map((board) => board.done()));
}

function mergeLoaded(parts: Loaded[]): Loaded {
  const all: Loaded = { observations: [], released: new Map(), names: new Map(), labs: new Map() };
  for (const part of parts) {
    all.observations.push(...part.observations);
    // The earliest date a source gives, and only a date: an empty one must not undo a model's.
    for (const [k, v] of part.released)
      if (/^\d{4}-\d\d-\d\d/.test(v) && v < (all.released.get(k) ?? "9")) all.released.set(k, v);
    for (const [k, v] of part.names) if (!all.names.has(k)) all.names.set(k, v);
    for (const [k, v] of part.labs) if (!all.labs.has(k)) all.labs.set(k, v);
  }
  return all;
}

/**
 * One tau-bench submission: an agent keeping to a policy while it serves a
 * simulated customer with tools, per domain. `pass_1` is the share of
 * tasks passed in one try. A custom agent's entry is not a model's result.
 */
export function parseTau(json: string): Loaded {
  const file = (parsed(json) ?? {}) as Row;
  if (file["submission_type"] !== "standard" || typeof file["model_name"] !== "string")
    return mergeLoaded([]);
  const boards: Loaded[] = [];
  for (const [domain, result] of Object.entries((file["results"] ?? {}) as Row)) {
    const pass = (result as Row | null)?.["pass_1"];
    if (typeof pass !== "number") continue;
    const board = collector(`tau:tau-${domain}`);
    board.add(file["model_name"], pass / 100, {
      effort: file["reasoning_effort"],
      lab: file["model_organization"],
      released: (file["model_release"] as Row | undefined)?.["release_date"],
      cost: (result as Row)["cost"],
    });
    boards.push(board.done());
  }
  return mergeLoaded(boards);
}

/**
 * Vectara's leaderboard, a table in its README: how often a model's
 * summary of a document says what the document does not. The score is the
 * share of summaries that kept to it. Small models lead this one.
 */
export function parseVectara(markdown: string): Loaded {
  const out = collector("vectara:hallucination");
  for (const line of markdown.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    const rate = /^([\d.]+)\s*%$/.exec(cells[2] ?? "");
    if (cells.length < 4 || !cells[1] || !rate) continue;
    out.add(cells[1], 1 - Number(rate[1]) / 100, {
      lab: cells[1].includes("/") ? cells[1].split("/")[0] : undefined,
    });
  }
  return out.done();
}

/** Lech Mazur's writing benchmark: a rating from stories judged in pairs. */
export function parseMazur(csv: string): Loaded {
  const out = collector("mazur:writing");
  for (const r of parseCsv(csv)) {
    const rating = number(r["thurstone_rating"]);
    if (r["llm"] && rating !== null) out.add(r["llm"], rating, { raw: true });
  }
  return out.done();
}

/** SimpleBench's leaderboard script: trick questions of common sense, as a percentage. */
export function parseSimplebench(script: string): Loaded {
  const out = collector("simplebench:simplebench");
  for (const match of script.matchAll(/\{[^{}]*\}/g)) {
    const field = (name: string): string | undefined =>
      new RegExp(`${name}:\\s*"([^"]*)"`).exec(match[0])?.[1];
    const score = /^([\d.]+)%$/.exec(field("score") ?? "");
    const model = field("model");
    // The first row is the human score, with no rank.
    if (!model || !score || !/\d/.test(field("rank") ?? "")) continue;
    out.add(model, Number(score[1]) / 100, { lab: field("organization") });
  }
  return out.done();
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
  const files: Record<string, number> = Object.fromEntries(
    Object.keys(SOURCES).map((name) => [name, 0]),
  );
  // `count`: how many files `part` was read from. `--strict` compares the totals, so a part
  // read from many (BenchLM's pages, tau-bench's submissions) says how many gave results.
  const merge = (part: Loaded, source: string, count = 1): void => {
    if (!part.observations.length) return;
    files[source] = (files[source] ?? 0) + count;
    // An unstated effort is given the level the source ran at, where it says how it runs models.
    all.observations.push(
      ...part.observations
        .filter((o) => !unrunnable(o.model) && !closed.has(o.model))
        .map(pinEffort),
    );
    for (const [k, v] of part.released) {
      const d = v.slice(0, 10);
      if (/^\d{4}-\d\d-\d\d$/.test(d) && d < (all.released.get(k) ?? "9")) all.released.set(k, d);
    }
    for (const [k, v] of part.names) if (!all.names.has(k)) all.names.set(k, v);
    for (const [k, v] of part.labs) if (!all.labs.has(k)) all.labs.set(k, v);
  };
  const text = (...parts: string[]): string | null => {
    const file = path.join(cache, ...parts);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  };
  /**
   * A source's part of the cache, read. A file that is not what its parser takes (an error
   * page kept in its place, half of a pair) costs that source and is said; it does not stop
   * the build, which counts what it read of each.
   */
  const reading = (source: string, read: () => void): void => {
    try {
      read();
    } catch (error) {
      console.error(
        `skip ${source}: its cache cannot be read (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  };
  const one = (source: string, file: string, parse: (text: string) => Loaded): void =>
    reading(source, () => {
      const body = text(source, file);
      if (body !== null) merge(parse(body), source);
    });
  const epoch = path.join(cache, "epoch");
  // Epoch says which column of each file is its headline score.
  const headline = new Map<string, string>();
  const described = path.join(epoch, "benchmark_metadata.csv");
  if (existsSync(described))
    for (const r of parseCsv(readFileSync(described, "utf8")))
      if (r["source_file"] && r["score_column"]) headline.set(r["source_file"], r["score_column"]);
  // And which model each version is, when it came out, and whether anyone outside can run it.
  const groups = new Map<string, string>();
  // A model is closed when every version Epoch lists of it is: a pre-release build that was
  // never shipped sits in the group of the model that was, and must not take that one out.
  const access = new Map<string, boolean[]>();
  const dated = new Map<string, string>();
  const metadata = path.join(epoch, "model_metadata.csv");
  if (existsSync(metadata))
    for (const r of parseCsv(readFileSync(metadata, "utf8"))) {
      const version = r["model_version"] ?? "";
      if (r["model_group"]) groups.set(version, r["model_group"]);
      const model = epochModel(splitEffort(version).name, r["model_group"]);
      const closedRow = /^(unreleased|limited access)$/i.test(r["accessibility"] ?? "");
      access.set(model, [...(access.get(model) ?? []), closedRow]);
      const d = (r["date"] ?? "").slice(0, 10);
      if (!closedRow && /^\d{4}-\d\d-\d\d$/.test(d) && d < (dated.get(model) ?? "9"))
        dated.set(model, d);
    }
  const closed = new Set(
    [...access].filter(([, each]) => each.every(Boolean)).map(([model]) => model),
  );
  for (const file of existsSync(epoch) ? readdirSync(epoch).sort() : []) {
    if (!file.endsWith(".csv")) continue;
    const bench = file.slice(0, -4).replace(/_external$/, "");
    reading("epoch", () =>
      merge(
        parseEpoch(
          `epoch:${bench}`,
          readFileSync(path.join(epoch, file), "utf8"),
          headline.get(file),
          groups,
        ),
        "epoch",
      ),
    );
  }
  for (const [model, date] of dated) if (!all.released.has(model)) all.released.set(model, date);
  one("tbench", "leaderboard.html", parseTbench);
  reading("livebench", () => {
    const table = text("livebench", "table.csv");
    if (table !== null)
      merge(
        parseLivebench(
          table,
          text("livebench", "llm_time.csv") ?? "",
          text("livebench", "main.js") ?? "",
        ),
        "livebench",
      );
  });
  one("rebench", "index.html", parseRebench);
  const manifest = text("tau", "manifest.json");
  if (manifest !== null)
    reading("tau", () => {
      const { submissions } = JSON.parse(manifest) as { submissions?: unknown[] };
      // The same ids `fetchSources` took: the manifest is not ours, and an id is joined into a path.
      const read = (submissions ?? []).filter(tauId).flatMap((id) => {
        const body = text("tau", `${id}.json`);
        const part = body === null ? null : parseTau(body);
        return part?.observations.length ? [part] : [];
      });
      merge(mergeLoaded(read), "tau", read.length);
    });
  one("simplebench", "leaderboard-data.js", parseSimplebench);
  one("openrouter", "leaderboard.json", parseOpenrouter);
  one("mazur", "leaderboard.csv", parseMazur);
  one("vectara", "README.md", parseVectara);
  for (const [config, category] of ARENA)
    one("arena", `${config}-${category}.json`, (body) => parseArena(config, category, body));
  const benchlm = path.join(cache, "benchlm");
  if (existsSync(path.join(benchlm, "models.json")))
    reading("benchlm", () => {
      const benchmarks = readFileSync(path.join(benchlm, "benchmarks.json"), "utf8");
      const whole = parseBenchlm(
        readFileSync(path.join(benchlm, "models.json"), "utf8"),
        benchmarks,
      );
      const pages = path.join(benchlm, "models");
      const byEffort = parseBenchlmEfforts(
        (existsSync(pages) ? readdirSync(pages).sort() : [])
          .filter((file) => file.endsWith(".md"))
          .map((file) => ({
            slug: file.slice(0, -3),
            text: readFileSync(path.join(pages, file), "utf8"),
          })),
        benchmarks,
      );
      // The JSON's value for a benchmark is one of the efforts a table lists, with the effort left off.
      const tabled = new Set(byEffort.observations.map((o) => `${o.model}|${o.bench}`));
      whole.observations = whole.observations.filter((o) => !tabled.has(`${o.model}|${o.bench}`));
      merge(whole, "benchlm");
      // One per model whose page gave a table: a page that goes missing shows in the count.
      merge(byEffort, "benchlm", new Set(byEffort.observations.map((o) => o.model)).size);
    });
  const vals = path.join(cache, "vals");
  for (const file of existsSync(vals) ? readdirSync(vals).sort() : []) {
    const slug = file.replace(/\.html$/, "");
    if (!file.endsWith(".html") || VALS_SKIP.test(slug)) continue;
    reading("vals", () =>
      merge(parseVals(slug, readFileSync(path.join(vals, file), "utf8")), "vals"),
    );
  }
  return { ...all, files };
}
