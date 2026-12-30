import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { CLI, makeSandbox, type Sandbox } from "./helpers.ts";

let box: Sandbox;
beforeEach(() => {
  box = makeSandbox();
  box.env.PATH = box.work;
});
afterEach(() => box.cleanup());

function run(...args: string[]) {
  return spawnSync(process.execPath, [CLI, "usage", ...args], {
    env: box.env,
    cwd: box.work,
    encoding: "utf8",
  });
}

function fake(usage: unknown, cost: unknown, status = 0, costStatus = 0) {
  writeFileSync(
    path.join(box.work, "codexbar"),
    `#!/usr/bin/env node
const [cmd, ...args] = process.argv.slice(2);
const expected = cmd === "cost" ? ["--days", "30", "--json-only"] : ["--json-only"];
if (JSON.stringify(args) !== JSON.stringify(expected)) process.exit(2);
console.error("private diagnostic");
console.log(JSON.stringify(cmd === "usage" ? ${JSON.stringify(usage)} : ${JSON.stringify(cost)}));
process.exitCode = cmd === "usage" ? ${status} : ${costStatus};
`,
    { mode: 0o755 },
  );
}

it("explains how to install the CLI and keeps stdout clean when it is missing", () => {
  // A missing interpreter forces ENOENT even if Node's own directory has codexbar.
  writeFileSync(path.join(box.work, "codexbar"), "#!/missing/interpreter\n", { mode: 0o755 });
  expect(run("--help").status).toBe(0);
  const result = run("--json");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(/codexbar is not on PATH.*Install CLI.*codexbar --version/);
});

it("joins by provider, preserves zero and reset times, and emits only report fields", () => {
  const resetsAt = "2027-01-01T12:00:00Z";
  fake(
    [
      {
        provider: "claude",
        rateWindowLabels: { primary: "Session", secondary: "Weekly" },
        usage: {
          accountEmail: "private",
          primary: { windowMinutes: 300, usedPercent: 100, resetsAt },
          secondary: { usedPercent: 12.5 },
          extraRateWindows: [{ title: "Fable only", window: { usedPercent: 0 } }],
        },
      },
      {
        provider: "kimi",
        rateWindowLabels: { secondary: "5-hour usage" },
        usage: { secondary: { usedPercent: 0 } },
      },
    ],
    [
      { provider: "codex", sessionTokens: 1234, last30DaysTokens: 6307223401 },
      {
        provider: "claude",
        sessionTokens: 0,
        last30DaysTokens: 1234567,
        source: "local",
        projects: ["private"],
      },
    ],
  );
  const result = run("--json");
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain("private");
  const { providers } = JSON.parse(result.stdout);
  expect(providers.claude).toEqual({
    tokensToday: 0,
    tokensWeek: null,
    tokenSource: "local",
    remaining: { "5h": 0, week: 87.5, Fable: 100 },
    resetsAt: { "5h": resetsAt },
  });
  expect(providers.kimi).toMatchObject({
    tokensToday: null,
    tokensWeek: null,
    remaining: { "5h": 100 },
  });
  expect(providers.codex).toMatchObject({ tokensToday: 1234, remaining: {} });
  const { stdout } = run();
  expect(stdout).toMatch(/TODAY +WEEK +REMAINING/);
  expect(stdout).toMatch(/claude +0 +— +5h 0%, week 88%, Fable 100%/);
  expect(stdout).toMatch(/kimi +— +— +5h 100%/);
  expect(stdout).toMatch(/codex +1.23K +— +—/);
  const extended = run("--30d").stdout;
  expect(extended).toMatch(/TODAY +WEEK +30D +REMAINING/);
  expect(extended).toMatch(/codex +1.23K +— +6.31B +—/);
});

