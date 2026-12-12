/**
 * Agents that are out of tokens. A bridge whose agent says its plan's
 * allowance is spent, or that it is being rate limited, writes a mark:
 * `~/.herdr/swarm/limits/<agent>.json`. A pick by level leaves a marked
 * agent out until the mark runs out, which is what lets the same request
 * land on a plan that still has tokens. A turn that ends well takes the
 * mark away again.
 *
 * What an agent says when it is out differs per agent and nothing in ACP
 * names it, so this reads the text of the error, or of a short reply that
 * is nothing but the notice. It is a best guess with a short life: a mark
 * set wrongly costs an agent an hour of picks, not its use by name.
 */
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { tokenDir } from "./paths.ts";
import { withFileLock, writePrivateFile } from "./util.ts";

/** One mark: who is out, for which of its providers, and until when. */
export interface Limit {
  agent: string;
  /**
   * The provider path of the model that ran out (`zai-coding-plan` of
   * `zai-coding-plan/glm-5.3`): an agent that reaches several plans is out
   * on that one only. null: the agent's models have no such path, and all
   * of it is out.
   */
  scope: string | null;
  /** When it was set and when it ends, in ms since the epoch. */
  at: number;
  until: number;
  /** What the agent said, cut short. */
  message: string;
}

const MINUTE = 60_000;
/** How long a mark lasts when the agent did not say: a plan's allowance, and a rate limit. */
const SPENT_MINUTES = 60;
const RATE_MINUTES = 5;
/** No mark lasts longer, whatever the agent said: a week is the longest allowance there is. */
const MAX_MINUTES = 7 * 24 * 60;

/** An allowance is spent, said outright. */
const SPENT =
  /usage[ _]?limit|quota (?:exceeded|exhausted|reached)|exceeded your (?:current )?quota|out of (?:credits|tokens|usage)|insufficient (?:credits?|balance|quota)|credit balance is too low|hit your (?:\w+ )?limit|resource[_ ]exhausted/i;
/** A limit of some kind was reached: an allowance, unless the text says it is a rate or a non-billing cap. */
const REACHED = /limit (?:reached|exceeded)/i;
const NON_QUOTA_LIMIT =
  /\b(?:context(?:[_ -]length|[_ -]window)?|max[_ -]?tokens?|token[_ -](?:count|length)|memory|turn|step|recursion|stack|file|size|length|output|time|timeout)\s+limit\s+(?:reached|exceeded)/i;
const CONVERSATIONAL_REPLY =
  /\b(?:the error (?:is|means)|error message|fixed|added|implemented|handles?|handling)\b/i;
const RATE = /rate[- ]limit|too many requests|\b429\b|overloaded/i;

const UNITS: Record<string, number> = { s: 1 / 60, m: 1, h: 60, d: 24 * 60 };

/**
 * The minutes until a reset the text states, or null: "in 2 hours",
 * "resets at 3pm", or a date as Codex gives it ("try again at Dec 13th,
 * 2026 12:49 AM", read as local time).
 */
