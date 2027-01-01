/**
 * A fake for the slice of the River Pilot CLI used by river-pilot-acp.
 * Every invocation is appended as JSON argv to FAKE_RIVER_PILOT_LOG. The
 * fixture file takes {create, models, sends: [{code, status, delayMs}],
 * waits: [...], setConfig: [...]}. Every command is local and files-only.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

type Step = { code?: number; status?: Record<string, unknown>; delayMs?: number; stderr?: string };
const log = process.env.FAKE_RIVER_PILOT_LOG!;
const scenario = JSON.parse(readFileSync(process.env.FAKE_RIVER_PILOT_SCENARIO!, "utf8")) as {
  models?: Record<string, unknown>;
  sends?: Step[];
  waits?: Step[];
  create?: Record<string, unknown>;
  setConfig?: Step[];
  launcherPrefix?: boolean;
};
appendFileSync(log, `${JSON.stringify(process.argv.slice(2))}\n`);

process.on("SIGTERM", () => {
  appendFileSync(process.env.FAKE_RIVER_PILOT_SIGNAL_LOG || `${log}.signals`, "SIGTERM\n");
  process.exit(143);
});

let args = process.argv.slice(2);
if (args[0] === "daemon" && args[1] === "cli") args = args.slice(2);
if (scenario.launcherPrefix) process.stdout.write("Opening River Pilot in a desktop window.\n");

const done = (result: unknown, code = 0): void => {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = code;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const doneStatus = (): Step => ({
  code: 0,
  status: { state: "completed", outcome: "replied", reply: "fake reply" },
});

async function status(kind: "send" | "wait"): Promise<void> {
  // The real CLI is stateless; each adapter invocation is a fresh process too.
  // Keep the fake's cursor outside that process, in its test sandbox.
  const stateFile = `${process.env.FAKE_RIVER_PILOT_SCENARIO}.state`;
  const state: Record<"send" | "wait", number> = existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, "utf8"))
    : { send: 0, wait: 0 };
  const list = kind === "send" ? (scenario.sends ?? [doneStatus()]) : (scenario.waits ?? []);
  const step = list[state[kind]++];
  writeFileSync(stateFile, JSON.stringify(state));
  if (!step) {
    done(
      {
        threadId: args[2],
        requestId: "rp-request-1",
        state: "failed",
        outcome: "stopped",
        reply: `fake ${kind} script exhausted`,
      },
      1,
    );
    return;
  }
  if (step.delayMs) await sleep(step.delayMs);
  if (step.stderr) process.stderr.write(step.stderr);
  const base = {
    threadId: args[2],
    requestId: "rp-request-1",
    thread: { id: args[2] },
    ...(kind === "send" ? { sent: true } : {}),
    state: step.code === 1 ? "failed" : step.code === 0 ? "completed" : "running",
    outcome: step.code === 1 ? "failed" : step.code === 0 ? "replied" : "pending",
  };
  done({ ...base, ...step.status }, step.code);
}

if (args[0] === "call") {
  const call = JSON.parse(args[1]!);
  if (call.request === "backend" && call.method === "models") {
    done(
      scenario.models ?? {
        models: [
          { id: "river/test/model-1", model: "Test one", efforts: ["low", "medium", "high"] },
          { id: "river/test/model-2", model: "Test two", efforts: ["high", "max"] },
        ],
      },
    );
  } else if (call.request === "workflow" && call.operation === "create") {
    // Match session::Request's rename_all_fields = "camelCase". Do not let
    // this fake normalize the snake_case spelling the real daemon rejects.
    if ("thread_id" in call || typeof call.threadId !== "string" || !call.threadId) {
      process.stderr.write(
        "fake river-pilot: malformed workflow create: threadId is required (camelCase, not thread_id)\n",
      );
      process.exitCode = 64;
    } else if (scenario.create) done(scenario.create);
    else
      done({
        id: call.threadId,
        cwd: call.input.cwd,
        title: call.input.title,
        model: call.input.model ?? "river/test/model-1",
        effort: call.input.effort ?? "medium",
      });
  } else if (call.request === "act" && call.action?.action === "set_model") {
    done({ id: call.action.id, model: call.action.model, effort: call.action.effort });
  } else {
    process.stderr.write(`fake river-pilot: unsupported call ${args[1]}\n`);
    process.exitCode = 64;
  }
} else if (args[0] === "approve" || args[0] === "answer") {
  done({ state: "waiting", outcome: "answered" });
} else if (args[0] === "thread" && args[1] === "send") {
  await status("send");
} else if (args[0] === "thread" && args[1] === "wait") {
  await status("wait");
} else if (args[0] === "thread" && args[1] === "stop") {
  done({ threadId: args[2], state: "stopped", outcome: "stopped" });
} else {
  process.stderr.write(`fake river-pilot: unsupported command ${JSON.stringify(args)}\n`);
  process.exitCode = 64;
}