it("counts seven local dates by default and requires full chart coverage for each period", () => {
  const day = new Date();
  const points = Array.from({ length: 31 }, (_, i) => {
    const label = day.toLocaleDateString("sv-SE");
    day.setDate(day.getDate() - 1);
    return { label, value: i };
  });
  const chart = { title: "Daily tokens", unit: "tokens", points };
  fake(
    [
      { provider: "zai", usage: { details: [{ chart }] } },
      {
        provider: "short",
        usage: { details: [{ chart: { ...chart, points: points.slice(0, 6) } }] },
      },
      {
        provider: "incomplete",
        usage: { details: [{ chart: { ...chart, points: points.slice(0, 29) } }] },
      },
    ],
    [],
  );
  const normal = JSON.parse(run("--json").stdout).providers;
  expect(normal.zai).toMatchObject({ tokensWeek: 21, week: { basis: "rolling" } });
  expect(normal.zai).not.toHaveProperty("tokens30d");
  expect(normal.short.tokensWeek).toBeNull();
  expect(run().stdout).toContain("21 (7d)");
  const { providers } = JSON.parse(run("--30d", "--json").stdout);
  expect(providers.incomplete.tokensWeek).toBe(21);
  expect(providers.zai).toMatchObject({ tokensToday: 0, tokens30d: 435, tokenSource: "provider" });
  expect(providers.incomplete.tokens30d).toBeNull();
});

it("keeps distinct balances, avoids repeated model summaries and cleans table text", () => {
  const window = { usedPercent: 0.2, windowMinutes: 300 };
  fake(
    [
      {
        provider: "openrouter",
        usage: {
          primary: { usedPercent: 1 },
          details: [
            { title: "Credits", rows: [{ label: "Remaining", value: "$51.42" }] },
            { title: "API key", rows: [{ label: "API key remaining", value: "$49.17" }] },
          ],
        },
      },
      {
        provider: "antigravity",
        usage: {
          primary: window,
          extraRateWindows: [
            { title: "\x1b[32mGemini 5-hour", window },
            { title: "Gemini weekly", window: { usedPercent: 99.9 } },
          ],
        },
      },
    ],
    [],
  );
  const { stdout } = run();
  expect(stdout).toContain("balance $51.42, key $49.17");
  expect(stdout).toContain("Gemini 5h >99%, Gemini week <1%");
  expect(stdout).not.toContain("primary");
  expect(stdout).not.toContain("\x1b");
});

it("keeps successful rows on nonzero exit without leaking raw diagnostics", () => {
  fake(
    [
      { provider: "claude", error: { message: "private" } },
      { provider: "other", usage: { primary: { usedPercent: 4 } } },
    ],
    [{ provider: "claude", sessionTokens: 10 }],
    1,
  );
  const { status, stdout, stderr } = run("--json");
  expect(status).toBe(1);
  expect(stdout + stderr).not.toContain("private");
  expect(stderr).toContain("Incomplete CodexBar report");
  expect(JSON.parse(stdout)).toMatchObject({
    incomplete: ["usage", "claude"],
    providers: {
      claude: { partial: true, tokensToday: 10 },
      other: { remaining: { primary: 96 } },
    },
  });
});

