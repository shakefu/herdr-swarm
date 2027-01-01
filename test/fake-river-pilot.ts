/**
 * A fake for the slice of the River Pilot CLI used by river-pilot-acp.
 * Every invocation is appended as JSON argv to FAKE_RIVER_PILOT_LOG; prompts
 * go to .stdin and completed stops to .stops. The fixture file takes
 * {create, models, sends: [{code, status, delayMs, readStdin, json}], waits: [...],
 * setConfig: [...], stopDelayMs}. Every command is local and files-only.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

type Step = {
  code?: number;
  status?: Record<string, unknown>;
  delayMs?: number;
  stderr?: string;
  readStdin?: boolean;
  json?: boolean;
};
const log = process.env.FAKE_RIVER_PILOT_LOG!;
const scenario = JSON.parse(readFileSync(process.env.FAKE_RIVER_PILOT_SCENARIO!, "utf8")) as {
  models?: Record<string, unknown>;
  sends?: Step[];
  waits?: Step[];
  create?: Record<string, unknown>;
  setConfig?: Step[];
  launcherPrefix?: boolean;
  stopDelayMs?: number;
};
appendFileSync(log, `${JSON.stringify(process.argv.slice(2))}\n`);

process.on("SIGTERM", () => {
  appendFileSync(process.env.FAKE_RIVER_PILOT_SIGNAL_LOG || `${log}.signals`, "SIGTERM\n");
  process.exit(143);
});

let args = process.argv.slice(2);
if (args[0] === "daemon" && args[1] === "cli") args = args.slice(2);
if (scenario.launcherPrefix) process.stdout.write("Opening River Pilot in a desktop window.\n");

const fail = (message: string): never => {
  process.stderr.write(`fake river-pilot: ${message}\n`);
  process.exit(64);
};
const done = (result: unknown, code = 0): void => {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = code;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const doneStatus = (): Step => ({
  code: 0,
  status: { state: "completed", outcome: "replied", reply: "fake reply" },
});

/** Strict argv parsing catches adapter options that this CLI does not support. */
function flags(start: number, valueFlags: string[], switchFlags: string[] = ["--json"]): void {
  const seen = new Set<string>();
  for (let n = start; n < args.length; n++) {
    const flag = args[n]!;
    if (seen.has(flag) || (!valueFlags.includes(flag) && !switchFlags.includes(flag))) {
      fail(`unsupported or repeated argument ${flag}`);
    }
    seen.add(flag);
    if (valueFlags.includes(flag)) {
      if (n + 1 >= args.length) fail(`${flag} requires a value`);
      n++;
    }
  }
}

async function prompt(): Promise<void> {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  if (!text.trim()) fail("prompt on stdin is empty");
  appendFileSync(`${log}.stdin`, `${JSON.stringify(text)}\n`);
}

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
  if (kind === "send" && step.readStdin !== false) await prompt();
  if (step.delayMs) await sleep(step.delayMs);
  if (step.stderr) process.stderr.write(step.stderr);
  if (step.json === false) {
    process.exitCode = step.code;
    return;
  }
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
  flags(2, []);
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
      fail("malformed workflow create: threadId is required (camelCase, not thread_id)");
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
    fail(`unsupported call ${args[1]}`);
  }
} else if (args[0] === "approve") {
  flags(2, ["--approval"], ["--deny", "--json"]);
  done({ state: "waiting", outcome: "answered" });
} else if (args[0] === "answer") {
  flags(2, ["--question", "--choose"]);
  done({ state: "waiting", outcome: "answered" });
} else if (args[0] === "thread" && args[1] === "send") {
  if (args.length < 4 || args[3] !== "-") fail("thread send requires prompt text `-` on stdin");
  flags(4, ["--timeout"], ["--wait", "--json"]);
  await status("send");
} else if (args[0] === "thread" && args[1] === "wait") {
  if (!args[2] || !args[3]) fail("thread wait requires a thread and request id");
  flags(4, ["--timeout"]);
  await status("wait");
} else if (args[0] === "thread" && args[1] === "stop") {
  flags(3, []);
  if (scenario.stopDelayMs) await sleep(scenario.stopDelayMs);
  appendFileSync(`${log}.stops`, `${args[2]}\n`);
  done({ threadId: args[2], state: "stopped", outcome: "stopped" });
} else {
  fail(`unsupported command ${JSON.stringify(args)}`);
}
