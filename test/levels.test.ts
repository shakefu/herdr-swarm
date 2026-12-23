import { describe, expect, it } from "vitest";

import type { AgentCache } from "../src/agents.ts";
import {
  effortFor,
  formatLimits,
  formatRunnable,
  formatRuns,
  namedModels,
  offersOf,
  pickRuns,
  runnable,
  tableModel,
  type PickRequest,
  type Run,
  type Runnable,
} from "../src/levels.ts";
import type { TierEntry, TiersFile } from "../src/tiers/build.ts";
import { seeded } from "../src/tiers/fit.ts";
import { parseLevel } from "../src/tiers/select.ts";

const entry = (
  model: string,
  lab: string,
  effort: string,
  ability: number,
  cost: number | null = 1,
): TierEntry => ({
  model,
  name: model,
  lab,
  effort,
  ability,
  error: 0.1,
  cost,
  successCost: null,
  latency: null,
  coding: null,
  benchmarks: 30,
  released: "2026-10-01",
});

const file: TiersFile = {
  generated: "2026-12-11",
  sources: [],
  method: {
    since: "2025-06-01",
    bootstrap: 100,
    floor: 0.4,
    floorShare: 0.15,
    step: 0.2,
    maxError: 0.2,
  },
  entries: [
    entry("claude-opus-5-5", "anthropic", "max", 1.6, 8),
    entry("claude-opus-5-5", "anthropic", "unknown", 1.5, null),
    entry("claude-opus-5-5", "anthropic", "low", 0.9, 0.5),
    entry("gpt-6-1-sol", "openai", "unknown", 1.2, 2),
    entry("glm-5-3", "zhipu", "unknown", 0.8, 0.2),
    entry("kimi-k3-1-pro", "moonshot", "max", 1.0, 0.4),
    entry("claude-4-1-opus", "anthropic", "unknown", 0.1, 1),
  ],
  similarity: { models: [], rows: [] },
};

const cache = (agent: string, models: Array<[string, string]>, efforts: string[]): AgentCache => ({
  agent,
  version: null,
  at: 0,
  config: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      current: models[0]?.[0] ?? "",
      options: models.map(([value, name]) => ({ value, name })),
    },
    ...(efforts.length
      ? [
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select" as const,
            current: efforts[0] ?? "",
            options: efforts.map((value) => ({ value, name: value })),
          },
        ]
      : []),
  ],
});

const caches = [
  cache(
    "claude-acp",
    [
      ["default", "Default (recommended)"],
      ["opus", "Opus 5.5"],
    ],
    ["default", "low", "medium", "high", "max"],
  ),
  cache("codex-acp", [["gpt-6.1-sol", "GPT-6.1 Sol"]], ["low", "medium", "high"]),
  cache("kimi", [["kimi-code/k3.1-pro", "K3.1 Pro"]], ["low", "high"]),
  cache(
    "opencode",
    [
      ["zai-coding-plan/glm-5.3", "Z.AI/GLM 5.3"],
      ["openrouter/anthropic/claude-opus-5.5", "OpenRouter/Claude Opus 5.5"],
      ["openrouter/zhipu/glm-5.3:free", "OpenRouter/GLM 5.3 (free)"],
    ],
    [],
  ),
];