function statedMinutes(text: string, now: Date): number | null {
  // A time said to be UTC is that, whatever zone this machine is in; else it is local.
  const utc = /\d\s*(?:[ap]m)?\s*\(?(?:utc|gmt)\b/i.test(text);
  const dated =
    /\b(?:again|resets?|until)(?:\s+(?:at|on))?\s+([A-Z][a-z]{2,8})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(?:at\s+)?(\d{1,2}:\d\d(?:\s*[AP]M)?)/i.exec(
      text,
    );
  if (dated) {
    const at = Date.parse(`${dated[1]} ${dated[2]}, ${dated[3]} ${dated[4]}${utc ? " UTC" : ""}`);
    return Number.isFinite(at) && at > now.getTime() ? (at - now.getTime()) / MINUTE : null;
  }
  // The same with no year ("resets Dec 15, 9am"): the next such day.
  const day =
    /\b(?:again|resets?|until)(?:\s+(?:at|on))?\s+([A-Z][a-z]{2,8})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(?:at\s+)?(\d{1,2})(?::(\d\d))?\s*([ap]m))?/i.exec(
      text,
    );
  if (day) {
    const hour = day[3] ? (Number(day[3]) % 12) + (day[5]?.toLowerCase() === "pm" ? 12 : 0) : 0;
    const min = Number(day[4] ?? 0);
    const pad = (n: number): string => String(n).padStart(2, "0");
    const baseYear = utc ? now.getUTCFullYear() : now.getFullYear();
    for (const year of [baseYear, baseYear + 1]) {
      const at = Date.parse(
        `${day[1]} ${day[2]}, ${year} ${pad(hour)}:${pad(min)}:00${utc ? " UTC" : ""}`,
      );
      if (Number.isFinite(at) && at > now.getTime()) return (at - now.getTime()) / MINUTE;
    }
  }
  const span =
    /\b(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?|h|hrs?|hours?|d|days?)\b/i.exec(
      text,
    );
  if (span) {
    const raw = (span[2] ?? "m").toLowerCase();
    const unit =
      raw.startsWith("ms") || raw.startsWith("millisecond")
        ? 1 / 60_000
        : (UNITS[raw[0] ?? "m"] ?? 1);
    return Number(span[1]) * unit;
  }
  const clock = /\bresets?(?:\s+at)?\s+(\d{1,2})(?::(\d\d))?\s*(am|pm)\b/i.exec(text);
  if (!clock) return null;
  const hour = (Number(clock[1]) % 12) + (clock[3]?.toLowerCase() === "pm" ? 12 : 0);
  const at = new Date(now);
  if (utc) at.setUTCHours(hour, Number(clock[2] ?? 0), 0, 0);
  else at.setHours(hour, Number(clock[2] ?? 0), 0, 0);
  if (at <= now) at.setTime(at.getTime() + 24 * 60 * MINUTE);
  return (at.getTime() - now.getTime()) / MINUTE;
}

/**
 * Whether `text` says the agent is out of tokens or rate limited, and for
 * how many minutes; null when it says neither.
 */
export function limitIn(text: string, now = new Date()): { minutes: number } | null {
  const rate = RATE.test(text);
  const reached = REACHED.test(text) && !NON_QUOTA_LIMIT.test(text);
  // "rate limit reached" is a rate limit, five minutes, not an allowance gone for an hour.
  const spent = SPENT.test(text) || (reached && !rate);
  if (!spent && !rate) return null;
  // A reset given as a number: seconds since the epoch after a bar (Claude Code's
  // "usage limit reached|1797000000"), or `retry_after_ms` in an error's data.
  const epoch = /\|(\d{10})\b/.exec(text)?.[1];
  const wait = /retry[_-]?after[_-]?ms"?\s*[:=]\s*(\d+)/i.exec(text)?.[1];
  const numbered = epoch
    ? (Number(epoch) * 1000 - now.getTime()) / MINUTE
    : wait
      ? Number(wait) / MINUTE
      : null;
  if (numbered !== null && numbered > 0)
    return { minutes: Math.min(Math.max(numbered, 1), MAX_MINUTES) };
  const stated = statedMinutes(text, now);
  const minutes = stated ?? (spent ? SPENT_MINUTES : RATE_MINUTES);
  return { minutes: Math.min(Math.max(minutes, 1), MAX_MINUTES) };
}

/** A reply longer than this is the agent's work, whatever words are in it. */
const NOTICE_CHARS = 300;

/**
 * The limit a turn ran into, or null: the error of a prompt that failed,
 * or a reply that is nothing but a short notice (some agents end the turn
 * normally and say it in text). A long reply is never read: an agent
 * working on rate limiting writes these words all day. For the same
 * reason a reply counts only when it says the allowance is spent; "429"
 * or "rate limit" in a reply is as likely the work as a notice, and a
 * rate limit that matters fails the prompt. The caller passes no reply
 * for a turn that ran tools.
 */
