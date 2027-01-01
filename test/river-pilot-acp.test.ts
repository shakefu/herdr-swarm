import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type InitializeResponse,
  type NewSessionResponse,
  type PermissionOption,
  type PromptResponse,
  type RequestPermissionRequest,
  type SessionNotification,
  type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";

import { normalizeConfig } from "../src/state.ts";
import { BUILTIN } from "../src/registry.ts";
import { pickBypassOption } from "../src/bridge.ts";
import {
  parseRiverPilotJson,
  RiverPilotAcp,
  RIVER_PILOT_ARGS_JSON,
  riverPilotCommand,
} from "../src/river-pilot-acp.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(
  ROOT,
  ...(process.env.HERDR_SWARM_TEST_BUNDLE === "1" ? ["dist", "herdr-swarm.js"] : ["src", "cli.ts"]),
);
const FAKE = path.join(ROOT, "test/fake-river-pilot.ts");
type Step = {
  code?: number;
  status?: Record<string, unknown>;
  delayMs?: number;
  stderr?: string;
  readStdin?: boolean;
  json?: boolean;
};
type Scenario = {
  models?: Record<string, unknown>;
  sends?: Step[];
  waits?: Step[];
  create?: Record<string, unknown>;
  setConfig?: Step[];
  launcherPrefix?: boolean;
  stopDelayMs?: number;
};

const fixture = (code: number, status: Record<string, unknown>): Step => ({ code, status });
const done = (reply = "The answer"): Step =>
  fixture(0, { state: "completed", outcome: "replied", reply });
// Larger than a platform pipe buffer: a child that never reads cannot consume
// this before exiting, so these tests exercise EPIPE rather than a fake error.
const undeliverablePrompt = () => "x".repeat(4 * 1024 * 1024);

function approval(id: string): Step {
  return fixture(2, {
    state: "blocked",
    outcome: "needs_human",
    approval: {
      id,
      kind: "approval",
      title: `Allow tool ${id}?`,
      context: "The tool needs approval",
    },
  });
}
function question(id: string, options: unknown, multiple = false): Step {
  return fixture(2, {
    questionId: id,
    state: "blocked",
    outcome: "needs_human",
    question: {
      id,
      question: "Which approach should I use?",
      options,
      multiple,
      recommendation: ["Green"],
      context: "Question context",
    },
  });
}

let dir: string;
let logs: string;
let scenarioFile: string;
let acp: Harness | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "herdr-river-pilot-acp-test-"));
  logs = path.join(dir, "cli.jsonl");
  writeFileSync(logs, "");
  scenarioFile = path.join(dir, "scenario.json");
});

afterEach(async () => {
  if (acp) await acp.close();
  acp = undefined;
  rmSync(dir, { recursive: true, force: true });
});

class Harness {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  connection: ClientConnection;
  updates: SessionNotification[] = [];
  permissions: RequestPermissionRequest[] = [];
  stderr = "";
  picker: (request: RequestPermissionRequest) => string | undefined = () => undefined;
  exited: Promise<number | null>;