it("uses the provider reset, marks a partial first day, and rolls seven days for ambiguous or stale resets", () => {
  box.env.TZ = "UTC";
  const now = new Date();
  const day = (ago: number) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ago));
  const weekly = (ago: number, hours = 0) => ({
    usedPercent: 20,
    windowMinutes: 10080,
    resetsAt: new Date(day(ago - 7).getTime() + hours * 3600000).toISOString(),
  });
  const daily = Array.from({ length: 9 }, (_, i) => ({
    date: day(i).toISOString().slice(0, 10),
    totalTokens: i + 1,
  }));
  const extraRateWindows = [
    { title: "A weekly", window: weekly(1) },
    { title: "B weekly", window: weekly(4) },
  ];
  const usage = [
    {
      provider: "claude",
      rateWindowLabels: { secondary: "Weekly" },
      usage: {
        primary: { ...weekly(4), windowMinutes: 300 },
        secondary: weekly(2, 12),
        extraRateWindows,
      },
    },
    { provider: "midnight", usage: { extraRateWindows: [extraRateWindows[0]] } },
    { provider: "mixed", usage: { extraRateWindows } },
    { provider: "stale", usage: { secondary: weekly(8) } },
    { provider: "sparse", usage: { secondary: weekly(3) } },
  ];
  fake(
    usage,
    usage.map(({ provider }) => ({
      provider,
      daily: provider === "sparse" ? daily.slice(0, 2) : daily,
      historyCoverageIsEstablished: true,
      historyDays: 30,
      last30DaysTokens: 999,
    })),
  );
  const { providers } = JSON.parse(run("--json", "--30d").stdout);
  expect(providers.claude).toMatchObject({
    tokensToday: 1,
    tokensWeek: 6,
    tokens30d: 999,
    week: {
      basis: "reset",
      start: new Date(day(2).getTime() + 43200000).toISOString(),
      countedFrom: day(2).toISOString(),
    },
  });
  expect(providers.midnight.tokensWeek).toBe(3);
  expect(providers.midnight.week).toEqual({ basis: "reset", start: day(1).toISOString() });
  for (const name of ["mixed", "stale"]) {
    expect(providers[name]).toMatchObject({
      tokensWeek: 28,
      week: { basis: "rolling", start: day(6).toISOString() },
    });
  }
  expect(providers.sparse.tokensWeek).toBe(3);
  expect(run().stdout).toMatch(/claude +1 +~6 /);
});

it.each([true, false])("refines a reset with complete hourly data (padded: %s)", (padded) => {
  box.env.TZ = "UTC";
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  const start = Date.parse(yesterday + "T01:30:00Z");
  const resetsAt = new Date(start + 7 * 86400000).toISOString();
  const daily = {
    title: "Daily tokens",
    unit: "tokens",
    points: [
      { label: today, value: 10 },
      { label: yesterday, value: 100 },
    ],
  };
  const points = Array.from({ length: 23 }, (_, i) => i + 1).map((hour) => ({
    label: yesterday + " " + (padded ? String(hour).padStart(2, "0") : hour) + ":00",
    value: 2,
  }));
  fake(
    ["zai", "gap"].map((provider) => ({
      provider,
      rateWindowLabels: { primary: "Weekly" },
      usage: {
        primary: { usedPercent: 50, resetsAt },
        details: [
          { chart: daily },
          {
            chart: {
              title: "Hourly tokens",
              unit: "tokens",
              points: provider === "gap" ? points.slice(0, 3) : points,
            },
          },
        ],
      },
    })),
    [],
  );
  const { providers } = JSON.parse(run("--json").stdout);
  expect(providers.zai).toMatchObject({
    tokensToday: 10,
    tokensWeek: 56,
    week: { countedFrom: yesterday + "T01:00:00.000Z" },
  });
  expect(providers.gap).toMatchObject({
    tokensWeek: 110,
    week: { countedFrom: yesterday + "T00:00:00.000Z" },
  });
});

function dated(ago: number) {
  const d = new Date();
  d.setDate(d.getDate() - ago);
  return d.toLocaleDateString("sv-SE");
}

it("bounds sparse zeros by historyDays and accepts fully scanned idle history", () => {
  fake(
    [],
    [
      {
        provider: "short",
        daily: [{ date: dated(1), totalTokens: 4 }],
        historyDays: 2,
        historyCoverageIsEstablished: true,
      },
      {
        provider: "idle",
        daily: [],
        sessionTokens: 0,
        last30DaysTokens: 0,
        historyDays: 30,
        historyCoverageIsEstablished: true,
      },
      { provider: "unknown", daily: [], historyDays: 30, historyCoverageIsEstablished: true },
      { provider: "partial", daily: [], historyCoverageIsEstablished: false },
    ],
  );
  const result = run("--json", "--30d");
  expect(result.status).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report.providers.short).toMatchObject({
    tokensToday: 0,
    tokensWeek: null,
    tokens30d: null,
  });
  expect(report.providers.idle).toMatchObject({ tokensToday: 0, tokensWeek: 0, tokens30d: 0 });
  expect(report.providers.unknown.tokensWeek).toBeNull();
  expect(report.providers.partial.partial).toBe(true);
  expect(report.incomplete).toContain("partial");
});

