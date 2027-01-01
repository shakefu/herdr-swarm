import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { Readable, Writable } from "node:stream";

import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type ContentBlock,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PermissionOption,
  type PromptRequest,
  type PromptResponse,
  type SessionConfigOption,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";

import { findCommand } from "./registry.ts";
import { VERSION } from "./version.ts";

/** A path is an argv element, not a shell command. Prefixes support `daemon cli`. */
export const RIVER_PILOT_COMMAND = "HERDR_SWARM_RIVER_PILOT";
export const RIVER_PILOT_ARGS = "HERDR_SWARM_RIVER_PILOT_ARGS";
export const RIVER_PILOT_ARGS_JSON = "HERDR_SWARM_RIVER_PILOT_ARGS_JSON";
/** Per invocation of thread send/wait; an expired wait resumes the same request. */
export const RIVER_PILOT_WAIT_SECS = "HERDR_SWARM_RIVER_PILOT_WAIT_SECS";
export const RIVER_PILOT_COMMAND_TIMEOUT_MS = "HERDR_SWARM_RIVER_PILOT_COMMAND_TIMEOUT_MS";
export const RIVER_PILOT_RETIRE_TIMEOUT_MS = "HERDR_SWARM_RIVER_PILOT_RETIRE_TIMEOUT_MS";

const DEFAULT_WAIT_SECS = 6 * 60 * 60;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_RETIRE_TIMEOUT_MS = 2000;
const MAX_TIMER_MS = 2_147_000_000;
const MAX_WAIT_SECS = Math.floor(MAX_TIMER_MS / 1000) - 30;
const CHILD_KILL_MS = 500;
const STOP_TIMEOUT_MS = 2_000;
const CANCEL_DELETE_ATTEMPTS = 4;
const POLL_WAIT_SECS = 5;
const DIAGNOSTIC_CAP = 16_384;
// Replies may be long coding summaries, but a broken or hostile CLI cannot
// grow an adapter's memory without bound. Diagnostics use the smaller cap.
const OUTPUT_CAP = 64 * 1024 * 1024;
const DEFAULT = "__river_pilot_default__";
const CLI_PRE_SPAWN = Symbol("cliPreSpawn");
const EFFORTS = ["low", "medium", "high", "max"];

type Json = Record<string, unknown>;
type Model = { id: string; name: string; efforts?: string[] };
type CliPreSpawnError = Error & { [CLI_PRE_SPAWN]?: true };
type Result = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdinError?: string;
};
type Invocation = { child: ChildProcess; result: Promise<Result>; reap?: Promise<void> };
type QuestionRef = { holder: string; itemId: string; requestId: string; body: string };
type Turn = {
  session: Session;
  requestId: string;
  key: string;
  cancelled: boolean;
  cancelError?: Error;
  abort: AbortController;
  permissionAbort?: AbortController;
  children: Set<Invocation>;
  cancelPromise?: Promise<void>;
  cancelDeadline?: number;
  remoteFailure?: Error;
  handoffs: Map<string, string>;
  seenHandoffs: Set<string>;
  resolved: Set<string>;
  /** Deferred native items remain bound to this exact turn and original status. */
  deferred: Map<string, { ref: QuestionRef; status: string }>;
  /** Only proven terminal or undelivered input bypasses the follow-up fence. */
  admitFollowUp?: boolean;
  queued: boolean;
};
type Session = {
  id: string;
  cwd: string;
  model: string;
  effort: string;
  models: Model[];
  running?: Turn;
  uncertain?: Turn;
  /** Started + mutex-queued operations, including configuration mutations. */
  operations: number;
  children: Set<Invocation>;
  forget?: () => void;
  exclusive: Promise<void>;
  questions: Map<string, QuestionRef>;
  replies: Set<string>;
  closed: boolean;
  cleanup?: Promise<void>;
  cleanupDeadline?: number;
  cleanupTicket?: number;
};
type Creation = { key: string; children: Set<Invocation>; ready: Promise<Session> };

class CancelPause extends Error {}

function number(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw acpError(`${name} must be a positive number`);
  return Math.min(n, MAX_TIMER_MS);
}

function acpError(message: string): RequestError {
  // The SDK otherwise reduces ordinary Error instances to "Internal error".
  return RequestError.internalError({}, message);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CancelPause());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(new CancelPause());
    };
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function ignore(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // Cleanup remains best effort; its safety read decides whether to retire.
  }
}

