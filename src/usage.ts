import { execFile } from "node:child_process";
import * as z from "zod";

import { formatTable, printable, printJson } from "./util.ts";

// Keep only the fields we use. The full responses can include account identities and projects.
const rate = z.object({
  usedPercent: z.number().nullish(),
  resetsAt: z.string().nullish(),
  windowMinutes: z.number().nullish(),
});
const detail = z.object({
  title: z.string().nullish(),
  rows: z.array(z.object({ label: z.string(), value: z.string() })).nullish(),
  chart: z
    .object({
      title: z.string().nullish(),
      unit: z.string().nullish(),
      points: z.array(z.object({ label: z.string(), value: z.number() })).nullish(),
    })
    .nullish(),
});
const row = z.object({
  provider: z.string().min(1),
  error: z.unknown().optional(),
  source: z.string().nullish(),
  daily: z.array(z.object({ date: z.string(), totalTokens: z.number().nullish() })).nullish(),
  sessionTokens: z.number().nullish(),
  last30DaysTokens: z.number().nullish(),
  historyCoverageIsEstablished: z.boolean().nullish(),
  rateWindowLabels: z.record(z.string(), z.string()).nullish(),
  usage: z
    .object({
      primary: rate.nullish(),
      secondary: rate.nullish(),
      tertiary: rate.nullish(),
      extraRateWindows: z.array(z.object({ title: z.string(), window: rate })).nullish(),
      details: z.array(detail).nullish(),
    })
    .nullish(),
});
type Row = z.infer<typeof row>;

interface Result {
  rows: Map<string, Row>;
  failed: boolean;
}

// CodexBar may exit nonzero with usable results from the other providers.
function fetchRows(command: "usage" | "cost"): Promise<Result> {
  return new Promise((resolve, reject) => {
    execFile(
      "codexbar",
      [command, "--json-only"],
      { timeout: 90_000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        if (err?.code === "ENOENT") {
          reject(
            new Error(
              "codexbar is not on PATH. Install CodexBar (https://github.com/steipete/CodexBar) and enable its CLI in Settings → Advanced → Install CLI. Check with codexbar --version.",
            ),
          );
          return;
        }
        const rows = new Map<string, Row>();
        let failed = !!err;
        try {
          const data: unknown = JSON.parse(stdout);
          if (!Array.isArray(data)) failed = true;
          else {
            for (const value of data) {
              const parsed = row.safeParse(value);
              if (parsed.success) rows.set(parsed.data.provider, parsed.data);
              else failed = true;
            }
          }
        } catch {
          failed = true;
        }
        resolve({ rows, failed });
      },
    );
  });
}

function localDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-");
}

const weekMinutes = 7 * 24 * 60;
const weekMs = weekMinutes * 60_000;

// Prefer the provider's own weekly reset. Model-specific windows can disagree.
function weekStart(windows: ReturnType<typeof rateWindows>, now: Date) {
  const resets = new Set<number>();
  for (const { title, window } of windows) {
    const general = /^(week|weekly)( usage)?$/i.test(title);
    if (window.windowMinutes !== weekMinutes && !(general && window.windowMinutes == null))
      continue;
    if (!window.resetsAt) continue;
    const next = Date.parse(window.resetsAt);
    if (!(next > now.getTime() && next <= now.getTime() + weekMs)) continue;
    if (general) return new Date(next - weekMs);
    resets.add(next);
  }
  if (resets.size === 1) return new Date([...resets][0]! - weekMs);
  return null;
}

function daysAgo(today: Date, n: number) {
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() - n);
}

// Use the hourly chart only when it covers the whole part of the reset day we need.
// Dates with a clock change have ambiguous hourly labels, so keep the daily bucket.
function resetHours(points: Map<string, number>, start: Date, now: Date) {
  const from = new Date(start);
  from.setMinutes(0, 0, 0);
  const tomorrow = daysAgo(start, -1);
  if (!points.size || tomorrow.getTimezoneOffset() !== daysAgo(start, 0).getTimezoneOffset())
    return;
  let total = 0;
  for (const d = new Date(from); d < tomorrow && d <= now; d.setHours(d.getHours() + 1)) {
    const value = points.get(localDate(d) + " " + String(d.getHours()).padStart(2, "0") + ":00");
    if (value == null) return;
    total += value;
  }
  return { from, total };
}

function tokens(cost: Row | undefined, usage: Row | undefined, today: Date, month: boolean) {
  function chart(title: string) {
    const points = usage?.usage?.details?.find(
      ({ chart }) => chart?.unit === "tokens" && chart.title === title,
    )?.chart?.points;
    return new Map(points?.map((p) => [p.label, p.value]));
  }
  const local =
    !!cost?.daily?.length || cost?.sessionTokens != null || cost?.last30DaysTokens != null;
  const daily = local
    ? new Map(cost?.daily?.map((d) => [d.date, d.totalTokens]))
    : chart("Daily tokens");
  const tokenSource = local ? (cost?.source ?? "cost") : daily.size ? "provider" : null;
  if (cost?.sessionTokens != null) daily.set(localDate(today), cost.sessionTokens);
  const tokensToday = daily.get(localDate(today)) ?? null;

  // Cost history omits inactive dates. Provider charts must explicitly cover each date.
  const sparse = !!cost?.daily?.length && cost.historyCoverageIsEstablished === true;
  function sum(from: Date, first?: number) {
    let total = 0;
    for (const d = new Date(from); d <= today; d.setDate(d.getDate() + 1)) {
      const date = localDate(d);
      if (sparse && !daily.has(date)) continue;
      const n = (d.getTime() === from.getTime() ? first : undefined) ?? daily.get(date);
      if (n == null) return null;
      total += n;
    }
    return total;
  }

  const reset = weekStart(rateWindows(usage), today);
  const start = reset ?? daysAgo(today, 6);
  const day = daysAgo(start, 0);
  const hours =
    !local && start > day ? resetHours(chart("Hourly tokens"), start, today) : undefined;
  const countedFrom = hours?.from ?? day;
  const tokensWeek = sum(day, hours?.total);
  const week =
    tokensWeek == null
      ? undefined
      : {
          basis: reset ? "reset" : "rolling",
          start: start.toISOString(),
          ...(countedFrom < start ? { countedFrom: countedFrom.toISOString() } : {}),
        };
  return {
    tokensToday,
    tokensWeek,
    week,
    ...(month ? { tokens30d: cost?.last30DaysTokens ?? sum(daysAgo(today, 29)) } : {}),
    tokenSource,
  };
}

