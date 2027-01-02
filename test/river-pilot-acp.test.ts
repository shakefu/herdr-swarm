import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentContext,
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
  RIVER_PILOT_RETIRE_TIMEOUT_MS,
  riverPilotCommand,
  riverPilotRequestId,
} from "../src/river-pilot-acp.ts";
import { compileFakeScript } from "./helpers.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(
  ROOT,
  ...(process.env.HERDR_SWARM_TEST_BUNDLE === "1" ? ["dist", "herdr-swarm.js"] : ["src", "cli.ts"]),
);
const FAKE_SRC = path.join(ROOT, "test/fake-river-pilot.ts");
let FAKE = FAKE_SRC;
let cleanupFake: (() => void) | undefined;

beforeAll(() => {
  const compiled = compileFakeScript(FAKE_SRC);
  FAKE = compiled.file;
  cleanupFake = compiled.cleanup;
});

afterAll(() => {
  cleanupFake?.();
  cleanupFake = undefined;
});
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
  createDelayMs?: number;
  setConfigDelayMs?: number;
  stopCode?: number;
  /** Fail one or more stops without fabricating their successful result. */
  stopCodes?: number[];
  stopStderr?: string;
  deleteSending?: number;
  moveCode?: number;
  moveStderr?: string;
  moveFailures?: number;
  moveDelayMs?: number;
  detailsDelayMs?: number;
  dismissCode?: number;
  dismissStderr?: string;
  answerCode?: number;
  answerStderr?: string;
  detailsCode?: number;
  detailsStderr?: string;
  ignoreSigterm?: boolean;
  initial?: Record<string, unknown>;
  store?: TestStore;
  [key: string]: unknown;
};
type TestItem = {
  id?: string;
  state?: string;
  request?: {
    questions?: Record<string, unknown>[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
};
type TestRequest = {
  requestId: string;
  threadId: string;
  state: string;
  question?: TestItem | null;
  approval?: TestItem | null;
  [key: string]: unknown;
};
type TestEntry = {
  id: string;
  root_id: string;
  workflow_id: string;
  _status: string;
  activeTurn: boolean;
  placement: string;
  hold: string;
  queue: Record<string, unknown>[];
  requests: Record<string, TestRequest>;
  messages: Record<string, unknown>[];
  model?: string;
  effort?: string;
  [key: string]: unknown;
};
type TestStore = {
  threads: Record<string, TestEntry>;
  createKeys: Record<string, string>;
  sends: number;
  waits: number;
  nextRequest: number;
  deleteAttempts?: number;
  moves?: number;
};

const fixture = (code: number, status: Record<string, unknown>): Step => ({ code, status });
const done = (reply = "The answer"): Step =>
  fixture(0, { state: "completed", outcome: "replied", reply });
// Larger than a platform pipe buffer: a child that never reads cannot consume
// this before exiting, so these tests exercise EPIPE rather than a fake error.
const undeliverablePrompt = () => "x".repeat(4 * 1024 * 1024);

function approval(id: string): Step {
  return fixture(2, {
    state: "active",
    outcome: null,
    approval: {
      id,
      kind: "approval",
      text: `Allow tool ${id}?`,
    },
  });
}
function question(id: string, options: unknown, multiple = false): Step {
  return fixture(2, {
    questionId: id,
    state: "active",
    outcome: null,
    question: {
      id,
      question: "Which approach should I use?",
      options,
      multiple,
      recommendation: "Green",
      context: "Question context",
    },
  });
}
function heldBy(step: Step, kind: "question" | "approval", holder: string): Step {
  const result = structuredClone(step);
  const item = result.status?.[kind];
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    throw new Error(`fixture ${kind} is not an object`);
  }
  (item as Record<string, unknown>).threadId = holder;
  return result;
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
  holdPermissions = false;
  private permissionReplies: ((optionId?: string) => void)[] = [];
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
        if (this.holdPermissions) {
          return new Promise((resolve) => {
            this.permissionReplies.push((optionId) =>
              resolve({
                outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
              }),
            );
          });
        }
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

  replyToPermission(optionId: string): void {
    const reply = this.permissionReplies.shift();
    expect(reply, "a held ACP permission reply").toBeDefined();
    reply!(optionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.connection.agent.request(methods.agent.session.close, { sessionId });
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

  signal(signal: NodeJS.Signals): void {
    this.child.kill(signal);
  }

  async close(): Promise<void> {
    this.connection.close();
    this.child.stdin.end();
    const result = await Promise.race([
      this.exited,
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 2000);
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
function testEntry(id: string): TestEntry {
  return {
    id,
    root_id: id,
    workflow_id: `workflow-${id}`,
    _status: "idle",
    activeTurn: false,
    placement: "active",
    hold: "",
    queue: [],
    requests: {},
    messages: [],
    model: "river/test/model-1",
    effort: "medium",
  };
}
function savedStore(): TestStore {
  return JSON.parse(readFileSync(`${scenarioFile}.store`, "utf8")) as TestStore;
}
function editStore(edit: (store: TestStore) => void): void {
  const store = savedStore();
  edit(store);
  writeFileSync(`${scenarioFile}.store`, JSON.stringify(store));
}
async function until(check: () => boolean, message: string): Promise<void> {
  await expect.poll(check, { timeout: 5000, interval: 10, message }).toBe(true);
}
function selected(id: string): (request: RequestPermissionRequest) => string | undefined {
  return () => id;
}
function directAdapter(scenario: Scenario = {}): RiverPilotAcp {
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  return new RiverPilotAcp({
    HOME: dir,
    HERDR_RIVER_CONFIG: path.join(dir, "no-daemon"),
    HERDR_SWARM_RIVER_PILOT: process.execPath,
    [RIVER_PILOT_ARGS_JSON]: JSON.stringify([FAKE, "daemon", "cli"]),
    FAKE_RIVER_PILOT_LOG: logs,
    FAKE_RIVER_PILOT_SCENARIO: scenarioFile,
    HERDR_SWARM_RIVER_PILOT_WAIT_SECS: "1",
    HERDR_SWARM_RIVER_PILOT_COMMAND_TIMEOUT_MS: "2000",
  });
}
function nativeQuestion(
  requestId: string,
  threadId: string,
  state: string,
  question: string,
): TestRequest {
  const id = "native-item";
  return {
    requestId,
    threadId,
    state: "active",
    outcome: null,
    question: {
      id,
      threadId,
      kind: "question",
      state,
      request: {
        id,
        question: true,
        dismissed: false,
        questions: [{ id: "inner", question, options: ["Green", "Blue"] }],
      },
    },
  };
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

  it("uses a deterministic executable fallback without consulting the host", () => {
    const executable = path.join(dir, "river-pilot");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    chmodSync(executable, 0o755);
    expect(riverPilotCommand({ HOME: path.join(dir, "missing-home"), PATH: "" }, [dir])).toEqual({
      bin: executable,
      args: [],
    });
    expect(
      riverPilotCommand({ HOME: dir, PATH: "", HERDR_SWARM_RIVER_PILOT: "explicit-bare-name" }, [
        dir,
      ]).bin,
    ).toBe("explicit-bare-name");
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
    for (const value of ["0", "-1", "NaN", "Infinity"]) {
      expect(() => new RiverPilotAcp({ HERDR_SWARM_RIVER_PILOT_WAIT_SECS: value })).toThrow(
        /positive number/,
      );
      expect(
        () => new RiverPilotAcp({ HERDR_SWARM_RIVER_PILOT_COMMAND_TIMEOUT_MS: value }),
      ).toThrow(/positive number/);
    }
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
      sends: [fixture(3, { state: "active", outcome: null }), done("part two")],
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
    expect(send.slice(0, 7)).toEqual([
      "thread",
      "send",
      sessionId,
      "-",
      "--wait",
      "--json",
      "--key",
    ]);
    expect(send.slice(8)).toEqual(["--timeout", "1"]);
    expect(stdinPrompts()).toEqual(["hello\nworld"]);
    expect(calls().flat()).not.toContain("hello\nworld");
    expect(calls().filter((c) => c[0] === "thread" && c[1] === "send")).toHaveLength(1);
    expect(
      calls()
        .find((c) => c[0] === "thread" && c[1] === "wait")
        ?.slice(1, 4),
    ).toEqual(["wait", sessionId, riverPilotRequestId(sessionId, send[7]!)]);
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

  it("recovers an initial prompt launch failure on the same new session", async () => {
    const executable = path.join(dir, "river-pilot-under-update");
    symlinkSync(process.execPath, executable);
    const c = await open({}, { HERDR_SWARM_RIVER_PILOT: executable });
    const { sessionId } = await c.session();
    unlinkSync(executable);
    try {
      const error = await c.prompt(sessionId).catch((error: unknown) => error as Error);
      if (!(error instanceof Error))
        throw new Error("the missing CLI prompt unexpectedly resolved");
      expect(error.message).toMatch(/River Pilot CLI .* was not found/);
      expect(error.message).toContain("restore the River Pilot CLI");
      expect(error.message).toContain("retry the prompt in this session");
      expect(error.message).not.toContain("thread wait");
      expect(error.message).not.toContain("may still be running");
      expect(stdinPrompts()).toEqual([]);
      symlinkSync(process.execPath, executable);
      expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
      expect(c.texts()).toBe("fake reply");
      expect(calls().filter((c) => c[0] === "thread" && c[1] === "send")).toHaveLength(1);
    } finally {
      if (!existsSync(executable)) symlinkSync(process.execPath, executable);
    }
  });

  it.each([
    {
      label: "both IDs",
      code: 0,
      status: { state: "completed", outcome: "replied", reply: "must not be published" },
    },
    {
      label: "both IDs on a nonzero exit",
      code: 1,
      status: { state: "completed", outcome: "failed" },
    },
    {
      label: "the request ID",
      code: 0,
      status: { state: "completed", outcome: "replied", reply: "must not be published" },
      root: true,
    },
  ])("does not trust terminal status without $label", async ({ code, status, root }) => {
    const adapter = directAdapter({
      sends: [{ code: 1, status: { state: "active", outcome: null } }],
    });
    const published: string[] = [];
    const client = {
      notify: async (_method: string, notification: SessionNotification) => {
        if (
          notification.update.sessionUpdate === "agent_message_chunk" &&
          notification.update.content.type === "text"
        )
          published.push(notification.update.content.text);
      },
    } as unknown as AgentContext;
    const { sessionId } = await adapter.newSession({ cwd: dir, mcpServers: [] });
    const session = adapter.session(sessionId);
    const run = adapter.cli.run.bind(adapter.cli);
    let firstSend = true;
    adapter.cli.run = (args, pid, input, timeout, children) => {
      const invocation = run(args, pid, input, timeout, children);
      if (firstSend && args[0] === "thread" && args[1] === "send") {
        firstSend = false;
        return {
          ...invocation,
          result: invocation.result.then((result) => ({
            ...result,
            code,
            stdout: JSON.stringify({ ...status, ...(root ? { threadId: session.id } : {}) }),
          })),
        };
      }
      return invocation;
    };
    try {
      await expect(
        adapter.prompt(client, {
          sessionId: session.id,
          prompt: [{ type: "text", text: "do not release this request" }],
        }),
      ).rejects.toThrow(/prove this (?:root|exact)/);
      expect(published).toEqual([]);
      await expect(
        adapter.prompt(client, {
          sessionId: session.id,
          prompt: [{ type: "text", text: "do not queue behind this request" }],
        }),
      ).rejects.toThrow(/previous River Pilot request .* may still be active/);
      expect(calls().filter((call) => call[0] === "thread" && call[1] === "send")).toHaveLength(1);
      await adapter.stop(session);
      expect(
        await adapter.prompt(client, {
          sessionId: session.id,
          prompt: [{ type: "text", text: "recovered" }],
        }),
      ).toEqual({ stopReason: "end_turn" });
      expect(published).toEqual(["fake reply"]);
    } finally {
      await adapter.shutdown();
    }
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
      waits: [fixture(3, { state: "active", outcome: null })],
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

  it("recovers an answered-elsewhere race from native exact-request evidence", async () => {
    const c = await open({
      sends: [question("q1", ["Green", "Blue"])],
      waits: [done("The human's answer continued")],
    });
    const { sessionId } = await c.session();
    c.holdPermissions = true;
    const prompt = c.prompt(sessionId);
    await until(() => c.permissions.length === 1, "the question reaches ACP");
    let requestId = "";
    editStore((store) => {
      const thread = store.threads[sessionId]!;
      const request = Object.values(thread.requests).find((item) => item.question?.id === "q1")!;
      requestId = request.requestId;
      expect(request.state).toBe("active");
      expect(request.outcome ?? null).toBeNull();
      // A competing River Pilot answer retains this resolved Item, but the
      // original request stays active with no outcome. Its status has no
      // answered/dismissed request-outcome value.
      request.question = {
        ...request.question,
        state: "resolved",
        request: {
          ...request.question?.request,
          questions: [
            {
              ...request.question?.request?.questions?.[0],
              answer: { selected: ["Green"], skipped: false },
            },
          ],
        },
      };
      delete request.outcome;
    });
    // ACP races with a different selection. Native returns "already answered"
    // instead of overwriting the River Pilot answer with Blue.
    c.replyToPermission("option-1");
    expect(await prompt).toEqual({ stopReason: "end_turn" });
    expect(c.texts()).toBe("The human's answer continued");
    expect(calls()).toContainEqual([
      "answer",
      sessionId,
      "--question",
      "q1",
      "--choose=Blue",
      "--json",
    ]);
    expect(calls()).toContainEqual([
      "backend",
      "request_status",
      `threadId=${sessionId}`,
      `requestId=${requestId}`,
      "--json",
    ]);
  });

  it("recovers the native answer command's usual no-question-waiting exit", async () => {
    const c = await open({
      sends: [question("q1", ["Green", "Blue"])],
      waits: [done("The native sidebar refusal recovered")],
      answerCode: 1,
      answerStderr: "Thread test has no question waiting with id q1",
    });
    const { sessionId } = await c.session();
    c.holdPermissions = true;
    const prompt = c.prompt(sessionId);
    await until(() => c.permissions.length === 1, "the question reaches ACP");
    editStore((store) => {
      const request = Object.values(store.threads[sessionId]!.requests).find(
        (item) => item.question?.id === "q1",
      )!;
      request.question!.state = "resolved";
    });
    c.replyToPermission("option-0");
    expect(await prompt).toEqual({ stopReason: "end_turn" });
    expect(c.texts()).toBe("The native sidebar refusal recovered");
    expect(calls()).toContainEqual([
      "answer",
      sessionId,
      "--question",
      "q1",
      "--choose=Green",
      "--json",
    ]);
  });

  it("does not recover an answer race into a pending same-id replacement", async () => {
    const c = await open({
      sends: [question("q1", ["Green", "Blue"])],
      waits: [done("Must not overwrite the replacement")],
      answerCode: 70,
      answerStderr: "These questions have already been answered",
    });
    const { sessionId } = await c.session();
    c.holdPermissions = true;
    const prompt = c.prompt(sessionId);
    await until(() => c.permissions.length === 1, "the original question reaches ACP");
    editStore((store) => {
      const request = Object.values(store.threads[sessionId]!.requests).find(
        (item) => item.question?.id === "q1",
      )!;
      request.question!.request!.questions![0]!.question = "Replacement question";
    });
    c.replyToPermission("option-0");
    await expect(prompt).rejects.toThrow(/already been answered/);
    expect(c.texts()).toBe("");
    expect(Object.values(savedStore().threads[sessionId]!.requests)[0]?.question?.state).toBe(
      "pending",
    );
  });

  async function directQuestionSettlement(scenario: Scenario = {}) {
    const adapter = directAdapter(scenario);
    const { sessionId } = await adapter.newSession({ cwd: dir, mcpServers: [] });
    const session = adapter.sessions.get(sessionId)!;
    const ref = {
      holder: sessionId,
      itemId: "native-item",
      requestId: "held-question",
      body: "Original question\n\nOptions: Green | Blue",
    };
    session.questions.set(`${ref.holder}\0${ref.itemId}`, ref);
    editStore((store) => {
      store.threads[sessionId]!.requests[ref.requestId] = nativeQuestion(
        ref.requestId,
        sessionId,
        "resolved",
        "Original question",
      );
    });
    const item = nativeQuestion(
      ref.requestId,
      sessionId,
      "resolved",
      "Original question",
    ).question!;
    return { adapter, session, ref, item };
  }

  it("accepts the exact native non-pending evidence, not a synthetic request outcome", async () => {
    const { adapter, session, ref, item } = await directQuestionSettlement();
    editStore((store) => {
      const request = store.threads[session.id]!.requests[ref.requestId]!;
      request.outcome = null;
      // A replyId is positive evidence when present, but is not required to
      // establish this exact active request's absence of pending items.
      request.replyId = "native-reply";
    });
    const raw = await adapter.requestItems(session, ref.requestId);
    expect(raw).toMatchObject({ state: "active", outcome: null, question: null, approval: null });
    // Raw request_status does not echo these IDs. The CLI's exact query binds
    // them; the observed refKey must still belong to this exact prompt turn.
    expect(raw.threadId).toBeUndefined();
    expect(raw.requestId).toBeUndefined();
    expect(await adapter.settledQuestion(session, ref, item)).toBe(true);
    editStore((store) => void delete store.threads[session.id]!.requests[ref.requestId]!.replyId);
    expect(await adapter.settledQuestion(session, ref, item)).toBe(true);
    expect(await adapter.settledQuestion(session, { requestId: "another-request" }, item)).toBe(
      false,
    );
  });

  it("handles native request refusals and literal null dismissal success", async () => {
    const { adapter, session } = await directQuestionSettlement();
    await expect(adapter.requestItems(session, "unknown-request")).rejects.toThrow(
      /exited 70: .*no request unknown-request/,
    );
    // The real already-answered branch takes exit 70, then observes the exact
    // request. A successful dismissal is JSON null, not a resolved Item.
    expect(await adapter.dismiss(session)).toEqual([]);
    expect(session.questions.size).toBe(0);
  });

  it.each(["unknown", "completed", "queued", "stopped", "canceled", "cancelled"])(
    "does not settle a native question from an unproven request state %s",
    async (state) => {
      const { adapter, session, ref, item } = await directQuestionSettlement();
      editStore((store) => {
        const request = store.threads[session.id]!.requests[ref.requestId]!;
        request.state = state;
        request.outcome = null;
        request.replyId = "must-not-make-an-unknown-state-settle";
      });
      expect(await adapter.settledQuestion(session, ref, item)).toBe(false);
    },
  );

  it.each(["answered", "dismissed", "replied", "stopped"])(
    "does not settle from a synthetic or unrelated request outcome %s",
    async (outcome) => {
      const { adapter, session, ref, item } = await directQuestionSettlement();
      editStore((store) => {
        store.threads[session.id]!.requests[ref.requestId]!.outcome = outcome;
      });
      expect(await adapter.settledQuestion(session, ref, item)).toBe(false);
    },
  );

  it("does not settle a question while its exact request has another pending approval", async () => {
    const { adapter, session, ref, item } = await directQuestionSettlement();
    editStore((store) => {
      const request = store.threads[session.id]!.requests[ref.requestId]!;
      request.outcome = null;
      request.replyId = "native-reply";
      request.approval = {
        id: "a2",
        threadId: session.id,
        kind: "approval",
        state: "pending",
        request: { id: "a2", approval: true },
      };
    });
    expect(await adapter.settledQuestion(session, ref, item)).toBe(false);
    expect(session.questions.get(`${ref.holder}\0${ref.itemId}`)).toEqual(ref);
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
    expect(c.permissions[0]?.toolCall.title).toContain("Allow tool a1?");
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
      ["answer", sessionId, "--question", "q1", "--choose= Blue with spaces ", "--json"],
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
      sends: [fixture(2, { state: "queued", thread: { queuePaused: true } })],
      waits: [done("Queue resumed")],
    });
    const { sessionId } = await c.session();
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(c.permissions).toEqual([]);
    expect(c.texts()).toContain("paused");
    expect(c.texts()).toContain(`river-pilot://thread/${sessionId}`);
  });

  it("stops the remote turn when a permission request is cancelled", async () => {
    const c = await open({
      sends: [approval("a1")],
      waits: [fixture(3, { state: "active", outcome: null })],
      stopDelayMs: 100,
    });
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
      waits: [fixture(3, { state: "active", outcome: null })],
      stopDelayMs: 150,
    });
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    await until(() => stdinPrompts().length === 1, "the fake consumes the first prompt");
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
    const c = await open({
      sends: [{ ...done(), delayMs: 5000 }],
      waits: [fixture(3, { state: "active", outcome: null })],
    });
    const { sessionId } = await c.session();
    const prompt = expect(c.prompt(sessionId)).rejects.toThrow(/closed/i);
    // Attach the rejection expectation immediately; cleanup continues in parallel.
    void prompt.catch(() => undefined);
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

  it("routes exact colliding item ids to their native holder without touching the root's item", async () => {
    const child = "delegated-child";
    const c = await open({
      sends: [
        heldBy(approval("shared-item"), "approval", child),
        heldBy(question("child-question", ["Child answer", "Other"]), "question", child),
      ],
      waits: [done("Approval complete"), done("Question complete")],
    });
    const { sessionId } = await c.session();
    editStore((store) => {
      store.threads[child] = testEntry(child);
      store.threads[sessionId]!.requests["root-competitor"] = {
        requestId: "root-competitor",
        threadId: sessionId,
        state: "active",
        outcome: null,
        approval: {
          id: "shared-item",
          threadId: sessionId,
          kind: "approval",
          state: "pending",
          text: "The root's distinct approval",
          request: { id: "shared-item", question: false },
        },
      };
    });
    c.picker = (request) =>
      request.toolCall.toolCallId.startsWith("river-pilot-approval") ? "allow_once" : "option-0";
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(calls().filter((call) => call[0] === "approve")).toEqual([
      ["approve", child, "--approval", "shared-item", "--json"],
    ]);
    expect(calls().filter((call) => call[0] === "answer")).toEqual([
      ["answer", child, "--question", "child-question", "--choose=Child answer", "--json"],
    ]);
    expect(savedStore().threads[sessionId]?.requests["root-competitor"]?.approval?.state).toBe(
      "pending",
    );
    expect(c.permissions.map((request) => request.toolCall.title)).toEqual([
      expect.stringContaining("Allow tool shared-item?"),
      expect.stringContaining("Which approach should I use?"),
    ]);
  });

  it("hands off a graph-wide question while our request is queued without owning or answering it", async () => {
    const child = "other-active-child";
    const c = await open({
      sends: [
        heldBy(
          fixture(2, {
            ...question("foreign-question", ["Yes", "No"]).status,
            state: "queued",
            outcome: "queued",
          }),
          "question",
          child,
        ),
      ],
      waits: [done("The other turn finished and ours ran")],
    });
    const { sessionId } = await c.session();
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(c.permissions).toEqual([]);
    expect(c.texts()).toContain("Our request is still queued behind other work");
    expect(c.texts()).toContain(`river-pilot://thread/${child}?question=foreign-question`);
    expect(calls().filter((call) => call[0] === "answer" || call[0] === "approve")).toEqual([]);
    await c.closeSession(sessionId);
    expect(
      calls().filter((call) => call[0] === "workflow" && call[1] === "dismiss_question"),
    ).toEqual([]);
  });

  it("preserves a complete native form in the handoff instead of answering its first question", async () => {
    const c = await open({
      sends: [
        fixture(2, {
          state: "active",
          question: {
            id: "form-item",
            kind: "question",
            state: "pending",
            text: "Two deployment decisions",
            request: {
              id: "form-item",
              question: true,
              form: { title: "Deployment plan", note: "Provide both decisions before deploy" },
              questions: [
                {
                  id: "inner-environment",
                  header: "Environment",
                  question: "Which environment?",
                  options: ["Staging", "Production"],
                  blockedOn: "Choose the deployment target",
                  context: "Production requires a second review",
                  recommendation: "Staging",
                },
                {
                  id: "inner-confirmation",
                  question: "Should migrations run?",
                  options: ["Run migrations", "Skip migrations"],
                },
              ],
            },
          },
        }),
      ],
      waits: [done("The human completed the form")],
    });
    const { sessionId } = await c.session();
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(c.permissions).toEqual([]);
    for (const text of [
      "Two deployment decisions",
      "Form: Deployment plan",
      "Provide both decisions before deploy",
      "Which environment?",
      "Answer needed: Choose the deployment target",
      "Production requires a second review",
      "Should migrations run?",
      "Skip migrations",
    ]) {
      expect(c.texts()).toContain(text);
    }
    expect(calls().filter((call) => call[0] === "answer")).toEqual([]);
  });

  it.each([
    { name: "duplicate options", options: ["Same", "Same"], parts: undefined },
    {
      name: "unsupported nested parts",
      options: ["Safe-looking choice"],
      parts: [{ hidden: "required context" }],
    },
  ])("hands off a one-question form with $name", async ({ options, parts }) => {
    const c = await open({
      sends: [
        fixture(2, {
          state: "active",
          question: {
            id: "malformed-form",
            kind: "question",
            state: "pending",
            request: {
              id: "malformed-form",
              question: true,
              form: { title: "Complete request" },
              ...(parts ? { parts } : {}),
              questions: [{ id: "inner", question: "Do not partially answer this", options }],
            },
          },
        }),
      ],
      waits: [done("Resolved natively")],
    });
    const { sessionId } = await c.session();
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(c.permissions).toEqual([]);
    expect(c.texts()).toContain("Do not partially answer this");
    expect(calls().filter((call) => call[0] === "answer")).toEqual([]);
  });

  it.each([
    { name: "missing approval text", item: { text: null } },
    {
      name: "an inferred approval",
      request: { id: "unsafe-approval", question: false, inferred: true },
    },
  ])("refuses to mutate $name", async ({ item, request }) => {
    const c = await open({
      sends: [
        fixture(2, {
          state: "active",
          approval: {
            id: "unsafe-approval",
            kind: "approval",
            state: "pending",
            text: "Native approval text",
            ...(request ? { request } : {}),
            ...(item ? { item } : {}),
          },
        }),
      ],
      waits: [done("Resolved in River Pilot")],
    });
    c.picker = selected("allow_once");
    const { sessionId } = await c.session();
    expect(await c.prompt(sessionId)).toEqual({ stopReason: "end_turn" });
    expect(c.permissions).toEqual([]);
    expect(c.texts()).toContain("not a native server-issued approval");
    expect(calls().filter((call) => call[0] === "approve")).toEqual([]);
  });

  it.each([
    {
      kind: "approval" as const,
      step: approval("late-approval"),
      choice: "allow_once",
      command: "approve",
    },
    {
      kind: "question" as const,
      step: question("late-question", ["Late answer", "Other"]),
      choice: "option-0",
      command: "answer",
    },
  ])(
    "settles cancellation before a late $kind reply and never mutates it",
    async ({ step, choice, command }) => {
      const c = await open({ sends: [step] });
      c.holdPermissions = true;
      const { sessionId } = await c.session();
      const prompt = c.prompt(sessionId);
      await until(() => c.permissions.length === 1, "the native item reaches ACP");
      c.connection.agent.notify(methods.agent.session.cancel, { sessionId });
      expect(await prompt).toEqual({ stopReason: "cancelled" });
      c.replyToPermission(choice);
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls().filter((call) => call[0] === command)).toEqual([]);
      expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toEqual([
        ["thread", "stop", sessionId, "--json"],
      ]);
    },
  );

  it("deletes only our queued request, accepts native null, and never stops a foreign active turn", async () => {
    const c = await open({
      initial: { activeTurn: true, _status: "running" },
      sends: [{ ...fixture(2, { state: "queued", outcome: "queued" }), delayMs: 5000 }],
    });
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    await until(() => stdinPrompts().length === 1, "our queued prompt is accepted");
    c.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    const send = calls().find((call) => call[0] === "thread" && call[1] === "send")!;
    const requestId = riverPilotRequestId(sessionId, send[7]!);
    expect(calls().filter((call) => call[0] === "act" && call[1] === "delete_queued")).toEqual([
      ["act", "delete_queued", `id=${sessionId}`, `request=${requestId}`, "--json"],
    ]);
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toEqual([]);
  });

  it("re-reads a Sending request, stops only once it is our active turn, and finishes bounded cleanup", async () => {
    const c = await open({
      initial: { activeTurn: true, _status: "running" },
      sends: [{ ...fixture(2, { state: "queued", outcome: "queued" }), delayMs: 5000 }],
      deleteSending: 1,
    });
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    await until(() => stdinPrompts().length === 1, "our queued prompt is accepted");
    c.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    expect(savedStore().deleteAttempts).toBe(2);
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toEqual([
      ["thread", "stop", sessionId, "--json"],
    ]);
    expect(
      calls().filter((call) => call[0] === "thread" && call[1] === "wait").length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("fences follow-ups after uncertain cancellation and allows an exact-keyed retry", async () => {
    const c = await open({
      sends: [{ ...done(), delayMs: 5000 }],
      stopCode: 70,
      stopStderr: "transient stop transport failure",
    });
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    await until(() => stdinPrompts().length === 1, "the active prompt is accepted");
    c.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    await expect(c.prompt(sessionId)).rejects.toThrow(
      /previous River Pilot request.*retry session\/cancel/s,
    );
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "send")).toHaveLength(1);
    expect(c.stderr).toContain("No new prompt will be admitted until cancellation succeeds");
    writeFileSync(scenarioFile, JSON.stringify({ sends: [{ ...done(), delayMs: 5000 }] }));
    c.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    await expect
      .poll(() => calls().filter((call) => call[0] === "thread" && call[1] === "wait").length, {
        timeout: 2000,
      })
      .toBeGreaterThanOrEqual(2);
    let followUp: PromptResponse | undefined;
    await expect
      .poll(
        async () => {
          try {
            followUp = await c.prompt(sessionId, [{ type: "text", text: "safe follow-up" }]);
            return true;
          } catch (error) {
            // ACP cancellation is a notification, so no reply can acknowledge
            // the native retry. A prompt offered while it is still in flight must
            // meet the fence; none of these ACP-level probes may reach thread send.
            expect((error as Error).message).toMatch(
              /previous River Pilot request.*retry session\/cancel/s,
            );
            return false;
          }
        },
        { timeout: 2000 },
      )
      .toBe(true);
    expect(followUp).toEqual({ stopReason: "end_turn" });
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "send")).toHaveLength(2);
  });

  it("stops and rejects an unknown approval option without treating it as deny or allow", async () => {
    const c = await open({ sends: [approval("unknown-option")] });
    c.picker = selected("future-allow-option");
    const { sessionId } = await c.session();
    await expect(c.prompt(sessionId)).rejects.toThrow(
      /Unknown ACP permission option: future-allow-option/,
    );
    expect(calls().filter((call) => call[0] === "approve")).toEqual([]);
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toEqual([
      ["thread", "stop", sessionId, "--json"],
    ]);
  });

  it("retires an idle thread on session close without stopping or deleting it", async () => {
    const c = await open();
    const { sessionId } = await c.session();
    await c.closeSession(sessionId);
    await c.closeSession(sessionId);
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toEqual([]);
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "move")).toEqual([
      ["thread", "move", sessionId, "retired", "--json"],
    ]);
    expect(calls().flat()).not.toContain("deleted");
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
    expect(rawCalls().some((call) => call.request === "views")).toBe(true);
    expect(calls()).toContainEqual(["thread", "list", "--json"]);
    expect(calls()).toContainEqual([
      "workflow",
      "details",
      "--thread",
      sessionId,
      `id=${sessionId}`,
      "--json",
    ]);
    // A successful retirement never attempts the peer-only agent state read.
    expect(JSON.stringify(rawCalls())).not.toContain("agentRead");
  });

  it("the fake refuses the peer-only retirement state read for a local CLI", async () => {
    const adapter = directAdapter();
    const { sessionId } = await adapter.newSession({ cwd: dir, mcpServers: [] });
    await expect(
      adapter.cli.call({
        request: "workflow",
        threadId: sessionId,
        operation: "details",
        input: { id: sessionId, view: "state", agentRead: true },
      }),
    ).rejects.toThrow(/exited 70: .*peer agent reads require a trusted linked peer connection/);
  });

  it("matches native refusal status when the exact queued message is already gone", async () => {
    const adapter = directAdapter();
    const { sessionId } = await adapter.newSession({ cwd: dir, mcpServers: [] });
    await expect(
      adapter.cli.execNull([
        "act",
        "delete_queued",
        `id=${sessionId}`,
        "request=already-gone",
        "--json",
      ]),
    ).rejects.toThrow(/exited 70: .*no longer queued/);
  });

  it.each([
    { delegation: null },
    { delegation: "finished" },
    { delegation: { state: "finished" } },
  ])("accepts native omitted raw defaults and settled delegation $delegation", ({ delegation }) => {
    const adapter = directAdapter();
    expect(
      adapter.retirementGraphBlock(
        {
          thread: {
            id: "root",
            status: "idle",
            activeTurn: false,
            placement: "active",
            // parent, delegate and runningTools are omitted by native serde
            // for a root, false and the empty vector respectively.
            delegation,
          },
          outstandingRequests: [],
          // The independently required sidebar still proves parent and the
          // numeric zero counters; missing raw defaults cannot bypass it.
          threads: [
            {
              id: "root",
              parent: null,
              status: "idle",
              activeTurn: false,
              placement: "active",
              queued: 0,
              runningTools: 0,
              pendingQuestion: null,
              pendingApproval: null,
            },
          ],
        },
        "root",
      ),
    ).toBeUndefined();
  });

  it("rejects settings queued behind a prompt before its timed-out CLI can apply them", async () => {
    const c = await open({
      setConfigDelayMs: 1_000,
      sends: [
        {
          delayMs: 300,
          code: 0,
          status: { state: "completed", outcome: "replied", reply: "done" },
        },
      ],
    });
    const { sessionId } = await c.session();
    const started = Date.now();
    const prompt = c.prompt(sessionId);
    await until(() => stdinPrompts().length > 0, "the native prompt starts");
    await expect(c.setConfig(sessionId, "effort", "high")).rejects.toThrow(/current turn/i);
    expect(Date.now() - started).toBeLessThan(250);
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(rawCalls().filter((call) => call.action?.action === "set_model")).toEqual([]);
    expect((await c.setConfig(sessionId, "effort", "high")).configOptions?.[1]?.currentValue).toBe(
      "high",
    );
  }, 10_000);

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

  it("close cannot publish a late prompt reply or leave its request running", async () => {
    const c = await open({ sends: [{ ...done("Late answer"), delayMs: 5000 }] });
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    await until(() => stdinPrompts().length === 1, "the delayed reply is accepted");
    await c.closeSession(sessionId);
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    expect(c.texts()).not.toContain("Late answer");
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toHaveLength(1);
  });

  it("allows retirement evidence observed inside the attempt deadline", async () => {
    const adapter = directAdapter();
    const { sessionId } = await adapter.newSession({ cwd: dir, mcpServers: [] });
    const inspect = adapter.retirementGraph.bind(adapter);
    adapter.retirementGraph = async (session, deadline) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return inspect(session, deadline);
    };
    await adapter.close(sessionId);
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "move")).toHaveLength(1);
  });

  it("rejects late retirement evidence and permits only a fresh retry", async () => {
    const adapter = directAdapter();
    adapter.cli.env[RIVER_PILOT_RETIRE_TIMEOUT_MS] = "150";
    const { sessionId } = await adapter.newSession({ cwd: dir, mcpServers: [] });
    const inspect = adapter.retirementGraph.bind(adapter);
    adapter.retirementGraph = async (session, deadline) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return inspect(session, deadline);
    };
    await expect(adapter.close(sessionId)).rejects.toThrow(/retire .* exceeded 150ms/);
    // Let the losing observation finish. Neither its helpers nor this cleanup
    // attempt may use the already-consumed deadline to issue a native move.
    await new Promise((resolve) => setTimeout(resolve, 375));
    expect(savedStore().threads[sessionId]?.placement).toBe("active");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "move")).toEqual([]);
    adapter.retirementGraph = inspect;
    adapter.cli.env[RIVER_PILOT_RETIRE_TIMEOUT_MS] = "2000";
    await adapter.close(sessionId);
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
  });

  it("allows a supported close to finish a bounded native stop", async () => {
    const c = await open({ sends: [approval("close-delayed-stop")], stopDelayMs: 400 });
    c.holdPermissions = true;
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    void prompt.catch(() => undefined);
    await until(() => c.permissions.length === 1, "the first native request reaches its approval");
    let watchdog: NodeJS.Timeout;
    await Promise.race([
      c.closeSession(sessionId),
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("supported close exceeded its bound")), 2800);
        watchdog.unref();
      }),
    ]).finally(() => clearTimeout(watchdog));
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toHaveLength(1);
    c.replyToPermission("allow_once");
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls().filter((call) => call[0] === "approve")).toEqual([]);
    expect(c.permissions).toHaveLength(1);
  });

  it("interrupts a held permission on close and fences its late mutation", async () => {
    const c = await open({ sends: [approval("close-race")] });
    c.holdPermissions = true;
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    await until(() => c.permissions.length === 1, "the permission is outstanding");
    await c.closeSession(sessionId);
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    c.replyToPermission("allow_once");
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls().filter((call) => call[0] === "approve")).toEqual([]);
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
  });

  it("does not publish a late model configuration after close has started", async () => {
    const c = await open({ setConfigDelayMs: 5000 });
    const { sessionId } = await c.session();
    const changed = c.setConfig(sessionId, "model", "river/test/model-2");
    await until(
      () => rawCalls().some((call) => call.action?.action === "set_model"),
      "configuration reaches the native fake",
    );
    await c.closeSession(sessionId);
    await expect(changed).rejects.toThrow();
    const modelCalls = rawCalls().filter((call) => call.action?.action === "set_model").length;
    await expect(c.setConfig(sessionId, "effort", "low")).rejects.toThrow();
    expect(rawCalls().filter((call) => call.action?.action === "set_model")).toHaveLength(
      modelCalls,
    );
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
  });

  it("rolls back the actual returned thread when create response validation fails", async () => {
    const c = await open({ create: { effort: "" } });
    const pending = c.session();
    await expect(pending).rejects.toThrow(/did not include id, model, and effort/);
    const created = rawCalls().find((call) => call.operation === "create")!;
    expect(savedStore().threads[created.threadId!]?.placement).toBe("retired");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "send")).toEqual([]);
  });

  it("reaps delayed create and rolls back its registered thread on disconnect", async () => {
    const c = await open({ createDelayMs: 5000 });
    const pending = c.session();
    await until(() => rawCalls().some((call) => call.operation === "create"), "create starts");
    c.child.stdin.end();
    await expect(pending).rejects.toThrow();
    expect(await c.exited).toBe(0);
    const created = rawCalls().find((call) => call.operation === "create")!;
    expect(savedStore().threads[created.threadId!]?.placement).toBe("retired");
  });

  it("uses bounded retirement and exits with the signal status on SIGTERM", async () => {
    const c = await open();
    const { sessionId } = await c.session();
    c.signal("SIGTERM");
    expect(await c.exited).toBe(143);
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toEqual([]);
  });

  it("retains a failed close and retries it without deleting the thread", async () => {
    const c = await open({ moveFailures: 1, moveStderr: "temporary native move refusal" });
    const { sessionId } = await c.session();
    await expect(c.closeSession(sessionId)).rejects.toThrow(/temporary native move refusal/);
    expect(savedStore().threads[sessionId]?.placement).toBe("active");
    await c.closeSession(sessionId);
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "move")).toHaveLength(2);
    expect(calls().flat()).not.toContain("deleted");
  });

  it("keeps foreign queued work visible on close, including a paused queue", async () => {
    const c = await open({
      initial: {
        queuePaused: true,
        queue: [{ id: "foreign-turn" }],
        requests: {
          "foreign-turn": {
            requestId: "foreign-turn",
            threadId: "create",
            state: "queued",
            outcome: "queued",
          },
        },
      },
    });
    const { sessionId } = await c.session();
    editStore((store) => {
      store.threads[sessionId]!.requests["foreign-turn"]!.threadId = sessionId;
    });
    await expect(c.closeSession(sessionId)).rejects.toThrow(/queued/);
    expect(savedStore().threads[sessionId]?.placement).toBe("active");
    expect(savedStore().threads[sessionId]?.queue).toHaveLength(1);
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "stop")).toEqual([]);
    expect(calls().filter((call) => call[0] === "act" || call[0] === "delete_queued")).toEqual([]);
  });

  it.each([
    {
      name: "unresolved child",
      edit: (store: TestStore, sessionId: string) => {
        store.threads.child = {
          ...structuredClone(store.threads[sessionId]!),
          id: "child",
          root_id: "child",
          parent: sessionId,
          delegation: "working",
          _status: "running",
        };
      },
    },
    {
      name: "outgoing work",
      edit: (store: TestStore, sessionId: string) => {
        store.threads[sessionId]!.requests["outgoing-work"] = {
          requestId: "outgoing-work",
          threadId: "remote-callee",
          caller: { kind: "thread", thread: sessionId },
          state: "active",
        };
      },
    },
    {
      name: "incoming work",
      edit: (store: TestStore, sessionId: string) => {
        store.threads[sessionId]!.requests["incoming-work"] = {
          requestId: "incoming-work",
          threadId: sessionId,
          caller: { kind: "thread", thread: "remote-caller" },
          state: "active",
        };
      },
    },
  ])("does not infer retirement from a quiet sidebar with $name", async ({ edit }) => {
    const c = await open();
    const { sessionId } = await c.session();
    editStore((store) => edit(store, sessionId));
    await expect(c.closeSession(sessionId)).rejects.toThrow(/left visible/);
    expect(savedStore().threads[sessionId]?.placement).toBe("active");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "move")).toEqual([]);
  });

  it("accepts an already retired thread without another move", async () => {
    const c = await open();
    const { sessionId } = await c.session();
    editStore((store) => void (store.threads[sessionId]!.placement = "retired"));
    await c.closeSession(sessionId);
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "move")).toEqual([]);
  });

  it("does not fence follow-ups after cancellation confirms an already-retired thread", async () => {
    const c = await open({ sends: [{ ...done(), delayMs: 5000 }] });
    const { sessionId } = await c.session();
    const prompt = c.prompt(sessionId);
    await until(() => stdinPrompts().length === 1, "the active prompt starts");
    editStore((store) => void (store.threads[sessionId]!.placement = "retired"));
    c.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    expect(c.stderr).not.toContain("may still be queued or running");
    expect(calls().filter((call) => call[0] === "thread" && call[1] === "send")).toHaveLength(1);
    await expect(c.prompt(sessionId)).rejects.toThrow(/shutting down/);
  });

  it("accepts an answered-dismissal race only for the exact original request", async () => {
    const adapter = directAdapter({
      dismissCode: 70,
      dismissStderr: "These questions have already been answered",
    });
    const { sessionId } = await adapter.newSession({ cwd: dir, mcpServers: [] });
    const session = adapter.sessions.get(sessionId)!;
    session.questions.set(`${sessionId}\0native-item`, {
      holder: sessionId,
      itemId: "native-item",
      requestId: "held-question",
      body: "Original question\n\nOptions: Green | Blue",
    });
    editStore((store) => {
      store.threads[sessionId]!.requests["held-question"] = nativeQuestion(
        "held-question",
        sessionId,
        "resolved",
        "Original question",
      );
    });
    expect(await adapter.dismiss(session)).toEqual([]);
    expect(session.questions.size).toBe(0);
    expect(calls()).toContainEqual([
      "backend",
      "request_status",
      `threadId=${sessionId}`,
      "requestId=held-question",
      "--json",
    ]);
  });

  it.each(["replied", "retired", "stopped", "failed", "canceled"])(
    "clears a stale close dismissal after an exact request completed with %s",
    async (outcome) => {
      const { adapter, session, ref } = await directQuestionSettlement({
        dismissCode: 70,
        dismissStderr: "These questions have already been answered",
      });
      editStore((store) => {
        const request = store.threads[session.id]!.requests[ref.requestId]!;
        request.state = "completed";
        request.outcome = outcome;
      });
      // This permits ref cleanup after close's stop, not prompt recovery: the
      // same completed evidence must never satisfy settledQuestion above.
      expect(await adapter.dismiss(session)).toEqual([]);
      expect(session.questions.size).toBe(0);
    },
  );

  it("retires an answered-elsewhere question after close stops its request", async () => {
    const c = await open({
      sends: [question("q1", ["Green", "Blue"])],
      dismissCode: 70,
      dismissStderr: "These questions have already been answered",
    });
    const { sessionId } = await c.session();
    c.holdPermissions = true;
    const prompt = c.prompt(sessionId);
    await until(() => c.permissions.length === 1, "the original question reaches ACP");
    editStore((store) => {
      const request = Object.values(store.threads[sessionId]!.requests).find(
        (item) => item.question?.id === "q1",
      )!;
      request.question!.state = "resolved";
    });
    await c.closeSession(sessionId);
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    expect(savedStore().threads[sessionId]?.placement).toBe("retired");
    expect(stopCompletions()).toContain(sessionId);
    expect(calls()).toContainEqual(["thread", "move", sessionId, "retired", "--json"]);
  });

  it.each([
    { state: "completed", outcome: null },
    { state: "completed", outcome: "answered" },
    { state: "completed", outcome: "cancelled" },
    { state: "canceled", outcome: "canceled" },
    { state: "unknown", outcome: "replied" },
  ])("keeps a close dismissal without proven terminal evidence: %o", async (status) => {
    const { adapter, session, ref } = await directQuestionSettlement({
      dismissCode: 70,
      dismissStderr: "These questions have already been answered",
    });
    editStore((store) => {
      const request = store.threads[session.id]!.requests[ref.requestId]!;
      request.state = status.state;
      request.outcome = status.outcome;
    });
    expect(await adapter.dismiss(session)).toHaveLength(1);
    expect(session.questions.get(`${ref.holder}\0${ref.itemId}`)).toEqual(ref);
  });

  it("keeps an answered-dismissal race visible when another approval is pending", async () => {
    const { adapter, session, ref } = await directQuestionSettlement({
      dismissCode: 70,
      dismissStderr: "These questions have already been answered",
    });
    editStore((store) => {
      store.threads[session.id]!.requests[ref.requestId]!.approval = {
        id: "a2",
        threadId: session.id,
        kind: "approval",
        state: "pending",
        request: { id: "a2", approval: true },
      };
    });
    expect(await adapter.dismiss(session)).toHaveLength(1);
    expect(session.questions.get(`${ref.holder}\0${ref.itemId}`)).toEqual(ref);
  });

  it("keeps an answered-dismissal race visible when the same id was mutated", async () => {
    const adapter = directAdapter({
      dismissCode: 70,
      dismissStderr: "These questions have already been answered",
    });
    const { sessionId } = await adapter.newSession({ cwd: dir, mcpServers: [] });
    const session = adapter.sessions.get(sessionId)!;
    const key = `${sessionId}\0native-item`;
    const ref = {
      holder: sessionId,
      itemId: "native-item",
      requestId: "held-question",
      body: "Original question\n\nOptions: Green | Blue",
    };
    session.questions.set(key, ref);
    editStore((store) => {
      store.threads[sessionId]!.requests["held-question"] = nativeQuestion(
        "held-question",
        sessionId,
        "pending",
        "Replacement question",
      );
    });
    expect(await adapter.dismiss(session)).toHaveLength(1);
    expect(session.questions.get(key)).toEqual(ref);
    expect(savedStore().threads[sessionId]?.placement).toBe("active");
  });
});