  constructor(scenario: Scenario, env: NodeJS.ProcessEnv = {}) {
    writeFileSync(scenarioFile, JSON.stringify(scenario));
    this.child = spawn(process.execPath, [CLI, "river-pilot-acp"], {
      cwd: ROOT,
      env: {
        ...process.env,
        HOME: dir,
        HERDR_RIVER_CONFIG: path.join(dir, "no-daemon"),
        HERDR_SWARM_RIVER_PILOT: process.execPath,
        [RIVER_PILOT_ARGS_JSON]: JSON.stringify([FAKE, "daemon", "cli"]),
        HERDR_SWARM_RIVER_PILOT_WAIT_SECS: "1",
        HERDR_SWARM_RIVER_PILOT_COMMAND_TIMEOUT_MS: "2000",
        FAKE_RIVER_PILOT_LOG: logs,
        FAKE_RIVER_PILOT_SCENARIO: scenarioFile,
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise((resolve) => this.child.once("exit", (code) => resolve(code)));
    this.child.stderr.on("data", (chunk) => (this.stderr += String(chunk)));
    const app = client({ name: "river-pilot-acp-test" })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.updates.push(params);
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        this.permissions.push(params);
        const optionId = this.picker(params);
        return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
      });
    this.connection = app.connect(
      ndJsonStream(
        Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>,
      ),
    );
  }

  initialize(): Promise<InitializeResponse> {
    return this.connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
  }

  async start(): Promise<void> {
    try {
      const result = await this.initialize();
      expect(result.agentInfo?.name).toBe("river-pilot-acp");
    } catch (error) {
      throw new Error(`${(error as Error).message}; adapter stderr: ${this.stderr}`, {
        cause: error,
      });
    }
  }

  async session(cwd = path.join(dir, " work tree ")): Promise<NewSessionResponse> {
    return this.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
  }

  async prompt(
    sessionId: string,
    blocks: { type: "text"; text: string }[] = [{ type: "text", text: "Please do the task" }],
  ): Promise<PromptResponse> {
    return this.connection.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: blocks,
    });
  }

  setConfig(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<SetSessionConfigOptionResponse> {
    return this.connection.agent.request(methods.agent.session.setConfigOption, {
      sessionId,
      configId,
      value,
    });
  }

  async close(): Promise<void> {
    this.connection.close();
    this.child.stdin.end();
    const result = await Promise.race([
      this.exited,
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 500);
        timer.unref();
      }),
    ]);
    if (result === null) this.child.kill("SIGKILL");
    await this.exited;
  }

  texts(): string {
    return this.updates
      .flatMap((u) =>
        u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text"
          ? [u.update.content.text]
          : [],
      )
      .join("\n");
  }
}

