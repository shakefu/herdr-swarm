/**
 * File-backed, files-only fake for the native River Pilot CLI slice used by
 * river-pilot-acp. Each invocation logs argv and reloads this store; no daemon,
 * application, or live River Pilot thread is used. --key IDs follow the CLI's
 * SHA-256 derivation, and request questions/approvals have native item/threadId
 * nesting (with a deliberately overrideable item for malformed-response tests).
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

// The protocol-shaped fixture values intentionally include unknown properties.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = Record<string, any>;
type Step = {
  code?: number;
  status?: Any;
  delayMs?: number;
  waitForResolvedQuestion?: boolean;
  stderr?: string;
  readStdin?: boolean;
  json?: boolean;
};
type Entry = {
  id: string;
  root_id: string;
  workflow_id: string;
  _status: string;
  activeTurn: boolean;
  placement: string;
  hold: string;
  queue: Any[];
  requests: Record<string, Any>;
  messages: Any[];
  model?: string;
  effort?: string;
  [key: string]: any;
};
type Store = {
  threads: Record<string, Entry>;
  createKeys: Record<string, string>;
  sends: number;
  waits: number;
  nextRequest: number;
  deleteAttempts?: number;
  stops?: number;
  moves?: number;
};
type Scenario = {
  models?: Any;
  sends?: Step[];
  waits?: Step[];
  create?: Any;
  setConfig?: Step[];
  launcherPrefix?: boolean;
  stopDelayMs?: number;
  createDelayMs?: number;
  setConfigDelayMs?: number;
  stopCode?: number;
  /** Per-stop exit codes simulate an uncertain outcome followed by a confirmed retry. */
  stopCodes?: number[];
  stopStderr?: string;
  deleteSending?: number;
  moveCode?: number;
  moveStderr?: string;
  moveFailures?: number;
  moveDelayMs?: number;
  detailsDelayMs?: number;
  detailsCode?: number;
  detailsStderr?: string;
  dismissCode?: number;
  dismissStderr?: string;
  answerCode?: number;
  answerStderr?: string;
  ignoreSigterm?: boolean;
  initial?: Partial<Entry>;
  store?: Store;
  messages?: Any[];
  workflow?: Any;
};

const log = process.env.FAKE_RIVER_PILOT_LOG!;
const scenarioFile = process.env.FAKE_RIVER_PILOT_SCENARIO!;
const storeFile = `${scenarioFile}.store`;
const scenario = JSON.parse(readFileSync(scenarioFile, "utf8")) as Scenario;
const argv = process.argv.slice(2);
let args = [...argv];
if (args[0] === "daemon" && args[1] === "cli") args = args.slice(2);
const command = args.slice(0, 2).join(" ");
const rawFile = `${log}.raw`;
appendFileSync(log, `${JSON.stringify(argv)}\n`);
process.on("SIGTERM", () => {
  appendFileSync(process.env.FAKE_RIVER_PILOT_SIGNAL_LOG || `${log}.signals`, "SIGTERM\n");
  if (!scenario.ignoreSigterm) process.exit(143);
});
if (scenario.launcherPrefix && command !== "call") {
  process.stdout.write("Opening River Pilot in a desktop window.\n");
}

