import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CLI,
  compileFakeScript,
  connectBridge,
  makeSandbox,
  startBridge,
  TestClient,
  type RunningBridge,
  type Sandbox,
} from "./helpers.ts";

type Any = Record<string, unknown>;
type NativeStep = {
  code?: number;
  status?: Any;
  delayMs?: number;
  waitForResolvedQuestion?: boolean;
  stderr?: string;
};
type NativeScenario = {
  sends?: NativeStep[];
  waits?: NativeStep[];
  createDelayMs?: number;
  setConfigDelayMs?: number;
  ignoreSigterm?: boolean;
  stopCode?: number;
  stopCodes?: number[];
  answerCode?: number;
};

const NATIVE_FAKE_SRC = path.join(import.meta.dirname, "fake-river-pilot.ts");
let NATIVE_FAKE = NATIVE_FAKE_SRC;
let cleanupFake: (() => void) | undefined;

beforeAll(() => {
  const compiled = compileFakeScript(NATIVE_FAKE_SRC);
  NATIVE_FAKE = compiled.file;
  cleanupFake = compiled.cleanup;
});

afterAll(() => {
  cleanupFake?.();
  cleanupFake = undefined;
});
let sb: Sandbox;
let bridge: RunningBridge | undefined;
let clients: TestClient[];

function nativeEnv(scenario: string, log: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FAKE_RIVER_PILOT_SCENARIO: scenario,
    FAKE_RIVER_PILOT_LOG: log,
  };
}

function launchNative(
  env: NodeJS.ProcessEnv,
  args: string[],
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [NATIVE_FAKE, ...args], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => (stderr += text));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stderr }));
  });
}

function rawCalls(log: string): Any[] {
  try {
    return readFileSync(`${log}.raw`, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Any);
  } catch {
    return [];
  }
}

function savedStore(scenario: string): Any {
  return JSON.parse(readFileSync(`${scenario}.store`, "utf8")) as Any;
}