describe("levels", () => {
  const known = new Set(file.entries.map((e) => e.model));

  it("finds the table's model under an agent's spelling of it", () => {
    expect(tableModel({ value: "gpt-6.1-sol" }, known)).toBe("gpt-6-1-sol");
    // Mistral's x.0 is its x; a table from before that keeps its own `-0` entry.
    const mistral = new Set(["mistral-large-4", "mistral-5-flash", "glm-5"]);
    expect(tableModel({ value: "mistral-large-4.0" }, mistral)).toBe("mistral-large-4");
    expect(tableModel({ value: "x", name: "Large 4.0" }, mistral)).toBe("mistral-large-4");
    expect(tableModel({ value: "x", name: "Flash 5.0" }, mistral)).toBeNull();
    const old = new Set([...mistral, "mistral-large-4-0"]);
    expect(tableModel({ value: "mistral-large-4.0" }, old)).toBe("mistral-large-4-0");
    expect(tableModel({ value: "mistral-large-4" }, old)).toBe("mistral-large-4");
    expect(tableModel({ value: "x", name: "Large 4.0" }, old)).toBe("mistral-large-4-0");
    expect(tableModel({ value: "zai-coding-plan/glm-5.3" }, known)).toBe("glm-5-3");
    expect(tableModel({ value: "openrouter/zhipu/glm-5.3:free" }, known)).toBe("glm-5-3");
    // An alias is a word many keys end in: its name says which model it is.
    expect(tableModel({ value: "opus", name: "Opus 5.5" }, known)).toBe("claude-opus-5-5");
    expect(tableModel({ value: "opus" }, known)).toBeNull();
    expect(tableModel({ value: "kimi-code/k3.1-pro", name: "K3.1 Pro" }, known)).toBe(
      "kimi-k3-1-pro",
    );
    expect(tableModel({ value: "default", name: "Default (recommended)" }, known)).toBeNull();
    // Two keys ending alike match neither.
    expect(tableModel({ value: "pro-1" }, new Set(["a-pro-1", "b-pro-1"]))).toBeNull();
    // An Ollama size tag (`model:31b`) keeps its family, never matching an unrelated `-31b` model.
    expect(tableModel({ value: "ollama/qwen3:31b" }, new Set(["gemma-4-31b"]))).toBeNull();
    expect(tableModel({ value: "ollama/qwen3:31b" }, new Set(["qwen3-31b"]))).toBe("qwen3-31b");
  });

  const offers = offersOf(file, caches);

  it("lists what each agent offers that the table knows, and whether through a reseller", () => {
    expect(offers.map((o) => [o.agent, o.value, o.model, o.direct])).toEqual([
      ["claude-acp", "opus", "claude-opus-5-5", true],
      ["codex-acp", "gpt-6.1-sol", "gpt-6-1-sol", true],
      ["kimi", "kimi-code/k3.1-pro", "kimi-k3-1-pro", true],
      ["opencode", "zai-coding-plan/glm-5.3", "glm-5-3", true],
      ["opencode", "openrouter/anthropic/claude-opus-5.5", "claude-opus-5-5", false],
      ["opencode", "openrouter/zhipu/glm-5.3:free", "glm-5-3", false],
    ]);
  });

  it("keeps a plan's offer of a model that a reseller's offer is listed before", () => {
    const first = cache(
      "opencode",
      [
        ["openrouter/zhipu/glm-5.3", "OpenRouter/GLM 5.3"],
        ["zai-coding-plan/glm-5.3", "Z.AI/GLM 5.3"],
      ],
      [],
    );
    const both = offersOf(file, [first]);
    expect(both.map((o) => [o.value, o.direct])).toEqual([
      ["openrouter/zhipu/glm-5.3", false],
      ["zai-coding-plan/glm-5.3", true],
    ]);
    const random = seeded(2);
    // The plan is what runs it, with resellers allowed or not.
    for (const resellers of [false, true])
      expect(pickRuns(file, both, { level: "cheap", resellers, random }).runs[0]).toMatchObject({
        model: "zai-coding-plan/glm-5.3",
      });
  });

  it("goes by the efforts an agent listed on the model itself, once it has run it", () => {
    const claude = { ...caches[0]!, efforts: { opus: ["low", "high"], haiku: [] } };
    const [opus] = offersOf(file, [claude]);
    expect(opus).toMatchObject({ value: "opus", efforts: ["low", "high"] });
    const at = (effort: string): TierEntry =>
      file.entries.find((e) => e.model === "claude-opus-5-5" && e.effort === effort)!;
    // `max` is on the default model's list and not on this model's: it cannot be run.
    expect(effortFor(at("max"), opus!)).toBeUndefined();
    expect(effortFor(at("unknown"), opus!)).toBe("high");
    // A model the agent offers no effort for runs with none set.
    expect(effortFor(at("unknown"), { ...opus!, efforts: [] })).toBeNull();
  });

  it("sets the effort an entry was measured at, and the API default for an unstated one", () => {
    const [claude, codex, kimi, glm] = offers;
    const at = (model: string, effort: string): TierEntry =>
      file.entries.find((e) => e.model === model && e.effort === effort)!;
    expect(effortFor(at("claude-opus-5-5", "max"), claude!)).toBe("max");
    // Opus 5.5's API default is medium: not the highest, and never the agent's own `default`.
    expect(effortFor(at("claude-opus-5-5", "unknown"), claude!)).toBe("medium");
    expect(effortFor(at("gpt-6-1-sol", "unknown"), codex!)).toBe("medium");
    // An effort the agent does not offer cannot be run by it.
    expect(effortFor(at("kimi-k3-1-pro", "max"), kimi!)).toBeUndefined();
    // No effort option: the provider's default, so only the unstated entry.
    expect(effortFor(at("glm-5-3", "unknown"), glm!)).toBeNull();
    expect(effortFor(at("claude-opus-5-5", "max"), offers[4]!)).toBeUndefined();
    expect(effortFor(at("glm-5-3", "unknown"), claude!)).toBeUndefined();
  });

  it("picks at a level among the plans here, and a reseller's models only when asked", () => {
    const random = seeded(3);
    for (let i = 0; i < 20; i++) {
      const { runs } = pickRuns(file, offers, { level: "frontier", random });
      expect(runs[0]).toMatchObject({ agent: "claude-acp", model: "opus", effort: "max" });
    }
    const agents = new Set<string>();
    for (let i = 0; i < 60; i++)
      for (const run of pickRuns(file, offers, { level: "cheap", random }).runs)
        agents.add(`${run.agent} ${run.model}`);
    expect([...agents].sort()).toEqual([
      "claude-acp opus",
      "codex-acp gpt-6.1-sol",
      "opencode zai-coding-plan/glm-5.3",
    ]);
    // Narrowed to one agent the levels stay where they are: opencode's own plans hold nothing
    // at the frontier, and its best model is not passed off as one.
    const only: PickRequest = { level: "frontier", agents: ["opencode"], random };
    expect(pickRuns(file, offers, only)).toMatchObject({ runs: [], short: 1 });
    expect(pickRuns(file, offers, { ...only, level: "cheap" }).runs[0]).toMatchObject({
      key: "glm-5-3",
    });
    // The reseller's Opus is at the frontier: asked for, it is run with no effort to set.
    expect(pickRuns(file, offers, { ...only, resellers: true }).runs[0]).toMatchObject({
      model: "openrouter/anthropic/claude-opus-5.5",
      effort: null,
      measuredAt: "unknown",
    });
  });

  it("does not run an unstated entry at an effort the table measured on its own", () => {
    const [claude] = offers;
    const unstated = file.entries.find(
      (e) => e.model === "claude-opus-5-5" && e.effort === "unknown",
    )!;
    // Unstated runs at medium; with a `medium` entry in the table, that entry is what medium is.
    expect(effortFor(unstated, claude!, new Set(["claude-opus-5-5|max"]))).toBe("medium");
    expect(effortFor(unstated, claude!, new Set(["claude-opus-5-5|medium"]))).toBeUndefined();
    const measured: TiersFile = {
      ...file,
      entries: [...file.entries, entry("claude-opus-5-5", "anthropic", "medium", 1.0, 1)],
    };
    const rows = runnable(measured, offers).filter((r) => r.key === "claude-opus-5-5");
    expect(rows.map((r) => `${r.effort} measured at ${r.measuredAt}`)).toEqual([
      "max measured at max",
      "medium measured at medium",
      "low measured at low",
    ]);
  });

  it("finds the models a name to avoid means, and says which names mean none", () => {
    expect(namedModels(file, offers, ["Opus", "GPT-6.1 Sol", "kimi-code/K3.1-pro"])).toEqual({
      models: ["claude-opus-5-5", "gpt-6-1-sol", "kimi-k3-1-pro"],
      unknown: [],
    });
    // A lab, or a model's family name, is all of that lab's models.
    expect(namedModels(file, offers, ["Anthropic"]).models.sort()).toEqual([
      "claude-4-1-opus",
      "claude-opus-5-5",
    ]);
    expect(namedModels(file, offers, ["claude-opus"]).models).toHaveLength(2);
    expect(namedModels(file, offers, ["nonsense", "x-9"])).toEqual({
      models: [],
      unknown: ["nonsense", "x-9"],
    });
    const random = seeded(7);
    const loose = pickRuns(file, offers, { level: "cheap", avoid: ["nonsense"], random });
    expect(loose.avoidUnknown).toEqual(["nonsense"]);
    expect(() =>
      pickRuns(file, offers, { level: "cheap", avoid: ["nonsense"], strict: true, random }),
    ).toThrow(/no model or lab found for nonsense/);
    // An agent out of tokens offers nothing, and its spelling still names the model.
    const rest = offers.filter((o) => o.agent !== "claude-acp");
    const strict: PickRequest = { level: "cheap", avoid: ["opus"], strict: true, random };
    expect(() => pickRuns(file, rest, strict)).toThrow(/no model or lab found for opus/);
    expect(pickRuns(file, rest, strict, offers).avoidUnknown).toEqual([]);
  });

  it("takes a reseller for one however the agent spells it", () => {
    // Hermes writes `provider:model`: paid by the token all the same, and left out by default.
    const hermes = offersOf(file, [
      cache("hermes", [["openrouter:anthropic/claude-opus-5.5", "Claude Opus 5.5"]], []),
    ]);
    expect(hermes).toMatchObject([{ model: "claude-opus-5-5", direct: false }]);
    expect(pickRuns(file, hermes, { level: "frontier", random: seeded(1) }).runs).toEqual([]);
  });

  it("keeps each plan's offer of one model: one out of tokens leaves the other", () => {
    const two = offersOf(file, [
      cache(
        "opencode",
        [
          ["zai-coding-plan/glm-5.3", "Z.AI/GLM 5.3"],
          ["zhipuai/glm-5.3", "Zhipu/GLM 5.3"],
        ],
        [],
      ),
    ]);
    expect(two.map((o) => o.value)).toEqual(["zai-coding-plan/glm-5.3", "zhipuai/glm-5.3"]);
  });

  it("picks unlike a model named as an agent spells it, and says when it runs short", () => {
    const random = seeded(5);
    const picked = pickRuns(file, offers, { level: "cheap", count: 5, avoid: ["opus"], random });
    expect(picked.runs.map((r) => r.key).sort()).toEqual(["glm-5-3", "gpt-6-1-sol"]);
    expect(picked.short).toBe(3);
  });

  it("lists what can be run here by level, the best first", () => {
    const rows = runnable(file, offers).map((r) => `${r.level} ${r.agent} ${r.key}@${r.effort}`);
    expect(rows).toEqual([
      "frontier claude-acp claude-opus-5-5@max",
      "frontier claude-acp claude-opus-5-5@medium",
      "strong codex-acp gpt-6-1-sol@medium",
      "standard claude-acp claude-opus-5-5@low",
      "standard opencode glm-5-3@null",
    ]);
    expect(runnable(file, [])).toEqual([]);
    expect(parseLevel("   ")).toBeNull();
  });

  it("carries each cost basis through listings, picks and both table formats", () => {
    const cases = [
      { cost: 2.27, weighedCost: 2.27, costGuessed: false, costBasis: "measured", cell: "2.27" },
      { cost: null, weighedCost: 8, costGuessed: true, costBasis: "model-dearest", cell: "~8.00" },
      { cost: null, weighedCost: 1, costGuessed: true, costBasis: "median", cell: "?1.00" },
    ];
    for (const { cell, ...expected } of cases) {
      const table: TiersFile = {
        ...file,
        entries: [
          entry("glm-5-3", "zhipu", "unknown", 1, expected.cost),
          ...(expected.costBasis === "model-dearest"
            ? [entry("glm-5-3", "zhipu", "max", 1, 8)]
            : []),
        ],
      };
      // Only the unstated effort can run; the priced sibling still supplies its price.
      const available = offersOf(table, [cache("opencode", [["glm-5-3", "GLM 5.3"]], [])]);
      const rows = runnable(table, available);
      const picks = pickRuns(table, available, { level: "frontier", random: seeded(1) }).runs;
      expect(rows).toHaveLength(1);
      expect(picks).toHaveLength(1);
      expect(rows[0]).toMatchObject(expected);
      expect(picks[0]).toMatchObject(expected);
      for (const rendered of [formatRunnable(rows), formatRuns(rows), formatRuns(picks)])
        expect(rendered.trim().split(/\s+/).at(-1)).toBe(cell);
    }
  });

  it("says what an unpriced entry is weighed by, not only that it has no price", () => {
    const rows = runnable(file, offers);
    const at = (key: string, effort: string | null) =>
      rows.find((r) => r.key === key && r.effort === effort);
    // Opus's unstated effort has no price: it is weighed by Opus's dearest, 8, not as free.
    expect(at("claude-opus-5-5", "medium")).toMatchObject({
      cost: null,
      weighedCost: 8,
      costGuessed: true,
      costBasis: "model-dearest",
    });
    expect(at("claude-opus-5-5", "max")).toMatchObject({
      cost: 8,
      weighedCost: 8,
      costGuessed: false,
      costBasis: "measured",
    });
    const table = formatRuns(rows.filter((r) => r.key === "claude-opus-5-5"));
    expect(table).toContain("~8.00");
    expect(table).not.toMatch(/ -\s*$/m);
    // A model with no price at all is weighed as the median model, 1.
    const unpriced: TiersFile = {
      ...file,
      entries: [...file.entries, entry("glm-5-3-air", "zhipu", "unknown", 0.9, null)],
    };
    const top = pickRuns(
      unpriced,
      offersOf(unpriced, [cache("opencode", [["zai-coding-plan/glm-5.3-air", "GLM 5.3 Air"]], [])]),
      { level: "frontier", random: seeded(1) },
    ).runs[0];
    expect(top).toMatchObject({
      key: "glm-5-3-air",
      cost: null,
      weighedCost: 1,
      costGuessed: true,
      costBasis: "median",
    });
  });

  it("weighs an entry by its successCost, and a free one by 1e-6, as priced", () => {
    const glm = cache("opencode", [["zai-coding-plan/glm-5.3", "GLM 5.3"]], []);
    const priced: TiersFile = {
      ...file,
      entries: [{ ...entry("glm-5-3", "zhipu", "unknown", 0.8, 0.2), successCost: 0.3 }],
    };
    expect(runnable(priced, offersOf(priced, [glm]))[0]).toMatchObject({
      cost: 0.3,
      weighedCost: 0.3,
      costGuessed: false,
      costBasis: "measured",
    });
    const free: TiersFile = { ...file, entries: [entry("glm-5-3", "zhipu", "unknown", 0.8, 0)] };
    const rows = runnable(free, offersOf(free, [glm]));
    expect(rows[0]).toMatchObject({
      cost: 0,
      weighedCost: 1e-6,
      costGuessed: false,
      costBasis: "measured",
    });
    expect(formatRuns(rows)).toMatch(/ 0\.00\s*$/m);
  });

  it("reads a malformed price as none: a finite weighedCost and a clean table", () => {
    // HERDR_SWARM_TIERS is not checked: a hand-made table can hold anything in cost.
    const glm = cache(
      "opencode",
      [["zai-coding-plan/glm-5.3", "GLM 5.3"]],
      ["low", "medium", "high"],
    );
    const bad: TiersFile = {
      ...file,
      entries: [
        entry("glm-5-3", "zhipu", "high", 0.9, 0.4),
        entry("glm-5-3", "zhipu", "low", 0.8, Number.NaN),
        { ...entry("glm-5-3", "zhipu", "medium", 0.85, null), cost: undefined as unknown as null },
      ],
    };
    const rows = runnable(bad, offersOf(bad, [glm]));
    expect(rows).toHaveLength(3);
    for (const row of rows.filter((r) => r.measuredAt !== "high")) {
      expect(row).toMatchObject({
        cost: null,
        weighedCost: 0.4,
        costGuessed: true,
        costBasis: "model-dearest",
      });
    }
    for (const row of rows) expect(Number.isFinite(row.weighedCost)).toBe(true);
    expect(JSON.parse(JSON.stringify(rows)).every((r: Run) => r.weighedCost === 0.4)).toBe(true);
    const table = formatRuns(rows);
    expect(table).not.toMatch(/NaN|undefined/);
    expect(table.match(/~0\.40/g)).toHaveLength(2);
  });
});

