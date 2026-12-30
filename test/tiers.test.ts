import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildEntries,
  distinct,
  shortSources,
  similarity,
  type TierEntry,
  type TiersFile,
} from "../src/tiers/build.ts";
import { DEFAULTS, pinEffort, unrunnable } from "../src/tiers/efforts.ts";
import { CODING_FAMILIES, familyOf } from "../src/tiers/families.ts";
import {
  fitFactor,
  labKey,
  modelKey,
  modelsPer,
  normal,
  seeded,
  splitEffort,
  type Observation,
  type Table,
} from "../src/tiers/fit.ts";
import {
  LEVELS,
  levelsOf,
  ownCost,
  parseLevel,
  pricer,
  pricerDetail,
  select,
  standings,
} from "../src/tiers/select.ts";
import {
  nameEffort,
  epochModel,
  loadSources,
  SOURCES,
  parseArena,
  parseBenchlm,
  parseBenchlmEfforts,
  parseCsv,
  parseEpoch,
  parseLivebench,
  parseMazur,
  parseOpenrouter,
  parseRebench,
  parseSimplebench,
  parseTau,
  parseTbench,
  parseVals,
  parseVectara,
} from "../src/tiers/sources.ts";

describe("model names", () => {
  it("gives one key for the spellings the sources use", () => {
    for (const name of [
      "openai/gpt-6.2-astra",
      "GPT-6.2 Astra",
      "gpt-6.2-astra-2026-11-17",
      "OpenAI: GPT-6.2 Astra (High)",
    ])
      expect(modelKey(name)).toBe("gpt-6-2-astra");
    expect(modelKey("meta/muse_spark_1_2")).toBe("muse-spark-1-2");
    expect(modelKey("deepseek-v4-flash-0731")).toBe("deepseek-v4-flash");
    // A year and a month is a release, not a snapshot: Mistral Medium 3.5 and 3.1.
    expect(modelKey("mistral-medium-2604")).toBe("mistral-medium-2604");
    expect(modelKey("mistral-medium-2508")).toBe("mistral-medium-2508");
    expect(modelKey("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    // A mode in brackets is part of the name, as where it is written with a hyphen; a plus is.
    expect(modelKey("Claude Opus 4.5 (Thinking)")).toBe("claude-opus-4-5-thinking");
    expect(modelKey("Claude Opus 4.5 (preview)")).toBe("claude-opus-4-5");
    expect(modelKey("Command A+")).toBe(modelKey("command-a-plus"));
    expect(modelKey("claude-5.2-fable")).toBe("claude-fable-5-2");
    expect(unrunnable(modelKey("claude-5.2-mythos"))).toBe(true);
    // A provider path in front, a tag behind, a vendor with a colon.
    expect(modelKey("openrouter/anthropic/claude-opus-5.5")).toBe("claude-opus-5-5");
    expect(modelKey("deepseek-r1:free")).toBe("deepseek-r1");
    expect(modelKey("anthropic/claude-opus-4-6:thinking")).toBe("claude-opus-4-6");
    expect(modelKey("xai:grok-4")).toBe("grok-4");
    expect(labKey("LiquidAI")).toBe(labKey("Liquid AI"));
    expect(labKey("mistralai/mistral-large")).toBe("mistral");
    // One model that sources spell in two orders, or two ways.
    expect(modelKey("claude-4.1-opus")).toBe("claude-opus-4-1");
    expect(modelKey("Kimi 3.1 Pro")).toBe("kimi-k3-1-pro");
    expect(modelKey("kimi-k3.1-pro")).toBe("kimi-k3-1-pro");
    expect(modelKey("Mistral 5.0 Flash")).toBe("mistral-5-flash");
    expect(modelKey("mistral-large-4.0")).toBe("mistral-large-4");
    expect(modelKey("mistral-medium-3.5")).toBe("mistral-medium-3-5");
    expect(modelKey("deepseek-v3p2")).toBe("deepseek-v3-2");
    expect(modelKey("qwen3-235b-a22b")).toBe("qwen3-235b-a22b");
    // Terminal-Bench names a Claude without its family.
    expect(modelKey("Opus 5.5")).toBe("claude-opus-5-5");
    expect(modelKey("opus")).toBe("opus");
  });

  it("splits an effort off an Epoch model version, and only an effort", () => {
    expect(splitEffort("gemini-4-neon_xhigh")).toEqual({ name: "gemini-4-neon", effort: "xhigh" });
    expect(splitEffort("muse_spark_1_2")).toEqual({ name: "muse_spark_1_2", effort: "unknown" });
    expect(splitEffort("Inkling")).toEqual({ name: "Inkling", effort: "unknown" });
  });
});

describe("fitFactor", () => {
  it("orders units that never took the same benchmark", () => {
    // Ten units of rising strength; a covers the weak half, b the strong half,
    // and only two units in the middle took both.
    const table: Table = new Map();
    for (let i = 0; i < 10; i++) {
      const row = new Map<string, number>();
      if (i <= 5) row.set("a", i);
      if (i >= 4) row.set("b", i * 2 + 7);
      row.set("c", i + (i % 2 ? 0.2 : -0.2));
      table.set(`u${i}`, row);
    }
    const fit = fitFactor(table, { minUnits: 3, minBenches: 2, scaled: true });
    const order = [...fit.score].sort((x, y) => x[1] - y[1]).map(([unit]) => unit);
    expect(order).toEqual(Array.from({ length: 10 }, (_, i) => `u${i}`));
  });

  it("keeps a family's copies as columns: one only strong units took does not pull them down", () => {
    // t:all is the benchmark as every unit took it; t:top is a copy only the top half took.
    // Centred on its own takers, t:top would say u5 is the worst of them and u9 merely good.
    const table: Table = new Map();
    for (let i = 0; i < 10; i++) {
      const row = new Map<string, number>([
        ["t:all", i],
        ["x", i + (i % 2 ? 0.1 : -0.1)],
        ["y", i * 3],
      ]);
      if (i >= 5) row.set("t:top", i);
      table.set(`u${i}`, row);
    }
    const family = (bench: string): string => bench.split(":")[0] ?? bench;
    const fit = fitFactor(table, { minUnits: 3, minBenches: 3, scaled: true, family });
    const order = [...fit.score].sort((x, y) => x[1] - y[1]).map(([unit]) => unit);
    expect(order).toEqual(Array.from({ length: 10 }, (_, i) => `u${i}`));
    // Evenly spaced, as the results are: the copy moved nobody.
    const at = (unit: string): number => fit.score.get(unit) ?? 0;
    expect(at("u9") - at("u8")).toBeCloseTo(at("u1") - at("u0"), 1);
    // A family is one piece of evidence: one residual for it, for u9 as for u0.
    expect(fit.residual.get("u9")?.size).toBe(3);
  });

  it("counts families, not columns, toward the fewest a unit needs", () => {
    const table: Table = new Map();
    for (let i = 0; i < 6; i++)
      table.set(
        `u${i}`,
        new Map([
          ["t:a", i],
          ["t:b", i + 1],
          ["t:c", i + 2],
        ]),
      );
    const family = (bench: string): string => bench.split(":")[0] ?? bench;
    expect(fitFactor(table, { minUnits: 3, minBenches: 2, scaled: true, family }).score.size).toBe(
      0,
    );
    expect(fitFactor(table, { minUnits: 3, minBenches: 2, scaled: true }).score.size).toBe(6);
  });

  it("keeps the unit of an unscaled table: a tenfold cost is 1 apart", () => {
    const table: Table = new Map();
    for (let i = 0; i < 6; i++)
      table.set(
        `u${i}`,
        new Map([
          ["a", i],
          ["b", i + 2],
        ]),
      );
    const fit = fitFactor(table, { minUnits: 3, minBenches: 2, scaled: false });
    expect((fit.score.get("u5") ?? 0) - (fit.score.get("u4") ?? 0)).toBeCloseTo(1, 6);
  });

  it("leaves out a benchmark with too few units and a unit with too few benchmarks", () => {
    const table: Table = new Map([
      [
        "u0",
        new Map([
          ["a", 1],
          ["b", 1],
        ]),
      ],
      [
        "u1",
        new Map([
          ["a", 2],
          ["b", 2],
        ]),
      ],
      [
        "u2",
        new Map([
          ["a", 3],
          ["b", 3],
          ["rare", 9],
        ]),
      ],
      ["u3", new Map([["a", 4]])],
    ]);
    const fit = fitFactor(table, { minUnits: 2, minBenches: 2, scaled: true });
    expect([...fit.score.keys()]).toEqual(["u0", "u1", "u2"]);
    expect(fit.loading.has("rare")).toBe(false);
  });
});

describe("labs and draws", () => {
  it("gives one key for a lab however a source names it", () => {
    expect(["Google DeepMind", "google/gemini-4-neon", "Google"].map(labKey)).toEqual([
      "google",
      "google",
      "google",
    ]);
    expect(["Z.ai", "zai/glm-5.3", "Moonshot AI", "kimi/kimi-k3", "SpaceXAI"].map(labKey)).toEqual([
      "zhipu",
      "zhipu",
      "moonshot",
      "moonshot",
      "xai",
    ]);
  });

  it("repeats a seeded stream and draws around the mean", () => {
    const a = seeded(3);
    const b = seeded(3);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    const draws = Array.from({ length: 4000 }, () => normal(2, 0.5, a));
    const mean = draws.reduce((x, y) => x + y, 0) / draws.length;
    const spread = Math.sqrt(draws.reduce((x, y) => x + (y - mean) ** 2, 0) / draws.length);
    expect(mean).toBeCloseTo(2, 1);
    expect(spread).toBeCloseTo(0.5, 1);
  });
});

describe("buildEntries", () => {
  it("gives every unit an ability and an error, wider on fewer results", () => {
    const observations: Observation[] = [];
    const released = new Map<string, string>([["ancient", "2020-01-01"]]);
    const random = seeded(11);
    // m0..m11 took all twelve benchmarks; `thin` is as strong as m5 and took four.
    const field: Array<[string, number, number]> = Array.from({ length: 12 }, (_, i) => [
      `m${i}`,
      i,
      12,
    ]);
    field.push(["thin", 5, 4]);
    for (const [model, strength, benches] of field) {
      released.set(model, "2026-06-01");
      for (let b = 0; b < benches; b++)
        observations.push({
          model,
          effort: "high",
          bench: `x:bench-${"abcdefghijkl"[b]}`,
          score: 0.2 + strength * 0.05 + (random() - 0.5) * 0.08,
          cost: (strength + 1) * (b + 1),
        });
    }
    for (const model of ["ancient", "undated"])
      for (let b = 0; b < 12; b++)
        observations.push({
          model,
          effort: "high",
          bench: `x:bench-${"abcdefghijkl"[b]}`,
          score: 0.99,
        });
    const { entries, step, maxError } = buildEntries(
      {
        observations,
        released,
        names: new Map([["m3", "Model Three"]]),
        labs: new Map([["m3", "acme"]]),
      },
      { since: "2026-01-01", bootstrap: 30, seed: 1, floorShare: 0.2 },
    );
    const of = (model: string) => entries.find((e) => e.model === model);
    expect(entries).toHaveLength(13);
    expect(entries.map((e) => e.ability)).toEqual(
      [...entries.map((e) => e.ability)].sort((a, b) => b - a),
    );
    expect(of("m10")?.ability).toBeGreaterThan(of("m2")?.ability ?? 9);
    expect(of("m3")).toMatchObject({
      name: "Model Three",
      lab: "acme",
      benchmarks: 12,
      effort: "high",
    });
    expect(of("m0")).toMatchObject({ lab: null, released: "2026-06-01" });
    expect(of("thin")?.error ?? 0).toBeGreaterThan(of("m5")?.error ?? 9);
    expect(of("thin")?.benchmarks).toBe(4);
    expect(of("m0")?.cost ?? 9).toBeLessThan(of("m9")?.cost ?? 0);
    expect(step).toBeGreaterThan(0);
    expect(maxError).toBe(step);
  });
});

describe("families", () => {
  it("names one family for a benchmark from several sources and in several versions", () => {
    for (const bench of [
      "vals:terminal-bench-4",
      "tbench:terminal-bench",
      "benchlm:aaTerminalBench21",
      "epoch:terminalbench",
    ])
      expect(familyOf(bench)).toBe("terminalbench");
    expect(["benchlm:aaGpqaDiamond", "vals:gpqa", "benchlm:superGpqa"].map(familyOf)).toEqual([
      "gpqa",
      "gpqa",
      "gpqa",
    ]);
    expect(familyOf("epoch:deepswe")).not.toBe(familyOf("vals:swebench"));
    // LiveBench's categories are different tasks, not one benchmark.
    expect(familyOf("livebench:coding")).not.toBe(familyOf("livebench:long_agentic"));
    // LiveBench's everyday category names are not another source's benchmark of that stem.
    expect(familyOf("livebench:math")).not.toBe(familyOf("benchlm:math500"));
    expect(familyOf("livebench:coding")).not.toBe(familyOf("vals:coding_v2"));
    expect(CODING_FAMILIES.has(familyOf("livebench:coding"))).toBe(true);
    expect(CODING_FAMILIES.has(familyOf("livebench:long_agentic"))).toBe(true);
    expect(familyOf("benchlm:cursorBench41")).toBe("cursorbench");
    expect(familyOf("vals:mortgage_tax")).toBe("mortgagetax");
  });

  it("counts a benchmark published three times as one piece of evidence", () => {
    // Twelve models of rising strength on eight benchmarks; `fan` is mid-table
    // on all of them and far ahead on a ninth, which three sources publish.
    const build = (copies: string[]) => {
      const observations: Observation[] = [];
      const released = new Map<string, string>();
      for (let i = 0; i < 12; i++) {
        const model = i === 5 ? "fan" : `m${i}`;
        released.set(model, "2026-06-01");
        for (let b = 0; b < 8; b++)
          observations.push({
            model,
            effort: "high",
            bench: `x:bench-${"abcdefgh"[b]}`,
            score: 0.2 + i * 0.05 + b * 0.005,
          });
        for (const bench of copies)
          observations.push({
            model,
            effort: "high",
            bench,
            score: i === 5 ? 0.95 : 0.2 + i * 0.05,
          });
      }
      const { entries } = buildEntries(
        { observations, released, names: new Map(), labs: new Map() },
        { since: "2026-01-01", bootstrap: 4, seed: 1, floorShare: 0.2 },
      );
      return entries.find((e) => e.model === "fan");
    };
    const once = build(["vals:terminal-bench-4"]);
    const thrice = build(["vals:terminal-bench-4", "tbench:terminal-bench", "epoch:terminalbench"]);
    expect(once?.benchmarks).toBe(9);
    expect(thrice?.benchmarks).toBe(9);
    expect(thrice?.ability).toBeCloseTo(once?.ability ?? 0, 2);
  });

  it("prices a passed task, on the coding benchmarks, beside a task", () => {
    const observations: Observation[] = [];
    const released = new Map<string, string>();
    for (let i = 0; i < 8; i++) {
      const model = `m${i}`;
      released.set(model, "2026-06-01");
      // Every model costs the same per task; the stronger pass more of them.
      for (const bench of ["x:deepswe", "x:cursorbench", "x:frontierswe", "x:srebench"])
        observations.push({ model, effort: "high", bench, score: 0.1 + i * 0.1, cost: 2 });
    }
    const { entries } = buildEntries(
      { observations, released, names: new Map(), labs: new Map() },
      { since: "2026-01-01", bootstrap: 4, seed: 1, floorShare: 0.2 },
    );
    const of = (model: string) => entries.find((e) => e.model === model);
    expect(of("m0")?.cost).toBeCloseTo(of("m7")?.cost ?? 0, 3);
    expect(of("m0")?.successCost ?? 0).toBeGreaterThan(4 * (of("m7")?.successCost ?? 9));
  });

  it("measures how alike two models are in what their ability leaves over", () => {
    const families = Array.from({ length: 16 }, (_, i) => `f${"abcdefghijklmnop"[i]}`);
    const row = (sign: (i: number) => number) =>
      new Map(families.map((family, i) => [family, sign(i) * (0.2 + (i % 3) * 0.1)]));
    const table: Table = new Map([
      ["twin-a|high", row((i) => (i % 2 ? 1 : -1))],
      ["twin-b|unknown", row((i) => (i % 2 ? 1 : -1))],
      ["opposite|unknown", row((i) => (i % 2 ? -1 : 1))],
      ["thin|unknown", new Map(families.slice(0, 6).map((family) => [family, 0.3]))],
    ]);
    const { models, rows } = similarity(table);
    expect(models).toEqual(["opposite", "twin-a", "twin-b"]);
    expect(rows).toEqual([[], [-1], [-1, 1]]);
  });
});

describe("select", () => {
  const entry = (
    model: string,
    lab: string,
    ability: number,
    cost: number | null,
    more: Partial<TierEntry> = {},
  ): TierEntry => ({
    model,
    name: model.toUpperCase(),
    lab,
    effort: "unknown",
    ability,
    error: 0.1,
    cost,
    successCost: null,
    latency: null,
    coding: null,
    benchmarks: 30,
    released: "2026-10-01",
    ...more,
  });
  const file: TiersFile = {
    generated: "2026-12-08",
    sources: [],
    method: {
      since: "2025-06-01",
      bootstrap: 100,
      floor: 1,
      floorShare: 0.2,
      step: 0.2,
      maxError: 0.2,
    },
    entries: [
      entry("lucky", "tiny", 3, 0.01, { error: 0.9, benchmarks: 4 }),
      entry("alpha-2", "alpha", 1.6, 8),
      entry("alpha-2", "alpha", 1.75, 9, { effort: "max", error: 0.19, benchmarks: 4 }),
      entry("beta-2", "beta", 1.58, 2),
      entry("gamma-2", "gamma", 1.5, 3),
      entry("alpha-mini", "alpha", 1.35, 0.2),
      entry("beta-2", "beta", 1.3, 0.5, { effort: "low" }),
      entry("delta-1", "delta", 0.6, 0.01),
    ],
    similarity: { models: [], rows: [] },
  };
  /** Each model's share of picks, over all its efforts. */
  const perModel = (rows: ReturnType<typeof standings>): Record<string, number> => {
    const share: Record<string, number> = {};
    for (const row of rows) share[row.model] = (share[row.model] ?? 0) + row.share;
    return share;
  };
  const shares = (request: Parameters<typeof standings>[1]) =>
    perModel(standings(file, { ...request, random: seeded(5) }, 1500));

  it("picks the frontier at level 0 by ability alone, among those it cannot tell apart", () => {
    const share = shares({ level: 0 });
    // alpha-2 costs four times beta-2 and is level with it: about even.
    expect(share["alpha-2"]).toBeGreaterThan(0.35);
    expect(share["beta-2"]).toBeGreaterThan(0.35);
    expect(share["gamma-2"] ?? 0).toBeLessThan(0.2);
    expect(share["delta-1"]).toBeUndefined();
    // Too unsure to be picked at all, whatever it measured and however cheap.
    expect(share["lucky"]).toBeUndefined();
  });

  it("sets the frontier a step under where the leader may be, not under what it measured", () => {
    // A new leader on few results: 1.9 ± 0.18. A step (0.2) under 1.9 leaves out a model at
    // 1.6; a step under 1.72 does not, and one at 1.45 is still a level down.
    const fresh: TiersFile = {
      ...file,
      entries: [
        entry("new-1", "alpha", 1.9, 9, { error: 0.18, benchmarks: 20 }),
        entry("known-1", "beta", 1.6, 2, { error: 0.08 }),
        entry("older-1", "gamma", 1.45, 3, { error: 0.08 }),
        entry("delta-1", "delta", 0.6, 0.01),
      ],
    };
    const level = Object.fromEntries(levelsOf(fresh).map((row) => [row.entry.model, row.level]));
    expect(level).toMatchObject({ "new-1": "frontier", "known-1": "frontier" });
    expect(level["older-1"]).not.toBe("frontier");
    const share = perModel(standings(fresh, { level: 0, random: seeded(5) }, 1500));
    expect(share["known-1"]).toBeGreaterThan(0.02);
    expect(share["older-1"]).toBeUndefined();
  });

  it("keeps a model far under the best out of the frontier, however unsure its ability", () => {
    // `wide` measures 0.6 under the leader with an error that would carry it there one draw in forty.
    const loose: TiersFile = {
      ...file,
      method: { ...file.method, maxError: 0.4 },
      entries: [...file.entries, entry("wide", "omega", 1.0, 1, { error: 0.35, benchmarks: 8 })],
    };
    const share = perModel(standings(loose, { level: 0, random: seeded(5) }, 3000));
    expect(share["wide"]).toBeUndefined();
    expect(share["alpha-2"]).toBeGreaterThan(0.3);
    // It is still a pick under the frontier, where it clears a bar on its measured ability.
    expect(
      standings(loose, { level: "cheap", random: seeded(5) }, 1500).some((s) => s.model === "wide"),
    ).toBe(true);
  });

  it("holds a model at level 0 to its solid entry, not to a thin one that measured higher", () => {
    const picked = new Set<string>();
    const random = seeded(9);
    for (let i = 0; i < 200; i++)
      for (const e of select(file, { level: 0, random }).picks)
        if (e.model === "alpha-2") picked.add(e.effort);
    expect([...picked]).toEqual(["unknown"]);
  });

  it("lets the cheaper models that clear the bar take most picks under level 0", () => {
    const share = shares({ level: 2 });
    // Bar 1.2: alpha-mini (0.2x) and beta-2 at low (0.5x) clear it and are the bargains.
    expect(share["alpha-mini"]).toBeGreaterThan(share["beta-2"] ?? 9);
    expect(share["beta-2"]).toBeGreaterThan(share["gamma-2"] ?? 9);
    expect(share["gamma-2"]).toBeGreaterThan(share["alpha-2"] ?? 9);
    expect(share["delta-1"]).toBeUndefined();
    const even = shares({ level: 2, costPull: 0 });
    expect(Math.abs((even["alpha-mini"] ?? 0) - (even["alpha-2"] ?? 0))).toBeLessThan(0.08);
  });

  it("lists a model once per effort it is picked at", () => {
    const rows = standings(file, { level: 2, random: seeded(4) }, 1500);
    // beta-2 at low clears the bar on most draws and is the cheaper; where it misses, beta-2 stands as measured.
    const beta = rows.filter((s) => s.model === "beta-2").map((s) => s.effort);
    expect(beta.sort()).toEqual(["low", "unknown"]);
    expect(rows.find((s) => s.model === "beta-2" && s.effort === "low")).toMatchObject({
      ability: 1.3,
      cost: 0.5,
    });
  });

  it("groups each effort of a model at the level it measures at", () => {
    // Leader 1.6 (alpha-2 as it can be held), floor 1: bars 1.4, 1.4, 1.2 and 1.
    const at = Object.fromEntries(
      levelsOf(file).map((l) => [`${l.entry.model}@${l.entry.effort}`, [l.level, l.held]]),
    );
    expect(at["alpha-2@unknown"]).toEqual(["frontier", true]);
    // Listed where it measured, but not the entry alpha-2 is picked at there.
    expect(at["alpha-2@max"]).toEqual(["frontier", false]);
    expect(at["beta-2@unknown"]).toEqual(["frontier", true]);
    expect(at["beta-2@low"]).toEqual(["standard", false]);
    expect(at["alpha-mini@unknown"]).toEqual(["standard", true]);
    expect(at["delta-1@unknown"]).toEqual(["weak", true]);
    expect(at["lucky@unknown"]).toEqual([null, false]);
  });

  it("with strict, never picks a model like one to avoid", () => {
    const random = seeded(6);
    // alpha-mini is alpha-2's kin: preferred against, and still picked when the others are used up.
    const loose = select(file, { level: 2, count: 4, avoid: ["alpha-2"], random });
    expect(loose.picks.map((e) => e.model)).toContain("alpha-mini");
    expect(loose.avoidIgnored).toBe(true);
    const strict = select(file, { level: 2, count: 4, avoid: ["alpha-2"], strict: true, random });
    expect(strict.picks.map((e) => e.model).sort()).toEqual(["beta-2", "gamma-2"]);
    expect(strict).toMatchObject({ short: 2, avoidIgnored: false });
  });

  it("at the frontier, counts down from the best model that is not to be avoided", () => {
    // Without alpha-2 and beta-2 the best left is gamma-2, then alpha-mini 0.15 under it.
    const only = (e: TierEntry): boolean => ["alpha-2", "alpha-mini"].includes(e.model);
    const random = seeded(4);
    const rest = select(file, { level: 0, available: only, avoid: ["alpha-2"], random });
    // alpha-mini is 0.25 under alpha-2, more than a step: with the leader ruled out it still stands.
    expect(rest.picks.map((e) => e.model)).toEqual(["alpha-mini"]);
    expect(rest.short).toBe(0);
    // Not avoided, the leader keeps the frontier to itself.
    for (let i = 0; i < 30; i++)
      expect(select(file, { level: 0, available: only, random }).picks[0]?.model).toBe("alpha-2");
  });

  it("with strict, the kin of a model to avoid does not set the frontier's bar either", () => {
    // alpha-2 leads and is avoided; alpha-mini is its kin. Of the rest gamma-2 is best, and
    // delta-ish models more than a step under alpha-2 must still stand.
    const table: TiersFile = {
      ...file,
      entries: [
        entry("alpha-2", "alpha", 1.6, 8),
        entry("alpha-next", "alpha", 1.55, 8),
        entry("beta-2", "beta", 1.3, 2),
      ],
    };
    const request = { level: 0, avoid: ["alpha-2"], random: seeded(2) };
    expect(select(table, { ...request, strict: true }).picks.map((e) => e.model)).toEqual([
      "beta-2",
    ]);
    // Without strict the kin stands, and is what is left to pick.
    expect(select(table, request).picks.map((e) => e.model)).toEqual(["alpha-next"]);
  });

  it("keeps the bars in order where the best model here is near the floor, or under it", () => {
    // One lab's models, the best 0.25 over the floor: a third of that is less than a step.
    const near: TiersFile = {
      ...file,
      entries: [entry("a-2", "a", 1.25, 1), entry("a-1", "a", 1.1, 1), entry("a-0", "a", 0.7, 1)],
    };
    const at = Object.fromEntries(levelsOf(near).map((l) => [l.entry.model, l.level]));
    // Frontier is not a lower bar than strong: a-1 is neither, and is not called frontier.
    expect(at).toEqual({ "a-2": "frontier", "a-1": "standard", "a-0": "weak" });
    const random = seeded(3);
    for (let i = 0; i < 40; i++)
      expect(select(near, { level: 0, random }).picks[0]?.model).toBe("a-2");
    // Every model under the floor: the levels over it hold nothing, and weak holds them.
    const under: TiersFile = { ...file, entries: [entry("u-1", "u", 0.5, 1)] };
    for (const level of [0, 1, 2]) expect(select(under, { level, random }).picks).toEqual([]);
    expect(select(under, { level: "weak", random }).picks.map((e) => e.model)).toEqual(["u-1"]);
  });

  it("does not let a model on a few results lead, or set the bars for the rest", () => {
    // Measured far over everything on four results, and held to less than alpha-2 is (1.34
    // against 1.4): alpha-2 still leads, and the bar still counts down from it.
    const thin = entry("newbie", "new", 2.3, 1, { error: 0.48, benchmarks: 4 });
    const table: TiersFile = {
      ...file,
      method: { ...file.method, maxError: 0.5 },
      entries: [...file.entries.filter((e) => e.model !== "lucky"), thin],
    };
    // With the bar a step under newbie's 2.3 nothing else would stand at the frontier.
    const three = select(table, { level: 0, count: 3, random: seeded(5) }).picks;
    expect(three.map((e) => e.model).sort()).toEqual(["alpha-2", "beta-2", "newbie"]);
    expect(levelsOf(table).find((l) => l.entry.model === "gamma-2")?.level).toBe("frontier");
  });

  it("at weak, takes the entry that is under the floor, model by model's effort", () => {
    // beta-2 at low is under the floor here; as measured it is far over it.
    const table: TiersFile = {
      ...file,
      entries: [
        entry("beta-2", "beta", 1.58, 2),
        entry("beta-2", "beta", 0.6, 0.5, { effort: "low" }),
      ],
    };
    const picked = select(table, { level: "weak", random: seeded(1) }).picks;
    expect(picked.map((e) => `${e.model}@${e.effort}`)).toEqual(["beta-2@low"]);
  });

  it("says a pick is like one to avoid only when the pick made is", () => {
    const table: TiersFile = {
      ...file,
      entries: [
        entry("alpha-2", "alpha", 1.6, 1),
        entry("alpha-mini", "alpha", 1.5, 1),
        entry("beta-1", "beta", 1.5, 1),
        entry("beta-2", "beta", 1.5, 1),
      ],
    };
    const random = seeded(1);
    for (let i = 0; i < 30; i++) {
      const picked = select(table, { level: 2, count: 2, avoid: ["alpha-2"], random });
      const kin = picked.picks.some((e) => e.lab === "alpha");
      expect(picked.avoidIgnored).toBe(kin);
    }
  });

  it("weighs a model that costs next to nothing without dividing by nothing", () => {
    const table: TiersFile = {
      ...file,
      entries: [entry("free", "f", 1.5, 0), entry("dear", "d", 1.5, 5), entry("mid", "m", 1.5, 1)],
    };
    const share = perModel(standings(table, { level: 3, random: seeded(2) }, 300));
    expect(share["free"]).toBeGreaterThan(0.95);
  });

  it("between a model's efforts, compares one kind of price", () => {
    // `max` is priced per passed task (less than its price per task), `low` only per task.
    const table: TiersFile = {
      ...file,
      entries: [
        entry("alpha-2", "alpha", 1.6, 4, { effort: "max", successCost: 1 }),
        entry("alpha-2", "alpha", 1.5, 1.3, { effort: "low" }),
        entry("alpha-2", "alpha", 1.5, null, { effort: "unknown" }),
      ],
    };
    const rows = standings(table, { level: 3, random: seeded(2) }, 200);
    expect(rows.map((r) => r.effort)).toEqual(["low"]);
  });

  it("runs a model's cheaper effort when cost is left out of the weighing", () => {
    // beta-2 as measured (2x) is listed before beta-2 at low (0.5x): where both clear, low runs.
    const rows = standings(file, { level: 3, costPull: 0, random: seeded(4) }, 600);
    expect(rows.filter((s) => s.model === "beta-2").map((s) => s.effort)).toEqual(["low"]);
  });

  it("stands a model with its cheapest entry that clears", () => {
    const efforts = standings(file, { level: 2, random: seeded(2) }, 800);
    expect(efforts.find((s) => s.model === "beta-2")).toMatchObject({ effort: "low", cost: 0.5 });
  });

  it("takes a level by number or by name, and nothing else", () => {
    expect(LEVELS.map((name) => parseLevel(name))).toEqual([0, 1, 2, 3, 4]);
    expect([0, "3", "Cheap", 4].map(parseLevel)).toEqual([0, 3, 3, 4]);
    expect([5, -1, 1.5, "best", ""].map(parseLevel)).toEqual([null, null, null, null, null]);
    expect(() => select(file, { level: 7 })).toThrow(/frontier, strong, standard, cheap, weak/);
    expect(shares({ level: "standard" })).toEqual(shares({ level: 2 }));
  });

  it("stops at the floor: the last level does not reach a model under it", () => {
    // The floor is 1.0 and delta-1 is at 0.6, the cheapest thing in the table.
    expect(shares({ level: "cheap" })["delta-1"]).toBeUndefined();
    expect(Object.keys(shares({ level: "cheap" })).sort()).toEqual([
      "alpha-2",
      "alpha-mini",
      "beta-2",
      "gamma-2",
    ]);
  });

  it("goes under the floor only when asked for weak", () => {
    expect(shares({ level: "weak" })).toEqual({ "delta-1": 1 });
  });

  it("spaces the levels by one step when the table has no floor", () => {
    const floorless: TiersFile = { ...file, method: { ...file.method, floor: null } };
    // Bars 1.4, 1.2, 1.0 either way here: three steps of 0.2 under 1.6.
    const share = Object.fromEntries(
      standings(floorless, { level: 3, random: seeded(5) }, 600).map((s) => [s.model, s.share]),
    );
    expect(share["delta-1"]).toBeUndefined();
    expect(share["alpha-mini"]).toBeGreaterThan(0.3);
  });

  it("prefers the quicker models with fast, without forgetting what they cost", () => {
    const timed: TiersFile = {
      ...file,
      entries: [
        entry("slow", "a", 1.5, 1, { latency: 4 }),
        entry("quick", "b", 1.5, 1, { latency: 0.5 }),
        // Quicker still, at twenty times the price: a paid speed mode.
        entry("quickest-dear", "c", 1.5, 20, { latency: 0.4 }),
      ],
    };
    const of = (fast: boolean) =>
      Object.fromEntries(
        standings(timed, { level: "cheap", fast, random: seeded(3) }, 2000).map((s) => [
          s.model,
          s.share,
        ]),
      );
    expect(Math.abs((of(false)["slow"] ?? 0) - (of(false)["quick"] ?? 0))).toBeLessThan(0.08);
    expect(of(true)["quick"]).toBeGreaterThan(0.85);
    expect(of(true)["quickest-dear"] ?? 0).toBeLessThan(0.12);
    expect(of(true)["slow"] ?? 0).toBeLessThan(0.05);
  });

  it("gives several picks different labs while labs last", () => {
    const random = seeded(4);
    for (let i = 0; i < 50; i++) {
      const { picks } = select(file, { level: 2, count: 3, random });
      expect(new Set(picks.map((e) => e.lab)).size).toBe(3);
    }
    const four = select(file, { level: 2, count: 4, random });
    expect(four.picks).toHaveLength(4);
    expect(new Set(four.picks.map((e) => e.model)).size).toBe(4);
    expect(four).toMatchObject({ short: 0, alikeRepeated: true, avoidIgnored: false });
    expect(select(file, { level: 2, count: 9, random })).toMatchObject({ short: 5 });
    expect(select(file, { level: 2, count: 3, random })).toMatchObject({
      short: 0,
      alikeRepeated: false,
    });
  });

  it("passes over the lab of a model to avoid, unless no other lab is left", () => {
    const random = seeded(6);
    for (let i = 0; i < 100; i++) {
      const chosen = select(file, { level: 2, avoid: ["Alpha 2"], random });
      expect(chosen.picks[0]?.lab).not.toBe("alpha");
      expect(chosen.avoidIgnored).toBe(false);
    }
    const onlyAlpha = (e: TierEntry) => e.lab === "alpha";
    const only = select(file, { level: 2, avoid: ["alpha-2"], available: onlyAlpha, random });
    expect(only.picks[0]?.model).toBe("alpha-mini");
    expect(only.avoidIgnored).toBe(true);
  });

  it("takes two labs' models that measure alike for one, and never clears a lab's own", () => {
    // gamma-2 measures like alpha-2 though of another lab; alpha-mini measures
    // unlike alpha-2 and is still its lab's.
    const measured: TiersFile = {
      ...file,
      similarity: {
        models: ["alpha-2", "alpha-mini", "beta-2", "gamma-2"],
        rows: [[], [-0.3], [0, 0], [0.8, 0, 0]],
      },
    };
    const random = seeded(12);
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const chosen = select(measured, { level: 2, avoid: ["alpha-2"], random });
      seen.add(chosen.picks[0]?.model ?? "");
      expect(chosen.avoidIgnored).toBe(false);
    }
    expect([...seen]).toEqual(["beta-2"]);
    // Two picks are never the alike pair while an unlike model is left.
    for (let i = 0; i < 100; i++) {
      const { picks } = select(measured, { level: 2, count: 2, random });
      expect(picks.map((e) => e.model).sort()).not.toEqual(["alpha-2", "gamma-2"]);
    }
  });

  it("weighs by what a passed task costs where that is known", () => {
    const valued: TiersFile = {
      ...file,
      entries: [
        // Dear per task and cheap per passed one, against the reverse.
        entry("passes", "a", 1.5, 5, { successCost: 0.2 }),
        entry("fails", "b", 1.5, 0.2, { successCost: 5 }),
      ],
    };
    const share = Object.fromEntries(
      standings(valued, { level: "cheap", random: seeded(3) }, 1500).map((s) => [s.model, s.share]),
    );
    expect(share["passes"]).toBeGreaterThan(0.9);
  });

  it("counts levels down from the best of what is available", () => {
    const noAlpha = (e: TierEntry) => e.lab !== "alpha" && e.lab !== "beta";
    const share = Object.fromEntries(
      standings(file, { level: 0, available: noAlpha, random: seeded(8) }, 300).map((s) => [
        s.model,
        s.share,
      ]),
    );
    expect(share["gamma-2"]).toBe(1);
    expect(select(file, { level: 0, count: 2, available: () => false })).toEqual({
      picks: [],
      short: 2,
      avoidIgnored: false,
      alikeRepeated: false,
    });
  });

  describe("pricer", () => {
    const priced = (...entries: TierEntry[]): ((e: TierEntry) => number) =>
      pricer({ ...file, entries });

    it("reports the basis without changing the numeric price", () => {
      const bare = entry("alpha-2", "alpha", 1.5, null);
      const cases: Array<[TierEntry[], TierEntry, string, number]> = [];
      for (const cost of [0, -2, 2.27]) {
        const measured = { ...bare, cost };
        cases.push([[measured], measured, "measured", Math.max(cost, 1e-6)]);
        cases.push([[measured], bare, "model-dearest", Math.max(cost, 1e-6)]);
      }
      const success = { ...bare, cost: 2, successCost: 8 };
      cases.push([[success], success, "measured", 8]);
      cases.push([[success], bare, "model-dearest", 8]);
      cases.push([[success], { ...bare, model: "other" }, "median", 1]);
      const malformed = [null, undefined, NaN, Infinity, -Infinity].flatMap((cost) =>
        [null, undefined, NaN, Infinity, -Infinity].map((successCost) => ({
          ...bare,
          cost: cost as number | null,
          successCost: successCost as number | null,
        })),
      );
      for (const bad of malformed) {
        cases.push([malformed, bad, "median", 1]);
        cases.push([[...malformed, success], bad, "model-dearest", 8]);
        cases.push([[bad], { ...bad, cost: 2.27 }, "measured", 2.27]);
        cases.push([[bad], { ...bad, successCost: 3 }, "measured", 3]);
      }
      for (const [entries, target, basis, weighedCost] of cases) {
        const table = { ...file, entries };
        expect(pricerDetail(table)(target)).toEqual({ basis, weighedCost });
        expect(pricer(table)(target)).toBe(weighedCost);
      }
    });

    it("takes successCost over cost", () => {
      const both = entry("alpha-2", "alpha", 1.6, 8, { successCost: 3 });
      expect(priced(both)(both)).toBe(3);
      expect(ownCost(both)).toBe(3);
      const plain = entry("beta-2", "beta", 1.5, 2);
      expect(priced(plain)(plain)).toBe(2);
    });

    it("weighs an unpriced effort by its model's dearest price, successCost or cost", () => {
      const low = entry("alpha-2", "alpha", 1.2, 0.5, { effort: "low" });
      const max = entry("alpha-2", "alpha", 1.7, 1, { effort: "max", successCost: 9 });
      const bare = entry("alpha-2", "alpha", 1.5, null, { effort: "medium" });
      expect(priced(low, max, bare)(bare)).toBe(9);
      const costOnly = entry("alpha-2", "alpha", 1.7, 4, { effort: "max" });
      expect(priced(low, costOnly, bare)(bare)).toBe(4);
      expect(ownCost(bare)).toBeNull();
    });

    it("weighs a model with no price at all as the median, 1", () => {
      const bare = entry("delta-1", "delta", 0.6, null);
      expect(priced(bare, entry("alpha-2", "alpha", 1.6, 8))(bare)).toBe(1);
    });

    it("clamps a zero or negative price to 1e-6", () => {
      const zero = entry("alpha-2", "alpha", 1.6, 0);
      const negative = entry("beta-2", "beta", 1.5, -2);
      const price = priced(zero, negative);
      expect(price(zero)).toBe(1e-6);
      expect(price(negative)).toBe(1e-6);
      expect(ownCost(zero)).toBe(0);
    });

    it("takes no malformed price for one: undefined, NaN or Infinity", () => {
      // A hand-made HERDR_SWARM_TIERS is not checked: these are read as no price.
      const malformed = [undefined, Number.NaN, Number.POSITIVE_INFINITY].map((bad, i) =>
        entry("alpha-2", "alpha", 1.6, bad as unknown as number, { effort: `bad-${i}` }),
      );
      const good = entry("alpha-2", "alpha", 1.7, 4, { effort: "max" });
      const badSuccess = entry("alpha-2", "alpha", 1.5, 2, {
        effort: "low",
        successCost: Number.NaN,
      });
      const price = priced(...malformed, good, badSuccess);
      for (const e of malformed) {
        expect(ownCost(e)).toBeNull();
        expect(price(e)).toBe(4);
      }
      // A NaN successCost falls back to the entry's own cost.
      expect(ownCost(badSuccess)).toBe(2);
      expect(price(badSuccess)).toBe(2);
      expect(price(good)).toBe(4);
      // With nothing finite for the model, the median, not NaN.
      const alone = priced(...malformed);
      for (const e of malformed) expect(alone(e)).toBe(1);
      // And picks over such a table still draw between the models by finite weights.
      const mixed = { ...file, entries: [...malformed, good, entry("beta-2", "beta", 1.6, 2)] };
      const rows = standings(mixed, { level: "strong", random: seeded(3) }, 200);
      expect(rows.reduce((sum, row) => sum + row.share, 0)).toBeCloseTo(1);
      expect(new Set(rows.map((row) => row.model))).toEqual(new Set(["alpha-2", "beta-2"]));
    });
  });

  it("stands a model at its cheapest finite-priced effort when another's price is malformed", () => {
    // `high` is listed first: a NaN successCost taken for a price would order as neither
    // cheaper nor dearer, and the first entry would stand by default.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const high = entry("omega-1", "omega", 1.6, 1, {
        effort: "high",
        error: 0,
        successCost: bad,
      });
      const low = entry("omega-1", "omega", 1.5, 0.5, {
        effort: "low",
        error: 0,
        successCost: 0.4,
      });
      const exact: TiersFile = { ...file, entries: [high, low] };
      for (const seed of [1, 2, 3]) {
        const { picks } = select(exact, { level: "cheap", random: seeded(seed) });
        expect(picks.map((e) => e.effort)).toEqual(["low"]);
      }
    }
  });
});

