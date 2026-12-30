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
    tokens30d: 1234567,
    tokenSource: "local",
    remaining: { "5h": 0, week: 87.5, Fable: 100 },
    resetsAt: { "5h": resetsAt },
  });
  expect(providers.kimi).toMatchObject({
    tokensToday: null,
    tokens30d: null,
    remaining: { "5h": 100 },
  });
  expect(providers.codex).toMatchObject({ tokensToday: 1234, remaining: {} });
  const { stdout } = run();
  expect(stdout).toMatch(/claude +0 +1.23M +5h 0%, week 88%, Fable 100%/);
  expect(stdout).toMatch(/kimi +— +— +5h 100%/);
  expect(stdout).toMatch(/codex +1.23K +6.31B +—/);
});

it("uses exactly 30 local calendar dates from a daily chart and refuses a partial sum", () => {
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
        provider: "incomplete",
        usage: { details: [{ chart: { ...chart, points: points.slice(0, 29) } }] },
      },
    ],
    [],
  );
  const { providers } = JSON.parse(run("--json").stdout);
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