describe("the listings of picks and limits", () => {
  const run = (agent: string, model: string): Run => ({
    agent,
    model,
    effort: "high\x1b[2K",
    key: "glm-5-3",
    name: "GLM 5.3",
    lab: "zhipu",
    measuredAt: "high",
    ability: 0.9,
    error: 0.1,
    cost: 0.4,
    weighedCost: 0.4,
    costGuessed: false,
    costBasis: "measured",
  });

  it("shows an agent's model strings as one plain line each, aligned", () => {
    const evil = run(
      "\x1b]7501;state=done:app=x\x07evil",
      "\x1b[31mzai/glm-5.3\x1b[0m\n\x1b]8;;https://x.test\x1b\\link\x1b]8;;\x1b\\\r\u009b2J",
    );
    const table = formatRuns([evil, run("opencode", "zai/glm-5.3")]);
    // eslint-disable-next-line no-control-regex -- checking no control character is left
    expect(table).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(table).not.toMatch(/\[31m|\[0m|7501|8;;/);
    const lines = table.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(
      /^evil\s+zai\/glm-5\.3 link \s+high\s+glm-5-3\s+high\s+0\.90 ±0\.10\s+0\.40$/,
    );
    // Every row puts each column at the header's offset.
    const at = (line: string, text: string) => line.indexOf(text);
    expect(at(lines[1]!, "glm-5-3 ")).toBe(at(lines[0]!, "KEY"));
    expect(at(lines[2]!, "glm-5-3 ")).toBe(at(lines[0]!, "KEY"));
    expect(at(lines[2]!, "high")).toBe(at(lines[0]!, "EFFORT"));

    const rows: Runnable[] = [{ ...evil, level: "strong" }];
    const listed = formatRunnable(rows).split("\n");
    expect(listed).toHaveLength(2);
    expect(listed[1]).toMatch(/^strong\s+evil\s+zai\/glm-5\.3 link /);
    // eslint-disable-next-line no-control-regex -- checking no control character is left
    expect(listed.join("")).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  });

  it("shows a limit's agent and scope as plain text", () => {
    const until = Date.UTC(2026, 11, 11, 15, 0);
    const text = formatLimits([
      { agent: "opencode\x1b[2J", scope: "zai\nplan\x07", at: 0, until, message: "" },
    ]);
    expect(text).toBe("opencode (zai plan) until 2026-12-11 15:00 UTC");
  });

  it("keeps the text after an agent or scope whose escape is cut short", () => {
    const until = Date.UTC(2026, 11, 11, 15, 0);
    // Joined first, `\x1b[31 (` or `\x1b[31 u` would read as one CSI and lose ` (z` or ` u`.
    expect(
      formatLimits([
        { agent: "opencode\x1b[31", scope: "zai", at: 0, until, message: "" },
        { agent: "claude-acp", scope: "anthropic\x1b[31", at: 0, until, message: "" },
        { agent: "sonnet\x1b[31", scope: null, at: 0, until, message: "" },
        { agent: "opus", scope: null, at: 0, until, message: "" },
      ]),
    ).toBe(
      "opencode31 (zai) until 2026-12-11 15:00 UTC, " +
        "claude-acp (anthropic31) until 2026-12-11 15:00 UTC, " +
        "sonnet31 until 2026-12-11 15:00 UTC, " +
        "opus until 2026-12-11 15:00 UTC",
    );
  });
});