it("falls back to the daily chart when cost aggregates cannot cover WEEK", () => {
  const points = Array.from({ length: 7 }, (_, i) => ({ label: dated(i), value: 2 }));
  fake(
    [
      {
        provider: "codex",
        usage: { details: [{ chart: { title: "Daily tokens", unit: "tokens", points } }] },
      },
    ],
    [{ provider: "codex", sessionTokens: 3, last30DaysTokens: 99 }],
  );
  expect(JSON.parse(run("--json").stdout).providers.codex).toMatchObject({
    tokensToday: 3,
    tokensWeek: 14,
    tokenSource: "provider",
  });
});

it("keeps dated buckets separate from session totals across a date boundary", () => {
  fake(
    [],
    [
      {
        provider: "codex",
        sessionTokens: 900,
        updatedAt: dated(1) + "T12:00:00",
        daily: [{ date: dated(0), totalTokens: 5 }],
        historyDays: 30,
        historyCoverageIsEstablished: true,
      },
    ],
  );
  expect(JSON.parse(run("--json").stdout).providers.codex.tokensToday).toBe(5);
  fake(
    [],
    [
      {
        provider: "codex",
        sessionTokens: 900,
        updatedAt: dated(0) + "T12:00:00",
        daily: [{ date: dated(0), totalTokens: 5 }],
        historyDays: 30,
        historyCoverageIsEstablished: true,
      },
    ],
  );
  expect(JSON.parse(run("--json").stdout).providers.codex).toMatchObject({
    tokensToday: 5,
    tokensWeek: 5,
  });
  fake([], [{ provider: "codex", sessionTokens: 900, updatedAt: dated(1) + "T12:00:00" }]);
  expect(JSON.parse(run("--json").stdout).providers.codex.tokensToday).toBeNull();
});

it.each(["", false, 0])("marks non-null error %s as partial", (error) => {
  fake([{ provider: "codex", error }], []);
  const result = run("--json");
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    providers: { codex: { partial: true } },
    incomplete: ["codex"],
  });
});

it("keeps OpenRouter balance without duplicating its generic percentage", () => {
  fake(
    [
      {
        provider: "openrouter",
        usage: {
          primary: { usedPercent: 1 },
          details: [{ title: "Credits", rows: [{ label: "Remaining", value: "$2" }] }],
        },
      },
    ],
    [],
  );
  expect(JSON.parse(run("--json").stdout).providers.openrouter.remaining).toEqual({
    balance: "$2",
  });
});

it.each([{}, [{ provider: 7 }]])("preserves quota rows on invalid cost JSON %j", (cost) => {
  fake([{ provider: "codex", usage: { primary: { usedPercent: 10 } } }], cost);
  const result = run("--json");
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    providers: { codex: { remaining: { primary: 90 } } },
    incomplete: ["cost"],
  });
});

it("preserves valid sibling rows and quota rows on failed cost", () => {
  fake([{ provider: "codex" }, { provider: 7 }], [{ provider: "codex", sessionTokens: 4 }], 0, 1);
  const result = run("--json");
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    providers: { codex: { tokensToday: 4 } },
    incomplete: ["usage", "cost"],
  });
});

it("explains empty results and non-executable CLI without raw diagnostics", () => {
  fake([], []);
  expect(run().stderr).toContain("No CodexBar results. Check enabled providers");
  expect(run().status).toBe(1);
  writeFileSync(path.join(box.work, "codexbar"), "private diagnostic", { mode: 0o644 });
  // chmod is needed because writeFileSync preserves an existing file's mode.
  chmodSync(path.join(box.work, "codexbar"), 0o644);
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    "usage: not executable; cost: not executable. Check enabled providers",
  );
  expect(result.stderr).not.toContain("private diagnostic");
});

