import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clearLimited,
  limitIn,
  limitOn,
  limitsOf,
  markLimited,
  resold,
  scopeOf,
  turnLimit,
} from "../src/limits.ts";

import { withFileLock } from "../src/util.ts";

describe("limits", () => {
  let home: string;
  let before: string | undefined;
  beforeEach(() => {
    before = process.env.HOME;
    home = mkdtempSync(path.join(tmpdir(), "limits-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = before;
    rmSync(home, { recursive: true, force: true });
  });

  it("reads out of tokens and rate limited from what an agent says, with the reset it states", () => {
    const now = new Date(2026, 11, 11, 13, 0, 0);
    expect(limitIn("You've hit your usage limit. Try again in 2 hours.", now)).toEqual({
      minutes: 120,
    });
    expect(limitIn("Claude usage limit reached. Your limit resets at 3pm", now)).toEqual({
      minutes: 120,
    });
    // A reset earlier in the day than now is tomorrow's.
    expect(limitIn("usage limit reached, resets 9:30am", now)).toEqual({ minutes: 20.5 * 60 });
    expect(limitIn("429 Too Many Requests: retry after 30 seconds", now)).toEqual({ minutes: 1 });
    // No reset stated: an hour for an allowance, five minutes for a rate.
    expect(limitIn("Insufficient credits", now)).toEqual({ minutes: 60 });
    expect(limitIn("Error: rate limited by upstream", now)).toEqual({ minutes: 5 });
    expect(limitIn("quota exceeded; try again in 90 days", now)).toEqual({ minutes: 7 * 24 * 60 });
    // Codex, as it arrives: an ACP "Internal error" with the notice in its data.
    const codex =
      'Internal error {"message":"You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 13th, 2026 12:49 AM.","codexErrorInfo":"usageLimitExceeded"}';
    expect(limitIn(codex, now)).toEqual({ minutes: 35 * 60 + 49 });
    expect(limitIn('{"codexErrorInfo":"usageLimitExceeded"}', now)).toEqual({ minutes: 60 });
    // A reset given as a number, and a day with no year.
    const epoch = Math.floor(now.getTime() / 1000) + 3 * 3600;
    expect(limitIn(`Claude AI usage limit reached|${epoch}`, now)).toEqual({ minutes: 180 });
    expect(limitIn('rate limited {"retry_after_ms": 90000}', now)).toEqual({ minutes: 1.5 });
    expect(limitIn("Weekly limit reached · resets Dec 15, 9am", now)).toEqual({
      minutes: 3 * 24 * 60 + 20 * 60,
    });
    // Next year's, and no mark outlasts a week.
    expect(limitIn("limit reached, resets Jan 2", now)).toEqual({ minutes: 7 * 24 * 60 });
    // A rate limit that was "reached" is still a rate limit, not an allowance gone for an hour.
    for (const text of ["rate limit reached", "Rate limit exceeded", "429: limit reached"])
      expect(limitIn(text, now), text).toEqual({ minutes: 5 });
    expect(limitIn("Weekly limit reached", now)).toEqual({ minutes: 60 });
    // A time said to be UTC is UTC whatever zone this machine is in.
    const noon = new Date("2026-12-11T12:00:00Z");
    expect(limitIn("usage limit reached; resets at 3pm UTC", noon)).toEqual({ minutes: 180 });
    expect(limitIn("Weekly limit reached · resets Dec 11, 3pm UTC", noon)).toEqual({
      minutes: 180,
    });
    expect(limitIn("usage limit: try again at Dec 13th, 2026 12:00 AM UTC", noon)).toEqual({
      minutes: 36 * 60,
    });
    // An explicit-year date already past falls back to the default mark, not next year's week cap.
    expect(limitIn("usage limit: try again at Dec 10th, 2026 12:00 AM UTC", noon)).toEqual({
      minutes: 60,
    });
    // Millisecond spans and words starting with `m` (like `month`) are not read as minutes.
    expect(limitIn("Rate limit exceeded. Retry after 500ms", now)).toEqual({ minutes: 1 });
    expect(limitIn("You've hit your 1 month usage limit", now)).toEqual({ minutes: 60 });
    // Context, token, memory and turn limits are not spent plans.
    expect(limitIn("context length limit exceeded", now)).toBeNull();
    expect(limitIn("max_tokens limit reached", now)).toBeNull();
    expect(limitIn("connection reset by peer", now)).toBeNull();
    expect(limitIn("fake-agent refuses boom", now)).toBeNull();
  });

  it("takes a turn's error, or a reply that is only the notice, never a long reply", () => {
    expect(turnLimit({ error: "quota exceeded" })).toEqual({
      minutes: 60,
      message: "quota exceeded",
    });
    expect(
      turnLimit({ reply: "  You're out of usage. Limit reached; resets in 3h.\n" }),
    ).toMatchObject({
      minutes: 180,
    });
    const work = `I added a rate limit to the client.${" It retries on 429.".repeat(30)}`;
    expect(turnLimit({ reply: work })).toBeNull();
    expect(turnLimit({ error: null, reply: "Done." })).toBeNull();
    // A short reply about rate limiting or explaining a quota error is the work, not a notice.
    expect(turnLimit({ reply: "Done: added retry on 429 responses." })).toBeNull();
    expect(turnLimit({ reply: "Fixed the rate-limit middleware; tests pass." })).toBeNull();
    expect(turnLimit({ reply: "The error means quota exceeded on upstream." })).toBeNull();
    expect(turnLimit({ error: "429 Too Many Requests" })).toMatchObject({ minutes: 5 });
  });

  it("marks one plan of an agent, or all of it, until the mark runs out or a turn goes through", () => {
    expect(scopeOf("zai-coding-plan/glm-5.3")).toBe("zai-coding-plan");
    expect(scopeOf("openrouter/anthropic/claude-opus-5.5")).toBe("openrouter/anthropic");
    expect(scopeOf("opus")).toBeNull();
    // Hermes writes the provider before a colon; a tag after one is no provider.
    expect(scopeOf("zai:glm-5.4")).toBe("zai");
    expect(scopeOf("deepseek-r1:free")).toBeNull();
    expect(resold("openrouter/anthropic/claude-opus-5.5")).toBe(true);
    expect(resold("openrouter:anthropic/claude-opus-5.5")).toBe(true);
    expect(resold("zai-coding-plan/glm-5.3")).toBe(false);

    const now = 1_000_000;
    markLimited("opencode", "zai-coding-plan/glm-5.3", 60, "quota exceeded", now);
    expect(limitOn("opencode", "zai-coding-plan/glm-5.4", now + 1)?.scope).toBe("zai-coding-plan");
    // Another plan of the same agent still runs, and so does another agent.
    expect(limitOn("opencode", "xiaomi-token-plan-sgp/mimo-v2.6-pro", now + 1)).toBeUndefined();
    expect(limitOn("claude-acp", "opus", now + 1)).toBeUndefined();
    // It ends by itself.
    expect(limitOn("opencode", "zai-coding-plan/glm-5.3", now + 61 * 60_000)).toBeUndefined();

    // An agent with one plan is out whole; marking again replaces the mark.
    markLimited("claude-acp", "opus", 30, "usage limit", now);
    markLimited("claude-acp", "sonnet", 90, "usage limit", now);
    expect(limitsOf("claude-acp", now + 1)).toHaveLength(1);
    expect(limitOn("claude-acp", "claude-fable-5-2", now + 60 * 60_000)?.message).toBe(
      "usage limit",
    );

    markLimited("claude-acp", "opus", 60, "usage limit");
    clearLimited("claude-acp", "sonnet");
    expect(limitsOf("claude-acp")).toEqual([]);
    expect(existsSync(path.join(home, ".herdr", "swarm", "limits", "claude-acp.json"))).toBe(false);
    clearLimited("never-marked", "x");

    // A lock a dead holder left is taken, not waited on for good.
    const record = path.join(home, "record.json");
    mkdirSync(`${record}.lock`);
    utimesSync(`${record}.lock`, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
    expect(withFileLock(record, () => "ran")).toBe("ran");
    expect(existsSync(`${record}.lock`)).toBe(false);
  });
});