function idFor(kind: string, key?: string): string {
  if (!key) return randomUUID();
  const bytes = createHash("sha256").update(`river-pilot ${kind}\0${key}`).digest();
  const uuid = bytes.subarray(0, 16);
  uuid[6] = (uuid[6]! & 0x0f) | 0x80;
  uuid[8] = (uuid[8]! & 0x3f) | 0x80;
  const hex = uuid.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function entry(id: string, key?: string): Entry {
  return {
    id,
    root_id: id,
    workflow_id: idFor("workflow", key),
    _status: "idle",
    activeTurn: false,
    placement: "active",
    hold: "",
    model: "river/test/model-1",
    effort: "medium",
    ...scenario.initial,
    // Identity cannot be overridden by a shallow initial fixture.
    requests: { ...(scenario.initial?.requests ?? {}) },
    queue: [...(scenario.initial?.queue ?? [])],
    messages: [...(scenario.initial?.messages ?? scenario.messages ?? [])],
  };
}
function readStore(): Store {
  if (existsSync(storeFile)) return JSON.parse(readFileSync(storeFile, "utf8")) as Store;
  return structuredClone(
    scenario.store ?? { threads: {}, createKeys: {}, sends: 0, waits: 0, nextRequest: 1 },
  );
}
function writeStore(store: Store): void {
  writeFileSync(storeFile, JSON.stringify(store));
}
function change<T>(fn: (store: Store) => T): T {
  const store = readStore();
  const value = fn(store);
  writeStore(store);
  return value;
}
function at(id: string, store = readStore()): Entry {
  const found = store.threads[id];
  if (!found) {
    process.stderr.write(`fake river-pilot: thread not found: ${id}\n`);
    process.exit(64);
  }
  return found;
}
function raw(event: Any): void {
  const source = process.env.FAKE_RIVER_PILOT_EXTERNAL === "1" ? "external" : "adapter";
  appendFileSync(rawFile, `${JSON.stringify({ ...event, source })}\n`);
}
function finish(value: unknown, code = 0): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exitCode = code;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function flags(start: number, values: string[], switches: string[] = ["--json"]): void {
  const seen = new Set<string>();
  for (let n = start; n < args.length; n++) {
    const arg = args[n]!;
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (seen.has(flag) || (!values.includes(flag) && !switches.includes(flag))) {
      process.stderr.write(`fake river-pilot: unsupported or repeated argument ${arg}\n`);
      process.exit(64);
    }
    seen.add(flag);
    if (values.includes(flag) && !arg.includes("=")) {
      if (n + 1 >= args.length) {
        process.stderr.write(`fake river-pilot: ${flag} requires a value\n`);
        process.exit(64);
      }
      n++;
    }
  }
}
function option(name: string): string | undefined {
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
}
function step(kind: "send" | "wait"): Step | undefined {
  const index = readStore()[kind === "send" ? "sends" : "waits"];
  const scripted = (kind === "send" ? scenario.sends : scenario.waits)?.[index];
  if (scripted) return scripted;
  // Sending defaults to a useful standalone fixture. Waiting instead resumes
  // the exact stored request: cancellation, answers and Sending transitions
  // must never be overwritten by a fabricated successful default reply.
  return kind === "send"
    ? { code: 0, status: { state: "completed", outcome: "replied", reply: "fake reply" } }
    : undefined;
}
function advance(kind: "send" | "wait"): void {
  change((s) => void s[kind === "send" ? "sends" : "waits"]++);
}

/** Convert convenient flat test fixtures, preserving an explicitly nested item. */
function normalizeStatus(flat: Any, threadId: string, requestId: string): Any {
  const state = flat.state ?? "active";
  const outcome = flat.outcome ?? (state === "completed" ? "replied" : null);
  const reply = flat.reply ?? "";
  const result: Any = {
    ...flat,
    threadId: flat.threadId ?? threadId,
    requestId: flat.requestId ?? requestId,
    state,
    outcome,
    reply,
  };
  if (Object.hasOwn(flat, "question") && flat.question) {
    const q = flat.question;
    const holder = q.threadId ?? threadId;
    const id = flat.questionId ?? q.id;
    const body = q.request
      ? { ...q, id, threadId: holder, kind: "question", state: q.state ?? "pending" }
      : {
          id,
          threadId: holder,
          kind: "question",
          text: q.text ?? q.question ?? "Which approach should I use?",
          state: q.state ?? "pending",
          request: {
            id: q.id ?? id,
            question: true,
            blocking: true,
            // `dismissed: false` is omitted by native serde serialization.
            questions: q.questions ?? [q],
            ...(q.form ? { form: q.form } : {}),
          },
        };
    result.question = { ...body, ...(q.item ?? {}) };
  } else result.question = null;
  if (Object.hasOwn(flat, "approval") && flat.approval) {
    const a = flat.approval;
    const holder = a.threadId ?? threadId;
    result.approval = {
      id: flat.approvalId ?? a.id,
      threadId: holder,
      kind: "approval",
      text: a.text ?? a.title ?? "Allow tool?",
      state: a.state ?? "pending",
      request: a.request ?? {
        id: a.id,
        question: false,
        blocking: true,
        // `dismissed: false` is omitted by native serde serialization.
      },
      ...(a.item ?? {}),
    };
  } else result.approval = null;
  return result;
}
function scriptItem(fixture: Step | undefined, threadId: string, requestId: string): Any {
  if (!fixture) return normalizeStatus({}, threadId, requestId);
  const defaults =
    fixture.code === 0
      ? { state: "completed", outcome: "replied" }
      : fixture.code === 1
        ? { state: "completed", outcome: "stopped" }
        : { state: "active", outcome: null };
  return normalizeStatus({ ...defaults, ...(fixture.status ?? {}) }, threadId, requestId);
}
function remember(item: Any): Any {
  return change((s) => {
    const e = at(item.threadId, s);
    e.requests[item.requestId] = { ...item, model: e.model, effort: e.effort };
    const { question, approval, state } = item;
    e.hold = isPending(question) || isPending(approval) || state === "paused" ? "request" : "";
    if (state === "queued") {
      // Queueing our request must not settle an unrelated active human turn.
      e._status = e.activeTurn ? "running" : "queued";
    } else {
      e.activeTurn = !["completed", "failed", "stopped", "cancelled"].includes(state);
      e._status = e.activeTurn ? "running" : "idle";
    }
    if (item.outcome === "replied" && item.reply) {
      appendFileSync(`${log}.messages`, `${JSON.stringify(item.reply)}\n`);
      e.messages.push({
        id: `assistant:${item.requestId}`,
        role: "assistant",
        text: item.reply,
        content: [{ type: "text", text: item.reply }],
      });
    }
    return structuredClone(item);
  });
}
function request(threadId: string, key?: string): { item: Any; created: boolean } {
  const id = idFor(`request ${threadId}`, key);
  const store = readStore();
  const e = at(threadId, store);
  if (e.requests[id]) return { item: structuredClone(e.requests[id]), created: false };
  const queued = e.queue.length > 0 || e.activeTurn || e._status === "running";
  const item = normalizeStatus(
    queued
      ? { state: "queued", outcome: "queued", queue: structuredClone(e.queue[0]) }
      : { state: "active", outcome: null },
    threadId,
    id,
  );
  item.key = key;
  remember(item);
  if (queued) change((s) => void at(threadId, s).queue.push({ id, key }));
  return { item, created: true };
}
function statusCode(item: Any): number {
  if (item.code !== undefined) return item.code;
  if (["completed", "replied"].includes(item.state) || item.outcome === "replied") return 0;
  if (
    ["failed", "stopped", "cancelled", "interrupted"].includes(item.state) ||
    ["failed", "stopped", "cancelled", "canceled", "interrupted"].includes(item.outcome)
  )
    return 1;
  if (
    isPending(item.question) ||
    isPending(item.approval) ||
    ["paused", "queued", "waiting"].includes(item.state) ||
    ["queued", "needs_human"].includes(item.outcome)
  )
    return 2;
  return 3;
}
function emitStatus(item: Any, step?: Step): void {
  const code = step?.code ?? statusCode(item);
  if (step?.stderr) process.stderr.write(step.stderr);
  if (step?.json === false) {
    process.exitCode = code;
    return;
  }
  finish(item, code);
}
async function readPrompt(): Promise<void> {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  if (!text.trim()) {
    process.stderr.write("fake river-pilot: prompt on stdin is empty\n");
    process.exit(64);
  }
  appendFileSync(`${log}.stdin`, `${JSON.stringify(text)}\n`);
}
function isPending(item: Any | null | undefined): boolean {
  return item?.state === "pending" && item.request?.dismissed !== true;
}
function choiceLabel(choice: Any): string | undefined {
  if (typeof choice === "string") return choice;
  return choice?.label ?? choice?.value ?? choice?.name ?? choice?.id;
}
function resolveItem(
  threadId: string,
  kind: "question" | "approval",
  id: string,
  choose?: string,
): Any {
  return change((s) => {
    // Native approve_in/answer are scoped to the actual holder thread, not
    // merely to a request that happens to mirror that item on its parent.
    at(threadId, s);
    for (const owner of Object.values(s.threads)) {
      for (const item of Object.values(owner.requests)) {
        const holder = item[kind];
        if (
          holder?.id !== id ||
          holder.threadId !== threadId ||
          holder.kind !== kind ||
          holder.request?.id !== id ||
          holder.request?.question !== (kind === "question")
        )
          continue;
        if (kind === "question" && holder.state === "resolved") {
          process.stderr.write(
            holder.request?.dismissed === true
              ? "fake river-pilot: These questions were dismissed without an answer\n"
              : "fake river-pilot: These questions have already been answered\n",
          );
          process.exit(70);
        }
        if (!isPending(holder)) continue;
        if (kind === "question") {
          const questions = holder.request?.questions;
          if (!Array.isArray(questions) || questions.length !== 1) {
            process.stderr.write("fake river-pilot: --choose requires exactly one question\n");
            process.exit(64);
          }
          const q = questions[0];
          const choices = Array.isArray(q.options) ? q.options.map(choiceLabel) : [];
          if (
            q.multiple === true ||
            q.multiSelect === true ||
            !choose ||
            choices.some((choice: unknown) => typeof choice !== "string") ||
            !choices.includes(choose)
          ) {
            process.stderr.write(
              `fake river-pilot: invalid or incomplete choice ${String(choose)}\n`,
            );
            process.exit(64);
          }
          q.answer = { selected: [choose], skipped: false };
        }
        // Native resolution retains the Item. Only its pending state changes;
        // the active request's outcome stays absent until the request settles.
        holder.state = "resolved";
        delete item.outcome;
        item.state = "active";
        owner.hold = "";
        owner.activeTurn = true;
        owner._status = "running";
        return structuredClone(holder);
      }
    }
    if (kind === "question") {
      // The native answer CLI's usual winner check is its sidebar lookup,
      // before the workflow layer has a chance to return a dismiss-like error.
      process.stderr.write(`Thread ${threadId} has no question waiting with id ${id}\n`);
      process.exit(1);
    }
    process.stderr.write("fake river-pilot: Question not found in this thread\n");
    process.exit(70);
  });
}
function sidebar(e: Entry): Any {
  const request = Object.values(e.requests).find(
    (r) => r.question?.threadId === e.id && isPending(r.question),
  );
  const question = request?.question;
  const approval = Object.values(e.requests).find(
    (r) => r.approval?.threadId === e.id && isPending(r.approval),
  )?.approval;
  const result: Any = {
    id: e.id,
    title: e.title,
    parent: e.parent ?? null,
    status: e._status,
    activeTurn: e.activeTurn,
    placement: e.placement,
    queued: e.queue.length,
    runningTools: Array.isArray(e.runningTools) ? e.runningTools.length : (e.runningTools ?? 0),
    model: e.model,
    effort: e.effort,
    // Native pending sidebar entries are summaries, never full Item objects.
    ...(question
      ? {
          pendingQuestion: {
            id: question.id,
            at: question.at ?? "2027-01-01T00:00:00Z",
            questions: (question.request?.questions ?? []).map((q: Any) => ({
              id: q.id,
              question: q.question,
              options: q.options,
            })),
          },
        }
      : {}),
    ...(approval
      ? {
          pendingApproval: {
            id: approval.id,
            text: approval.text,
            at: approval.at ?? "2027-01-01T00:00:00Z",
          },
        }
      : {}),
  };
  // Native omits queuePaused when false. Preserve an explicitly invalid value
  // so fail-closed tests cannot accidentally turn it into an ordinary false.
  if (e.queuePaused) result.queuePaused = e.queuePaused;
  return result;
}
function show(threadId: string): Any {
  const e = at(threadId);
  if (e.placement === "retired") return { thread: null, messages: structuredClone(e.messages) };
  return { thread: sidebar(e), messages: structuredClone(e.messages) };
}
function localThreadDetails(threadId: string): Any {
  const e = at(threadId);
  // header_details wraps the native Thread record. Runtime fixture fields are
  // deliberately not promoted into a peer-only state/graph projection.
  const {
    queue: _queue,
    requests: _requests,
    root_id: _rootId,
    workflow_id: _workflowId,
    _status,
    state: _state,
    ...record
  } = e;
  const result: Any = {
    thread: {
      ...record,
      status: _status,
      parent: e.parent as unknown,
      delegation: (e.delegation ?? null) as unknown,
      delegate: (e.delegate ?? false) as unknown,
      // Preserve invalid test fixtures; only native's ordinary empty vector
      // gets the serde skip_serializing_if treatment below.
      runningTools: e.runningTools as unknown,
      queuePaused: e.queuePaused === true,
    },
  };
  if (result.thread.delegate === false) delete result.thread.delegate;
  if (result.thread.runningTools?.length === 0) delete result.thread.runningTools;
  return result;
}
function localViews(store = readStore()): Any {
  const outstandingRequests: Any[] = [];
  for (const entry of Object.values(store.threads)) {
    for (const request of Object.values(entry.requests)) {
      if (request.caller?.kind !== "thread" || request.state === "completed") continue;
      outstandingRequests.push({
        id: request.requestId,
        threadId: request.threadId ?? entry.id,
        callerId: request.caller.thread,
        state: request.state,
        summary: "",
      });
    }
  }
  return { outstandingRequests, hostedRequests: [], closable: [], discards: false };
}
function localRequestStatus(threadId: string, requestId: string): Any {
  const e = at(threadId);
  const item = e.requests[requestId];
  if (!item) {
    // The daemon's request lookup fails in eval_call; the CLI maps that
    // error frame to Refused/70, not a local argument-validation error.
    process.stderr.write(`fake river-pilot: no request ${requestId}\n`);
    process.exit(70);
  }
  // Native does not return retained resolved Items here, only current pending
  // ones. It also does not echo threadId/requestId: the exact CLI query binds it.
  return {
    state: item.state,
    outcome: item.outcome ?? null,
    reply: item.reply ?? null,
    replyId: item.replyId ?? null,
    thread: { status: e._status, queuePaused: e.queuePaused === true, placement: e.placement },
    question: isPending(item.question) ? structuredClone(item.question) : null,
    approval: isPending(item.approval) ? structuredClone(item.approval) : null,
  };
}

if (args[0] === "act" && args[1] === "delete_queued") {
  flags(2, ["id", "request"]);
  const idField = args.find((a) => a.startsWith("id="))?.slice(3);
  const requestId = args.find((a) => a.startsWith("request="))?.slice(8);
  if (!idField || !requestId) {
    process.stderr.write(
      "fake river-pilot: delete_queued requires id=<thread> request=<requestId>\n",
    );
    process.exit(64);
  }
  const result: Any = change((s) => {
    const e = at(idField, s);
    s.deleteAttempts = (s.deleteAttempts ?? 0) + 1;
    const queued = e.queue.some(
      (q) => q.id === requestId || q.requestId === requestId || q.key === requestId,
    );
    if (queued && s.deleteAttempts <= (scenario.deleteSending ?? 0)) {
      // A Sending queue row has left the deletion path but is not completed.
      e.queue = e.queue.filter(
        (q) => q.id !== requestId && q.requestId !== requestId && q.key !== requestId,
      );
      const request = e.requests[requestId];
      if (request) {
        request.state = "active";
        delete request.outcome;
      }
      e.activeTurn = true;
      e._status = "running";
      return { threadId: e.id, requestId, removed: true, sending: true };
    }
    const before = e.queue.length;
    e.queue = e.queue.filter(
      (q) => q.id !== requestId && q.requestId !== requestId && q.key !== requestId,
    );
    const removed = before !== e.queue.length;
    if (removed && e.requests[requestId]) {
      const request = e.requests[requestId];
      request.state = "completed";
      request.outcome = "canceled";
      // Deleting only our queue entry cannot stop a foreign active turn.
    }
    return { threadId: e.id, requestId, removed };
  });
  raw({ request: "act", operation: "delete_queued", ...result });
  if (result.sending) {
    process.stderr.write("fake river-pilot: request is already being sent\n");
    process.exit(70);
  }
  if (!result.removed) {
    // Native Store::queued_message uses this exact error for a request whose
    // queue row is already gone (including completed and active requests).
    // eval_call turns it into an error frame; the CLI classifies every daemon
    // error frame as Refused, rather than exposing the underlying anyhow exit.
    process.stderr.write("fake river-pilot: This message is no longer queued\n");
    process.exit(70);
  }
  // Native Action outcomes are JSON null, not an object describing the deletion.
  finish(null);
} else if (args[0] === "workflow" && args[1] === "dismiss_question") {
  flags(2, ["--thread", "id"], ["--json"]);
  const id = args.find((a) => a.startsWith("id="))?.slice(3);
  const thread = option("--thread");
  if (!id || !thread) {
    process.stderr.write("fake river-pilot: dismiss_question requires --thread and id=<item>\n");
    process.exit(64);
  }
  if (scenario.dismissCode) {
    // Native failures happen before the mutation. Tests may set up an already
    // resolved Item explicitly to model a human winning the resolution race.
    process.stderr.write(scenario.dismissStderr ?? "dismissal failed");
    process.exitCode = scenario.dismissCode;
  } else
    change((s) => {
      const e = at(thread, s);
      let found = false;
      for (const request of Object.values(e.requests)) {
        const holder = request.question;
        if (!holder || holder.threadId !== thread || holder.id !== id) continue;
        if (holder.state === "resolved") {
          if (holder.request?.dismissed === true) return;
          process.stderr.write("fake river-pilot: These questions have already been answered\n");
          process.exit(70);
        }
        if (!isPending(holder)) continue;
        holder.state = "resolved";
        holder.request.dismissed = true;
        for (const q of holder.request.questions ?? []) q.answer = { selected: [], skipped: true };
        // Dismissal retains the Item and does not fabricate completion of its request.
        found = true;
      }
      if (!found) {
        process.stderr.write("fake river-pilot: no pending question; already answered\n");
        process.exit(70);
      }
      e.hold = "";
    });
  raw({ request: "workflow", operation: "dismiss_question", threadId: thread, id });
  if (!scenario.dismissCode) finish(null);
} else if (args[0] === "call") {
  flags(2, []);
  const call = JSON.parse(args[1]!);
  raw({ ...call, cwd: call.input?.cwd });
  if (call.request === "backend" && call.method === "request_status") {
    finish(localRequestStatus(call.params.threadId, call.params.requestId));
  } else if (call.request === "views") {
    finish(localViews());
  } else if (call.request === "workflow" && call.operation === "details") {
    // This read policy is checked before the daemon would deserialize the
    // agent's ReadThread input. A local app CLI is not Actor::Peer.
    if (call.input?.agentRead === true) {
      process.stderr.write(
        "fake river-pilot: peer agent reads require a trusted linked peer connection\n",
      );
      process.exit(70);
    }
    process.stderr.write(`fake river-pilot: invalid local read_thread id: ${call.input?.id}\n`);
    process.exit(64);
  } else if (call.request === "backend" && call.method === "models") {
    finish(
      scenario.models ?? {
        models: [
          { id: "river/test/model-1", model: "Test one", efforts: ["low", "medium", "high"] },
          { id: "river/test/model-2", model: "Test two", efforts: ["high", "max"] },
        ],
      },
    );
  } else if (call.request === "workflow" && call.operation === "create") {
    if ("thread_id" in call || typeof call.threadId !== "string" || !call.threadId) {
      process.stderr.write(
        "fake river-pilot: malformed workflow create: threadId is required (camelCase, not thread_id)\n",
      );
      process.exit(64);
    }
    const store = readStore();
    let id: string = store.createKeys[call.threadId] ?? "";
    if (!id) {
      // A new creation returns the actual root id; the key normally requests it.
      id = scenario.create?.id ?? call.threadId;
      store.createKeys[call.threadId] = id;
      store.threads[id] = entry(id, call.threadId);
      store.threads[id]!.model = call.input.model ?? store.threads[id]!.model;
      store.threads[id]!.effort = call.input.effort ?? store.threads[id]!.effort;
      writeStore(store);
    }
    if (scenario.createDelayMs) await sleep(scenario.createDelayMs);
    if (scenario.create && scenario.create.code && scenario.create.code !== 0) {
      process.stderr.write(scenario.create.stderr ?? "fake create failed");
      process.exitCode = scenario.create.code;
    } else {
      const created = store.threads[id]!;
      finish({
        ...(scenario.workflow ?? {}),
        ...(scenario.create ?? {}),
        id,
        cwd: call.input.cwd,
        title: call.input.title,
        model: scenario.create?.model ?? created.model,
        effort: scenario.create?.effort ?? created.effort,
      });
    }
  } else if (call.request === "act" && call.action?.action === "set_model") {
    raw(call);
    if (scenario.setConfigDelayMs) await sleep(scenario.setConfigDelayMs);
    const e = at(call.action.id);
    e.model = call.action.model;
    e.effort = call.action.effort;
    change((s) => {
      at(call.action.id, s).model = call.action.model;
      at(call.action.id, s).effort = call.action.effort;
    });
    raw({ request: "act", action: call.action });
    finish({ id: e.id, model: e.model, effort: e.effort });
  } else {
    process.stderr.write(`fake river-pilot: unsupported call ${args[1]}\n`);
    process.exit(64);
  }
} else if (args[0] === "approve") {
  flags(2, ["--approval"], ["--deny", "--json"]);
  const id = option("--approval")!;
  raw({ request: "approve", threadId: args[1], approvalId: id, deny: args.includes("--deny") });
  resolveItem(args[1]!, "approval", id);
  finish({ done: "Allowed" });
} else if (args[0] === "answer") {
  flags(2, ["--question", "--choose"]);
  const id = option("--question")!;
  const choice = option("--choose");
  raw({ request: "answer", threadId: args[1], questionId: id, choose: choice });
  if (scenario.answerCode) {
    process.stderr.write(scenario.answerStderr ?? "answer failed");
    process.exitCode = scenario.answerCode;
  } else {
    resolveItem(args[1]!, "question", id, choice);
    finish({ done: `Answered ${args[1]}` });
  }
} else if (args[0] === "thread" && args[1] === "send") {
  if (args.length < 4 || args[3] !== "-") {
    process.stderr.write("fake river-pilot: thread send requires prompt text `-` on stdin\n");
    process.exit(64);
  }
  flags(4, ["--timeout", "--key"], ["--wait", "--json", "--no-attach"]);
  const current = request(args[2]!, option("--key"));
  const created = current.created;
  let item = current.item;
  let fixture: Step | undefined;
  if (created) {
    fixture = step("send")!;
    advance("send");
    // Tests can synchronize on submission without mistaking the later response
    // log for proof that the native child is still processing a delayed turn.
    raw({
      request: "thread",
      operation: "send-start",
      threadId: args[2],
      requestId: item.requestId,
    });
    if (fixture.readStdin !== false) await readPrompt();
    if (fixture.delayMs) await sleep(fixture.delayMs);
    item = remember(scriptItem(fixture, args[2]!, item.requestId));
    item.key = option("--key");
  }
  if (!args.includes("--wait") && created)
    item = {
      ...item,
      state: "queued",
      outcome: "queued",
      queue: structuredClone(at(args[2]!).queue.at(-1)),
    };
  raw({
    request: "thread",
    operation: "send",
    threadId: args[2],
    requestId: item.requestId,
    key: option("--key"),
    sent: created,
    status: item,
    stdin: true,
  });
  if (created) emitStatus({ ...item, sent: true }, fixture);
  else emitStatus(item);
} else if (args[0] === "thread" && args[1] === "wait") {
  if (!args[2] || !args[3]) {
    process.stderr.write("fake river-pilot: thread wait requires a thread and request id\n");
    process.exit(64);
  }
  flags(4, ["--timeout"]);
  const fixture = step("wait");
  advance("wait");
  if (fixture?.delayMs) await sleep(fixture.delayMs);
  if (fixture?.waitForResolvedQuestion) {
    const deadline = Date.now() + 10_000;
    while (isPending(at(args[2]!).requests[args[3]!]?.question)) {
      if (Date.now() >= deadline) {
        process.stderr.write("fake river-pilot: timed out waiting for its resolved question\n");
        process.exit(69);
      }
      await sleep(10);
    }
  }
  const e = at(args[2]!);
  const previous = e.requests[args[3]!];
  if (!previous) {
    process.stderr.write(`fake river-pilot: no request ${args[3]} on ${e.id}\n`);
    process.exit(64);
  }
  const visible = fixture
    ? scriptItem(fixture, e.id, args[3]!)
    : normalizeStatus(structuredClone(previous), e.id, args[3]!);
  const stored = structuredClone(visible);
  for (const kind of ["question", "approval"] as const) {
    // request_status exposes only pending items. Keep an answered/dismissed
    // transcript Item in the store even though this wait's visible value is null.
    if (stored[kind] === null && previous[kind]?.state === "resolved") {
      stored[kind] = structuredClone(previous[kind]);
    }
  }
  const item = remember(stored);
  raw({
    request: "thread",
    operation: "wait",
    threadId: e.id,
    requestId: args[3],
    status: visible,
  });
  // A finite inspection must return, including while work remains active.
  if (
    fixture?.waitForResolvedQuestion &&
    (visible.question?.state === "resolved" ||
      (visible.question === null && previous.question?.state === "resolved"))
  ) {
    // Native's wait loses its local question-winner race after a human answer:
    // the exact request is still active, but this CLI exits Refused with no JSON.
    process.stderr.write("fake river-pilot: These questions have already been answered\n");
    process.exit(70);
  }
  emitStatus({ ...visible, requestId: item.requestId, threadId: item.threadId }, fixture);
} else if (args[0] === "backend" && args[1] === "request_status") {
  flags(2, ["threadId", "requestId"]);
  const threadId = args.find((a) => a.startsWith("threadId="))?.slice(9);
  const requestId = args.find((a) => a.startsWith("requestId="))?.slice(10);
  if (!threadId || !requestId) {
    process.stderr.write("fake river-pilot: request_status requires threadId and requestId\n");
    process.exit(64);
  }
  raw({ request: "backend", method: "request_status", threadId, requestId });
  finish(localRequestStatus(threadId, requestId));
} else if (args[0] === "workflow" && args[1] === "details") {
  flags(2, ["--thread", "id"]);
  const thread = option("--thread");
  const id = args.find((a) => a.startsWith("id="))?.slice(3);
  if (!thread || !id) {
    process.stderr.write("fake river-pilot: workflow details requires --thread and id\n");
    process.exit(64);
  }
  raw({ request: "workflow", operation: "details", threadId: thread, id });
  if (scenario.detailsDelayMs) await sleep(scenario.detailsDelayMs);
  if (scenario.detailsCode) {
    process.stderr.write(scenario.detailsStderr ?? "details read failed");
    process.exitCode = scenario.detailsCode;
  } else finish(localThreadDetails(id));
} else if (args[0] === "thread" && args[1] === "list") {
  flags(2, []);
  const threads = Object.values(readStore().threads)
    .filter((entry) => entry.placement !== "retired")
    .map((entry) => sidebar(entry));
  raw({ request: "thread", operation: "list", count: threads.length });
  finish(threads);
} else if (args[0] === "thread" && args[1] === "show") {
  flags(3, []);
  const root = at(args[2]!);
  raw({ request: "thread", operation: "show", threadId: args[2], rootId: root.id });
  finish(show(args[2]!));
} else if (args[0] === "thread" && args[1] === "stop") {
  flags(3, []);
  const stopAttempt = readStore().stops ?? 0;
  const stopCode = scenario.stopCodes?.[stopAttempt] ?? scenario.stopCode;
  change((s) => {
    s.stops = (s.stops ?? 0) + 1;
  });
  const stopped = at(args[2]!);
  raw({ request: "thread", operation: "stop-start", threadId: args[2], code: stopCode });
  if (scenario.stopDelayMs) await sleep(scenario.stopDelayMs);
  if (stopped.placement === "retired") {
    process.stderr.write(
      `fake river-pilot: thread ${args[2]} is already retired; stop has no live turn\n`,
    );
    process.exit(64);
  }
  const e = at(args[2]!);
  const queued = e.queue.some((q) => q.id && e.requests[q.id]?.state === "queued");
  if (e.hold === "request" && !e.activeTurn) {
    raw({ request: "thread", operation: "stop-refused-hold", threadId: args[2] });
    process.stderr.write(
      "fake river-pilot: finish or dismiss the held question/approval before stop\n",
    );
    process.exit(64);
  }
  if (!e.activeTurn && !queued && e._status !== "running") {
    raw({ request: "thread", operation: "stop-refused-idle", threadId: args[2] });
    process.stderr.write("fake river-pilot: no request is active; stop refused\n");
    process.exit(64);
  }
  // A code-first stop is still native-active: the CLI's failure has not
  // fabricated a terminal request. A later successful retry applies it.
  if (stopCode) {
    raw({ request: "thread", operation: "stop-failed", threadId: args[2], code: stopCode });
    process.stderr.write(scenario.stopStderr ?? "stop failed");
    process.exit(stopCode);
  }
  change((s) => {
    const t = at(args[2]!, s);
    t.activeTurn = false;
    t._status = "idle";
    t.hold = "";
    for (const item of Object.values(t.requests)) {
      if (isPending(item.approval)) {
        item.approval.state = "resolved";
        item.approval.request.skipReason = "The turn was stopped";
      }
      if (item.state === "active") {
        item.state = "completed";
        item.outcome = "canceled";
        item.failure = { kind: "cancelled", message: "The human stopped this work" };
      }
    }
  });
  appendFileSync(`${log}.stops`, `${args[2]}\n`);
  raw({ request: "thread", operation: "stop", threadId: args[2], completed: true });
  if (stopCode) {
    process.stderr.write(scenario.stopStderr ?? "stop failed");
    process.exitCode = stopCode;
  } else finish({ done: "Stopped" });
} else if (args[0] === "delete_queued") {
  flags(2, ["--ids", "--id"], ["--all", "--json"]);
  const ids = new Set<string>();
  for (const a of args.slice(2)) {
    if (a === "--all") continue;
    if (a.startsWith("--ids=")) for (const id of a.slice(6).split(",")) if (id) ids.add(id);
    if (a.startsWith("--id=")) ids.add(a.slice(5));
  }
  const result = change((s) => {
    const e = at(args[1]!, s);
    const removed: string[] = [];
    e.queue = e.queue.filter((q) => {
      const match = args.includes("--all") || ids.has(q.id) || ids.has(q.key);
      if (!match) return true;
      removed.push(q.id);
      return false;
    });
    return { threadId: e.id, removed, remaining: e.queue.length };
  });
  raw({ request: "delete_queued", ...result });
  finish(result);
} else if (args[0] === "thread" && args[1] === "move") {
  if (args.length < 4) {
    process.stderr.write("fake river-pilot: thread move requires an id and placement\n");
    process.exit(64);
  }
  flags(4, []);
  const id = args[2]!;
  const placement = args[3]!;
  const e = at(id);
  if (scenario.moveDelayMs) await sleep(scenario.moveDelayMs);
  raw({
    request: "thread",
    operation: "move",
    targetId: id,
    placement,
  });
  if (
    placement !== "retired" ||
    e.placement !== "active" ||
    e.activeTurn ||
    ["running", "waiting", "delegating"].includes(e._status) ||
    (e.parent != null && e.delegation !== "finished") ||
    Object.values(readStore().threads).some(
      (child) => child.parent === id && child.delegation !== "finished",
    )
  ) {
    process.stderr.write(`fake river-pilot: unsafe or unsupported move ${placement}\n`);
    process.exit(64);
  }
  const failed = change((s) => {
    s.moves = (s.moves ?? 0) + 1;
    return s.moves <= (scenario.moveFailures ?? 0);
  });
  if (failed || scenario.moveCode) {
    process.stderr.write(scenario.moveStderr ?? "move failed");
    process.exitCode = scenario.moveCode ?? 64;
  } else {
    change((s) => void (at(id, s).placement = "retired"));
    finish({ id, placement: "retired" });
  }
} else {
  process.stderr.write(`fake river-pilot: unsupported command ${JSON.stringify(args)}\n`);
  process.exit(64);
}
