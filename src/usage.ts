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

// Daily charts use local dates. Require a complete window before adding up a month.
function tokens(cost: Row | undefined, details: z.infer<typeof detail>[], today: Date) {
  if (cost?.sessionTokens != null || cost?.last30DaysTokens != null) {
    return {
      tokensToday: cost.sessionTokens ?? null,
      tokens30d: cost.last30DaysTokens ?? null,
      tokenSource: cost.source ?? "cost",
    };
  }
  const points = details.find(
    ({ chart }) => chart?.unit === "tokens" && chart.title === "Daily tokens",
  )?.chart?.points;
  const daily = new Map(points?.map((p) => [p.label, p.value]));
  const day = new Date(today);
  const tokensToday = daily.get(localDate(day)) ?? null;
  let total = 0;
  for (let i = 0; i < 30; i++) {
    const count = daily.get(localDate(day));
    if (count == null)
      return { tokensToday, tokens30d: null, tokenSource: points?.length ? "provider" : null };
    total += count;
    day.setDate(day.getDate() - 1);
  }
  return { tokensToday, tokens30d: total, tokenSource: "provider" };
}

function localDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-");
}

function labelFor(label: string, minutes?: number | null): string {
  if (label === "Credits") return "credits";
  if (label === "Weekly") return "week";
  if (label === "Session" && minutes === 300) return "5h";
  if (label === "Total usage" && minutes === 43200) return "month";
  if (label === "Fable only") return "Fable";
  return label.replace(/5-hour( usage)?$/, "5h").replace(/ weekly$/, " week");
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
  for (const { title, window } of [...windows, ...extra]) {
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

export async function runUsage(json: boolean): Promise<number> {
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
          ...tokens(c, u?.usage?.details ?? [], today),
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
      return [name, count(p.tokensToday), count(p.tokens30d), left || "—"];
    });
    process.stdout.write(formatTable([["PROVIDER", "TODAY", "30D", "REMAINING"], ...rows]) + "\n");
  }
  if (!incomplete.length) return 0;
  process.stderr.write(
    "Incomplete CodexBar report: " + incomplete.map(printable).join(", ") + "\n",
  );
  return 1;
}