describe("sources", () => {
  it("reads quoted CSV fields", () => {
    expect(parseCsv('a,b\r\n"x, ""y""","line\nbreak"\n\n1,2\n')).toEqual([
      { a: 'x, "y"', b: "line\nbreak" },
      { a: "1", b: "2" },
    ]);
  });

  it("takes the best row of a model and effort from an Epoch file, with its cost", () => {
    const csv = [
      "Model version,Agent,Accuracy mean,Release date,Cost per task,Organization",
      "gpt-6.2-astra_max,Codex,0.61,2026-11-17,4.5,OpenAI",
      "gpt-6.2-astra_max,Other,0.70,2026-11-17,9,OpenAI",
      "gpt-6.2-astra_low,Codex,0.40,2026-11-17,,OpenAI",
      ",Codex,0.9,2026-11-17,1,OpenAI",
    ].join("\n");
    const loaded = parseEpoch("epoch:t", csv);
    expect(loaded.observations).toEqual([
      { model: "gpt-6-2-astra", effort: "max", bench: "epoch:t", score: 0.7, cost: 9 },
      { model: "gpt-6-2-astra", effort: "low", bench: "epoch:t", score: 0.4 },
    ]);
    expect(loaded.released.get("gpt-6-2-astra")).toBe("2026-11-17");
    expect(loaded.labs.get("gpt-6-2-astra")).toBe("openai");
  });

  it("reads percentages as shares and skips a file that is neither", () => {
    expect(
      parseEpoch("p", "Model version,Score\na_high,55\nb_high,90").observations[0]?.score,
    ).toBe(0.55);
    expect(parseEpoch("elo", "Model version,Score\na_high,1510\nb_high,1320").observations).toEqual(
      [],
    );
    expect(parseEpoch("none", "Model version,Minutes\na_high,5").observations).toEqual([]);
    // Epoch says which model a version is; taken where the version is that name with more on it.
    expect(epochModel("gpt-5.5-pre-release", "GPT-5.5")).toBe("gpt-5-5");
    expect(epochModel("claude-opus-4-5-20251101-16k", "Claude Opus 4.5")).toBe("claude-opus-4-5");
    expect(epochModel("qwen3.8-max", "Qwen 3.8 Max")).toBe("qwen3-8-max");
    expect(epochModel("mistral-medium-2604", "Mistral Medium 3.5")).toBe("mistral-medium-2604");
    expect(epochModel("gpt-6-astra", undefined)).toBe("gpt-6-astra");
    const budgets =
      "Model version,Score\nopus-4-5-x-16k,40\nopus-4-5-x-32k,55\nopus-4-5-x-pre_high,70";
    const groups = new Map([
      ["opus-4-5-x-16k", "Opus 4.5 X"],
      ["opus-4-5-x-32k", "Opus 4.5 X"],
      ["opus-4-5-x-pre_high", "Opus 4.5 X"],
    ]);
    // Two thinking budgets of one model with no effort named are one unit, the better of them.
    expect(
      parseEpoch("b", budgets, undefined, groups).observations.map(
        (o) => `${o.model}|${o.effort} ${o.score}`,
      ),
    ).toEqual(["claude-opus-4-5-x|unknown 0.55", "claude-opus-4-5-x|high 0.7"]);
    // GPQA Diamond's header, and the column Epoch's metadata names where a file has several.
    const gpqa = "Model version,mean_score,Best score (across scorers)\na_high,0.1,0.8";
    expect(parseEpoch("gpqa", gpqa).observations[0]?.score).toBe(0.8);
    const apex = "Model version,Pass@1 score,Mean score\na_high,0.3,0.6";
    expect(parseEpoch("apex", apex).observations[0]?.score).toBe(0.3);
    expect(parseEpoch("apex", apex, "Mean score").observations[0]?.score).toBe(0.6);
    expect(parseEpoch("apex", apex, "Not there").observations[0]?.score).toBe(0.3);
  });

  it("reads BenchLM's per-model results, less what is reversed, restated or not a share", () => {
    const models = JSON.stringify({
      items: [
        {
          slug: "claude-opus-5-5",
          model: "Claude Opus 5.5",
          creator: "Anthropic",
          releaseDate: "2026-09-22",
          benchmarks: {
            coding: { swePro: 89.9, valsSweBench: 97 },
            agentic: { gdpvalAa: 1846, toolAvgTurns: 26.9, hallucination: 4, osWorld: 50 },
          },
        },
        {
          slug: "gpt-6.2-sol",
          model: "GPT-6.2 Sol",
          benchmarks: { coding: { swePro: 80, gdpvalAa: 90 } },
        },
        { slug: "no-results" },
      ],
    });
    const benchmarks = JSON.stringify({
      items: [
        { benchmarkKey: "hallucination", lowerIsBetter: true },
        { benchmarkKey: "swePro", lowerIsBetter: false },
      ],
    });
    const loaded = parseBenchlm(models, benchmarks);
    expect(loaded.observations).toEqual([
      { model: "claude-opus-5-5", effort: "unknown", bench: "benchlm:swePro", score: 0.899 },
      { model: "claude-opus-5-5", effort: "unknown", bench: "benchlm:osWorld", score: 0.5 },
      { model: "gpt-6-2-sol", effort: "unknown", bench: "benchlm:swePro", score: 0.8 },
    ]);
    expect(loaded.released.get("claude-opus-5-5")).toBe("2026-09-22");
    expect(loaded.names.get("gpt-6-2-sol")).toBe("GPT-6.2 Sol");
    expect(loaded.labs.get("claude-opus-5-5")).toBe("anthropic");
  });

  it("reads BenchLM's tables of a benchmark run at several efforts", () => {
    const page = [
      "# Claude Opus 5.5",
      "## Reasoning Benchmarks",
      "| Benchmark | Score | Who ran it | Source |",
      "| [ARC-AGI-2](/benchmarks/arc-agi-2) | 91.7% | Run by ARC-AGI-2 | x |",
      "## Scores by reasoning effort",
      "### [ARC-AGI-2](/benchmarks/arc-agi-2) (Semi-Private set)",
      "| Effort | Score | Cost per task |",
      "|---|---|---|",
      "| Low | 70.1% | $0.24 |",
      "| Max | 91.7% | $1,001.85 |",
      "| Turbo | 50% | $1 |",
      "### [Bug Hunt Bench](/benchmarks/bug-hunt-bench) (Claude Code)",
      "| Effort | Planted bugs fixed |",
      "| XHigh | 36.0 |",
      "### [Bug Hunt Bench](/benchmarks/bug-hunt-bench) (Codex)",
      "| XHigh | 12.0 |",
      "### [Elo](/benchmarks/elo)",
      "| High | 1500 |",
      "### [Cekura TTS](/voice-benchmarks/cekura-tts)",
      "| High | 80% | $1 |",
      "## Other Anthropic Models",
      "| High | 1% | $1 |",
    ].join("\n");
    const benchmarks = JSON.stringify({
      items: [
        { benchmarkKey: "arcAgi2", url: "https://benchlm.ai/benchmarks/arc-agi-2" },
        {
          benchmarkKey: "bug-hunt-bench",
          name: "Bug Hunt Bench",
          url: "https://benchlm.ai/benchmarks/bug-hunt-bench",
        },
        {
          benchmarkKey: "tb40",
          name: "Terminal-Bench 4.0",
          url: "https://benchlm.ai/benchmarks/terminal-bench",
        },
        {
          benchmarkKey: "tb41",
          name: "Terminal-Bench 4.1",
          url: "https://benchlm.ai/benchmarks/terminal-bench",
        },
      ],
    });
    // As the JSON is read: nothing where lower is better or that Vals publishes itself, and a
    // count is in range up to its own total, not up to 100.
    const more = JSON.stringify({
      items: [
        { benchmarkKey: "halluc", name: "Halluc", lowerIsBetter: true, url: "x/benchmarks/halluc" },
        { benchmarkKey: "valsTb", name: "Vals TB", url: "x/benchmarks/vals-tb" },
        {
          benchmarkKey: "bug-hunt-bench",
          name: "Bug Hunt Bench",
          url: "x/benchmarks/bug-hunt-bench",
        },
      ],
    });
    const odd = [
      "## Scores by reasoning effort",
      "### [Halluc](/benchmarks/halluc)",
      "| Low | 15% |",
      "### [Vals TB](/benchmarks/vals-tb)",
      "| Low | 50% |",
      "### [Bug Hunt Bench](/benchmarks/bug-hunt-bench)",
      "| Max | 103 |",
    ].join("\n");
    expect(parseBenchlmEfforts([{ slug: "m", text: odd }], more).observations).toEqual([
      { model: "m", effort: "max", bench: "benchlm:bug-hunt-bench", score: 103 / 105 },
    ]);
    // Two versions share a link: the heading names the one, and each is read under its own key.
    const versions = [
      "## Scores by reasoning effort",
      "### [Terminal-Bench 4.1](/benchmarks/terminal-bench)",
      "| XHigh | 53.3% | $2 |",
      "### [Terminal-Bench 4.0](/benchmarks/terminal-bench)",
      "| XHigh | 60% | $2 |",
      "### [Terminal-Bench 9](/benchmarks/terminal-bench)",
      "| XHigh | 1% | $2 |",
    ].join("\n");
    expect(
      parseBenchlmEfforts([{ slug: "m", text: versions }], benchmarks).observations.map(
        (o) => `${o.bench} ${o.score.toFixed(3)}`,
      ),
    ).toEqual(["benchlm:tb41 0.533", "benchlm:tb40 0.600", "benchlm:terminal-bench 0.010"]);
    const pages = [
      { slug: "claude-opus-5.5", text: page },
      { slug: "no-section", text: "# Nothing\n| High | 5% |" },
    ];
    expect(parseBenchlmEfforts(pages, benchmarks).observations).toEqual([
      {
        model: "claude-opus-5-5",
        effort: "low",
        bench: "benchlm:arcAgi2",
        score: 0.701,
        cost: 0.24,
      },
      {
        model: "claude-opus-5-5",
        effort: "max",
        bench: "benchlm:arcAgi2",
        score: 0.917,
        cost: 1001.85,
      },
      // A count of the 105 planted bugs, not a percentage; the second harness's table is not read.
      {
        model: "claude-opus-5-5",
        effort: "xhigh",
        bench: "benchlm:bug-hunt-bench",
        score: 36 / 105,
      },
    ]);
  });

  it("makes one observation of a cell a source lists twice, for every use of it", () => {
    const o = (score: number, more: Partial<Observation> = {}): Observation => ({
      model: "m",
      effort: "max",
      bench: "vals:tb4",
      score,
      ...more,
    });
    expect(
      distinct([
        o(0.4, { cost: 2 }),
        o(0.2),
        o(0.3, { cost: 4, latency: 10 }),
        { ...o(0.9), effort: "low" },
      ]),
    ).toEqual([
      {
        model: "m",
        effort: "max",
        bench: "vals:tb4",
        score: expect.closeTo(0.3, 9),
        cost: 3,
        latency: 10,
      },
      { model: "m", effort: "low", bench: "vals:tb4", score: 0.9 },
    ]);
  });

  it("drops what falls short until nothing more does", () => {
    const table: Table = new Map();
    // Three models on a, b, c. `side` is taken by them and by three models with nothing else:
    // those go for too few benchmarks, and `side` is then no thinner than the rest.
    for (const m of ["m0", "m1", "m2"])
      table.set(`${m}|unknown`, new Map(["a", "b", "c", "side"].map((b) => [b, Number(m[1])])));
    for (const m of ["x0", "x1", "x2"]) table.set(`${m}|unknown`, new Map([["side", 1]]));
    // `lone` is taken by m0 and two models with nothing else: once they go, one model is left.
    table.get("m0|unknown")?.set("lone", 3);
    for (const m of ["y0", "y1"]) table.set(`${m}|unknown`, new Map([["lone", 1]]));
    const fit = fitFactor(table, { minUnits: 3, minBenches: 3, scaled: true });
    expect([...fit.score.keys()].sort()).toEqual(["m0|unknown", "m1|unknown", "m2|unknown"]);
    expect(fit.loading.has("side")).toBe(true);
    expect(fit.loading.has("lone")).toBe(false);
  });

  it("does not let a benchmark few models took at many efforts into the fit", () => {
    const table: Table = new Map();
    // Eight models on four benchmarks, and a fifth that two of them took at four efforts each.
    for (let m = 0; m < 8; m++)
      table.set(`m${m}|unknown`, new Map(["a", "b", "c", "d"].map((b) => [b, m + (m % 2)])));
    for (const model of ["m0", "m1"])
      for (const [i, effort] of ["low", "medium", "high", "max"].entries())
        table.set(
          `${model}|${effort}`,
          new Map([...["a", "b", "c", "d"].map((b): [string, number] => [b, i]), ["few", i * 3]]),
        );
    expect(modelsPer(table).get("few")).toBe(2);
    const fit = fitFactor(table, { minUnits: 3, minBenches: 4, scaled: true });
    expect(fit.loading.has("a")).toBe(true);
    expect(fit.loading.has("few")).toBe(false);
  });

  it("reads Terminal-Bench's rows out of its page data: best agent per model and effort", () => {
    const row = (agent: string, model: string, effort: string, metrics: object) => ({
      metadata: {
        date: "2026-11-17",
        agent_display: { label: agent },
        model_display: { label: model },
        model_org: { label: "OpenAI" },
        reasoning_effort: effort,
      },
      metrics,
    });
    const rows = [
      row("Codex", "GPT-6.2 Sol", "max", {
        accuracy: 61.5,
        n_trials: 100,
        total_cost_usd: 250,
        avg_trial_duration_sec: 1214,
      }),
      row("Other [x]", "GPT-6.2 Sol", "max", { accuracy: 50, n_trials: 100, total_cost_usd: 900 }),
      row("Codex", "GPT-6.2 Sol", "low", {
        accuracy: 40,
        n_trials: 100,
        total_cost_usd: 50,
        avg_trial_duration_sec: 123,
      }),
      row("Codex", "No Score", "max", {}),
    ];
    const html = `<script>self.__next_f.push([1,"x:${JSON.stringify({
      title: "t",
      rows,
      after: [1],
    })
      .replaceAll("\\", "\\\\")
      .replaceAll('"', '\\"')}"])</script>`;
    const loaded = parseTbench(html);
    expect(loaded.observations).toEqual([
      {
        model: "gpt-6-2-sol",
        effort: "max",
        bench: "tbench:terminal-bench",
        score: 0.615,
        cost: 2.5,
        latency: 1214,
      },
      // Two minutes a trial is a reporting fault: the score and the cost stay, the time goes.
      {
        model: "gpt-6-2-sol",
        effort: "low",
        bench: "tbench:terminal-bench",
        score: 0.4,
        cost: 0.5,
      },
    ]);
    expect(loaded.labs.get("gpt-6-2-sol")).toBe("openai");
    expect(loaded.released.size).toBe(0);
    expect(parseTbench("<p>nothing</p>").observations).toEqual([]);
  });

  it("joins LiveBench's scores to its seconds per task", () => {
    const table = "model,coding,long_agentic\nclaude-opus-5.5,87.1,72.8\ngpt-6-astra-high,80,\n";
    const times = "model,coding,n_coding,long_agentic\nclaude-opus-5.5,1219.8,24,10374\n";
    expect(parseLivebench(table, times).observations).toEqual([
      {
        model: "claude-opus-5-5",
        effort: "unknown",
        bench: "livebench:coding",
        score: 0.871,
        latency: 1219.8,
      },
      {
        model: "claude-opus-5-5",
        effort: "unknown",
        bench: "livebench:long_agentic",
        score: 0.728,
        latency: 10374,
      },
      { model: "gpt-6-astra", effort: "high", bench: "livebench:coding", score: 0.8 },
    ]);
    // A key the minifier left bare is read as a quoted one is.
    expect(
      parseLivebench(
        "model,coding\nhy4,50\n",
        "model,coding\n",
        'x={hy4:{displayName:"Hy4",effort:"max"}}',
      ).observations[0]?.effort,
    ).toBe("max");
    // The page's script says what each model ran at; the CSV's ids are bare.
    const script =
      'x={"claude-opus-5.5":{displayName:"Claude Opus 5.5 (xhigh)",organization:"Anthropic",effort:"xhigh",reasoner:!0,notes:["a {b} c"]},"other":{displayName:"Other",url:"u"}}';
    expect(parseLivebench(table, times, script).observations.map((o) => o.effort)).toEqual([
      "xhigh",
      "xhigh",
      "high",
    ]);
  });

  it("reads the results out of a Vals page's island props", () => {
    const tag = (n: unknown): unknown =>
      Array.isArray(n)
        ? [1, n.map(tag)]
        : n && typeof n === "object"
          ? [0, Object.fromEntries(Object.entries(n).map(([k, v]) => [k, tag(v)]))]
          : [0, n];
    const props = (
      tag({
        title: "accuracy table",
        tasks: {
          overall: {
            "openai/gpt-6.2-sol": {
              accuracy: 60.5,
              cost_per_test: 1.1,
              latency: 1400,
              reasoning_effort: "Max",
            },
            "anthropic/claude-opus-5-5": {
              accuracy: 65,
              cost_per_test: null,
              compute_effort: "0.99",
            },
            "x/broken": { latency: 3 },
          },
        },
      }) as [number, unknown]
    )[1];
    const html = `<astro-island props="{&quot;a&quot;:[0,1]}"></astro-island><astro-island props="${JSON.stringify(
      props,
    ).replace(/"/g, "&quot;")}"></astro-island>`;
    expect(parseVals("tb", html).observations).toEqual([
      {
        model: "gpt-6-2-sol",
        effort: "max",
        bench: "vals:tb",
        score: 0.605,
        cost: 1.1,
        latency: 1400,
      },
      { model: "claude-opus-5-5", effort: "unknown", bench: "vals:tb", score: 0.65 },
    ]);
    expect(parseVals("tb", "<p>no table</p>").observations).toEqual([]);

    // A model listed again with an effort on its name is that model at that effort, and the
    // plain row beside it was then not the top run. A model whose name ends so is left alone.
    const island = (overall: object): string =>
      `<astro-island props="${JSON.stringify(
        (tag({ title: "accuracy table", tasks: { overall } }) as [number, unknown])[1],
      ).replace(/"/g, "&quot;")}"></astro-island>`;
    const twice = parseVals(
      "tb4",
      island({
        "meta/muse_spark_1_3": { accuracy: 10.606 },
        "meta/muse_spark_1_3_max": { accuracy: 24.747 },
        "alibaba/qwen3.8-max": { accuracy: 30 },
      }),
    );
    expect(twice.observations).toEqual([
      {
        model: "muse-spark-1-3",
        effort: "unknown",
        unpinned: true,
        bench: "vals:tb4",
        score: 0.10606,
      },
      { model: "muse-spark-1-3", effort: "max", bench: "vals:tb4", score: 0.24747 },
      { model: "qwen3-8-max", effort: "unknown", bench: "vals:tb4", score: 0.3 },
    ]);
    expect(twice.names.get("muse-spark-1-3")).toBe("muse_spark_1_3");
    // A model named `…-max` beside the one it is not a run of; shares, not percentages; and a
    // setting given in words that are no effort here is not the highest setting either.
    const odd = parseVals(
      "tb",
      island({
        "openai/gpt-5.1-codex": { accuracy: 0.5 },
        "openai/gpt-5.1-codex-max": { accuracy: 0.6, reasoning_effort: "off" },
      }),
    ).observations;
    expect(odd).toEqual([
      { model: "gpt-5-1-codex", effort: "unknown", bench: "vals:tb", score: 0.5 },
      {
        model: "gpt-5-1-codex-max",
        effort: "unknown",
        unpinned: true,
        bench: "vals:tb",
        score: 0.6,
      },
    ]);
  });

  it("does not take the end of a model's own name for an effort", () => {
    expect(nameEffort("qwen4-max")).toEqual({ name: "qwen4-max", effort: "unknown" });
    expect(nameEffort("gpt-5.1-codex-max")).toEqual({
      name: "gpt-5.1-codex-max",
      effort: "unknown",
    });
    expect(nameEffort("gpt-5.1-codex-max-high")).toEqual({
      name: "gpt-5.1-codex-max",
      effort: "high",
    });
    expect(nameEffort("claude-opus-5-5-max")).toEqual({ name: "claude-opus-5-5", effort: "max" });
    // LiveBench: the script's word comes before a name's tail.
    const lb = parseLivebench(
      "model,coding\nqwen4-max,50\ngpt-6-astra-high,60\n",
      "model,coding\n",
      'x={"qwen4-max":{displayName:"Qwen4 Max",effort:"xhigh"}}',
    ).observations;
    expect(lb.map((o) => `${o.model}|${o.effort}`)).toEqual([
      "qwen4-max|xhigh",
      "gpt-6-astra|high",
    ]);
    // Epoch: a cell that is only a sign is empty, and a percent sign is a percentage however small.
    expect(
      parseEpoch("e", "Model version,Score\na_high,%\nb_high,0.5%\nc_high,0.8%").observations,
    ).toEqual([
      { model: "b", effort: "high", bench: "e", score: 0.005 },
      { model: "c", effort: "high", bench: "e", score: 0.008 },
    ]);
  });

  it("takes an effort off a name however a leaderboard writes it", () => {
    expect(nameEffort("Opus 5 [high]")).toEqual({ name: "Opus 5", effort: "high" });
    expect(nameEffort("Claude Fable 5.2 (Max)")).toEqual({
      name: "Claude Fable 5.2",
      effort: "max",
    });
    expect(nameEffort("gpt-5.5-2026-04-23-xhigh")).toEqual({
      name: "gpt-5.5-2026-04-23",
      effort: "xhigh",
    });
    expect(nameEffort("Qwen 3.6 Max (preview)")).toEqual({
      name: "Qwen 3.6 Max (preview)",
      effort: "unknown",
    });
    expect(nameEffort("glm-5.3")).toEqual({ name: "glm-5.3", effort: "unknown" });
  });

  it("reads an Arena board as it is, turned over when rank 1 is the lowest", () => {
    const rating = JSON.stringify([
      { model_name: "Gemini 4 Carbon (High)", organization: "google", rating: 1538.9, rank: 1 },
      { model_name: "GLM-5.3", organization: "zai", rating: 1400, rank: 2 },
      { model_name: "No Rank", rating: 1500 },
    ]);
    const board = parseArena("text", "overall", rating);
    expect(board.observations).toEqual([
      {
        model: "gemini-4-carbon",
        effort: "high",
        bench: "arena:text-overall",
        score: 1538.9,
        raw: true,
      },
      { model: "glm-5-3", effort: "unknown", bench: "arena:text-overall", score: 1400, raw: true },
    ]);
    expect(board.labs.get("glm-5-3")).toBe("zhipu");
    const faults = JSON.stringify([
      { model_name: "A One", score: 0.01, rank: 1, cost_per_task_p50: 3 },
      { model_name: "B Two", score: 0.2, rank: 2 },
    ]);
    expect(parseArena("agent_tool_hallucination", "overall", faults).observations).toEqual([
      {
        model: "a-one",
        effort: "unknown",
        bench: "arena:agent_tool_hallucination-overall",
        score: -0.01,
        raw: true,
        cost: 3,
      },
      {
        model: "b-two",
        effort: "unknown",
        bench: "arena:agent_tool_hallucination-overall",
        score: -0.2,
        raw: true,
      },
    ]);
    expect(parseArena("text", "overall", "not json").observations).toEqual([]);
  });

  it("reads SWE-rebench's items at each one's whole window, models only", () => {
    const item = (modelName: string, type: string, rate: number) => ({
      modelId: `${modelName}__tools`,
      modelName,
      release: { date: "2026-07-24" },
      taskRangeTimestamp: { from: 10, to: 30 },
      meta: { developer: "anthropic", instance_type: type },
      rangeStats: {
        all: {
          "10:20": { resolvedRate: 100, instanceCosts: 9 },
          "10:30": { resolvedRate: rate, instanceCosts: 5.4 },
        },
      },
    });
    const data = {
      problems: [{ a: "]" }],
      items: [item("Opus 5 [high]", "model", 62.5), item("Cursor", "agent", 70)],
    };
    const html = `<script>self.__next_f.push([1,"${JSON.stringify(data).slice(1, -1).replaceAll('"', '\\"')}"])</script>`;
    const loaded = parseRebench(html);
    expect(loaded.observations).toEqual([
      {
        model: "claude-opus-5",
        effort: "high",
        bench: "rebench:swe-rebench",
        score: 0.625,
        cost: 5.4,
      },
    ]);
    expect(loaded.released.get("claude-opus-5")).toBe("2026-07-24");
    expect(loaded.labs.get("claude-opus-5")).toBe("anthropic");
    expect(parseRebench("<p>moved</p>").observations).toEqual([]);
  });

  it("takes the best provider's run of each model from OpenRouter's export", () => {
    const row = (provider: string, accuracy: number, ms: number) => ({
      benchmark: "gpqa_diamond",
      model_slug: "openai/gpt-oss-120b",
      provider_name: provider,
      accuracy,
      avg_cost_per_task_usd: 0.01,
      avg_duration_per_task_ms: ms,
    });
    const json = JSON.stringify({ rows: [row("Cerebras", 0.59, 11300), row("Groq", 0.77, 63800)] });
    const loaded = parseOpenrouter(json);
    expect(loaded.observations).toEqual([
      {
        model: "gpt-oss-120b",
        effort: "unknown",
        bench: "openrouter:gpqa_diamond",
        score: 0.77,
        cost: 0.01,
        latency: 63.8,
      },
    ]);
    expect(loaded.labs.get("gpt-oss-120b")).toBe("openai");
    expect(parseOpenrouter("{}").observations).toEqual([]);
  });

  it("reads a tau-bench submission per domain, and no custom agent's", () => {
    const submission = {
      model_name: "Claude Opus 4.7",
      model_organization: "Anthropic",
      submission_type: "standard",
      reasoning_effort: "max",
      results: {
        airline: null,
        banking_knowledge: { pass_1: 40.2, cost: null },
        retail: { pass_1: 80, cost: 0.4 },
      },
      model_release: { release_date: "2026-04-16" },
    };
    const loaded = parseTau(JSON.stringify(submission));
    expect(loaded.observations).toEqual([
      { model: "claude-opus-4-7", effort: "max", bench: "tau:tau-banking_knowledge", score: 0.402 },
      { model: "claude-opus-4-7", effort: "max", bench: "tau:tau-retail", score: 0.8, cost: 0.4 },
    ]);
    expect(loaded.released.get("claude-opus-4-7")).toBe("2026-04-16");
    expect(
      parseTau(JSON.stringify({ ...submission, submission_type: "custom" })).observations,
    ).toEqual([]);
    expect(familyOf("tau:tau-retail")).toBe("tau");
  });

  it("reads the three small leaderboards", () => {
    const vectara = [
      "|Model|Hallucination Rate|Factual Consistency Rate|Answer Rate|",
      "|----|----:|----:|----:|",
      "|openai/gpt-5.4-nano-2026-03-17|3.1 %|96.9 %|100.0 %|",
      "not a row",
    ].join("\n");
    expect(parseVectara(vectara).observations).toEqual([
      { model: "gpt-5-4-nano", effort: "unknown", bench: "vectara:hallucination", score: 0.969 },
    ]);
    const mazur = "rank,llm,thurstone_rating\n1,claude-opus-5-xhigh,4.16\n2,glm-5.3,3.47\n";
    expect(parseMazur(mazur).observations).toEqual([
      { model: "claude-opus-5", effort: "xhigh", bench: "mazur:writing", score: 4.16, raw: true },
      { model: "glm-5-3", effort: "unknown", bench: "mazur:writing", score: 3.47, raw: true },
    ]);
    const simple = `const leaderboardData = [
      { rank: "-", model: "Highest Human Score*", score: "95.4%", organization: "" },
      { rank: "1st", model: "Claude Fable 5.2", score: "75%", organization: "Anthropic", dateAdded: "2026-11-10" },
    ];`;
    const loaded = parseSimplebench(simple);
    expect(loaded.observations).toEqual([
      {
        model: "claude-fable-5-2",
        effort: "unknown",
        bench: "simplebench:simplebench",
        score: 0.75,
      },
    ]);
    expect(loaded.labs.get("claude-fable-5-2")).toBe("anthropic");
  });

  it("keeps SWE-rebench apart from the SWE-bench family", () => {
    expect(familyOf("rebench:swe-rebench")).toBe("swerebench");
    expect(familyOf("benchlm:sweRebench")).toBe("swerebench");
    expect(familyOf("benchlm:sweVerified")).toBe("swebench");
  });

  it("gives an unstated effort the level the source ran at, where the source says", () => {
    const row = (bench: string, model: string, effort = "unknown"): Observation => ({
      model,
      effort,
      bench,
      score: 0.5,
    });
    const pinned = (bench: string, model: string, effort?: string) =>
      pinEffort(row(bench, model, effort)).effort;
    // Vals runs a model at its highest setting, and Gemini with none set.
    expect(pinned("vals:swebench", "claude-opus-5-5")).toBe("max");
    expect(pinned("vals:swebench", "gemini-4-neon")).toBe("high");
    expect(pinned("vals:swebench", "gemini-4-carbon")).toBe("medium");
    // A LiveBench row its script names no effort for ran with none set: the API's own level.
    expect(pinned("livebench:coding", "claude-fable-5-2")).toBe("high");
    // OpenRouter's export has no effort field and its harness can set one per run: not known.
    expect(pinned("openrouter:gpqa_diamond", "claude-opus-5-5")).toBe("unknown");
    // A row its source ran beside a named top-effort run of the same model was not at the top.
    expect(pinEffort({ ...row("vals:tb4", "muse-spark-1-3"), unpinned: true }).effort).toBe(
      "unknown",
    );
    // No documented default, a source that does not say, a model not in the table, a stated effort: left alone.
    expect(pinned("livebench:coding", "gpt-6-2-astra")).toBe("unknown");
    expect(pinned("vals:swebench", "gpt-6-2-astra")).toBe("max");
    expect(pinned("benchlm:swePro", "claude-opus-5-5")).toBe("unknown");
    expect(pinned("vals:swebench", "some-new-model")).toBe("unknown");
    expect(pinned("vals:swebench", "claude-opus-5-5", "low")).toBe("low");
    expect(Object.values(DEFAULTS).every((d) => d.api !== "unknown" && d.top !== "unknown")).toBe(
      true,
    );
    // Not a model, limited to vetted organisations, or never shipped: none is in the table.
    for (const model of [
      "sakana-fugu-ultra",
      "claude-mythos-5-2",
      "gpt-6-cyber",
      "gpt-5-5-pre-release",
    ])
      expect(unrunnable(model)).toBe(true);
    for (const model of ["claude-fable-5-2", "gpt-6-2-astra", "cyberagent-calm3"])
      expect(unrunnable(model)).toBe(false);
  });
});