/** Mirror River Pilot Key::id("request <thread>"), including UUID v8 bits. */
export function riverPilotRequestId(thread: string, key: string): string {
  const bytes = createHash("sha256")
    .update(`river-pilot request ${thread}\0${key}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Exported so the subprocess fixture checks the actual command routing. */
export function riverPilotCommand(
  env: NodeJS.ProcessEnv,
  dirs?: string[],
): { bin: string; args: string[] } {
  const encoded = env[RIVER_PILOT_ARGS_JSON];
  let args: string[];
  if (encoded) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(encoded);
    } catch (error) {
      throw acpError(`${RIVER_PILOT_ARGS_JSON}: ${(error as Error).message}`);
    }
    if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string")) {
      throw acpError(`${RIVER_PILOT_ARGS_JSON} must be a JSON array of strings`);
    }
    args = parsed;
  } else {
    // JSON supports arguments containing whitespace. The plain form deliberately
    // splits as documented; neither form ever invokes a shell.
    args = (env[RIVER_PILOT_ARGS] ?? "").split(/\s+/).filter(Boolean);
  }
  const configured = env[RIVER_PILOT_COMMAND] ?? env.RIVER_PILOT_CLI;
  // Explicit paths retain their previous meaning; a bare default also searches
  // the install locations that hc's login-session PATH can omit.
  const bin = configured?.trim()
    ? configured
    : dirs !== undefined
      ? findCommand("river-pilot", env, dirs) || "river-pilot"
      : env.HOME === undefined && env.PATH === undefined
        ? "river-pilot"
        : findCommand("river-pilot", env) || "river-pilot";
  return { bin, args };
}

function excerpt(value: string): string {
  return value.length > DIAGNOSTIC_CAP ? `${value.slice(0, DIAGNOSTIC_CAP)}… (truncated)` : value;
}
function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
function threadId(status: Json): string | undefined {
  return text(status.threadId) ?? (isObject(status.thread) ? text(status.thread.id) : undefined);
}
type QuestionPart = { body: string; choices: string[]; multiple: boolean; malformed: boolean };

function questionBody(question: Json): string {
  const parts = [
    text(question.header),
    text(question.question) ?? text(question.text),
    text(question.blockedOn) ? `Answer needed: ${text(question.blockedOn)}` : undefined,
    text(question.context),
  ].filter((part): part is string => !!part);
  const recommendation = Array.isArray(question.recommendations)
    ? question.recommendations.filter((r): r is string => typeof r === "string").join(", ")
    : text(question.recommendation);
  if (recommendation) parts.push(`Recommendation: ${recommendation}`);
  return parts.join("\n\n") || "Unparsed River Pilot question";
}

function optionText(option: unknown): string | undefined {
  if (typeof option === "string") return option;
  if (!isObject(option)) return undefined;
  return text(option.value) ?? text(option.name) ?? text(option.label) ?? text(option.id);
}

function questionParts(item: Json): QuestionPart[] {
  // Native Item has request.questions[], not question.{id,question,options}.
  // A minimal nested/direct question remains supported for older CLI builds.
  const request = isObject(item.request) ? item.request : undefined;
  const nested = isObject(item.question) ? item.question : undefined;
  const questions = Array.isArray(request?.questions) ? request.questions : nested ? [nested] : [];
  return questions.map((value) => {
    if (!isObject(value)) {
      return {
        body: "Malformed River Pilot question",
        choices: [],
        multiple: false,
        malformed: true,
      };
    }
    const question = value;
    const rawOptions = question.options;
    const parsedOptions = Array.isArray(rawOptions) ? rawOptions.map(optionText) : [];
    const choices = parsedOptions.filter((value): value is string => value !== undefined);
    const malformed =
      (!text(question.question) && !text(question.text)) ||
      (rawOptions !== undefined && !Array.isArray(rawOptions)) ||
      parsedOptions.some((value) => value === undefined) ||
      new Set(choices).size !== choices.length ||
      [question.multiple, question.multiSelect].some(
        (value) => value !== undefined && typeof value !== "boolean",
      );
    const body = questionBody(question);
    return {
      body: choices.length ? `${body}\n\nOptions: ${choices.join(" | ")}` : body,
      choices,
      multiple: question.multiple === true || question.multiSelect === true,
      malformed,
    };
  });
}

function pendingItem(item: Json, kind: "question" | "approval"): boolean {
  // Exit 2 describes this specific native Item. Thread status alone is not
  // enough to authorize a mutation: a sidebar summary or unrelated item may
  // be for a different request, and foreign missing ids must fail closed.
  if (text(item.kind) !== kind || text(item.state) !== "pending") return false;
  const request = isObject(item.request) ? item.request : undefined;
  if (
    !request ||
    request.question !== (kind === "question") ||
    (request.dismissed !== undefined && request.dismissed !== false)
  ) {
    return false;
  }
  if (!text(request.id) || request.id !== text(item.id)) return false;
  // Older native daemons may omit this metadata, but an explicitly inferred
  // approval is not a server-issued tool authorization to execute remotely.
  if (kind === "approval" && request.inferred !== undefined && request.inferred !== false) {
    return false;
  }
  return kind === "approval" || Array.isArray(request.questions);
}

function absentItem(error: unknown): boolean {
  return /no (?:pending |unresolved )?(?:question|approval)|no question waiting|already (?:been )?(?:answered|resolved)|no longer pending|not found/i.test(
    (error as Error).message,
  );
}
function absentThread(error: unknown): boolean {
  return /no (?:live )?thread|thread .* (?:not found|does not exist)|could not find thread/i.test(
    (error as Error).message,
  );
}
function questionRefKey(ref: Pick<QuestionRef, "holder" | "itemId">): string {
  return `${ref.holder}\0${ref.itemId}`;
}
function exactSettledQuestionEvidence(status: Json): boolean {
  return (
    status.state === "active" &&
    status.outcome === null &&
    status.question === null &&
    status.approval === null
  );
}
function terminalRequestEvidence(status: Json): boolean {
  // Close stops its owned turn before ref cleanup. A completed request with a
  // native terminal outcome is over; unlike an active request, that permits
  // removing its stale ref but never resuming or answering another question.
  return (
    status.state === "completed" &&
    ["replied", "retired", "stopped", "failed", "canceled"].includes(text(status.outcome) ?? "") &&
    status.question === null &&
    status.approval === null
  );
}

class RiverPilotCli {
  env: NodeJS.ProcessEnv;
  base: { bin: string; args: string[] };
  commandTimeout: number;
  waitSecs: number;

  constructor(env = process.env, dirs?: string[]) {
    this.env = env;
    this.base = riverPilotCommand(env, dirs);
    this.commandTimeout = number(
      env[RIVER_PILOT_COMMAND_TIMEOUT_MS],
      DEFAULT_COMMAND_TIMEOUT_MS,
      RIVER_PILOT_COMMAND_TIMEOUT_MS,
    );
    this.waitSecs = Math.min(
      number(env[RIVER_PILOT_WAIT_SECS], DEFAULT_WAIT_SECS, RIVER_PILOT_WAIT_SECS),
      MAX_WAIT_SECS,
    );
  }

  /** No shell; only an explicit message gets a pipe, and the adapter's cwd is inherited. */
  run(
    args: string[],
    wait: boolean,
    input?: string,
    timeout?: number,
    children?: Set<Invocation>,
  ): Invocation {
    const child = spawn(this.base.bin, [...this.base.args, ...args], {
      env: this.env,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    // A CLI may exit before consuming its prompt. A Writable error is separate
    // from the ChildProcess error event and otherwise terminates the adapter.
    let stdinError: string | undefined;
    child.stdin?.on("error", (cause: Error) => {
      stdinError ??= cause.message;
    });
    child.stdin?.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (stdout.length < OUTPUT_CAP) {
        stdout =
          stdout.slice(0, OUTPUT_CAP) + chunk.slice(0, Math.max(0, OUTPUT_CAP - stdout.length));
      }
    });
    child.stderr!.on("data", (chunk: string) => (stderr = excerpt(stderr + chunk)));
    const result = new Promise<Result>((resolve, reject) => {
      let error: Error | undefined;
      let started = false;
      child.once("spawn", () => {
        started = true;
      });
      // The watchdog remains strictly later than the rounded CLI timeout.
      const timeoutMs =
        timeout ??
        (wait
          ? Math.min((Math.ceil(this.waitSecs) + 30) * 1000, MAX_TIMER_MS)
          : this.commandTimeout);
      const timer = setTimeout(
        () => {
          error = new Error(
            `river-pilot ${args.slice(0, 2).join(" ")} timed out after ${timeoutMs}ms`,
          );
          child.kill("SIGKILL");
        },
        Math.min(timeoutMs, MAX_TIMER_MS),
      );
      timer.unref();
      child.once("error", (cause) => {
        const missing = (cause as NodeJS.ErrnoException).code === "ENOENT";
        const failure = acpError(
          missing
            ? `River Pilot CLI "${this.base.bin}" was not found. Install River Pilot and put its CLI on PATH, or set ${RIVER_PILOT_COMMAND} to the executable. ${cause.message}`
            : `could not launch ${this.base.bin}: ${cause.message}`,
        ) as CliPreSpawnError;
        // Node does not emit `spawn` when the child cannot be launched. This
        // cannot be inferred from an error message: only a pre-spawn initial
        // send is certain not to have created its keyed native request.
        if (!started) failure[CLI_PRE_SPAWN] = true;
        error ??= failure;
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve({ code, signal, stdout, stderr, stdinError });
      });
    });
    const invocation = { child, result };
    if (children) {
      children.add(invocation);
      void result.then(
        () => children.delete(invocation),
        () => children.delete(invocation),
      );
    }
    return invocation;
  }

  async exec(args: string[], timeout?: number, children?: Set<Invocation>): Promise<Json> {
    const result = await this.run(args, false, undefined, timeout, children).result;
    if (result.code !== 0) {
      throw acpError(
        `river-pilot ${args.slice(0, 2).join(" ")} exited ${result.code ?? result.signal}: ${excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic")}`,
      );
    }
    return json(result.stdout, args.join(" "));
  }

  async execList(args: string[], timeout?: number, children?: Set<Invocation>): Promise<unknown[]> {
    const result = await this.run(args, false, undefined, timeout, children).result;
    if (result.code !== 0) {
      throw acpError(
        `river-pilot ${args.slice(0, 2).join(" ")} exited ${result.code ?? result.signal}: ${excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic")}`,
      );
    }
    return json(result.stdout, args.join(" "), true);
  }

  /** Native act and some workflow mutations deliberately return JSON null. */
  async execNull(args: string[], timeout?: number, children?: Set<Invocation>): Promise<void> {
    const result = await this.run(args, false, undefined, timeout, children).result;
    if (result.code !== 0) {
      throw acpError(
        `river-pilot ${args.slice(0, 2).join(" ")} exited ${result.code ?? result.signal}: ${excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic")}`,
      );
    }
    const trimmed = result.stdout.trim();
    if (trimmed !== "null" && !trimmed.split("\n").some((line) => line.trim() === "null")) {
      throw acpError(`Expected null from river-pilot ${args.join(" ")}: ${excerpt(result.stdout)}`);
    }
  }

  async call(request: Json, timeout?: number, children?: Set<Invocation>): Promise<Json> {
    const reply = await this.exec(["call", JSON.stringify(request), "--json"], timeout, children);
    if (reply.error !== null && reply.error !== undefined) {
      throw acpError(
        `River Pilot refused ${String(request.request)}: ${excerpt(JSON.stringify(reply.error))}`,
      );
    }
    return isObject(reply.result) ? reply.result : reply;
  }
}

export function parseRiverPilotJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  // A stock launcher may print a desktop-launch line before returning JSON.
  // Accept only a complete JSON line, never terminal control output.
  for (const line of trimmed.split("\n")) {
    const text = line.trimStart();
    if (text.startsWith("{") || text.startsWith("[")) return JSON.parse(text);
  }
  throw acpError("no JSON object or array in stdout");
}

function json(stdout: string, args: string): Json;
function json(stdout: string, args: string, array: true): unknown[];
function json(stdout: string, args: string, array = false): unknown {
  try {
    const value = parseRiverPilotJson(stdout);
    if (array ? !Array.isArray(value) : !isObject(value)) {
      throw acpError(`expected a JSON ${array ? "array" : "object"}`);
    }
    return value;
  } catch (error) {
    throw acpError(
      `Invalid JSON from river-pilot ${args}: ${(error as Error).message}; ${excerpt(stdout)}`,
    );
  }
}

function modelEfforts(session: Pick<Session, "models">, model: string): string[] {
  const advertised = session.models.find((m) => m.id === model)?.efforts;
  // An absent field, unlike an advertised list, provides no model metadata.
  return advertised ?? EFFORTS;
}

function config(session: Pick<Session, "model" | "effort" | "models">): SessionConfigOption[] {
  const values = session.models.map((model) => ({ value: model.id, name: model.name }));
  if (!session.models.some((model) => model.id === session.model)) {
    values.unshift({
      value: session.model,
      name: session.model === DEFAULT ? "River Pilot default" : session.model,
    });
  }
  const efforts = new Set(modelEfforts(session, session.model));
  const effortOptions = [...efforts].map((value) => ({ value, name: value }));
  if (!efforts.has(session.effort)) {
    effortOptions.push({
      value: session.effort,
      name: session.effort === DEFAULT ? "River Pilot default" : session.effort,
    });
  }
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: values,
    },
    {
      id: "effort",
      name: "Thinking effort",
      category: "thought_level",
      type: "select",
      currentValue: session.effort,
      options: effortOptions,
    },
  ];
}

function choices(value: unknown): Model[] {
  if (!isObject(value) || !Array.isArray(value.models)) return [];
  return value.models
    .filter(isObject)
    .map((model) => ({
      id: text(model.id) ?? "",
      name: text(model.model) ?? text(model.name) ?? (model.id as string),
      efforts: Array.isArray(model.efforts)
        ? model.efforts.filter((effort): effort is string => typeof effort === "string")
        : undefined,
    }))
    .filter((model) => model.id);
}

export class RiverPilotAcp {
  cli: RiverPilotCli;
  sessions = new Map<string, Session>();
  creations = new Map<string, Creation>();
  closing = false;
  closingPromise?: Promise<void>;
  closingDeadline?: number;
  retired = new Set<string>();

  constructor(env = process.env, dirs?: string[]) {
    this.cli = new RiverPilotCli(env, dirs);
  }