it("marks malformed JSON incomplete while preserving the other command's rows", () => {
  fake([{ provider: "codex" }], []);
  const shim = path.join(box.work, "codexbar");
  writeFileSync(
    shim,
    readFileSync(shim, "utf8").replace(
      'console.log(JSON.stringify(cmd === "usage" ?',
      'if (cmd === "cost") { console.log("{"); process.exit(0); }\nconsole.log(JSON.stringify(cmd === "usage" ?',
    ),
  );
  const result = run("--json");
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    providers: { codex: {} },
    incomplete: ["cost"],
  });
});

it("counts today after a spring-forward transition at midnight", () => {
  box.env.TZ = "America/Santiago";
  const clock = `const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : ["2026-09-07T03:30:00Z"])); }
};`;
  box.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(clock);
  fake(
    [],
    [
      {
        provider: "codex",
        daily: [
          { date: "2026-09-06", totalTokens: 2 },
          { date: "2026-09-07", totalTokens: 3 },
        ],
        historyDays: 30,
        historyCoverageIsEstablished: true,
      },
    ],
  );
  const result = run("--json");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).providers.codex).toMatchObject({
    tokensToday: 3,
    tokensWeek: 5,
  });
});

it("preserves clean quotas when the cost command fails empty", () => {
  fake([{ provider: "codex", usage: { primary: { usedPercent: 10 } } }], [], 0, 1);
  const result = run("--json");
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    providers: { codex: { remaining: { primary: 90 } } },
    incomplete: ["cost"],
  });
});

it.each([
  { historyCoverageIsEstablished: false },
  { updatedAt: dated(1) + "T12:00:00" },
  { updatedAt: "invalid" },
  { updatedAt: "" },
  { historyDays: 7 },
])("rejects unqualified monthly aggregates %j", (fields) => {
  fake([], [{ provider: "codex", last30DaysTokens: 99, ...fields }]);
  expect(JSON.parse(run("--json", "--30d").stdout).providers.codex).toMatchObject({
    tokensToday: null,
    tokensWeek: null,
    tokens30d: null,
    tokenSource: null,
  });
});

it("prefers established sparse zeros to session totals", () => {
  fake(
    [],
    [
      {
        provider: "codex",
        sessionTokens: 900,
        daily: [{ date: dated(1), totalTokens: 5 }],
        historyDays: 30,
        historyCoverageIsEstablished: true,
      },
    ],
  );
  expect(JSON.parse(run("--json").stdout).providers.codex).toMatchObject({
    tokensToday: 0,
    tokensWeek: 5,
  });
});

it.each([null, undefined])(
  "does not infer sparse zeros from tokenless rows (%s)",
  (totalTokens) => {
    fake(
      [],
      [
        {
          provider: "codex",
          daily: [{ date: dated(8), totalTokens }],
          historyDays: 30,
          historyCoverageIsEstablished: true,
        },
      ],
    );
    expect(JSON.parse(run("--json").stdout).providers.codex).toMatchObject({
      tokensToday: null,
      tokensWeek: null,
      tokenSource: null,
    });
  },
);

it.each(["", "invalid"])("does not anchor sparse history to an invalid update %j", (updatedAt) => {
  fake(
    [],
    [
      {
        provider: "codex",
        updatedAt,
        daily: [{ date: dated(8), totalTokens: 5 }],
        historyDays: 30,
        historyCoverageIsEstablished: true,
      },
    ],
  );
  expect(JSON.parse(run("--json").stdout).providers.codex).toMatchObject({
    tokensToday: null,
    tokensWeek: null,
    tokenSource: null,
  });
});

it("attributes only reported counts to their actual source", () => {
  fake(
    [
      {
        provider: "codex",
        usage: {
          details: [
            {
              chart: {
                title: "Daily tokens",
                unit: "tokens",
                points: [{ label: dated(0), value: 2 }],
              },
            },
          ],
        },
      },
    ],
    [{ provider: "codex", daily: [{ date: dated(8), totalTokens: 5 }] }],
  );
  expect(JSON.parse(run("--json").stdout).providers.codex).toMatchObject({
    tokensToday: 2,
    tokensWeek: null,
    tokenSource: "provider",
  });
  fake([], [{ provider: "codex", last30DaysTokens: 99, source: "local" }]);
  expect(JSON.parse(run("--json").stdout).providers.codex.tokenSource).toBeNull();
  expect(JSON.parse(run("--json", "--30d").stdout).providers.codex).toMatchObject({
    tokens30d: 99,
    tokenSource: "local",
  });
});