async function open(scenario: Scenario = {}, env?: NodeJS.ProcessEnv): Promise<Harness> {
  acp = new Harness(scenario, env);
  await acp.start();
  return acp;
}
function calls(): string[][] {
  return readFileSync(logs, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((row) => {
      const args = JSON.parse(row) as string[];
      return args[0] === "daemon" && args[1] === "cli" ? args.slice(2) : args;
    });
}
function rawCalls(): {
  request: string;
  action?: Record<string, unknown>;
  threadId?: string;
  operation?: string;
  input?: Record<string, unknown>;
}[] {
  return calls()
    .filter((c) => c[0] === "call")
    .map((c) => JSON.parse(c[1]!));
}
function stdinPrompts(): string[] {
  const file = `${logs}.stdin`;
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((row) => JSON.parse(row) as string);
}
function stopCompletions(): string[] {
  const file = `${logs}.stops`;
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
}
async function until(check: () => boolean, message: string): Promise<void> {
  await expect.poll(check, { timeout: 2000, interval: 10, message }).toBe(true);
}
function selected(id: string): (request: RequestPermissionRequest) => string | undefined {
  return () => id;
}
function option(option: RequestPermissionRequest, id: string): PermissionOption {
  return option.options.find((o) => o.optionId === id)!;
}

describe("river-pilot-acp", () => {
  it("fake rejects snake_case or missing workflow thread ids", () => {
    writeFileSync(scenarioFile, "{}");
    for (const extra of [{ thread_id: randomUUID() }, {}]) {
      const result = spawnSync(
        process.execPath,
        [
          FAKE,
          "call",
          JSON.stringify({ request: "workflow", operation: "create", input: {}, ...extra }),
          "--json",
        ],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: dir,
            HERDR_RIVER_CONFIG: path.join(dir, "no-daemon"),
            FAKE_RIVER_PILOT_LOG: logs,
            FAKE_RIVER_PILOT_SCENARIO: scenarioFile,
          },
        },
      );
      expect(result.status).toBe(64);
      expect(result.stderr).toContain("threadId is required (camelCase, not thread_id)");
    }
  });

  it.each(["--model", "--effort"])("the fake rejects unsupported send/wait %s flags", (flag) => {
    writeFileSync(scenarioFile, "{}");
    for (const command of [
      ["send", "thread-1", "-", "--wait"],
      ["wait", "thread-1", "request-1"],
    ]) {
      const result = spawnSync(
        process.execPath,
        [FAKE, "thread", ...command, flag, "medium", "--json"],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: dir,
            HERDR_RIVER_CONFIG: path.join(dir, "no-daemon"),
            FAKE_RIVER_PILOT_LOG: logs,
            FAKE_RIVER_PILOT_SCENARIO: scenarioFile,
          },
        },
      );
      expect(result.status).toBe(64);
      expect(result.stderr).toContain(`unsupported or repeated argument ${flag}`);
    }
  });

  it("routes separate argv arrays without a shell", () => {
    const bin = "/path with spaces/River Pilot";
    expect(
      riverPilotCommand({
        HERDR_SWARM_RIVER_PILOT: bin,
        HERDR_SWARM_RIVER_PILOT_ARGS: "daemon cli --host other",
      }),
    ).toEqual({ bin, args: ["daemon", "cli", "--host", "other"] });
    expect(
      riverPilotCommand({
        HERDR_SWARM_RIVER_PILOT: bin,
        [RIVER_PILOT_ARGS_JSON]: JSON.stringify(["daemon cli", "an argument with spaces"]),
      }),
    ).toEqual({ bin, args: ["daemon cli", "an argument with spaces"] });
    expect(BUILTIN["river-pilot-acp"]).toMatchObject({
      name: "river-pilot-acp",
      command: "herdr-swarm",
      args: ["river-pilot-acp"],
      mcp: false,
    });
  });

  it("uses the stock CLI and generous wait defaults", () => {
    const adapter = new RiverPilotAcp({});
    expect(adapter.cli.base).toEqual({ bin: "river-pilot", args: [] });
    expect(adapter.cli.waitSecs).toBe(21_600);
    expect(adapter.cli.commandTimeout).toBe(60_000);
    expect(parseRiverPilotJson('Opening River Pilot.\n{"id":"thread-1"}')).toEqual({
      id: "thread-1",
    });
    expect(() => riverPilotCommand({ [RIVER_PILOT_ARGS_JSON]: "[42]" })).toThrow(
      /JSON array of strings/,
    );
    expect(() => new RiverPilotAcp({ HERDR_SWARM_RIVER_PILOT_WAIT_SECS: "-1" })).toThrow(
      /non-negative/,
    );
  });

  it("advertises only implemented capabilities and creates an idle thread in cwd", async () => {
    const c = await open();
    const initialized = await c.initialize();
    expect(initialized).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "river-pilot-acp" },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
      },
    });
    const cwd = path.join(dir, " work tree ");
    const created = await c.session(cwd);
    expect(created.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const create = rawCalls().find((c) => c.operation === "create")!;
    expect(create.threadId).toBe(created.sessionId);
    expect(create).not.toHaveProperty("thread_id");
    expect(create.input).toEqual({ cwd, title: "herdr-swarm ACP session", newWorktree: false });
    expect(calls().filter((c) => c[0] === "thread" && c[1] === "send")).toEqual([]);
    expect(normalizeConfig(created.configOptions)).toEqual([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        current: "river/test/model-1",
        options: [
          { value: "river/test/model-1", name: "Test one" },
          { value: "river/test/model-2", name: "Test two" },
        ],
      },
      {
        id: "effort",
        name: "Thinking effort",
        category: "thought_level",
        type: "select",
        current: "medium",
        options: [
          { value: "low", name: "low" },
          { value: "medium", name: "medium" },
          { value: "high", name: "high" },
        ],
      },
    ]);
  });

  it("passes explicit initial settings, handles a launcher prefix, and lists models without blocking creation", async () => {
    const c = await open(
      { launcherPrefix: true, models: { models: [] } },
      {
        HERDR_SWARM_RIVER_PILOT_MODEL: "river/custom",
        HERDR_SWARM_RIVER_PILOT_EFFORT: "high",
      },
    );
    const session = await c.session();
    const create = rawCalls().find((c) => c.operation === "create")!;
    expect(create.input).toMatchObject({ model: "river/custom", effort: "high" });
    expect(session.configOptions?.[0]?.currentValue).toBe("river/custom");
    expect(calls().length).toBeGreaterThan(0);
    const argv = readFileSync(logs, "utf8")
      .trim()
      .split("\n")
      .map((r) => JSON.parse(r) as string[]);
    expect(argv.every((c) => c.slice(0, 2).join(" ") === "daemon cli")).toBe(true);
  });

  it("inherits the adapter cwd for a relative CLI launcher instead of stale PWD", async () => {
    const c = await open(
      {},
      { HERDR_SWARM_RIVER_PILOT: path.relative(ROOT, process.execPath), PWD: dir },
    );
    const { sessionId } = await c.session();
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("makes a missing CLI executable actionable during session creation", async () => {
    const c = await open({}, { HERDR_SWARM_RIVER_PILOT: path.join(dir, "not-installed") });
    await expect(c.session()).rejects.toThrow(
      /River Pilot CLI .* was not found.*HERDR_SWARM_RIVER_PILOT/s,
    );
  });

  it("joins text blocks, returns the reply as one update, and resumes a timed-out request", async () => {
    const c = await open({
      sends: [fixture(3, { state: "running", outcome: "pending" }), done("part two")],
      waits: [done("part one")],
    });
    const { sessionId } = await c.session();
    expect(
      await c.prompt(sessionId, [
        { type: "text", text: "hello" },
        { type: "text", text: "world" },
      ]),
    ).toEqual({ stopReason: "end_turn" });
    const send = calls().find((c) => c[0] === "thread" && c[1] === "send")!;
    expect(send).toEqual(["thread", "send", sessionId, "-", "--wait", "--json", "--timeout", "1"]);
    expect(stdinPrompts()).toEqual(["hello\nworld"]);
    expect(calls().flat()).not.toContain("hello\nworld");
    expect(calls().filter((c) => c[0] === "thread" && c[1] === "send")).toHaveLength(1);
    expect(
      calls()
        .find((c) => c[0] === "thread" && c[1] === "wait")
        ?.slice(1, 4),
    ).toEqual(["wait", sessionId, "rp-request-1"]);
    expect(c.texts()).toBe("part one");
    expect(await c.prompt(sessionId, [{ type: "text", text: "next" }])).toEqual({
      stopReason: "end_turn",
    });
    expect(c.texts()).toContain("part two");
    expect(stdinPrompts()).toEqual(["hello\nworld", "next"]);
  });

  it("reports exit 1 with the outcome and reply", async () => {
    const c = await open({
      sends: [
        fixture(1, { state: "failed", outcome: "cancelled", reply: "The human stopped this work" }),
      ],
    });
    const { sessionId } = await c.session();
    await expect(c.prompt(sessionId)).rejects.toThrow(
      /failed or stopped \(cancelled: The human stopped this work\)/,
    );
  });

  it.each([
    [69, /unreachable or too old/],
    [70, /refused the CLI call/],
    [64, /exited 64.*daemon diagnostics/s],
  ])("turns CLI exit %i into a useful ACP error", async (code, message) => {
    const c = await open({
      sends: [{ code, status: { reply: "diagnostic" }, stderr: "daemon diagnostics" }],
    });
    const { sessionId } = await c.session();
    await expect(c.prompt(sessionId)).rejects.toThrow(message);
  });

  it("rejects a successful CLI status when its prompt pipe broke and accepts a new session", async () => {
    const c = await open({
      sends: [
        { ...done("must not be accepted"), readStdin: false },
        done("Recovered in a new session"),
      ],
    });
    const first = await c.session();
    await expect(
      c.prompt(first.sessionId, [{ type: "text", text: undeliverablePrompt() }]),
    ).rejects.toThrow(/success.*stdin.*EPIPE/s);
    const second = await c.session();
    expect(await c.prompt(second.sessionId, [{ type: "text", text: "follow-up" }])).toEqual({
      stopReason: "end_turn",
    });
    expect(c.texts()).toBe("Recovered in a new session");
    expect(stdinPrompts()).toEqual(["follow-up"]);
  });

  it("keeps CLI diagnostics when a banner-only prompt pipe breaks and admits a same-session follow-up", async () => {
    const c = await open({
      launcherPrefix: true,
      sends: [
        {
          code: 64,
          readStdin: false,
          json: false,
          stderr: "reader exited before consuming prompt",
        },
        done("Same session recovered"),
      ],
    });
    const { sessionId } = await c.session();
    await expect(
      c.prompt(sessionId, [{ type: "text", text: undeliverablePrompt() }]),
    ).rejects.toThrow(/exited 64.*reader exited before consuming prompt.*stdin.*EPIPE/s);
    expect(await c.prompt(sessionId, [{ type: "text", text: "follow-up" }])).toEqual({
      stopReason: "end_turn",
    });
    expect(c.texts()).toBe("Same session recovered");
  });

  it("preserves cancellation when a pending prompt write fails", async () => {
    const c = await open({
      sends: [
        { ...done(), readStdin: false, delayMs: 5000 },
        done("Follow-up after broken-pipe cancellation"),
      ],
      stopDelayMs: 100,
    });
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId, [{ type: "text", text: undeliverablePrompt() }]);
    await until(
      () => calls().some((c) => c[0] === "thread" && c[1] === "send"),
      "the non-reading fake send starts",
    );
    c.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    expect(stopCompletions()).toEqual([sessionId]);
    expect(await c.prompt(sessionId, [{ type: "text", text: "follow-up" }])).toEqual({
      stopReason: "end_turn",
    });
    expect(c.texts()).toBe("Follow-up after broken-pipe cancellation");
  });

  it("maps sequential approvals, including deny and the documented allow-once fallback", async () => {
    const c = await open({
      sends: [approval("a1")],
      waits: [approval("a2"), approval("a3"), done("Approved work completed")],
    });
    const { sessionId } = await c.session();
    const answers = ["allow_once", "reject_once", "allow_always"];
    c.picker = () => answers.shift();
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(
      c.permissions.map((p) => [
        p.sessionId,
        p.toolCall.toolCallId,
        option(p, "allow_once").kind,
        option(p, "reject_once").kind,
      ]),
    ).toEqual([
      [sessionId, "river-pilot-approval-a1", "allow_once", "reject_once"],
      [sessionId, "river-pilot-approval-a2", "allow_once", "reject_once"],
      [sessionId, "river-pilot-approval-a3", "allow_once", "reject_once"],
    ]);
    expect(c.permissions[0]?.toolCall.title).toContain("Allow tool a1?\n\nThe tool needs approval");
    expect(option(c.permissions[0]!, "allow_always").name).toContain("no persistent daemon grant");
    const commands = calls().filter((c) => c[0] === "approve");
    expect(commands).toEqual([
      ["approve", sessionId, "--approval", "a1", "--json"],
      ["approve", sessionId, "--approval", "a2", "--deny", "--json"],
      ["approve", sessionId, "--approval", "a3", "--json"],
    ]);
    expect(c.texts()).toBe("Approved work completed");
  });

  it("answers a single-selection question by its exact option text", async () => {
    const c = await open({
      sends: [question("q1", ["Green", " Blue with spaces "])],
      waits: [done("Question answered")],
    });
    const { sessionId } = await c.session();
    c.picker = selected("option-1");
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(c.permissions).toHaveLength(1);
    expect(c.permissions[0]?.toolCall.toolCallId).toBe("river-pilot-question-q1");
    expect(c.permissions[0]?.toolCall.title).toContain("Recommendation: Green");
    expect(calls().filter((c) => c[0] === "answer")).toEqual([
      ["answer", sessionId, "--question", "q1", "--choose", " Blue with spaces ", "--json"],
    ]);
    expect(c.permissions[0]?.options.map((o) => [o.name, o.kind])).toEqual([
      ["Green", "reject_once"],
      [" Blue with spaces ", "reject_once"],
      ["Answer in River Pilot (free text)", "allow_once"],
    ]);
    expect(c.texts()).toBe("Question answered");
  });

  it("bypass permission selection defers questions instead of choosing an answer", async () => {
    const c = await open({
      sends: [question("q1", ["Green", "Blue"])],
      waits: [done("A human answered elsewhere")],
    });
    const { sessionId } = await c.session();
    c.picker = (request) => pickBypassOption(request.options)?.optionId;
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(c.permissions).toHaveLength(1);
    expect(option(c.permissions[0]!, "defer").kind).toBe("allow_once");
    expect(c.permissions[0]?.options.filter((o) => o.kind.startsWith("allow_"))).toHaveLength(1);
    expect(calls().filter((c) => c[0] === "answer")).toEqual([]);
    expect(c.texts()).toContain(`river-pilot://thread/${sessionId}?question=q1`);
    expect(c.texts()).toContain("A human answered elsewhere");
  });

  it.each([
    { id: "free text", options: [], multiple: false },
    { id: "multiple", options: ["Green", "Blue"], multiple: true },
  ])(
    "hands off $id questions visibly and keeps waiting without a permission request",
    async ({ options, multiple }) => {
      const c = await open({
        sends: [question("q1", options, multiple)],
        waits: [done("A human answered elsewhere")],
      });
      const { sessionId } = await c.session();
      expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
      expect(c.permissions).toEqual([]);
      expect(c.texts()).toContain("Which approach should I use?");
      expect(c.texts()).toContain(`river-pilot://thread/${sessionId}?question=q1`);
      expect(calls().filter((c) => c[0] === "answer")).toEqual([]);
      expect(calls().filter((c) => c[0] === "thread" && c[1] === "wait")).toHaveLength(1);
      expect(c.texts()).toContain("A human answered elsewhere");
    },
  );

  it("defers a selectable question when ACP's answer-in-River-Pilot option is picked", async () => {
    const c = await open({ sends: [question("q1", ["Green", "Blue"])], waits: [done()] });
    const { sessionId } = await c.session();
    c.picker = selected("defer");
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(calls().filter((c) => c[0] === "answer")).toEqual([]);
    expect(c.texts()).toContain(`river-pilot://thread/${sessionId}?question=q1`);
  });

  it("hands off a paused queue without inventing a question or approval", async () => {
    const c = await open({
      sends: [fixture(2, { state: "paused", outcome: "needs_human", question: null })],
      waits: [done("Queue resumed")],
    });
    const { sessionId } = await c.session();
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(c.permissions).toEqual([]);
    expect(c.texts()).toContain("paused");
    expect(c.texts()).toContain(`river-pilot://thread/${sessionId}`);
  });

  it("stops the remote turn when a permission request is cancelled", async () => {
    const c = await open({ sends: [approval("a1")], stopDelayMs: 100 });
    const { sessionId } = await c.session();
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "cancelled" });
    expect(calls().filter((c) => c[0] === "thread" && c[1] === "stop")).toEqual([
      ["thread", "stop", sessionId, "--json"],
    ]);
    expect(stopCompletions()).toEqual([sessionId]);
    expect(calls().filter((c) => c[0] === "approve")).toEqual([]);
  });

  it("session/cancel kills the waiting CLI, awaits stop, and admits a follow-up", async () => {
    const c = await open({
      sends: [{ ...done(), delayMs: 5000 }, done("Follow-up completed")],
      stopDelayMs: 150,
    });
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    await until(
      () => calls().some((c) => c[0] === "thread" && c[1] === "send"),
      "the fake send starts",
    );
    c.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    await until(
      () => calls().some((c) => c[0] === "thread" && c[1] === "stop"),
      "the daemon receives stop",
    );
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    expect(calls().filter((c) => c[0] === "thread" && c[1] === "stop")).toEqual([
      ["thread", "stop", sessionId, "--json"],
    ]);
    expect(stopCompletions()).toEqual([sessionId]);
    await until(() => existsSync(`${logs}.signals`), "the waiting child receives SIGTERM");
    expect(readFileSync(`${logs}.signals`, "utf8")).toBe("SIGTERM\n");
    expect(c.texts()).toBe("");
    expect(await c.prompt(sessionId, [{ type: "text", text: "follow-up" }])).toEqual({
      stopReason: "end_turn",
    });
    expect(stdinPrompts()).toEqual(["Please do the task", "follow-up"]);
    expect(c.texts()).toBe("Follow-up completed");
  });

  it("stops its threads when the ACP client disconnects without cancel", async () => {
    const c = await open({ sends: [{ ...done(), delayMs: 5000 }] });
    const { sessionId } = await c.session();
    const prompt = expect(c.prompt(sessionId)).rejects.toThrow(/closed/i);
    await until(
      () => calls().some((c) => c[0] === "thread" && c[1] === "send"),
      "the fake send starts",
    );
    c.child.stdin.end();
    await until(
      () => calls().some((c) => c[0] === "thread" && c[1] === "stop"),
      "the daemon receives stop after disconnect",
    );
    expect(calls().filter((c) => c[0] === "thread" && c[1] === "stop")).toEqual([
      ["thread", "stop", sessionId, "--json"],
    ]);
    await prompt;
  });

  it("changes model and effort through act set_model with each model's advertised efforts", async () => {
    const c = await open({
      models: {
        models: [
          { id: "river/test/model-1", model: "Test one", efforts: ["low", "medium", "high"] },
          { id: "river/test/model-2", model: "Test two", efforts: ["high", "max"] },
          { id: "river/test/model-3", model: "No effort metadata" },
        ],
      },
    });
    const { sessionId } = await c.session();
    await expect(c.setConfig(sessionId, "effort", "max")).rejects.toThrow(/Unknown value/);
    const changed = await c.setConfig(sessionId, "model", "river/test/model-2");
    expect(changed.configOptions?.[0]?.currentValue).toBe("river/test/model-2");
    expect(normalizeConfig(changed.configOptions)?.[1]).toMatchObject({
      current: "high",
      options: [
        { value: "high", name: "high" },
        { value: "max", name: "max" },
      ],
    });
    expect((await c.setConfig(sessionId, "effort", "max")).configOptions?.[1]?.currentValue).toBe(
      "max",
    );
    const withoutMetadata = await c.setConfig(sessionId, "model", "river/test/model-3");
    expect(normalizeConfig(withoutMetadata.configOptions)?.[1]).toMatchObject({
      current: "max",
      options: [
        { value: "low", name: "low" },
        { value: "medium", name: "medium" },
        { value: "high", name: "high" },
        { value: "max", name: "max" },
      ],
    });
    expect(
      rawCalls()
        .filter((c) => c.action?.action === "set_model")
        .map((c) => c.action),
    ).toEqual([
      {
        action: "set_model",
        id: sessionId,
        model: "river/test/model-2",
        effort: "high",
        window: 0,
      },
      { action: "set_model", id: sessionId, model: "river/test/model-2", effort: "max", window: 0 },
      { action: "set_model", id: sessionId, model: "river/test/model-3", effort: "max", window: 0 },
    ]);
    await expect(c.setConfig(sessionId, "mode", "yolo")).rejects.toThrow(
      /Unknown River Pilot config option/,
    );
    await expect(c.setConfig(sessionId, "model", "not-offered")).rejects.toThrow(/Unknown value/);
    await expect(c.prompt("missing-session")).rejects.toMatchObject({
      code: -32002,
      data: { sessionId: "missing-session" },
    });
  });
});