  exclusive<T>(session: Session, operation: () => Promise<T>): Promise<T> {
    session.operations++;
    const result = session.exclusive.then(operation, operation);
    void result.then(
      () => session.operations--,
      () => session.operations--,
    );
    session.exclusive = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  closingError(): RequestError {
    return RequestError.invalidRequest(undefined, "River Pilot ACP is shutting down");
  }

  initialize(_params: InitializeRequest): InitializeResponse {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "river-pilot-acp", title: "River Pilot", version: VERSION },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { close: {} },
      },
      _meta: {
        capabilities: {
          // A retry Cancel after prompt is supported only for this explicit opt-in.
          "herdr-swarm/cancelAfterPrompt": true,
        },
      },
    };
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    if (this.closing) throw this.closingError();
    if (!params.cwd || !path.isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(
        undefined,
        "An absolute cwd is required to create a River Pilot thread.",
      );
    }
    if (params.mcpServers.length) {
      process.stderr.write(
        `river-pilot-acp: ignoring ${params.mcpServers.length} client-provided MCP server(s); the River Pilot CLI cannot connect or proxy them\n`,
      );
    }
    // This key is also native workflow create's requested root thread id. It is
    // not the request SHA: a create response can name the actual id independently.
    const key = randomUUID();
    const children = new Set<Invocation>();
    let discoveredId: string | undefined;
    let createStarted = false;
    const work = async (): Promise<Session> => {
      let models: Model[] = [];
      try {
        const listed = await this.cli.call(
          { request: "backend", method: "models", params: {} },
          undefined,
          children,
        );
        models = choices(listed);
      } catch (error) {
        process.stderr.write(
          `river-pilot-acp: could not list models: ${excerpt((error as Error).message)}\n`,
        );
      }
      if (this.closing) throw this.closingError();
      const input: Json = {
        cwd: params.cwd,
        title: this.cli.env.HERDR_SWARM_RIVER_PILOT_TITLE || "herdr-swarm ACP session",
        newWorktree: false,
      };
      if (this.cli.env.HERDR_SWARM_RIVER_PILOT_MODEL) {
        input.model = this.cli.env.HERDR_SWARM_RIVER_PILOT_MODEL;
      }
      if (this.cli.env.HERDR_SWARM_RIVER_PILOT_EFFORT) {
        input.effort = this.cli.env.HERDR_SWARM_RIVER_PILOT_EFFORT;
      }
      createStarted = true;
      const created = await this.cli.call(
        {
          request: "workflow",
          threadId: key,
          operation: "create",
          input,
        },
        undefined,
        children,
      );
      // Never auto-send firstMessage: an ACP prompt is always a separate request.
      discoveredId = threadId(created) ?? text(created.id);
      const sessionId = discoveredId;
      const model = text(created.model);
      const effort = text(created.effort);
      if (!sessionId || !model || !effort) {
        throw acpError(
          `River Pilot create response for ${key} did not include id, model, and effort`,
        );
      }
      return {
        id: sessionId,
        cwd: params.cwd,
        model,
        effort,
        models,
        children,
        exclusive: Promise.resolve(),
        questions: new Map(),
        replies: new Set(),
        operations: 0,
        closed: false,
      };
    };
    // Register before the first await. Shutdown adopts a late create, while an
    // error after create started conservatively probes the requested root id.
    const creation: Creation = { key, children, ready: work() };
    creation.ready = creation.ready.then(
      async (session) => {
        // Keep a late create in the same map and retry path as an ordinary
        // session, including when its first retirement attempt fails.
        this.sessions.set(session.id, session);
        if (this.closing || session.closed) {
          await this.close(session.id);
          throw this.closingError();
        }
        return session;
      },
      async (error: unknown) => {
        // A lost response can follow a successful create. Roll back the unique
        // requested root (and any id decoded from its response) on every create
        // failure, not only during shutdown. Nothing was prompted, so retirement
        // never needs to cancel a user turn. Preserve the original diagnostic if
        // rollback cannot reach the daemon.
        if (createStarted) {
          const ids = new Set([key, ...(discoveredId ? [discoveredId] : [])]);
          await Promise.all([...ids].map((id) => ignore(this.retireStandalone(id))));
        }
        if (this.closing) throw this.closingError();
        throw error;
      },
    );
    this.creations.set(key, creation);
    try {
      const session = await creation.ready;
      if (this.closing) {
        await this.retireSession(session);
        throw this.closingError();
      }
      this.sessions.set(session.id, session);
      return { sessionId: session.id, configOptions: config(session) };
    } finally {
      this.creations.delete(key);
    }
  }

  session(id: string): Session {
    const found = this.sessions.get(id);
    if (!found) throw RequestError.sessionNotFound(id);
    return found;
  }

  async setConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const session = this.session(params.sessionId);
    // The operation has not entered the session mutex yet. Reject while any
    // prompt is running or mutex-queued, rather than timing out behind it and
    // allowing a later native child to apply a stale settings command.
    if (session.operations > 0) {
      throw RequestError.invalidRequest(
        undefined,
        "Change model or effort after the current turn and its remote cancellation have settled.",
      );
    }
    return this.exclusive(session, async () => {
      if (this.closing || session.closed) throw this.closingError();
      if (session.running || session.uncertain) {
        throw RequestError.invalidRequest(
          undefined,
          "Change model or effort after the current turn and its remote cancellation have settled.",
        );
      }
      if (params.configId !== "model" && params.configId !== "effort") {
        throw RequestError.invalidParams(
          undefined,
          `Unknown River Pilot config option: ${params.configId}`,
        );
      }
      const options = config(session);
      const option = options.find((o) => o.id === params.configId);
      if (
        typeof params.value !== "string" ||
        !option ||
        option.type !== "select" ||
        !option.options.some((value) => "value" in value && value.value === params.value)
      ) {
        throw RequestError.invalidParams(
          undefined,
          `Unknown value ${params.value} for ${params.configId}`,
        );
      }
      const model = params.configId === "model" ? params.value : session.model;
      let effort = params.configId === "effort" ? params.value : session.effort;
      if (params.configId === "model") {
        const efforts = modelEfforts(session, model);
        if (!efforts.includes(effort) && efforts.length > 0) {
          effort = efforts.includes("medium") ? "medium" : efforts[0]!;
        }
      }
      await this.cli.call(
        {
          request: "act",
          action: { action: "set_model", id: session.id, model, effort, window: 0 },
        },
        undefined,
        session.children,
      );
      if (this.closing || session.closed) throw this.closingError();
      session.model = model;
      session.effort = effort;
      return { configOptions: config(session) };
    });
  }

  message(params: PromptRequest): string {
    const prompt = params.prompt
      .filter((part): part is ContentBlock & { type: "text" } => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    if (!prompt.trim()) {
      throw RequestError.invalidParams(
        undefined,
        "River Pilot ACP accepts a non-empty text prompt.",
      );
    }
    if (params.prompt.some((part) => part.type !== "text")) {
      throw RequestError.invalidParams(
        undefined,
        "River Pilot ACP accepts text blocks only; attachments and embedded context are not supported.",
      );
    }
    return prompt;
  }

  async update(client: AgentContext, id: string, value: string): Promise<void> {
    await client.notify(methods.client.session.update, {
      sessionId: id,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } },
    });
  }

  stop(session: Session): Promise<void> {
    if (session.running) return this.cancelTurn(session, session.running);
    // A failed cancellation blocks follow-ups, but another session/cancel or
    // close may retry the same keyed request; it never resends the prompt.
    return session.uncertain
      ? this.cancelTurn(session, session.uncertain, true)
      : Promise.resolve();
  }

  cancel(id: string): void {
    const session = this.sessions.get(id);
    // Cancelling an idle or unknown session is deliberately a no-op.
    if (session && !session.closed) {
      void this.stop(session).catch((error) => {
        const failed = session.running ?? session.uncertain;
        if (failed) session.uncertain = failed;
        process.stderr.write(
          `river-pilot-acp: cancellation for ${id} remains uncertain: ${excerpt((error as Error).message)}. No new prompt will be admitted until cancellation succeeds; retry session/cancel\n`,
        );
      });
    }
  }

  async reapChild(invocation: Invocation, grace = CHILD_KILL_MS): Promise<void> {
    invocation.reap ??= (async () => {
      const { child, result } = invocation;
      const deadline = Date.now() + Math.max(0, grace);
      // A child exit is not enough: inherited stdout/stderr descriptors can keep
      // its close event pending. Bound the whole reap, not just each signal.
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const settled = await this.bounded(
        ignore(result).then(() => true),
        Math.max(0, deadline - Date.now()),
        "terminate CLI child",
      ).catch(() => false);
      if (settled) return;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      await this.bounded(
        ignore(result),
        Math.max(0, deadline - Date.now()),
        "reap CLI child",
      ).catch(() => undefined);
    })();
    return invocation.reap;
  }

  async reapChildren(children: Iterable<Invocation>, grace = CHILD_KILL_MS): Promise<void> {
    await Promise.all([...children].map((invocation) => this.reapChild(invocation, grace)));
  }

  observe(session: Session, turn: Turn, status: Json): void {
    const root = threadId(status);
    const terminal = ["completed", "failed", "stopped", "cancelled"].includes(
      text(status.state) ?? "",
    );
    if (root && root !== session.id) {
      throw acpError(`River Pilot returned request status for unexpected thread ${root}`);
    }
    if (status.requestId !== undefined && text(status.requestId) !== turn.requestId) {
      throw acpError(
        `River Pilot returned unexpected requestId ${String(status.requestId)}; expected ${turn.requestId}`,
      );
    }
    if (terminal && !root) {
      throw acpError("River Pilot terminal request status did not prove this root thread");
    }
    if (terminal && status.requestId === undefined) {
      throw acpError("River Pilot terminal request status did not prove this exact request");
    }
    // Nonterminal question/approval responses from older CLIs may omit IDs;
    // terminal evidence cannot: it can clear the fence or publish a reply.
    if (status.requestId !== undefined && !root) {
      throw acpError("River Pilot omitted the root threadId from request status");
    }
    turn.queued = text(status.state) === "queued";
  }

  async resumeDeferred(session: Session, turn: Turn): Promise<boolean> {
    // A no-question wait error is never evidence in itself. A fresh exact
    // request_status read must show the original request active with no
    // pending item before its keyed wait may resume. This cannot confirm a
    // reply: only a later ordinary completed/replied response can do that.
    let resumed = false;
    for (const [key, deferred] of turn.deferred) {
      const item: Json = { threadId: deferred.ref.holder, id: deferred.ref.itemId };
      if (!(await this.settledQuestion(session, turn, item))) continue;
      turn.resolved.add(key);
      session.questions.delete(key);
      turn.deferred.delete(key);
      resumed = true;
    }
    return resumed;
  }

  async invoke(
    session: Session,
    turn: Turn,
    args: string[],
    input?: string,
  ): Promise<{ result: Result; status: Json } | undefined> {
    if (turn.cancelled) throw new CancelPause();
    const invocation = this.cli.run(args, true, input);
    turn.children.add(invocation);
    let result: Result;
    try {
      result = await invocation.result;
    } catch (error) {
      // A missing or non-executable CLI cannot have created a request, but a
      // post-spawn error, timeout, or ambiguous stdin failure still needs the
      // cancellation fence. Only the initial message send can bypass it.
      if (args[1] === "send" && input !== undefined && (error as CliPreSpawnError)[CLI_PRE_SPAWN]) {
        turn.admitFollowUp = true;
        if (turn.cancelled) throw new CancelPause();
        throw acpError(
          `${excerpt((error as Error).message)}; no request was created because the CLI never started; ` +
            "restore the River Pilot CLI and retry the prompt in this session.",
        );
      }
      if (turn.cancelled) throw new CancelPause();
      throw acpError(
        `${excerpt((error as Error).message)}; thread ${session.id} request ${turn.requestId} may still be running. ` +
          `Resume only that request with 'river-pilot thread wait ${session.id} ${turn.requestId} --timeout 2 --json'; do not resend the prompt. Check ${this.handoffUrl(session.id)}.`,
      );
    } finally {
      turn.children.delete(invocation);
    }
    if (turn.cancelled) throw new CancelPause();
    const diagnostic = excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic");
    const stdinFailure = result.stdinError
      ? ` Prompt stdin delivery failed: ${result.stdinError}.`
      : "";
    const sent = args[0] === "thread" && args[1] === "wait";
    const deferredWait = sent;
    if (result.code === 69) {
      throw acpError(
        `River Pilot is unreachable or too old. The accepted prompt was not resent. Resume request ${turn.requestId} on ${session.id}; check ${this.handoffUrl(session.id)}. ${diagnostic}${stdinFailure}`,
      );
    }
    if (result.code === 70) {
      // thread wait may lose the local winner race after the native human
      // answers a deferred question. Recover only the exact item originally
      // offered by this exact request, with active/null/no-pending evidence.
      // A permission/usage refusal or replacement question is not completion.
      if (
        deferredWait &&
        /questions[^\n]*already (?:been )?answered/i.test(diagnostic) &&
        (await this.resumeDeferred(session, turn))
      ) {
        return undefined;
      }
      throw acpError(
        `River Pilot refused the CLI call (approval or permissions). ${diagnostic}${stdinFailure}`,
      );
    }
    if (result.code === 0 && result.stdinError) {
      throw acpError(
        `River Pilot returned success but its prompt stdin write failed: ${result.stdinError}. ${diagnostic}`,
      );
    }
    if (result.stdinError) {
      // A usage failure that never read the initial prompt has no accepted
      // native request to fence. Once a request has been sent, the same pipe
      // error is not sufficient evidence of inactivity.
      if (!sent && result.code === 64) {
        // EX_USAGE rejects argv before this prompt is consumed. An early usage
        // failure can close a pipe that already has banner output on it; that
        // banner is not evidence of a native request. Other pipe
        // failures remain uncertain because partial stdin may have arrived.
        turn.admitFollowUp = true;
      }
      throw acpError(
        `river-pilot ${args.slice(0, 3).join(" ")} exited ${result.code ?? result.signal}: ${diagnostic}${stdinFailure}`,
      );
    }
    if (
      result.code === 1 &&
      deferredWait &&
      !result.stdout.trim() &&
      absentItem(acpError(diagnostic)) &&
      (await this.resumeDeferred(session, turn))
    ) {
      return undefined;
    }
    const status = result.stdout.trim() ? json(result.stdout, args.join(" ")) : {};
    this.observe(session, turn, status);
    return { result, status };
  }

  commandBudget(session?: Session, cap = STOP_TIMEOUT_MS, deadline?: number): number {
    const limit = Math.min(session?.cleanupDeadline ?? Infinity, deadline ?? Infinity);
    if (limit === Infinity) return cap;
    const left = limit - Date.now();
    if (left <= 0)
      throw acpError(`cancellation/retirement deadline expired for ${session?.id ?? "request"}`);
    return Math.max(1, Math.min(cap, left));
  }

  async deleteQueued(session: Session, turn: Turn): Promise<void> {
    try {
      await this.cli.execNull(
        ["act", "delete_queued", `id=${session.id}`, `request=${turn.requestId}`, "--json"],
        this.commandBudget(session, STOP_TIMEOUT_MS, turn.cancelDeadline),
        session.children,
      );
    } catch (error) {
      const message = (error as Error).message;
      // Sending is not proof of completion. The exact request is inspected
      // next and retried while it is still queued, within the same deadline.
      if (
        /no longer queued|already being sent|not found|no queued|not queued|no message|no request/i.test(
          message,
        )
      ) {
        return;
      }
      throw error;
    }
  }

  async requestStatus(session: Session, turn: Turn): Promise<Json> {
    // Do not stop on raw backend request_status: that RPC has no requestId of
    // its own. `thread wait` adds both IDs to the exact keyed request's status.
    // A one-second inspection is finite, and every nonterminal state is valid.
    const args = ["thread", "wait", session.id, turn.requestId, "--json", "--timeout", "1"];
    const invocation = this.cli.run(
      args,
      true,
      undefined,
      this.commandBudget(session, 3_000, turn.cancelDeadline),
      session.children,
    );
    const result = await invocation.result;
    const diagnostic = excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic");
    if (result.code === null || ![0, 1, 2, 3].includes(result.code)) {
      throw acpError(
        `river-pilot thread wait exited ${result.code ?? result.signal}: ${diagnostic}`,
      );
    }
    const status = json(result.stdout, args.join(" "));
    if (threadId(status) !== session.id) {
      throw acpError("request_status did not prove this root thread");
    }
    if (text(status.requestId) !== turn.requestId) {
      throw acpError("request_status did not prove this exact request");
    }
    if (!text(status.state)) {
      throw acpError("request_status did not include this request's state");
    }
    return status;
  }

  async cancelTurn(_session: Session | undefined, turn: Turn, retry = false): Promise<void> {
    const session = turn.session;
    // Abort synchronously before any await. Late permission responses therefore
    // cannot start a native answer, and every answer subprocess is also fenced.
    turn.cancelled = true;
    turn.abort.abort();
    turn.permissionAbort?.abort();
    // Close still cancels only its exact admitted request. Holding children,
    // human queue entries and other turns are not stopped on its behalf.
    if (this.retired.has(session.id)) return;
    if (turn.cancelPromise && (!retry || !turn.remoteFailure)) return turn.cancelPromise;
    turn.remoteFailure = undefined;
    if (retry || !turn.cancelDeadline) turn.cancelDeadline = Date.now() + STOP_TIMEOUT_MS;
    turn.cancelPromise = (async () => {
      try {
        const grace = this.commandBudget(session, CHILD_KILL_MS, turn.cancelDeadline);
        await this.reapChildren(turn.children, grace);
        let stopped = false;
        let inspectOnly = false;
        for (let attempt = 0; attempt < CANCEL_DELETE_ATTEMPTS; attempt++) {
          // First remove only our keyed queue entry. Never stop what could be a
          // human's existing turn just because our prompt was queued behind it.
          // After stop's required second delete, inspect before deleting again:
          // the exact request may now be terminal, so a third mutation is noise.
          if (!inspectOnly) await this.deleteQueued(session, turn);
          inspectOnly = false;
          // This read is for this exact derived request id, not a generic
          // running thread. Only active authorizes a thread stop.
          const fresh = await this.requestStatus(session, turn);
          const state = text(fresh.state);
          turn.queued = state === "queued";
          if (state === "completed") {
            if (session.uncertain === turn) session.uncertain = undefined;
            return;
          }
          if (state === "active") {
            if (stopped) throw acpError(`our request ${turn.requestId} is still active after stop`);
            await this.cli.exec(
              ["thread", "stop", session.id, "--json"],
              this.commandBudget(session, STOP_TIMEOUT_MS, turn.cancelDeadline),
              session.children,
            );
            stopped = true;
            // Stop, then a second keyed delete, is the safe order for a request
            // that raced from queued to active while cancellation was starting.
            await this.deleteQueued(session, turn);
            inspectOnly = true;
            continue;
          }
          if (state !== "queued") {
            throw acpError(`request_status returned unfamiliar state ${String(fresh.state)}`);
          }
          if (attempt + 1 < CANCEL_DELETE_ATTEMPTS) {
            await sleep(
              Math.min(
                75 * (attempt + 1),
                this.commandBudget(session, STOP_TIMEOUT_MS, turn.cancelDeadline),
              ),
            );
          }
        }
        throw acpError(
          `our request ${turn.requestId} remained queued after ${CANCEL_DELETE_ATTEMPTS} keyed delete attempts`,
        );
      } catch (error) {
        // Retirement can win the race with a keyed inspection or stop. Confirm
        // it with a fresh show, never from an id regex or a missing live status.
        // An arbitrary transport failure remains an unresolved cancellation.
        if (
          absentThread(error) ||
          /retired|deleted placement|no longer (?:live|active)/i.test((error as Error).message)
        ) {
          try {
            if (!(await this.showThread(session.id, session, turn.cancelDeadline))) {
              this.retired.add(session.id);
              session.closed = true;
              if (session.uncertain === turn) session.uncertain = undefined;
              return;
            }
          } catch {
            // Preserve the original cancellation failure and its visible fence.
          }
        }
        const failure = acpError(
          `River Pilot request ${turn.requestId} on ${session.id} may still be queued or running: ${excerpt((error as Error).message)}. ` +
            `No new prompt will be admitted until cancellation succeeds; inspect ${this.handoffUrl(session.id)}.`,
        );
        turn.remoteFailure = failure;
        session.uncertain = turn;
        process.stderr.write(`river-pilot-acp: ${failure.message}\n`);
      }
    })();
    return turn.cancelPromise;
  }

  async rejectChoice(session: Session, turn: Turn, picked: string): Promise<never> {
    turn.cancelError = acpError(`Unknown ACP permission option: ${picked}`);
    await this.cancelTurn(session, turn);
    throw turn.cancelError;
  }

  async cancelled(turn: Turn): Promise<PromptResponse> {
    // A cancelled ACP turn must respect the remote cleanup fence too; do not
    // report its reply while a keyed delete or owned stop is still running.
    await this.cancelTurn(undefined, turn);
    return { stopReason: "cancelled" };
  }

  async prompt(client: AgentContext, params: PromptRequest): Promise<PromptResponse> {
    const session = this.session(params.sessionId);
    const message = this.message(params);
    if (this.closing || session.closed) throw this.closingError();
    return this.exclusive(session, () => this.waitTurn(client, session, message));
  }

  async waitTurn(client: AgentContext, session: Session, message: string): Promise<PromptResponse> {
    if (this.closing || session.closed) throw this.closingError();
    if (session.uncertain) {
      throw acpError(
        `The previous River Pilot request ${session.uncertain.requestId} may still be active; retry session/cancel or inspect ${this.handoffUrl(session.id)} before prompting again.`,
      );
    }
    const key = randomUUID();
    const turn: Turn = {
      session,
      requestId: riverPilotRequestId(session.id, key),
      key,
      cancelled: false,
      abort: new AbortController(),
      children: new Set(),
      handoffs: new Map(),
      seenHandoffs: new Set(),
      resolved: new Set(),
      deferred: new Map(),
      queued: true,
    };
    session.running = turn;
    let delay = 0;
    let sent = false;
    try {
      for (;;) {
        if (turn.cancelled) return await this.cancelled(turn);
        if (delay) await sleep(delay, turn.abort.signal);
        if (turn.cancelled) return await this.cancelled(turn);
        const response = sent
          ? await this.invoke(session, turn, [
              "thread",
              "wait",
              session.id,
              turn.requestId,
              "--json",
              "--timeout",
              String(Math.min(POLL_WAIT_SECS, Math.ceil(this.cli.waitSecs))),
            ])
          : await this.invoke(
              session,
              turn,
              [
                "thread",
                "send",
                session.id,
                "-",
                "--wait",
                "--json",
                "--key",
                key,
                "--timeout",
                String(Math.ceil(this.cli.waitSecs)),
              ],
              message,
            );
        sent = true;
        // A reply that raced shutdown is not authority to publish or mutate.
        // Its request stays inspectable by key and close still checks the graph.
        if (this.closing || session.closed) throw this.closingError();
        if (!response) continue;
        const { result, status } = response;
        if (["completed", "failed", "stopped", "cancelled"].includes(text(status.state) ?? "")) {
          // Keep resolved question records as history, not pending work to
          // dismiss on close. Only this exact, terminal keyed turn can supply
          // that evidence; an unrelated queued item never clears these refs.
          for (const [key, ref] of session.questions) {
            if (ref.requestId !== turn.requestId) continue;
            const item = status.question;
            if (
              item === null ||
              (isObject(item) &&
                text(item.state) === "resolved" &&
                text(item.threadId) === ref.holder &&
                text(item.id) === ref.itemId &&
                this.questionHandoffBody(item, questionParts(item)) === ref.body)
            ) {
              session.questions.delete(key);
            }
          }
        }
        const detail = `${text(status.outcome) ?? text(status.state) ?? "unknown"}${text(status.reply) ? `: ${text(status.reply)}` : ""}`;
        if (result.code === 0) {
          if (status.state !== "completed" || status.outcome !== "replied") {
            throw acpError(
              `River Pilot returned success without both completed and replied: ${detail}`,
            );
          }
          const reply = text(status.reply)?.trim() || "(River Pilot completed with an empty reply)";
          if (!session.replies.has(turn.requestId)) {
            session.replies.add(turn.requestId);
            await this.update(client, session.id, reply);
          }
          return { stopReason: "end_turn" };
        }
        if (result.code === 1) {
          if (turn.cancelled) return await this.cancelled(turn);
          const failed = isObject(status.failed) ? text(status.failed.reason) : undefined;
          const failure = isObject(status.failure) ? text(status.failure.message) : failed;
          // Only exact, explicitly terminal evidence bypasses the fence. A
          // nonzero exit by itself can hide an answered-elsewhere race or an
          // entirely different live request.
          if (["completed", "failed", "stopped", "cancelled"].includes(text(status.state) ?? "")) {
            turn.admitFollowUp = true;
          }
          throw acpError(
            `River Pilot turn ${session.id} request ${turn.requestId} failed or stopped (${failure ?? detail}). ${excerpt(result.stderr.trim())}`,
          );
        }
        if (result.code !== 2 && result.code !== 3) {
          throw acpError(
            `river-pilot ${sent ? "thread wait" : "thread send"} exited ${result.code ?? result.signal}: ${excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic")}`,
          );
        }
        turn.seenHandoffs.clear();
        const changed = result.code === 2 ? await this.human(client, session, turn, status) : false;
        for (const key of turn.handoffs.keys()) {
          if (!turn.seenHandoffs.has(key)) turn.handoffs.delete(key);
        }
        if (turn.cancelled) return await this.cancelled(turn);
        // Changed requests are inspected immediately. Human work backs off
        // 1..5 s forever; no prompt is ever resubmitted by this loop.
        delay = changed ? 0 : Math.min(5_000, delay ? delay * 2 : 1_000);
      }
    } catch (error) {
      if (turn.cancelError) {
        await turn.cancelPromise;
        throw turn.cancelError;
      }
      if (turn.cancelled || error instanceof CancelPause) return await this.cancelled(turn);
      await turn.cancelPromise;
      // An ACP transport/client error, a timed-out mutation, or an uncertain
      // CLI result does not prove native completion. Keep this exact keyed turn
      // as the stop fence after the SDK prompt promise has been withdrawn. A
      // terminal request, a failed initial stdin delivery, or an initial CLI
      // launch that never spawned cannot fence a safe same-session follow-up.
      if (turn.cancelError === undefined && !turn.remoteFailure && !turn.admitFollowUp) {
        session.uncertain = turn;
      }
      throw error;
    } finally {
      // A follow-up waits for remote cancellation before it can create a turn.
      await turn.cancelPromise;
      if (session.running === turn) session.running = undefined;
    }
  }

  async permission(
    client: AgentContext,
    session: Session,
    turn: Turn,
    kind: "approval" | "question",
    id: string,
    title: string,
    options: PermissionOption[],
  ): Promise<string> {
    if (turn.cancelled) throw new CancelPause();
    const controller = new AbortController();
    turn.permissionAbort = controller;
    try {
      const request = client.request(
        methods.client.session.requestPermission,
        {
          sessionId: session.id,
          toolCall: {
            toolCallId: `river-pilot-${kind}-${id}`,
            title,
            kind: "other",
            status: "pending",
          },
          options,
        },
        {
          cancellationSignal: AbortSignal.any([turn.abort.signal, controller.signal]),
          stopWaitingOnCancel: true,
        },
      );
      // The SDK option withdraws its waiter; this local listener also supports
      // clients that neither answer nor honor cancellation.
      const response = await new Promise<Awaited<typeof request>>((resolve, reject) => {
        const abort = () => reject(new CancelPause());
        controller.signal.addEventListener("abort", abort, { once: true });
        request.then(
          (value) => {
            controller.signal.removeEventListener("abort", abort);
            resolve(value);
          },
          (error) => {
            controller.signal.removeEventListener("abort", abort);
            reject(error);
          },
        );
      });
      if (turn.cancelled) throw new CancelPause();
      if (response.outcome.outcome === "cancelled") {
        await this.cancelTurn(session, turn);
        throw new CancelPause();
      }
      return response.outcome.optionId;
    } finally {
      if (turn.permissionAbort === controller) turn.permissionAbort = undefined;
    }
  }

  holder(item: Json): string | undefined {
    return text(item.threadId);
  }

  async execMutation(session: Session, turn: Turn, args: string[]): Promise<void> {
    if (turn.cancelled || session.closed || this.closing) throw new CancelPause();
    const invocation = this.cli.run(args, false);
    turn.children.add(invocation);
    try {
      const result = await invocation.result;
      if (turn.cancelled || session.closed || this.closing) throw new CancelPause();
      if (result.code !== 0) {
        throw acpError(
          `river-pilot ${args[0]} exited ${result.code ?? result.signal}: ${excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic")}`,
        );
      }
      // Parse the native reply even though its display text is not needed.
      json(result.stdout, args.join(" "));
      if (turn.cancelled || session.closed || this.closing) throw new CancelPause();
    } finally {
      turn.children.delete(invocation);
    }
  }

  async approve(client: AgentContext, session: Session, turn: Turn, item: Json): Promise<boolean> {
    const holder = this.holder(item);
    const id = text(item.approvalId) ?? text(item.approval_id) ?? text(item.id);
    const body = text(item.text);
    if (!holder || !id || !body || !pendingItem(item, "approval")) {
      await this.handoff(
        client,
        session,
        turn,
        { holder, itemId: id },
        `${body ?? text(item.title) ?? "River Pilot approval"}\n\nThe approval text, identity, or pending state is not a native server-issued approval. Resolve it in River Pilot.`,
      );
      return false;
    }
    const key = questionRefKey({ holder, itemId: id });
    if (turn.resolved.has(key)) return true;
    const picked = await this.permission(
      client,
      session,
      turn,
      "approval",
      id,
      body + (text(item.context) ? `\n\n${text(item.context)}` : ""),
      [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        {
          optionId: "allow_always",
          name: "Allow once (no persistent daemon grant)",
          kind: "allow_always",
        },
      ],
    );
    if (turn.cancelled) throw new CancelPause();
    // Only these explicit choices can mutate a remote approval. An unknown id
    // never falls through as approve or an invented deny choice.
    if (!["allow_once", "allow_always", "reject_once"].includes(picked)) {
      await this.rejectChoice(session, turn, picked);
    }
    try {
      await this.execMutation(session, turn, [
        "approve",
        holder,
        "--approval",
        id,
        ...(picked === "reject_once" ? ["--deny"] : []),
        "--json",
      ]);
      turn.resolved.add(key);
      return true;
    } catch (error) {
      if (turn.cancelled || error instanceof CancelPause) throw new CancelPause();
      // Local request_status has the exact request binding but does not retain
      // resolved items. Its explicit pending:null clears only this observed
      // item; never infer that absence from a thread-wide missing field.
      if (absentItem(error)) {
        try {
          const status = await this.requestItems(session, turn.requestId, turn.cancelDeadline);
          if (
            status.approval === null &&
            ["active", "completed", "failed", "stopped", "cancelled"].includes(
              text(status.state) ?? "",
            )
          ) {
            return true;
          }
        } catch {
          // An unsuccessful or incomplete observation cannot settle the item.
        }
      }
      throw error;
    }
  }

  handoffUrl(id: string, question?: string): string {
    return `river-pilot://thread/${encodeURIComponent(id)}${question ? `?question=${encodeURIComponent(question)}` : ""}`;
  }

  async handoff(
    client: AgentContext,
    session: Session,
    turn: Turn,
    ref: { holder?: string; itemId?: string },
    body: string,
  ): Promise<void> {
    const holder = ref.holder ?? session.id;
    const key = `${turn.requestId}\0${holder}\0${ref.itemId ?? "request"}`;
    turn.seenHandoffs.add(key);
    // A distinct native state is emitted once; a changed body supersedes it.
    if (turn.handoffs.get(key) === body) return;
    turn.handoffs.set(key, body);
    await this.update(
      client,
      session.id,
      `River Pilot needs a human answer:\n\n${body}\n\nOpen ${this.handoffUrl(holder, ref.itemId)} to answer in River Pilot. This prompt will keep waiting for request ${turn.requestId}.`,
    );
  }

  questionHandoffBody(item: Json, parts: QuestionPart[]): string {
    const sections: string[] = [];
    if (text(item.text)) sections.push(text(item.text)!);
    const request = isObject(item.request) ? item.request : undefined;
    if (isObject(request?.form)) {
      const form = request.form;
      if (text(form.title)) sections.push(`Form: ${text(form.title)}`);
      if (text(form.note)) sections.push(text(form.note)!);
    }
    sections.push(...parts.map((part) => part.body));
    return sections.join("\n\n---\n\n") || excerpt(JSON.stringify(item));
  }

  async answer(client: AgentContext, session: Session, turn: Turn, item: Json): Promise<boolean> {
    const holder = this.holder(item);
    const itemId = text(item.id) ?? text(item.questionId) ?? text(item.question_id);
    const ref = { holder, itemId };
    if (!pendingItem(item, "question")) {
      await this.handoff(
        client,
        session,
        turn,
        ref,
        `${this.questionHandoffBody(item, questionParts(item))}\n\nThis question is no longer pending; inspect its current state in River Pilot.`,
      );
      return false;
    }
    const parts = questionParts(item);
    const body = this.questionHandoffBody(item, parts);
    const request = isObject(item.request) ? item.request : undefined;
    const malformedForm =
      request?.form !== undefined &&
      request.form !== null &&
      (!isObject(request.form) ||
        !text(request.form.title) ||
        (request.form.note !== undefined && typeof request.form.note !== "string"));
    const unsupportedParts = request?.parts !== undefined || item.parts !== undefined;
    if (holder && itemId) {
      // Provenance matters: only an item observed while this exact request is
      // active may later be dismissed on this session's behalf.
      const question = { holder, itemId, requestId: turn.requestId, body };
      session.questions.set(questionRefKey(question), question);
    }
    if (
      !holder ||
      !itemId ||
      parts.length !== 1 ||
      parts[0]!.malformed ||
      parts[0]!.multiple ||
      !parts[0]!.choices.length ||
      malformedForm ||
      unsupportedParts
    ) {
      const reason =
        !holder || !itemId
          ? "The native item is missing its holder thread or outer question item id."
          : malformedForm || unsupportedParts
            ? "The form or its nested content is malformed or unsupported."
            : parts.length !== 1
              ? "This is a multi-question batch or form."
              : parts[0]!.malformed
                ? "The question or one of its options is malformed or ambiguous."
                : parts[0]!.multiple
                  ? "This is a multiple-selection question."
                  : "This is a free-text question.";
      await this.handoff(
        client,
        session,
        turn,
        ref,
        `${body}\n\n${reason} Answer the complete request in River Pilot; ACP cannot represent it in one selection.`,
      );
      return false;
    }
    const part = parts[0]!;
    const key = questionRefKey({ holder, itemId });
    if (turn.resolved.has(key)) return true;
    const deferred = turn.deferred.get(key);
    if (deferred) {
      await this.handoff(
        client,
        session,
        turn,
        ref,
        deferred.status === JSON.stringify(item)
          ? deferred.ref.body
          : `${body}\n\nThis item changed after it was deferred. Inspect and resolve it in River Pilot; it will not be answered through ACP.`,
      );
      return false;
    }
    const options: PermissionOption[] = part.choices.map((value, index) => ({
      optionId: `option-${index}`,
      name: value,
      // Generic bypass must defer, not answer a substantive question for a user.
      kind: "reject_once",
    }));
    options.push({
      optionId: "defer",
      name: "Answer in River Pilot (free text)",
      kind: "allow_once",
    });
    const picked = await this.permission(client, session, turn, "question", itemId, body, options);
    if (turn.cancelled) throw new CancelPause();
    if (picked === "defer") {
      turn.deferred.set(key, {
        ref: { holder, itemId, requestId: turn.requestId, body },
        status: JSON.stringify(item),
      });
      await this.handoff(client, session, turn, ref, body);
      return false;
    }
    const selected = options.find((option) => option.optionId === picked)?.name;
    if (selected === undefined) {
      await this.rejectChoice(session, turn, picked);
    }
    try {
      // --choose=<value> is intentional: a native option may begin with '-'.
      // The CLI identifies the whole item, then selects the one inner question.
      await this.execMutation(session, turn, [
        "answer",
        holder,
        "--question",
        itemId,
        `--choose=${selected}`,
        "--json",
      ]);
      turn.resolved.add(key);
      session.questions.delete(questionRefKey({ holder, itemId }));
      return true;
    } catch (error) {
      if (turn.cancelled || error instanceof CancelPause) throw new CancelPause();
      if (absentItem(error) && (await this.settledQuestion(session, turn, item))) {
        session.questions.delete(questionRefKey({ holder, itemId }));
        return true;
      }
      throw error;
    }
  }

  humanReason(status: Json): string {
    const thread = isObject(status.thread) ? status.thread : {};
    const paused = thread.queuePaused;
    if (paused === true || text(paused)) {
      return `The River Pilot queue is paused. ${text(paused) ?? text(status.note) ?? "Resume it in River Pilot; no prompt was resent."}`;
    }
    const failed = isObject(status.failed)
      ? text(status.failed.reason)
      : isObject(status.failure)
        ? (text(status.failure.reason) ?? text(status.failure.message))
        : undefined;
    if (failed) return `River Pilot reported: ${failed}`;
    if (Array.isArray(status.approvals)) {
      return "River Pilot returned a Needs-you approval collection, not a server-issued approval action. Resolve it in River Pilot.";
    }
    const rejectedNote = isObject(status.approval) ? text(status.approval.note) : undefined;
    if (rejectedNote) return rejectedNote;
    return `River Pilot still needs attention (${text(status.note) ?? text(status.outcome) ?? text(status.state) ?? "request waiting"}). No prompt was resent.`;
  }

  async human(client: AgentContext, session: Session, turn: Turn, status: Json): Promise<boolean> {
    // Native request_status may include a pending item from the root's active
    // work graph while our exact request is still queued behind another turn.
    // Hand it off without registering or mutating something we do not own.
    if (turn.queued) {
      const item = isObject(status.approval)
        ? status.approval
        : isObject(status.question)
          ? status.question
          : undefined;
      const body = item
        ? isObject(status.approval)
          ? (text(item.text) ?? text(item.title) ?? "River Pilot approval")
          : this.questionHandoffBody(item, questionParts(item))
        : this.humanReason(status);
      await this.handoff(
        client,
        session,
        turn,
        { holder: item ? this.holder(item) : undefined, itemId: item ? text(item.id) : undefined },
        `${body}\n\nOur request is still queued behind other work. Resolve the other turn's item in River Pilot; it was not answered or registered for dismissal by this prompt.`,
      );
      return false;
    }
    if (isObject(status.approval)) return this.approve(client, session, turn, status.approval);
    if (isObject(status.question)) return this.answer(client, session, turn, status.question);
    await this.handoff(client, session, turn, {}, this.humanReason(status));
    return false;
  }

  async settledQuestion(
    session: Session,
    turn: Pick<Turn, "requestId" | "cancelDeadline">,
    item: Json,
  ): Promise<boolean> {
    const holder = this.holder(item);
    const itemId = text(item.id);
    if (!holder || !itemId) return false;
    const ref = session.questions.get(questionRefKey({ holder, itemId }));
    try {
      // The raw response has no ID fields: the exact CLI query binds it to
      // session.id and requestId. Only this turn's registered refKey can use
      // its absence of retained resolved Items as non-pending evidence.
      if (!ref || ref.requestId !== turn.requestId) return false;
      const status = await this.requestItems(session, ref.requestId, turn.cancelDeadline);
      // The local endpoint exposes pending items only. It never emits an
      // answered/dismissed request outcome: answering changes only the Item.
      // Any pending replacement or unfamiliar state stays held. A nonempty
      // replyId is likewise positive completion evidence, never a substitute
      // for the exact request binding and empty pending-item evidence.
      return exactSettledQuestionEvidence(status);
    } catch {
      return false;
    }
  }

  async requestItems(session: Session, requestId: string, deadline?: number): Promise<Json> {
    // This form binds the response to the absolute root and exact request in
    // the command. Unlike raw `call`, native validates these CLI field names.
    const status = await this.cli.exec(
      ["backend", "request_status", `threadId=${session.id}`, `requestId=${requestId}`, "--json"],
      this.commandBudget(session, STOP_TIMEOUT_MS, deadline),
      session.children,
    );
    if (
      !text(status.state) ||
      (status.question !== null && !isObject(status.question)) ||
      (status.approval !== null && !isObject(status.approval))
    ) {
      throw acpError(`request_status for ${requestId} omitted its state or pending item evidence`);
    }
    return status;
  }

  async dismiss(session: Session, deadline?: number): Promise<string[]> {
    const failures: string[] = [];
    for (const ref of session.questions.values()) {
      // Never dismiss a delegated holder's unresolved question. Native safety
      // evidence below keeps the root visible while such work is unresolved.
      if (ref.holder !== session.id) continue;
      try {
        await this.cli.execNull(
          ["workflow", "dismiss_question", "--thread", ref.holder, `id=${ref.itemId}`, "--json"],
          this.commandBudget(session, STOP_TIMEOUT_MS, deadline),
          session.children,
        );
      } catch (error) {
        const message = (error as Error).message;
        if (/already (?:been )?answered/i.test(message)) {
          // The local daemon cannot return retained resolved items. Do not fake
          // that evidence: this exact original request must have native active
          // or completed terminal evidence and neither pending item before
          // discarding its ref. Unknown states and outcomes never clear it.
          try {
            const status = await this.requestItems(session, ref.requestId, deadline);
            if (exactSettledQuestionEvidence(status) || terminalRequestEvidence(status)) {
              session.questions.delete(questionRefKey(ref));
              continue;
            }
          } catch {
            // Missing evidence leaves the thread visible rather than guessing.
          }
        } else if (absentItem(error)) {
          session.questions.delete(questionRefKey(ref));
          continue;
        }
        failures.push(message);
      }
    }
    return failures;
  }

  retirementBlock(thread: Json, id: string, parent?: string): string | undefined {
    if (text(thread.id) !== id) return "the show response named another thread";
    if (text(thread.placement) !== "active") return "placement is not active";
    // Native Status::busy is running | waiting | delegating. In particular,
    // delegating can be idle-looking elsewhere but still have open children.
    if (!["idle", "failed", "killed", "disconnected"].includes(text(thread.status) ?? "")) {
      return `unfamiliar or busy status ${String(thread.status)}`;
    }
    if (thread.activeTurn !== false) return "activeTurn is not explicitly false";
    // Both counts are present in native sidebar entries, including when zero.
    if (thread.queued !== 0) return "queued is not explicitly empty";
    if (thread.runningTools !== 0) return "runningTools is not explicitly empty";
    if (thread.parent !== (parent ?? null)) return "parent is missing or names unexpected work";
    // Missing means false in the real sidebar. Other unfamiliar values hold.
    if (thread.queuePaused !== undefined && typeof thread.queuePaused !== "boolean") {
      return "queuePaused has an unfamiliar state";
    }
    for (const key of ["pendingQuestion", "pendingApproval"]) {
      if (thread[key] !== undefined && thread[key] !== null) return `${key} is still pending`;
    }
    for (const key of ["inboxPending", "delegate", "waiting"]) {
      // Inbox counts are numeric; the other two fields are booleans. Absent,
      // false and numeric zero all mean no outstanding local sidebar work.
      if (thread[key] !== undefined && thread[key] !== false && thread[key] !== 0) {
        return `${key} is not explicitly clear`;
      }
    }
    return undefined;
  }

  retirementGraphBlock(evidence: Json, id: string): string | undefined {
    // A local CLI actor cannot use read_thread(view=state): that gated agent
    // read requires a trusted peer connection. Use only accessible evidence,
    // and do not invent incomingRequests/pendingAnswers projections for it.
    if (!isObject(evidence.thread)) return "raw thread evidence is missing";
    const thread = evidence.thread;
    if (text(thread.id) !== id) return "raw evidence named another thread";
    if (thread.activeTurn !== false) return "raw evidence has an active turn";
    // Thread.parent has no skip_serializing_if: native omits null at rest.
    // Require the matching sidebar root below to corroborate parent: null.
    if (thread.parent !== undefined && thread.parent !== null) {
      return "raw evidence has a parent";
    }
    if (thread.placement !== "active") return "raw evidence is not active";
    if (!["idle", "failed", "killed", "disconnected"].includes(text(thread.status) ?? "")) {
      return "raw evidence has an unfamiliar or busy status";
    }
    // Native serde omits a false delegate and an empty runningTools vector.
    if (thread.delegate !== undefined && thread.delegate !== false) {
      return "raw evidence has delegate enabled or an unknown delegate value";
    }
    const delegation = thread.delegation;
    if (
      delegation !== null &&
      delegation !== "finished" &&
      !(isObject(delegation) && delegation.state === "finished")
    ) {
      return "raw evidence has unfinished or unknown delegation";
    }
    if (
      thread.runningTools !== undefined &&
      (!Array.isArray(thread.runningTools) || thread.runningTools.length !== 0)
    ) {
      return "raw evidence has running tools or an unknown runningTools value";
    }
    for (const key of ["outstandingRequests", "threads"]) {
      if (!Array.isArray(evidence[key])) return `${key} evidence is missing`;
    }
    for (const value of evidence.outstandingRequests as unknown[]) {
      if (!isObject(value)) return "malformed outstanding request evidence";
      const callee = text(value.threadId);
      const caller = text(value.callerId);
      // Native includes only noncompleted thread-to-thread requests here and
      // exposes both ids. Do not drop unknown records on a partial read.
      if (!callee || !caller || !text(value.id) || !text(value.state)) {
        return "outstanding request evidence omitted its exact identity or state";
      }
      if (callee === id || caller === id) {
        return `outstanding request ${String(value.id)} names this root`;
      }
    }
    const children = new Set<string>();
    let root = false;
    for (const value of evidence.threads as unknown[]) {
      if (!isObject(value)) return "malformed thread-list evidence";
      const child = text(value.id);
      if (!child) return "thread-list evidence omitted an id";
      if (child === id) {
        if (root) return "thread-list evidence duplicated the root";
        root = true;
        const blocked = this.retirementBlock(value, id);
        if (blocked) return `thread-list root: ${blocked}`;
      }
      if (value.parent !== id) continue;
      if (children.has(child)) return "thread-list evidence contains a duplicate child";
      children.add(child);
      const blocked = this.retirementBlock(value, child, id);
      if (blocked) return `child ${child}: ${blocked}`;
      // Sidebar entries do not claim delegation is finished. Retired children
      // are absent too; native may_retire remains the final authority for both.
    }
    if (!root) return "thread-list evidence omitted the root";
    return undefined;
  }

  async retirementGraph(session: Session, deadline?: number): Promise<Json> {
    // These independent local reads share the same absolute deadline. Starting
    // them together avoids spending an ordinary close's budget on three serial
    // CLI startups. The caller fences the combined snapshot, and native move
    // remains the final authority for changes between any of the reads.
    const [views, details, threads] = await Promise.all([
      this.cli.call(
        { request: "views" },
        this.commandBudget(session, STOP_TIMEOUT_MS, deadline),
        session.children,
      ),
      this.cli.exec(
        ["workflow", "details", "--thread", session.id, `id=${session.id}`, "--json"],
        this.commandBudget(session, STOP_TIMEOUT_MS, deadline),
        session.children,
      ),
      this.cli.execList(
        ["thread", "list", "--json"],
        this.commandBudget(session, STOP_TIMEOUT_MS, deadline),
        session.children,
      ),
    ]);
    return { thread: details.thread, threads, outstandingRequests: views.outstandingRequests };
  }

  async bounded<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(acpError(`${label} exceeded ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async showThread(id: string, session: Session, deadline?: number): Promise<Json | undefined> {
    const result = await this.cli.exec(
      ["thread", "show", id, "--json"],
      this.commandBudget(session, STOP_TIMEOUT_MS, deadline),
      session.children,
    );
    // Native show omits retired threads from its sidebar entry while retaining
    // their messages. That explicitly null entry makes close idempotent.
    if (result.thread === null) return undefined;
    if (!isObject(result.thread)) throw acpError(`thread show ${id} returned no thread object`);
    if (text(result.thread.id) !== id) {
      throw acpError(`thread show ${id} returned unrelated thread ${String(result.thread.id)}`);
    }
    return result.thread;
  }

  async retireStandalone(id: string): Promise<void> {
    if (!this.sessions.has(id)) {
      this.sessions.set(id, {
        id,
        cwd: process.cwd(),
        model: "",
        effort: "",
        models: [],
        children: new Set(),
        exclusive: Promise.resolve(),
        questions: new Map(),
        replies: new Set(),
        operations: 0,
        closed: true,
      });
    }
    await this.close(id);
  }

  async close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || this.retired.has(sessionId)) return;
    // Latch before the cleanup call yields. Queued prompts/config changes see
    // this flag when the session mutex admits them. A successful close removes
    // the session; a failed one stays closed but can be retried, never forgotten
    // while its remote thread may remain visible.
    session.closed = true;
    if (!session.cleanup) {
      const attempt = this.retireSession(session);
      const tracked = attempt.then(
        () => {
          if (session.cleanup === tracked) this.sessions.delete(sessionId);
        },
        (error: unknown) => {
          if (session.cleanup === tracked) session.cleanup = undefined;
          throw error;
        },
      );
      session.cleanup = tracked;
    }
    await session.cleanup;
  }

  async retireSession(session: Session): Promise<void> {
    // Allow an ordinary native stop plus the fresh retirement evidence. The
    // default fits the bridge's 2.2 s supported-close allowance within its
    // 3 s exit grace. If cleanup exceeds it, leaving a visible thread is
    // deliberate and recoverable; no detached process invents a completion.
    const budget = number(
      this.cli.env[RIVER_PILOT_RETIRE_TIMEOUT_MS],
      DEFAULT_RETIRE_TIMEOUT_MS,
      RIVER_PILOT_RETIRE_TIMEOUT_MS,
    );
    session.closed = true;
    session.cleanupDeadline ??= Math.min(Date.now() + budget, this.closingDeadline ?? Infinity);
    const deadline = session.cleanupDeadline;
    const ticket = (session.cleanupTicket = (session.cleanupTicket ?? 0) + 1);
    const current = () => {
      if (session.cleanupTicket !== ticket || Date.now() >= deadline) {
        throw acpError(`retirement for ${session.id} exceeded or lost its attempt deadline`);
      }
    };
    const manual = `river-pilot thread move ${session.id} retired --json`;
    if (this.retired.has(session.id)) return;
    // Unblock an outstanding local permission request without authorizing a
    // native answer or changing turn cancellation into a generic thread stop.
    session.running?.permissionAbort?.abort();
    try {
      await this.bounded(
        (async () => {
          await this.stop(session);
          const turn = session.running ?? session.uncertain;
          await turn?.cancelPromise;
          if (turn?.remoteFailure) throw turn.remoteFailure;
          // A queued exclusive operation re-checks closed and cannot start a
          // new prompt. Reap an admitted config CLI before waiting for its
          // mutex operation; otherwise a delayed child cannot settle until
          // after the retirement deadline that is meant to bound this wait.
          await this.reapChildren(
            session.children,
            this.commandBudget(session, CHILD_KILL_MS, deadline),
          );
          await session.exclusive;
          current();
          const failures = await this.dismiss(session, deadline);
          current();
          if (failures.length) throw acpError(failures.join("; "));
          for (let attempt = 0; ; attempt++) {
            let thread: Json | undefined;
            try {
              thread = await this.showThread(session.id, session, deadline);
              current();
              if (!thread) {
                this.retired.add(session.id);
                session.closed = true;
                return;
              }
              const blocked = this.retirementBlock(thread, session.id);
              if (blocked) throw acpError(`left visible: ${blocked}`);
              const evidence = await this.retirementGraph(session, deadline);
              current();
              const graphBlocked = this.retirementGraphBlock(evidence, session.id);
              if (graphBlocked) throw acpError(`left visible: ${graphBlocked}`);
              // Fresh local evidence precedes every side effect, including
              // retries. The attempt deadline must still be current both before
              // the mutation and before accepting its (possibly late) response.
              current();
              await this.cli.exec(
                ["thread", "move", session.id, "retired", "--json"],
                this.commandBudget(session, STOP_TIMEOUT_MS, deadline),
                session.children,
              );
              current();
              this.retired.add(session.id);
              session.closed = true;
              return;
            } catch (error) {
              const message = (error as Error).message;
              // A concurrent human retirement is idempotent only after a fresh
              // show confirms it. Other stop/state/refusal failures stay visible.
              if (
                absentThread(error) ||
                /retired|deleted placement|no longer (?:live|active)/i.test(message)
              ) {
                try {
                  if (!(await this.showThread(session.id, session, deadline))) {
                    current();
                    this.retired.add(session.id);
                    session.closed = true;
                    return;
                  }
                } catch {
                  // Keep the original refusal; it names the required manual fix.
                }
              }
              // Only the daemon's known transient active-turn refusal gets a
              // short bounded retry. Other state/refusals stay visible at once.
              if (
                attempt >= 2 ||
                !/Stop the active turn before retiring this thread/i.test(message)
              ) {
                throw error;
              }
              await sleep(Math.min(150, this.commandBudget(session, STOP_TIMEOUT_MS, deadline)));
            }
          }
        })(),
        Math.max(1, deadline - Date.now()),
        `retire ${session.id}`,
      );
    } catch (error) {
      process.stderr.write(
        `river-pilot-acp: could not retire ${session.id}: ${excerpt((error as Error).message)}. Manual cleanup: ${manual}\n`,
      );
      throw error;
    } finally {
      // A timeout is not abandonment: terminate every owned CLI and close its
      // inherited pipes before this cleanup attempt settles, within the same
      // absolute deadline. A retained session can then retry safely.
      const grace = Math.min(CHILD_KILL_MS, Math.max(0, deadline - Date.now()));
      const turn = session.running ?? session.uncertain;
      await Promise.all([
        this.reapChildren(session.children, grace),
        this.reapChildren(turn?.children ?? [], grace),
      ]);
      // A late response retains this attempt's captured deadline in every
      // helper. Do not let its finally clear a later attempt's budget either.
      if (session.cleanupTicket === ticket) session.cleanupDeadline = undefined;
    }
  }

  shutdown(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closing = true;
    const budget = number(
      this.cli.env[RIVER_PILOT_RETIRE_TIMEOUT_MS],
      DEFAULT_RETIRE_TIMEOUT_MS,
      RIVER_PILOT_RETIRE_TIMEOUT_MS,
    );
    this.closingDeadline = Date.now() + budget;
    const deadline = this.closingDeadline;
    const creations = [...this.creations.values()];
    const sessions = [...this.sessions.values()];
    this.closingPromise = (async () => {
      // Close published sessions concurrently with creation rollback. Late
      // successful creates enter the same close path in their ready chain.
      const closingSessions = sessions.map((session) => this.close(session.id));
      const reaping = creations.map((creation) =>
        this.reapChildren(
          creation.children,
          Math.min(CHILD_KILL_MS, Math.max(0, deadline - Date.now())),
        ),
      );
      await Promise.allSettled([
        ...closingSessions,
        ...reaping,
        ...creations.map((creation) =>
          this.bounded(
            creation.ready,
            Math.max(1, deadline - Date.now()),
            `finish create ${creation.key}`,
          ),
        ),
      ]);
      // If a create reached a session before its cleanup exhausted the global
      // deadline, retain its failure for a later close and never leave a live
      // inherited CLI behind an apparently finished shutdown.
      const owned = new Set<Invocation>();
      for (const creation of creations) {
        for (const invocation of creation.children) owned.add(invocation);
      }
      for (const session of this.sessions.values()) {
        for (const invocation of session.children) owned.add(invocation);
        const turn = session.running ?? session.uncertain;
        for (const invocation of turn?.children ?? []) owned.add(invocation);
      }
      await this.reapChildren(owned, Math.max(0, deadline - Date.now()));
    })();
    return this.closingPromise;
  }
}

/** One stdio process is one ACP agent; each session owns one River Pilot thread. */
export async function runRiverPilotAcp(): Promise<void> {
  const adapter = new RiverPilotAcp();
  const app = agent({ name: "river-pilot-acp" })
    .onRequest(methods.agent.initialize, ({ params }) => adapter.initialize(params))
    .onRequest(methods.agent.session.new, ({ params }) => adapter.newSession(params))
    .onRequest(methods.agent.session.prompt, ({ params, client }) => adapter.prompt(client, params))
    .onNotification(methods.agent.session.cancel, ({ params }) => adapter.cancel(params.sessionId))
    .onRequest(methods.agent.session.close, ({ params }) => adapter.close(params.sessionId))
    .onRequest(methods.agent.session.setConfigOption, ({ params }) =>
      adapter.setConfigOption(params),
    );
  const connection = app.connect(
    ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
  let exitCode: number | undefined;
  const end = () => {
    // Closing the SDK connection is necessary for a caught signal to release
    // `connection.closed`, not merely for its stdin EOF counterpart.
    void adapter.shutdown().finally(() => connection.close());
  };
  const onSignal = (code: number) => {
    exitCode ??= code;
    end();
  };
  const term = () => onSignal(143);
  const interrupt = () => onSignal(130);
  const hangup = () => onSignal(129);
  process.stdin.once("end", end);
  process.stdin.once("close", end);
  process.on("SIGTERM", term);
  process.on("SIGINT", interrupt);
  process.on("SIGHUP", hangup);
  try {
    await connection.closed;
  } finally {
    // The bridge may send SIGTERM after stdin EOF while a create's bounded
    // rollback is still running. Keep reaping signals until that cleanup ends.
    await adapter.shutdown();
    process.stdin.off("end", end);
    process.stdin.off("close", end);
    process.off("SIGTERM", term);
    process.off("SIGINT", interrupt);
    process.off("SIGHUP", hangup);
    if (exitCode !== undefined) process.exitCode = exitCode;
  }
}