// The exact envelope CodexBar 0.88.0 prints for `cost` on a quota-only setup.
const unsupportedCostEnvelope = [
  {
    provider: "cli",
    source: "cli",
    error: {
      kind: "args",
      message:
        "Error: cost is only supported for Antigravity, Claude, Codex, Grok, Grok Build, Muse Code, OpenCode Go, Pi.",
      code: 1,
    },
  },
];

it("treats the unsupported-cost CLI envelope as unavailable cost data", () => {
  fake(
    [{ provider: "zai", usage: { primary: { usedPercent: 30 } } }],
    unsupportedCostEnvelope,
    0,
    1,
  );
  const result = run("--json");
  expect(result.status).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.incomplete).toBeUndefined();
  expect(report.providers.cli).toBeUndefined();
  expect(report.providers.zai).toMatchObject({ remaining: { primary: 70 } });
});

it("surfaces a non-matching CLI error record without creating providers.cli", () => {
  fake(
    [{ provider: "zai", usage: { primary: { usedPercent: 30 } } }],
    [
      {
        provider: "cli",
        source: "cli",
        error: { kind: "args", message: "Error: cost failed to load history", code: 2 },
      },
    ],
    0,
    1,
  );
  const result = run("--json");
  expect(result.status).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report.providers.cli).toBeUndefined();
  expect(report.incomplete).toEqual(["cost"]);
  expect(report.providers.zai).toMatchObject({ remaining: { primary: 70 } });
});

it("does not let a synthetic sparse zero override the provider's count after local midnight", () => {
  fake(
    [
      {
        provider: "codex",
        usage: {
          details: [
            {
              chart: {
                title: "Daily tokens",
                unit: "tokens",
                points: [{ label: dated(0), value: 500 }],
              },
            },
          ],
        },
      },
    ],
    [
      {
        provider: "codex",
        daily: [{ date: dated(1), totalTokens: 5 }],
        historyDays: 30,
        historyCoverageIsEstablished: true,
        updatedAt: dated(0) + "T00:30:00",
      },
    ],
  );
  // CodexBar's bucket timezone trails the local date, so today's cost bucket
  // does not exist yet; the provider chart's real count must win over a
  // synthetic sparse 0, and the displaced day joins the cost sums instead of
  // nulling them.
  expect(JSON.parse(run("--json", "--30d").stdout).providers.codex).toMatchObject({
    tokensToday: 500,
    tokensWeek: 505,
    tokens30d: 505,
    tokenSource: "cost+provider",
  });
});

it("omits unmeasured windows from remaining without hiding measured summaries or resets", () => {
  const measured = { usedPercent: 20, windowMinutes: 300, resetsAt: "2027-01-01T00:00:00Z" };
  fake(
    [
      {
        provider: "antigravity",
        usage: {
          primary: measured,
          extraRateWindows: [
            // A reset-only window CodexBar cannot measure reports a 0 placeholder.
            {
              title: "Claude 5-hour",
              window: { usedPercent: 0, resetsAt: "2027-01-02T18:00:00Z" },
              usageKnown: false,
            },
            // A disabled window repeats the measured summary; it must not
            // suppress the primary during deduplication or override a measured reset.
            { title: "Claude weekly", window: measured, usageKnown: false },
            {
              title: "primary",
              window: { usedPercent: 0, resetsAt: "2027-01-03T00:00:00Z" },
              usageKnown: false,
            },
          ],
        },
      },
    ],
    [],
  );
  const { providers } = JSON.parse(run("--json").stdout);
  expect(providers.antigravity.remaining).toEqual({ primary: 80 });
  expect(providers.antigravity.resetsAt).toEqual({
    primary: "2027-01-01T00:00:00Z",
    "Claude 5h": "2027-01-02T18:00:00Z",
    "Claude week": "2027-01-01T00:00:00Z",
  });
});