describe("loadSources", () => {
  it("counts the files each source was read from, and reads no submission outside its cache", () => {
    const root = mkdtempSync(path.join(tmpdir(), "tiers-cache-"));
    try {
      const cache = path.join(root, "cache");
      const put = (file: string, body: unknown): void => {
        mkdirSync(path.dirname(path.join(cache, file)), { recursive: true });
        writeFileSync(
          path.join(cache, file),
          typeof body === "string" ? body : JSON.stringify(body),
        );
      };
      const submission = (model: string) => ({
        model_name: model,
        submission_type: "standard",
        reasoning_effort: "max",
        results: { retail: { pass_1: 80, cost: 0.4 } },
      });
      // The manifest is someone else's: an id that climbs out of the cache names a file here.
      put("../outside.json", submission("Outside"));
      put("tau/manifest.json", { submissions: ["one", "two", "../../outside", "gone"] });
      put("tau/one.json", submission("One"));
      put("tau/two.json", submission("Two"));
      const page = (score: number): string =>
        `## Scores by reasoning effort\n### [B](/benchmarks/b)\n| High | ${score}% | $1 |\n`;
      put("benchlm/benchmarks.json", {
        items: [{ benchmarkKey: "b", name: "B", url: "x/benchmarks/b" }],
      });
      put("benchlm/models.json", {
        items: [
          // No date here must not undo the date another source gave the model.
          {
            slug: "alpha",
            model: "Alpha",
            releaseDate: "",
            benchmarks: { coding: { b: 50, c: 60 } },
          },
        ],
      });
      put("benchlm/models/alpha.md", page(50));
      put("benchlm/models/beta.md", page(40));
      put("benchlm/models/gamma.md", "# no tables");
      // Epoch marks who can run a model: one it calls unreleased is in no source's results.
      put(
        "epoch/model_metadata.csv",
        "model_version,model_group,date,accessibility\nbeta,Beta,2026-01-01,Unreleased\nalpha,Alpha,2026-02-02,API access\nalpha-pre-release,Alpha,2026-01-15,Unreleased\n",
      );
      const loaded = loadSources(cache);
      expect(loaded.released.get("alpha")).toBe("2026-02-02");
      // A file that is not what its parser takes costs its source, not the build.
      put("tau/manifest.json", "<html>502</html>");
      put("openrouter/leaderboard.json", "<html>502</html>");
      rmSync(path.join(cache, "benchlm", "benchmarks.json"));
      const partly = loadSources(cache);
      expect(partly.files).toMatchObject({ tau: 0, benchlm: 0, openrouter: 0 });
      put("benchlm/benchmarks.json", {
        items: [{ benchmarkKey: "b", name: "B", url: "x/benchmarks/b" }],
      });
      put("tau/manifest.json", { submissions: ["one", "two", "../../outside", "gone"] });
      expect(loaded.observations.map((o) => o.model).sort()).toEqual([
        "alpha",
        "alpha",
        "one",
        "two",
      ]);
      // Two submissions; the JSON and the two pages that gave a table. One page fewer shows.
      expect(loaded.files).toMatchObject({ tau: 2, benchlm: 3 });
      rmSync(path.join(cache, "benchlm", "models", "beta.md"));
      expect(loadSources(cache).files["benchlm"]).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the committed table", () => {
  const file = JSON.parse(
    readFileSync(path.join(import.meta.dirname, "..", "data", "tiers.json"), "utf8"),
  ) as TiersFile;

  it("is one a level can be picked from", () => {
    const keys = file.entries.map((e) => `${e.model}|${e.effort}`);
    expect(new Set(keys).size).toBe(keys.length);
    // Every key is in the one spelling, and nothing nobody can run is in it.
    expect(file.entries.filter((e) => modelKey(e.model) !== e.model).map((e) => e.model)).toEqual(
      [],
    );
    expect(file.entries.filter((e) => unrunnable(e.model))).toEqual([]);
    const usable = file.entries.filter((e) => e.error !== null && e.error <= file.method.maxError);
    expect(usable.length).toBeGreaterThan(200);
    expect(file.method.floor).not.toBeNull();
    for (const level of LEVELS) {
      const picked = select(file, { level, count: 3, random: seeded(1) });
      expect(picked.picks.length, level).toBe(3);
      expect(new Set(picked.picks.map((e) => e.model)).size, level).toBe(3);
      // Do not pin the exact count of distinct labs against deterministic `levelsOf(file)`:
      // `select` draws ability with error, limits `frontier` to `held` entries, and avoids
      // alike models rather than strictly matching `levelsOf` lab counts.
      if (!picked.alikeRepeated) {
        expect(new Set(picked.picks.map((e) => e.lab)).size, level).toBeGreaterThan(1);
      }
    }
    // Every source that was read is named, with what it gave.
    expect(file.sources.filter((s) => s.files === 0).map((s) => s.name)).toEqual([]);
  });

  it("is checked by name against the one before it under --strict", () => {
    const before = file.sources;
    const files = Object.fromEntries(Object.keys(SOURCES).map((id, i) => [id, before[i]!.files]));
    expect(shortSources(before, files)).toEqual([]);
    expect(shortSources(before, { ...files, benchlm: 2, tau: 0 })).toEqual([
      `BenchLM 2 of ${files["benchlm"]}`,
      `tau-bench 0 of ${files["tau"]}`,
    ]);
    // A source no longer in SOURCES, or one new to it, shifts nothing.
    const without = before.filter((s) => s.name !== "BenchLM");
    expect(shortSources([{ ...before[0]!, name: "Gone", files: 99 }, ...without], files)).toEqual(
      [],
    );
  });
});

describe("script/tiers", () => {
  /** `src/tiers` copied under a folder with a space in its name, and run from there. */
  const run = (args: string[]): { status: number | null; stderr: string; out: string } => {
    const root = mkdtempSync(path.join(tmpdir(), "tiers build "));
    try {
      cpSync(path.join(import.meta.dirname, "..", "src", "tiers"), path.join(root, "tiers"), {
        recursive: true,
      });
      const out = path.join(root, "tiers.json");
      writeFileSync(out, "as it was");
      const done = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          path.join(root, "tiers", "build.ts"),
          "--offline",
          "--cache",
          path.join(root, "cache"),
          "--out",
          out,
          ...args,
        ],
        { encoding: "utf8" },
      );
      return { status: done.status, stderr: done.stderr, out: readFileSync(out, "utf8") };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("runs from a path with a space in it, and writes no table it could not pick from", () => {
    // It ran (a path with a space once skipped the whole build, exit 0) and found nothing to fit.
    const empty = run([]);
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("entries that can be picked");
    expect(empty.out).toBe("as it was");
    // No bootstrap rounds would leave every entry without an error, and so never picked.
    for (const rounds of ["0", "abc", "3.5"]) {
      const refused = run(["--bootstrap", rounds]);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("--bootstrap must be a whole number of at least 20");
      expect(refused.out).toBe("as it was");
    }
    expect(run(["--floor-share", "2"]).stderr).toContain("--floor-share must be between 0 and 1");
  }, 30_000);
});