function labelFor(label: string, minutes?: number | null): string {
  if (label === "Credits") return "credits";
  if (label === "Weekly") return "week";
  if (label === "Session" && minutes === 300) return "5h";
  if (label === "Total usage" && minutes === 43200) return "month";
  if (label === "Fable only") return "Fable";
  return label.replace(/5-hour( usage)?$/, "5h").replace(/ weekly$/, " week");
}

function rateWindows(usage: Row | undefined) {
  const data = usage?.usage;
  const extra = data?.extraRateWindows ?? [];
  const windows = [];
  for (const slot of ["primary", "secondary", "tertiary"] as const) {
    const window = data?.[slot];
    if (!window) continue;
    // Antigravity repeats its model summaries in the more specific named windows.
    if (
      usage?.provider === "antigravity" &&
      extra.some(
        (e) =>
          e.window.windowMinutes === window.windowMinutes &&
          e.window.usedPercent === window.usedPercent &&
          e.window.resetsAt === window.resetsAt,
      )
    )
      continue;
    windows.push({ title: usage?.rateWindowLabels?.[slot] ?? slot, window });
  }
  return [...windows, ...extra];
}

function quotas(usage: Row | undefined) {
  const data = usage?.usage;
  const remaining: Record<string, number | string> = Object.create(null);
  const resetsAt: Record<string, string> = Object.create(null);
  // OpenRouter's generic "Credits" percentage can refer to the key cap, not the account.
  if (usage?.provider === "openrouter") {
    for (const section of data?.details ?? []) {
      for (const item of section.rows ?? []) {
        if (section.title === "Credits" && item.label === "Remaining")
          remaining.balance = item.value;
        if (item.label === "API key remaining") remaining.key = item.value;
      }
    }
    if (remaining.key) return { remaining };
  }
  for (const { title, window } of rateWindows(usage)) {
    if (window.usedPercent == null) continue;
    const key = labelFor(title, window.windowMinutes);
    remaining[key] = Number(Math.max(0, 100 - window.usedPercent).toFixed(4));
    if (window.resetsAt) resetsAt[key] = window.resetsAt;
  }
  return { remaining, ...(Object.keys(resetsAt).length ? { resetsAt } : {}) };
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
function count(n: number | null): string {
  return n === null ? "—" : compact.format(n);
}

function display(value: number | string): string {
  if (typeof value === "string") return printable(value);
  if (value > 0 && value < 1) return "<1%";
  if (value > 99 && value < 100) return ">99%";
  return Math.round(value) + "%";
}

export async function runUsage(json: boolean, month: boolean): Promise<number> {
  const [usage, cost] = await Promise.all([fetchRows("usage"), fetchRows("cost")]);
  const today = new Date();
  const names = new Set([...usage.rows.keys(), ...cost.rows.keys()]);
  if (!names.size)
    throw new Error(
      "No CodexBar results. Check enabled providers with codexbar usage and token history with codexbar cost.",
    );
  const incomplete: string[] = [];
  if (usage.failed) incomplete.push("usage");
  if (cost.failed) incomplete.push("cost");
  const providers = Object.fromEntries(
    Array.from(names, (name) => {
      const u = usage.rows.get(name);
      const c = cost.rows.get(name);
      const partial = u?.error || c?.error || c?.historyCoverageIsEstablished === false;
      if (partial) incomplete.push(name);
      return [
        name,
        {
          ...tokens(c, u, today, month),
          ...quotas(u),
          ...(partial ? { partial: true } : {}),
        },
      ] as const;
    }),
  );
  if (json) {
    printJson({ date: localDate(today), providers, ...(incomplete.length ? { incomplete } : {}) });
  } else {
    const rows = Object.entries(providers).map(([name, p]) => {
      const left = Object.entries(p.remaining)
        .map(([key, v]) => printable(key) + " " + display(v))
        .join(", ");
      const weekly =
        (p.week?.countedFrom ? "~" : "") +
        count(p.tokensWeek) +
        (p.week?.basis === "rolling" ? " (7d)" : "");
      return [
        name,
        count(p.tokensToday),
        weekly,
        ...(month ? [count(p.tokens30d ?? null)] : []),
        left || "—",
      ];
    });
    const header = ["PROVIDER", "TODAY", "WEEK", ...(month ? ["30D"] : []), "REMAINING"];
    process.stdout.write(formatTable([header, ...rows]) + "\n");
    if (Object.values(providers).some((p) => p.week?.countedFrom))
      process.stdout.write("~ includes the full reset day or hour.\n");
  }
  if (!incomplete.length) return 0;
  process.stderr.write(
    "Incomplete CodexBar report: " + incomplete.map(printable).join(", ") + "\n",
  );
  return 1;
}
