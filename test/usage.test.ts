import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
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

function fake(usage: unknown[], cost: unknown[], status = 0) {
  writeFileSync(
    path.join(box.work, "codexbar"),
    `#!/usr/bin/env node
const [cmd, flag] = process.argv.slice(2);
if (flag !== "--json-only" || !["usage", "cost"].includes(cmd)) process.exit(2);
console.error("private diagnostic");
console.log(JSON.stringify(cmd === "usage" ? ${JSON.stringify(usage)} : ${JSON.stringify(cost)}));
if (cmd === "usage") process.exitCode = ${status};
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

it("refines a mid-day reset with hourly data only if every needed hour is present", () => {
  box.env.TZ = "UTC";
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  const start = Date.parse(yesterday + "T21:30:00Z");
  const resetsAt = new Date(start + 7 * 86400000).toISOString();
  const daily = {
    title: "Daily tokens",
    unit: "tokens",
    points: [
      { label: today, value: 10 },
      { label: yesterday, value: 100 },
    ],
  };
  const points = [20, 21, 22, 23].map((hour) => ({
    label: yesterday + " " + hour + ":00",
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
    tokensWeek: 16,
    week: { countedFrom: yesterday + "T21:00:00.000Z" },
  });
  expect(providers.gap).toMatchObject({
    tokensWeek: 110,
    week: { countedFrom: yesterday + "T00:00:00.000Z" },
  });
});
