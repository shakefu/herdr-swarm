import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { INSTRUCTIONS_MAX } from "../src/rules.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { CLI, DIALOG, makeSandbox, menuArgv, sleep, type Sandbox } from "./helpers.ts";

interface ToolResult {
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

let sb: Sandbox;
let fake: FakeHc;
let client: Client;
let stderr = "";

/** A transport running `herdr-swarm mcp` from source as terminal t1, under the fake hc. */
function serverTransport(extraEnv: Record<string, string> = {}): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "mcp"],
    cwd: sb.work,
    env: {
      PATH: `${fake.binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
      HOME: fake.home,
      HERDR_SWARM_CONFIG: sb.config,
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: fake.socketPath,
      HC_SCOPE: "fake",
      HERDR_SWARM_REMOTES: path.join(sb.dir, "remotes.json"),
      HERDR_SWARM_TIERS: path.join(sb.dir, "tiers.json"),
      ...extraEnv,
    },
    stderr: "pipe",
  });
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function text(res: ToolResult): string {
  return res.content.map((c) => c.text ?? "").join("");
}

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, { env: sb.env, machines: { lab: {} } });
  const templates = path.join(fake.home, ".config", "herdr-core", "templates");
  mkdirSync(templates, { recursive: true });
  writeFileSync(
    path.join(templates, "reviewer.md"),
    "---\nname: reviewer\ndescription: Reviews code\ncommand: herdr-swarm run fake\n---\nYou review.\n",
  );
  // One A2A remote nothing listens on: the instructions name it; its card fails to load.
  writeFileSync(
    path.join(sb.dir, "remotes.json"),
    JSON.stringify({ lab: { url: "http://127.0.0.1:1", token: "t" } }),
  );
  // A model table of the fake agent's three models: `large` leads, and is surest at `high`;
  // `medium` at `low` has no price, so a pick weighs it by `medium`'s dearest, 2 (not the
  // median, 1, that a model with no price at all is weighed by).
  const entry = (model: string, effort: string, ability: number, cost: number | null) => ({
    model,
    name: model,
    lab: `${model}-lab`,
    effort,
    ability,
    // `large` is surest at `high`, and far enough over the floor that no draw (never more than
    // about 7.4 errors off) takes it under; `medium` and `small` are near enough that one
    // could, so they are exact: the picks below are exact.
    error: model !== "large" ? 0 : effort === "high" ? 0.05 : 0.15,
    cost,
    successCost: null,
    latency: null,
    coding: null,
    benchmarks: 20,
    released: "2026-10-01",
  });
  writeFileSync(
    path.join(sb.dir, "tiers.json"),
    JSON.stringify({
      generated: "2026-12-11",
      sources: [],
      method: {
        since: "2025-06-01",
        bootstrap: 100,
        floor: 0.3,
        floorShare: 0.15,
        step: 0.2,
        maxError: 0.2,
      },
      entries: [
        entry("large", "unknown", 1.6, 4),
        entry("large", "high", 1.6, 5),
        entry("medium", "unknown", 1.0, 2),
        entry("medium", "low", 0.98, null),
        entry("small", "unknown", 0.5, 0.1),
        entry("elsewhere", "unknown", 3, 1),
      ],
      similarity: { models: [], rows: [] },
    }),
  );
  // t1: the caller, a bridge around the fake agent, so it reports status like a real parent.
  const parent = await fake.run(["herdr-swarm", "run", "fake"], ["--cwd", sb.work]);
  expect(parent.address).toBe("t1");
  for (let i = 0; i < 100 && !fake.get("t1")?.status; i++) await sleep(100);

  const transport = serverTransport();
  transport.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  client = new Client({ name: "mcp-test", version: "0.0.0" });
  await client.connect(transport);
});

afterAll(async () => {
  await client.close().catch(() => undefined);
  await fake.close();
  sb.cleanup();
});

describe("herdr-swarm mcp", () => {
  it("lists its tools and tells the agent its terminal, agents, templates and remotes", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "answer_menu",
        "answer_permission",
        "cancel",
        "command",
        "delegate",
        "delegate_cancel",
        "delegate_wait",
        "guide",
        "keys",
        "kill",
        "list",
        "pick_models",
        "prompt",
        "read",
        "remotes",
        "set_config",
        "spawn",
        "wait",
      ].sort(),
    );
    const pickDescription = tools.find((t) => t.name === "pick_models")!.description!;
    expect(pickDescription.length).toBeLessThan(2000);
    expect(pickDescription).toContain(
      "costBasis is measured, model-dearest or median respectively.",
    );
    expect(pickDescription).toContain("neutral default");
    expect(pickDescription).toContain("not a cost estimate");
    const spawn = tools.find((t) => t.name === "spawn")!;
    expect(spawn.description).toContain("Returns at once");
    expect(spawn.inputSchema).toMatchObject({ type: "object" });
    expect(tools.find((t) => t.name === "delegate")!.inputSchema).toMatchObject({
      type: "object",
      required: ["remote", "text"],
    });
    // Not a shepherd: no adopt or release, bypass stays the default, no shepherd rules.
    expect(JSON.stringify(spawn.inputSchema)).toContain("bypass (default)");
    // The instructions are short: a client may cut them, or show the agent none.
    const short = client.getInstructions() ?? "";
    expect(short.length).toBeLessThan(INSTRUCTIONS_MAX);
    expect(short).toContain("terminal t1");
    expect(short).toContain("Call guide before your first spawn");
    expect(short).toContain("reach only your own swarm");
    expect(short).not.toMatch(/shepherd|swarm-events|<next>/);
    // The guide tool holds the whole text.
    expect(tools.find((t) => t.name === "guide")!.description).toContain("before your first spawn");
    const instructions = ((await call("guide")).structuredContent as { guide: string }).guide;
    expect(instructions).not.toMatch(/shepherd|swarm-events|<next>/);
    expect(instructions).toContain("terminal t1");
    // t1 has run the fake agent here: what it offered is listed with it.
    expect(instructions).toContain(
      "- fake (model: small, medium, large; effort: low, medium, high)",
    );
    expect(instructions).toContain("spawn takes model and effort for a registry agent");
    // The table's models that the fake agent offers, by the level each measures at.
    expect(instructions).toContain("- frontier: large\n- standard: medium\n- cheap: small");
    expect(JSON.stringify(spawn.inputSchema)).toContain("The model the agent runs on");
    expect(Object.keys((spawn.inputSchema as { properties: object }).properties)).toEqual(
      expect.arrayContaining(["model", "effort"]),
    );
    expect(instructions).toContain("- reviewer: Reviews code");
    expect(instructions).toContain("Machines (spawn with on");
    expect(instructions).toContain("- lab (connected): lab.fake");
    expect(instructions).toContain("A2A remotes (delegate with remote");
    expect(instructions).toContain("- lab: http://127.0.0.1:1");
  }, 20_000);

  it("shows agent records and remotes in guide as plain lines: no escape, no break", async () => {
    // A HOME of its own, whose record of the fake agent offers models with escapes and breaks.
    const home = path.join(sb.dir, "evil-home");
    const agents = path.join(home, ".herdr", "swarm", "agents");
    mkdirSync(agents, { recursive: true });
    const values = (...v: string[]) => v.map((value) => ({ value, name: value }));
    writeFileSync(
      path.join(agents, "fake.json"),
      JSON.stringify({
        agent: "fake",
        version: null,
        at: 0,
        config: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            current: "plain",
            options: values(
              "\x1b[31mred\x1b[0m",
              "\x1b]7501;state=done:app=x\x07osc",
              "\x1b]8;;https://evil.test\x1b\\link\x1b]8;;\x1b\\",
              "two\nlines\r\n- injected: line",
              "nul\x00del\x7fc1\u009b2J±é",
              // A CSI cut short at the end of a value must not eat the `, ` and the next value.
              "sonnet\x1b[31",
              "opus",
            ),
          },
          {
            id: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            current: "low",
            options: values("low\x1b[2K", "high\tmax"),
          },
        ],
      }),
    );
    const remotes = path.join(sb.dir, "evil-remotes.json");
    writeFileSync(
      remotes,
      JSON.stringify({
        "lab\x1b[1A": { url: "http://127.0.0.1:1/\x1b]0;title\x07\npath" },
        // A CSI cut short at the end of a name must not eat the `: ` and the URL.
        "edge\x1b[31": { url: "http://127.0.0.1:2" },
      }),
    );
    const evil = new Client({ name: "mcp-test-evil", version: "0.0.0" });
    await evil.connect(serverTransport({ HOME: home, HERDR_SWARM_REMOTES: remotes }));
    try {
      const res = (await evil.callTool({ name: "guide", arguments: {} })) as ToolResult;
      const guide = (res.structuredContent as { guide: string }).guide;
      // eslint-disable-next-line no-control-regex -- checking no control character is left
      expect(guide).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
      expect(guide).not.toMatch(/\[31m|\[0m|7501|8;;|\[2K|\[1A/);
      expect(guide).toContain(
        "- fake (model: red, osc, link, two lines - injected: line, nuldelc1±é, sonnet31, opus; effort: low, high max)",
      );
      expect(guide).not.toContain("sonnetpus");
      expect(guide).not.toMatch(/^- injected/m);
      expect(guide).toContain("- lab: http://127.0.0.1:1/ path");
      expect(guide).toContain("- edge31: http://127.0.0.1:2");
    } finally {
      await evil.close().catch(() => undefined);
    }
  }, 20_000);

  it("reaches the A2A client through remotes, delegate and delegate_cancel", async () => {
    const listed = await call("remotes");
    expect(listed.isError).toBeFalsy();
    expect(listed.structuredContent).toEqual({
      remotes: [
        {
          name: "lab",
          url: "http://127.0.0.1:1",
          header: "Authorization",
          token: true,
          error: expect.any(String),
        },
      ],
    });
    const unknown = await call("delegate", { remote: "nope", text: "hi" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/unknown remote "nope" \(known: lab\)/);
    const dead = await call("delegate_cancel", { remote: "lab", taskId: "t" });
    expect(dead.isError).toBe(true);
    expect(text(dead)).toMatch(/fetch|ECONNREFUSED|card/i);
  });

  it("spawns, waits, reads, lists, prompts and kills a child", async () => {
    const spawned = await call("spawn", { agent: "fake", task: "ping", cwd: "." });
    expect(spawned.isError).toBeFalsy();
    expect(spawned.structuredContent).toMatchObject({
      terminal: "t2",
      agent: "fake",
      parent: "t1",
      cwd: realpathSync(sb.work),
      permissions: "bypass",
    });
    expect(JSON.parse(text(spawned))).toEqual(spawned.structuredContent);

    const waited = await call("wait", { terminal: "t2", timeoutSeconds: 10 });
    expect(waited.structuredContent).toMatchObject({
      terminal: "t2",
      settled: true,
      reason: "turn_end",
      status: "done",
      turn: 1,
    });
    expect((waited.structuredContent as { reply: string }).reply).toContain("pong");

    const transcript = await call("read", { terminal: "t2" });
    expect((transcript.structuredContent as { text: string }).text).toContain("> ping\npong");

    const listed = await call("list");
    const terminals = (listed.structuredContent as { terminals: Record<string, unknown>[] })
      .terminals;
    expect(terminals.map((t) => [t.terminal, t.parent, t.depth])).toEqual([
      ["t1", null, 0],
      ["t2", "t1", 1],
    ]);

    const prompted = await call("prompt", { terminal: "t2", text: "again" });
    expect(prompted.structuredContent).toEqual({ turn: 2 });
    const both = await call("wait", { terminals: ["t2"], timeoutSeconds: 10 });
    const results = (both.structuredContent as { results: Record<string, unknown>[] }).results;
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ terminal: "t2", settled: true, turn: 2 });

    const killed = await call("kill", { terminal: "t2" });
    expect(killed.isError).toBeFalsy();
    expect(text(killed)).toBe("null");
    expect(killed.structuredContent).toBeUndefined();
    expect(fake.get("t2")!.state).toBe("finished");
  }, 25_000);

  it("spawns a child on a machine and drives it through hc exec", async () => {
    const spawned = await call("spawn", { agent: "fake", task: "ping", on: "lab" });
    expect(spawned.isError).toBeFalsy();
    expect(spawned.structuredContent).toMatchObject({ terminal: "lab/t1", agent: "fake" });
    const waited = await call("wait", { terminal: "lab/t1", timeoutSeconds: 10 });
    expect(waited.structuredContent).toMatchObject({
      terminal: "lab/t1",
      settled: true,
      reason: "turn_end",
      reply: "pong",
    });
    const execs = fake.state.commands.filter((c) => c[0] === "exec" && c[2] === "lab");
    expect(execs.at(-1)!.slice(execs.at(-1)!.indexOf("--") + 1, -2)).toEqual([
      "herdr-swarm",
      "wait",
      "t1",
      "--json",
    ]);
    const listed = await call("list");
    const rows = (listed.structuredContent as { terminals: Record<string, unknown>[] }).terminals;
    expect(rows.find((r) => r.terminal === "lab/t1")).toMatchObject({
      machine: "lab",
      driver: "exec",
    });
    const killed = await call("kill", { terminal: "lab/t1" });
    expect(killed.isError).toBeFalsy();
    expect(fake.get("lab/t1")!.state).toBe("finished");
  }, 30_000);

  it("returns the neutral median basis from pick_models and spawn", async () => {
    const tiersPath = path.join(sb.dir, "tiers.json");
    const original = readFileSync(tiersPath, "utf8");
    const table = JSON.parse(original) as {
      entries: Array<{ model: string; cost: number | null }>;
    };
    // Keep a single eligible model with exact ability: no draw can change the result.
    for (const entry of table.entries) if (entry.model === "small") entry.cost = null;
    writeFileSync(tiersPath, JSON.stringify(table));
    try {
      const args = { level: "cheap", avoid: ["large", "medium"], strict: true };
      const expected = {
        model: "small",
        cost: null,
        weighedCost: 1,
        costGuessed: true,
        costBasis: "median",
      };
      const result = await call("pick_models", args);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ picks: [expected], short: 0 });
      const spawned = await call("spawn", args);
      expect(spawned.isError).toBeFalsy();
      const child = spawned.structuredContent as { terminal: string; picked: object };
      try {
        expect(child.picked).toMatchObject(expected);
      } finally {
        await call("kill", { terminal: child.terminal });
      }
    } finally {
      writeFileSync(tiersPath, original);
    }
  });

  it("spawns at a level: the model and the effort are picked from what the agents here offer", async () => {
    // `elsewhere` leads the table and no agent here offers it: the frontier is the best of what does.
    const spawned = await call("spawn", { level: "frontier", name: "best" });
    expect(spawned.isError).toBeFalsy();
    const child = spawned.structuredContent as { terminal: string; picked: object };
    expect(child).toMatchObject({ agent: "fake", model: "large", effort: "high" });
    expect(child.picked).toMatchObject({
      agent: "fake",
      model: "large",
      effort: "high",
      key: "large",
      level: "frontier",
      measuredAt: "high",
      cost: 5,
      weighedCost: 5,
      costGuessed: false,
      costBasis: "measured",
    });
    expect(fake.get(child.terminal)!.argv).toEqual(
      expect.arrayContaining(["fake", "--model=large", "--effort=high"]),
    );
    await call("kill", { terminal: child.terminal });
    // An unpriced pick says what it was weighed by: its model's dearest price, a guess.
    const guessed = await call("spawn", {
      level: "cheap",
      avoid: ["large", "small"],
      strict: true,
      name: "guessed",
    });
    expect(guessed.isError).toBeFalsy();
    const unpriced = guessed.structuredContent as { terminal: string; picked: object };
    expect(unpriced.picked).toMatchObject({
      model: "medium",
      effort: "low",
      measuredAt: "low",
      cost: null,
      weighedCost: 2,
      costGuessed: true,
      costBasis: "model-dearest",
    });
    await call("kill", { terminal: unpriced.terminal });

    // Several at once, each another model; an unstated effort runs at one the agent offers.
    const picks = (await call("pick_models", { level: "cheap", count: 5 })).structuredContent as {
      level: string;
      picks: { key: string; effort: string | null; measuredAt: string }[];
      short: number;
    };
    expect(picks.level).toBe("cheap");
    expect(picks.picks.map((p) => p.key).sort()).toEqual(["large", "medium", "small"]);
    expect(picks.short).toBe(2);
    expect(picks.picks.find((p) => p.key === "small")).toMatchObject({
      effort: "medium",
      measuredAt: "unknown",
      cost: 0.1,
      weighedCost: 0.1,
      costGuessed: false,
      costBasis: "measured",
    });
    // `medium`'s cheapest effort has no price: weighed as its dearest sibling, 2.
    expect(picks.picks.find((p) => p.key === "medium")).toMatchObject({
      effort: "low",
      measuredAt: "low",
      cost: null,
      weighedCost: 2,
      costGuessed: true,
      costBasis: "model-dearest",
    });
    // Named under another spelling, a model to avoid is still found.
    const unlike = (
      await call("pick_models", { level: "cheap", count: 3, avoid: ["Vendor/Large"] })
    ).structuredContent as { picks: { key: string }[]; short: number };
    expect(unlike.picks.map((p) => p.key).sort()).toEqual(["medium", "small"]);
    expect(unlike.short).toBe(1);

    // A level is in place of a model, and for this machine's agents.
    const both = await call("spawn", { level: "strong", model: "large" });
    expect(both.isError).toBe(true);
    expect(text(both)).toContain("leave out model, effort and template");
    expect(text(await call("spawn", { level: "strong", on: "lab" }))).toContain("leave out on");
    expect(text(await call("spawn", { agent: "fake", fast: true }))).toContain("go with level");
    const none = await call("spawn", { level: "frontier", agent: "nobody" });
    expect(text(none)).toContain("no model at level frontier can be run by nobody");

    // An agent marked out of tokens is left out of picks until its mark ends.
    const limits = path.join(fake.home, ".herdr", "swarm", "limits");
    mkdirSync(limits, { recursive: true });
    const until = Date.now() + 60_000;
    writeFileSync(
      path.join(limits, "fake.json"),
      JSON.stringify([
        { agent: "fake", scope: null, at: Date.now(), until, message: "usage limit" },
      ]),
    );
    const out = (await call("pick_models", { level: "cheap", count: 2 })).structuredContent;
    expect(out).toMatchObject({
      picks: [],
      short: 2,
      outOfTokens: [{ agent: "fake", scope: null, until }],
    });
    const refused = await call("spawn", { level: "cheap" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("out of tokens: fake until");
    // By name it still starts: the mark only steers picks.
    const named = await call("spawn", { agent: "fake", name: "marked" });
    expect(named.isError).toBeFalsy();
    await call("kill", { terminal: (named.structuredContent as { terminal: string }).terminal });
    // A name to avoid that means no model is said, and refused where avoiding is strict.
    rmSync(path.join(limits, "fake.json"));
    const vague = (await call("pick_models", { level: "cheap", avoid: ["nonsense"] }))
      .structuredContent as { avoidUnknown: string[] };
    expect(vague.avoidUnknown).toEqual(["nonsense"]);
    expect(
      text(await call("pick_models", { level: "cheap", avoid: ["nonsense"], strict: true })),
    ).toContain("no model or lab found for nonsense");
    expect(
      ((await call("pick_models", { level: "cheap" })).structuredContent as { picks: object[] })
        .picks,
    ).toHaveLength(1);
  }, 30_000);

  it("spawns on a model and an effort, and reads and sets them with set_config", async () => {
    const spawned = await call("spawn", { agent: "fake", model: "large", effort: "high" });
    expect(spawned.isError).toBeFalsy();
    const child = spawned.structuredContent as { terminal: string };
    expect(child).toMatchObject({ agent: "fake", model: "large", effort: "high" });
    expect(fake.get(child.terminal)!.argv).toEqual(
      expect.arrayContaining(["--model=large", "--effort=high"]),
    );
    const terminal = child.terminal;
    type Config = { terminal: string; config: { id: string; current: unknown }[] };
    const current = (r: ToolResult): Record<string, unknown> =>
      Object.fromEntries((r.structuredContent as Config).config.map((o) => [o.id, o.current]));

    // Without value it reads: every option, or the one named.
    const all = await call("set_config", { terminal });
    expect(all.isError).toBeFalsy();
    expect((all.structuredContent as Config).terminal).toBe(terminal);
    expect(current(all)).toEqual({ model: "large", reasoning: "high", mode: "yolo", fast: false });
    const one = await call("set_config", { terminal, option: "effort" });
    expect(current(one)).toEqual({ reasoning: "high" });

    const set = await call("set_config", { terminal, option: "model", value: "small" });
    expect(set.isError).toBeFalsy();
    // `small` has no `high`: the agent moved the effort, and the answer shows it.
    expect(current(set)).toMatchObject({ model: "small", reasoning: "medium" });
    expect(
      current(await call("set_config", { terminal, option: "fast", value: true })),
    ).toMatchObject({ fast: true });

    const bad = await call("set_config", { terminal, option: "model", value: "huge" });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/unknown value for model: huge \(offered: small, medium, large\)/);
    const unknown = await call("set_config", { terminal, option: "nope" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/has no option nope/);
    const noOption = await call("set_config", { terminal, value: "large" });
    expect(text(noOption)).toMatch(/needs option with value/);

    // A template's command picks its own model.
    const template = await call("spawn", { template: "reviewer", model: "large" });
    expect(template.isError).toBe(true);
    expect(text(template)).toMatch(/template "reviewer" picks its own model/);
    // A value the agent does not offer: the child runs on its default and the result says so.
    const plain = await call("spawn", { agent: "fake", effort: "extreme" });
    expect(plain.structuredContent).toMatchObject({ effort: "medium" });
    expect((plain.structuredContent as { warnings: string[] }).warnings[0]).toMatch(
      /^effort extreme was not set \(fake runs on medium\)/,
    );
    await call("kill", { terminal: (plain.structuredContent as { terminal: string }).terminal });
    await call("kill", { terminal, graceful: false });
  }, 30_000);

  it("returns isError results instead of throwing", async () => {
    const both = await call("spawn", { agent: "fake", template: "reviewer" });
    expect(both.isError).toBe(true);
    expect(text(both)).toMatch(/exactly one of agent or template/);
    const unknown = await call("read", { terminal: "t99" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/no terminal t99/);
    expect(stderr).not.toMatch(/Error:/);
  });

  it("presses keys in a plain terminal child, and in nothing outside its swarm", async () => {
    const tool = (await client.listTools()).tools.find((t) => t.name === "keys")!;
    expect(tool.inputSchema).toMatchObject({ type: "object", required: ["terminal", "keys"] });
    const dialog = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    const pressed = await call("keys", { terminal: dialog, keys: ["down", "enter"] });
    expect(pressed.isError).toBeFalsy();
    expect(pressed.structuredContent).toMatchObject({
      terminal: dialog,
      keys: ["down", "enter"],
      status: null,
      turn: 0,
    });
    expect((pressed.structuredContent as { screen: string }).screen).toContain(
      String.raw`answered "\u001b[B\r"`,
    );
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter"]);

    const stranger = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"]))
      .address as string;
    const refused = await call("keys", { terminal: stranger, keys: ["enter"] });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/is not in your swarm/);
    // The caller's own terminal is a bridge, and its own.
    expect(text(await call("keys", { terminal: "t1", keys: ["enter"] }))).toMatch(
      /your own terminal/,
    );
    const unknown = await call("keys", { terminal: dialog, keys: ["bogus"] });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/unknown key .*bogus/);
    const none = await call("keys", { terminal: dialog, keys: [] }).catch((err: unknown) => ({
      isError: true,
      content: [{ type: "text", text: String(err) }],
    }));
    expect(none.isError).toBe(true);
    expect(fake.get(stranger)!.keys).toEqual([]);
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter"]);
    await fake.cli(["kill", dialog]);
    await fake.cli(["kill", stranger]);
  });

  it("answers a question menu in a plain terminal child, and in nothing outside its swarm", async () => {
    const tool = (await client.listTools()).tools.find((t) => t.name === "answer_menu")!;
    expect(tool.inputSchema).toMatchObject({ type: "object", required: ["terminal"] });
    const fruit = {
      header: "Pick",
      question: "Which fruit?",
      options: ["Apple", "Banana (Recommended)", "Cherry"],
    };
    const t = (await fake.run(menuArgv([fruit]), ["--no-notify"], "t1")).address as string;
    for (let i = 0; i < 50 && fake.get(t)?.status?.state !== "blocked"; i++) await sleep(50);
    const dry = await call("answer_menu", { terminal: t, dryRun: true });
    expect(dry.isError).toBeFalsy();
    expect(dry.structuredContent).toMatchObject({
      terminal: t,
      answered: false,
      dryRun: true,
      plan: "choose 2. Banana (Recommended)",
      trace: [],
    });
    expect(fake.get(t)!.keys).toEqual([]);
    const done = await call("answer_menu", { terminal: t });
    expect(done.structuredContent).toMatchObject({
      terminal: t,
      answered: true,
      picks: [{ question: "Which fruit?", chosen: ["Banana (Recommended)"] }],
      trace: ["down", "enter:2"],
    });
    expect((done.structuredContent as { screen: string }).screen).toContain("picked");

    const stranger = (await fake.run(menuArgv([fruit]), ["--no-notify"])).address as string;
    const refused = await call("answer_menu", { terminal: stranger });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/is not in your swarm: answer_menu reaches only/);
    expect(text(await call("answer_menu", { terminal: "t1" }))).toMatch(/your own terminal/);
    expect(fake.get(stranger)!.keys).toEqual([]);
    expect(((await call("guide")).structuredContent as { guide: string }).guide).toContain(
      "answer_menu",
    );
    await fake.cli(["kill", t]);
    await fake.cli(["kill", stranger]);
  }, 20_000);

  it("drives and reads only terminals of its own swarm", async () => {
    const stranger = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"]))
      .address as string;
    const sends = (): number =>
      fake.state.commands.filter((c) => ["send", "interrupt", "kill"].includes(c[0]!)).length;
    const before = sends();
    const calls: [string, Record<string, unknown>][] = [
      ["prompt", { terminal: stranger, text: "hello" }],
      ["wait", { terminal: stranger, timeoutSeconds: 1 }],
      ["wait", { terminals: [stranger], timeoutSeconds: 1 }],
      ["read", { terminal: stranger }],
      ["cancel", { terminal: stranger }],
      ["kill", { terminal: stranger }],
      ["answer_permission", { terminal: stranger, requestId: "r", optionId: "allow" }],
      ["set_config", { terminal: stranger }],
      ["set_config", { terminal: stranger, option: "model", value: "large" }],
    ];
    for (const [name, args] of calls) {
      const refused = await call(name, args);
      expect(refused.isError, name).toBe(true);
      expect(text(refused), name).toMatch(/is not in your swarm/);
    }
    expect(text(await call("kill", { terminal: "t1" }))).toMatch(/your own terminal/);
    expect(sends()).toBe(before);
    expect(fake.get(stranger)!.state).not.toBe("finished");
    // list is not scoped: the stranger is still shown.
    const listed = (await call("list", {})).structuredContent as {
      terminals: { terminal: string }[];
    };
    expect(listed.terminals.map((t) => t.terminal)).toContain("t1");

    // A terminal started under the caller's, by something other than this server.
    const below = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    expect((await call("read", { terminal: below })).isError).toBeFalsy();
    expect((await call("kill", { terminal: below, graceful: false })).isError).toBeFalsy();
    await fake.cli(["kill", stranger]);
  }, 20_000);

  it("caps wait under the agent's tool timeout when the bridge passed one", async () => {
    // A child whose turn outlasts any cap; its env is set through the shell since
    // the library cannot set a child's environment.
    const slow = await fake.run(
      ["sh", "-c", "FAKE_DELAY_MS=20000 exec herdr-swarm run fake"],
      ["--no-notify", "--cwd", sb.work],
      "t1",
    );
    const terminal = slow.address as string;
    for (let i = 0; i < 100 && !fake.get(terminal)?.status; i++) await sleep(100);

    // 15 s minus the 10 s margin: every wait ends within 5 s.
    const capped = new Client({ name: "mcp-test-capped", version: "0.0.0" });
    await capped.connect(serverTransport({ HERDR_SWARM_TOOL_TIMEOUT: "15" }));
    try {
      const { tools } = await capped.listTools();
      expect(tools.find((t) => t.name === "wait")!.description).toContain("capped at 5 s");
      const prompted = (await capped.callTool({
        name: "prompt",
        arguments: { terminal, text: "take your time" },
      })) as ToolResult;
      expect(prompted.structuredContent).toEqual({ turn: 1 });
      const started = Date.now();
      const waited = (await capped.callTool({
        name: "wait",
        arguments: { terminal, timeoutSeconds: 600 },
      })) as ToolResult;
      const elapsed = Date.now() - started;
      expect(waited.structuredContent).toMatchObject({
        terminal,
        settled: false,
        reason: "timeout",
        status: "working",
      });
      expect(elapsed).toBeGreaterThanOrEqual(4900);
      expect(elapsed).toBeLessThan(8000);
      await capped.callTool({ name: "kill", arguments: { terminal, graceful: false } });
      expect(fake.get(terminal)!.state).toBe("finished");
    } finally {
      await capped.close().catch(() => undefined);
    }
  }, 30_000);

  it("defaults MCP wait to 120 s when uncapped and wakes early on an inbound caller bridge prompt", async () => {
    const { tools } = await client.listTools();
    const waitTool = tools.find((t) => t.name === "wait")!;
    expect(JSON.stringify(waitTool.inputSchema)).toContain("default 120");
    for (const name of ["delegate", "delegate_wait"]) {
      expect(JSON.stringify(tools.find((t) => t.name === name)!.inputSchema)).toContain(
        "default 600",
      );
    }

    const parentPort = fake.get("t1")!.labels["herdr.swarm.port"]!;
    const slow = await fake.run(
      ["sh", "-c", "FAKE_DELAY_MS=25000 exec herdr-swarm run fake"],
      ["--no-notify", "--cwd", sb.work],
      "t1",
    );
    const terminal = slow.address as string;
    for (let i = 0; i < 100 && !fake.get(terminal)?.status; i++) await sleep(100);

    const live = new Client({ name: "mcp-test-wakeup", version: "0.0.0" });
    await live.connect(serverTransport({ HERDR_SWARM_PARENT_PORT: parentPort }));
    try {
      await live.callTool({
        name: "prompt",
        arguments: { terminal, text: "hold on" },
      });
      const getsBefore = fake.state.commands.filter(
        (c) => c[0] === "get" && c[1] === terminal,
      ).length;
      const pending = live.callTool({
        name: "wait",
        arguments: { terminal, timeoutSeconds: 30 },
      }) as Promise<ToolResult>;
      // Wait until `mine` and `waitOne` have both queried hc and opened the bridge sockets.
      for (
        let i = 0;
        i < 200 &&
        fake.state.commands.filter((c) => c[0] === "get" && c[1] === terminal).length <
          getsBefore + 2;
        i++
      ) {
        await sleep(25);
      }
      await sleep(150);
      await fake.cli(["send", "t1", "--", '<hc from="t88">reporting back</hc>']);
      const woke = await pending;
      expect(woke.isError).toBeFalsy();
      expect(woke.structuredContent).toMatchObject({
        terminal,
        settled: true,
        reason: "message",
        from: "t88",
      });
    } finally {
      await live
        .callTool({ name: "kill", arguments: { terminal, graceful: false } })
        .catch(() => undefined);
      await live.close().catch(() => undefined);
    }
  }, 30_000);
});