export function turnLimit(
  turn: { error?: string | null; reply?: string | null },
  now = new Date(),
): { minutes: number; message: string } | null {
  for (const text of [turn.error, turn.reply]) {
    const message = (text ?? "").trim();
    if (!message || (text === turn.reply && message.length > NOTICE_CHARS)) continue;
    const reached = REACHED.test(message) && !NON_QUOTA_LIMIT.test(message);
    if (text === turn.reply && !(SPENT.test(message) || reached)) continue;
    if (text === turn.reply && RATE.test(message) && !SPENT.test(message)) continue;
    if (text === turn.reply && CONVERSATIONAL_REPLY.test(message)) continue;
    const found = limitIn(message, now);
    if (found) return { ...found, message: message.slice(0, NOTICE_CHARS) };
  }
  return null;
}

/**
 * The plan a model is on within its agent: the path in front of its name
 * (`zai-coding-plan/glm-5.3`), or the provider an agent writes before a
 * colon (Hermes: `zai:glm-5.4`); null when the value is the name alone.
 */
export function scopeOf(model: string | null | undefined): string | null {
  const value = model ?? "";
  const slash = value.lastIndexOf("/");
  if (slash > 0) return value.slice(0, slash);
  const colon = value.indexOf(":");
  return colon > 0 &&
    !/^(free|thinking|tee|beta|extended|nitro|online|floor)$/.test(value.slice(colon + 1))
    ? value.slice(0, colon)
    : null;
}

/** Whether an agent reaches `model` through a reseller, paid by the token: OpenRouter, in either spelling. */
export function resold(model: string): boolean {
  return /(^|[/:])openrouter[/:]/i.test(model);
}

function limitsDir(): string {
  return path.join(tokenDir(), "limits");
}

function limitsFile(agent: string): string {
  return path.join(limitsDir(), `${agent.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

/** The marks of `agent` still in force at `now`. */
export function limitsOf(agent: string, now = Date.now()): Limit[] {
  try {
    const marks = JSON.parse(readFileSync(limitsFile(agent), "utf8")) as Limit[];
    return Array.isArray(marks) ? marks.filter((mark) => mark.until > now) : [];
  } catch {
    return [];
  }
}

function writeLimits(agent: string, marks: Limit[]): void {
  if (marks.length) writePrivateFile(limitsFile(agent), `${JSON.stringify(marks, null, 2)}\n`);
  else rmSync(limitsFile(agent), { force: true });
}

/** Mark `agent` out on the plan `model` is on for `minutes`. Returns the mark. */
export function markLimited(
  agent: string,
  model: string | null | undefined,
  minutes: number,
  message: string,
  now = Date.now(),
): Limit {
  const scope = scopeOf(model);
  const mark: Limit = { agent, scope, at: now, until: now + minutes * MINUTE, message };
  withFileLock(limitsFile(agent), () =>
    writeLimits(agent, [...limitsOf(agent, now).filter((m) => m.scope !== scope), mark]),
  );
  return mark;
}

/** Take the mark of the plan `model` is on away: a turn there went through. */
export function clearLimited(agent: string, model: string | null | undefined): void {
  const scope = scopeOf(model);
  // Looked at first without the lock: nearly every turn finds nothing to clear.
  if (!limitsOf(agent).some((mark) => mark.scope === scope)) return;
  withFileLock(limitsFile(agent), () =>
    writeLimits(
      agent,
      limitsOf(agent).filter((mark) => mark.scope !== scope),
    ),
  );
}

/** The mark that keeps `agent` from running `model` now, if any. */
export function limitOn(agent: string, model: string, now = Date.now()): Limit | undefined {
  const scope = scopeOf(model);
  return limitsOf(agent, now).find((mark) => mark.scope === null || mark.scope === scope);
}