async function until(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 12_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Start the real bridge, its real socket and the real River Pilot ACP adapter with a local CLI fake. */
async function openRiverBridge(
  scenario: NativeScenario = {},
  options: { waitForSession?: boolean } = {},
): Promise<{
  client: TestClient;
  log: string;
  scenario: string;
  env: NodeJS.ProcessEnv;
}> {
  const log = path.join(sb.dir, `native-${clients.length}-${Date.now()}`);
  const scenarioFile = `${log}.json`;
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  const env = nativeEnv(scenarioFile, log);
  writeFileSync(
    sb.config,
    JSON.stringify({
      agents: {
        rp: { command: process.execPath, args: [CLI, "river-pilot-acp"], mcp: false },
      },
    }),
  );
  bridge = await startBridge(
    sb,
    ["--permissions", "parent"],
    {
      HERDR_SWARM_RIVER_PILOT: process.execPath,
      HERDR_SWARM_RIVER_PILOT_ARGS_JSON: JSON.stringify([NATIVE_FAKE]),
      HERDR_SWARM_RIVER_PILOT_WAIT_SECS: "30",
      // Child startup occasionally exceeds 150 ms in a full local suite; all
      // command-independent deadlines remain deliberately small and explicit.
      HERDR_SWARM_RIVER_PILOT_COMMAND_TIMEOUT_MS: "10000",
      HERDR_SWARM_RIVER_PILOT_RETIRE_TIMEOUT_MS: "2000",
      FAKE_RIVER_PILOT_SCENARIO: scenarioFile,
      FAKE_RIVER_PILOT_LOG: log,
      HERDR_SWARM_RIVER_PILOT_STOP_TIMEOUT_MS: "1",
    },
    "rp",
  );
  let client: TestClient;
  if (options.waitForSession === false) {
    // The delayed-create EOF regression must connect before session/new settles.
    client = new TestClient();
    await client.connect(bridge.port);
    await client.call("hello", { token: bridge.token, client: "test" });
  } else {
    client = (await connectBridge(bridge)).c;
  }
  clients.push(client);
  return { client, log, scenario: scenarioFile, env };
}

function question(id: string): NativeStep {
  return {
    code: 2,
    status: {
      question: {
        id,
        text: "Continue with this request?",
        request: {
          id,
          question: true,
          questions: [{ question: "Continue with this request?", options: ["yes", "no"] }],
        },
      },
    },
  };
}

async function promptAfterCancellation(
  client: TestClient,
  log: string,
  text: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  const before = rawCalls(log).filter((call) => call.operation === "send").length;
  for (;;) {
    let turn: number;
    try {
      const admitted = (await client.call("prompt", { text })) as { turn: number };
      turn = admitted.turn;
    } catch (error) {
      if (/previous River Pilot request.*retry session\/cancel/s.test((error as Error).message)) {
        if (Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 30));
        continue;
      }
      throw error;
    }
    const completed = await turnEnd(client, turn, log);
    if (completed.stopReason === "end_turn") return;
    // Bridge admission returns its turn number before the child runs, so an
    // ACP fence is a turn error. Only that exact fence may retry, and it must
    // not have admitted any native thread send for the rejected turn.
    const state = (await client.call("state")) as { error?: string };
    const stillFenced = /previous River Pilot request.*retry session\/cancel/s.test(
      state.error ?? "",
    );
    const sent = rawCalls(log).filter((call) => call.operation === "send").length;
    if (completed.stopReason !== "error" || !stillFenced || sent !== before) {
      throw new Error(
        `unexpected follow-up outcome: ${JSON.stringify({ completed, error: state.error, sent, expectedSent: before + 1 })}\n${JSON.stringify(rawCalls(log))}\n${bridge?.stderr()}`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error(`keyed follow-up stayed fenced: ${JSON.stringify(rawCalls(log))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

async function turnEnd(client: TestClient, turn: number, log?: string): Promise<Any> {
  try {
    return (await client.notification("turn.end", (p: { turn: number }) => p.turn === turn))
      .params as Any;
  } catch (error) {
    throw new Error(
      `${(error as Error).message} while waiting for turn ${turn}: ${log ? JSON.stringify(rawCalls(log)) : JSON.stringify(client.received)}\n${bridge?.stdout()}\n${bridge?.stderr()}`,
      { cause: error },
    );
  }
}

beforeEach(() => {
  sb = makeSandbox();
  clients = [];
});

afterEach(async () => {
  for (const client of clients) client.end();
  if (bridge) {
    if (bridge.child.exitCode === null && bridge.child.signalCode === null) {
      bridge.child.kill("SIGTERM");
    }
    const exited = await Promise.race([
      bridge.exited.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 7_000)),
    ]);
    if (!exited && bridge.child.exitCode === null && bridge.child.signalCode === null) {
      bridge.child.kill("SIGKILL");
      await bridge.exited;
    }
  }
  sb.cleanup();
});

describe("River Pilot adapter through the real bridge socket", () => {
  it("keeps the keyed prompt alive after defer and resumes a natively answered question", async () => {
    const { client, log, env } = await openRiverBridge({
      sends: [question("deferred-on-socket"), { code: 0 }],
      waits: [
        {
          waitForResolvedQuestion: true,
          code: 70,
          stderr: "These questions have already been answered",
          status: { state: "active", outcome: null, question: null, approval: null },
        },
        {
          code: 0,
          status: {
            state: "completed",
            outcome: "replied",
            question: null,
            approval: null,
            reply: "continued after the native answer",
          },
        },
      ],
    });
    const session = (await client.call("state")) as { sessionId: string };
    // The external answer below is not adapter permission authority. The exact
    // keyed waiter must observe it and continue the original prompt.

    expect(await client.call("prompt", { text: "native defer regression" })).toEqual({ turn: 1 });
    const permission = await client.notification("permission.request");
    const questionId = (permission.params as { toolCall: { toolCallId: string } }).toolCall
      .toolCallId;
    expect(questionId).toContain("deferred-on-socket");
    const held = turnEnd(client, 1, log);
    await client.call("answer_permission", { requestId: 1, optionId: "defer" });
    const answered = await launchNative({ ...env, FAKE_RIVER_PILOT_EXTERNAL: "1" }, [
      "answer",
      session.sessionId,
      "--question",
      "deferred-on-socket",
      "--choose=yes",
      "--json",
    ]);
    expect(answered).toMatchObject({ code: 0 });

    const finished = await held;
    expect(
      finished,
      `${JSON.stringify(rawCalls(log))}\n${bridge!.stdout()}\n${bridge!.stderr()}`,
    ).toMatchObject({ turn: 1, stopReason: "end_turn" });
    expect(
      rawCalls(log).filter((call) => call.request === "answer" && call.source !== "external"),
    ).toEqual([]);
    const sent = rawCalls(log).filter((call) => call.operation === "send");
    expect(sent).toHaveLength(1);
    expect(await client.call("config.set", { id: "effort", value: "low" })).toBeTruthy();
  }, 20_000);

  it("rejects a socket settings change while its prompt is in flight", async () => {
    const { client, log, scenario } = await openRiverBridge({
      sends: [
        {
          delayMs: 2_000,
          code: 0,
          status: { state: "completed", outcome: "replied", reply: "done" },
        },
      ],
      setConfigDelayMs: 1_000,
    });
    expect(await client.call("prompt", { text: "activity fences configuration" })).toEqual({
      turn: 1,
    });
    await until(
      () => rawCalls(log).some((call) => call.operation === "send-start"),
      "the native prompt starts and remains in flight",
    );
    const started = Date.now();
    // A turn may leave its mutex between the adapter's two fencing checks.
    // Accept both bridge error spellings; immediate rejection and the missing
    // native mutation below are the socket-level behavioral assertions.
    await expect(client.call("config.set", { id: "effort", value: "low" })).rejects.toThrow(
      /current turn|Internal error/i,
    );
    expect(Date.now() - started).toBeLessThan(500);
    await expect(turnEnd(client, 1, log)).resolves.toMatchObject({ stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(
      rawCalls(log).filter(
        (call) => (call.action as { action?: string } | undefined)?.action === "set_model",
      ),
    ).toEqual([]);
    // A legitimate idle change needs no scripted delay of its own.
    writeFileSync(scenario, JSON.stringify({ setConfigDelayMs: 0 }));
    expect(await client.call("config.set", { id: "effort", value: "low" })).toBeTruthy();
  }, 20_000);

  it("retains a native request after an answer error and allows its keyed cancellation", async () => {
    const { client, log } = await openRiverBridge({
      sends: [question("answer-failure-through-bridge")],
      answerCode: 1,
    });
    await client.call("prompt", { text: "answer failure" });
    await client.notification("permission.request");
    await client.call("answer_permission", { requestId: 1, optionId: "option-0" });
    await expect(turnEnd(client, 1, log)).resolves.toMatchObject({ stopReason: "error" });

    // The prompt response has already ended. This Cancel must still reach the
    // original request; a second prompt must not send before that fence clears.
    await client.call("cancel");
    await until(
      () => rawCalls(log).filter((call) => call.operation === "stop-start").length === 1,
      "the failed keyed native stop",
    );
    await promptAfterCancellation(client, log, "after answer recovery");
    const sends = rawCalls(log).filter((call) => call.operation === "send");
    expect(sends).toHaveLength(2);
    expect(sends[0]!.key).not.toBe(sends[1]!.key);
  }, 20_000);

  it("retries an uncertain native cancellation after the original prompt has ended", async () => {
    const { client, log } = await openRiverBridge({
      sends: [{ code: 3, status: { state: "active", outcome: null } }],
      waits: [{ delayMs: 400, code: 3, status: { state: "active", outcome: null } }],
      ignoreSigterm: true,
      stopCodes: [1, 0],
    });
    await client.call("prompt", { text: "uncertain cancellation" });
    await until(
      () => rawCalls(log).some((call) => call.operation === "wait"),
      "the keyed native wait starts",
    ).catch((error) => {
      throw new Error(`${error.message}: ${JSON.stringify(rawCalls(log))}\n${bridge?.stderr()}`);
    });
    await client.call("cancel");
    await expect(turnEnd(client, 1, log)).resolves.toMatchObject({ stopReason: "cancelled" });
    await until(
      () => rawCalls(log).filter((call) => call.operation === "stop-start").length === 1,
      "the uncertain native stop starts",
    ).catch((error) => {
      throw new Error(`${error.message}: ${JSON.stringify(rawCalls(log))}\n${bridge?.stderr()}`);
    });
    await client.call("cancel");
    await until(
      () =>
        rawCalls(log).filter((call) => call.operation === "stop-failed").length === 1 &&
        rawCalls(log).filter((call) => call.operation === "stop").length === 1,
      "the failed native stop is retried after the original prompt ended",
    ).catch((error) => {
      throw new Error(`${error.message}: ${JSON.stringify(rawCalls(log))}\n${bridge?.stderr()}`);
    });
    await promptAfterCancellation(client, log, "after a cancellation retry");
  }, 20_000);

  it("keeps bridge-initiated EOF shutdown signal-driven through delayed create rollback", async () => {
    const { client, log, scenario } = await openRiverBridge(
      {
        createDelayMs: 15_000,
        ignoreSigterm: true,
      },
      { waitForSession: false },
    );
    // Keep a real waiter on the authenticated bridge control socket. No idle
    // session may appear while create is interrupted; socket teardown rejects
    // the waiter rather than fabricating a successful session/new result.
    const disconnected = client
      .notification("status", (p: { state: string }) => p.state === "idle")
      .then(
        () => "session unexpectedly became ready",
        (error: Error) => error.message,
      );
    await until(
      () => rawCalls(log).some((call) => call.operation === "create"),
      "the late create starts",
    );
    // Bridge shutdown closes ACP stdin, then its bounded child reaper sends
    // SIGTERM. The adapter must still catch that signal and finish rollback.
    bridge!.child.stdin!.end();
    bridge!.child.kill("SIGTERM");
    expect(await disconnected).toMatch(/socket closed|connection.*closed|disconnected/i);
    const result = await bridge!.exited;
    expect({ ...result, stderr: bridge!.stderr() }).toMatchObject({ code: 0, signal: null });
    const threads = savedStore(scenario).threads as Record<string, { placement: string }>;
    expect(Object.values(threads).every((thread) => thread.placement === "retired")).toBe(true);
    expect(rawCalls(log).some((call) => call.operation === "move")).toBe(true);
  }, 20_000);
});
