import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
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

import { VERSION } from "./version.ts";

/** A path is an argv element, not a shell command. Prefixes support `daemon cli`. */
export const RIVER_PILOT_COMMAND = "HERDR_SWARM_RIVER_PILOT";
export const RIVER_PILOT_ARGS = "HERDR_SWARM_RIVER_PILOT_ARGS";
export const RIVER_PILOT_ARGS_JSON = "HERDR_SWARM_RIVER_PILOT_ARGS_JSON";
/** Per invocation of thread send/wait; an expired wait resumes the same request. */
export const RIVER_PILOT_WAIT_SECS = "HERDR_SWARM_RIVER_PILOT_WAIT_SECS";
export const RIVER_PILOT_COMMAND_TIMEOUT_MS = "HERDR_SWARM_RIVER_PILOT_COMMAND_TIMEOUT_MS";

const DEFAULT_WAIT_SECS = 6 * 60 * 60;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DIAGNOSTIC_CAP = 16_384;
// Replies may be long coding summaries, but a broken or hostile CLI cannot
// grow an adapter's memory without bound. Diagnostics use the smaller cap.
const OUTPUT_CAP = 64 * 1024 * 1024;
const DEFAULT = "__river_pilot_default__";
const EFFORTS = ["low", "medium", "high", "max"];

type Json = Record<string, unknown>;
type Model = { id: string; name: string; efforts?: string[] };
type Result = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdinError?: string;
};
type Session = {
  id: string;
  cwd: string;
  model: string;
  effort: string;
  models: Model[];
  running?: { cancel: () => Promise<void> };
};

function number(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw acpError(`${name} must be a non-negative number`);
  return n;
}

/** Exported so the subprocess fixture checks the actual command routing. */
export function riverPilotCommand(env: NodeJS.ProcessEnv): { bin: string; args: string[] } {
  const encoded = env[RIVER_PILOT_ARGS_JSON];
  let args: string[];
  if (encoded) {
    const parsed: unknown = JSON.parse(encoded);
    if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string")) {
      throw acpError(`${RIVER_PILOT_ARGS_JSON} must be a JSON array of strings`);
    }
    args = parsed;
  } else {
    // JSON supports arguments containing whitespace. The plain form deliberately
    // splits as documented; neither form ever invokes a shell.
    args = (env[RIVER_PILOT_ARGS] ?? "").split(/\s+/).filter(Boolean);
  }
  return { bin: env[RIVER_PILOT_COMMAND] || "river-pilot", args };
}

function excerpt(text: string): string {
  return text.length > DIAGNOSTIC_CAP ? `${text.slice(0, DIAGNOSTIC_CAP)}… (truncated)` : text;
}
function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** The SDK otherwise reduces ordinary Error instances to "Internal error". */
function acpError(message: string): RequestError {
  return RequestError.internalError({}, message);
}
function threadId(status: Json): string | undefined {
  return text(status.threadId) ?? (isObject(status.thread) ? text(status.thread.id) : undefined);
}
function questionId(status: Json): string | undefined {
  return (
    text(status.questionId) ?? (isObject(status.question) ? text(status.question.id) : undefined)
  );
}

class RiverPilotCli {
  env: NodeJS.ProcessEnv;
  base: { bin: string; args: string[] };
  commandTimeout: number;
  waitSecs: number;

  constructor(env = process.env) {
    this.env = env;
    this.base = riverPilotCommand(env);
    this.commandTimeout = number(
      env[RIVER_PILOT_COMMAND_TIMEOUT_MS],
      DEFAULT_COMMAND_TIMEOUT_MS,
      RIVER_PILOT_COMMAND_TIMEOUT_MS,
    );
    this.waitSecs = number(env[RIVER_PILOT_WAIT_SECS], DEFAULT_WAIT_SECS, RIVER_PILOT_WAIT_SECS);
  }

  /** No shell; only an explicit message gets a pipe, and the adapter's cwd is inherited. */
  run(
    args: string[],
    wait: boolean,
    input?: string,
  ): { child: ChildProcess; result: Promise<Result> } {
    const cli = [...this.base.args, ...args];
    const child = spawn(this.base.bin, cli, {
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
    child.stdout!.on("data", (s: string) => {
      if (stdout.length < OUTPUT_CAP)
        stdout = stdout.slice(0, OUTPUT_CAP) + s.slice(0, Math.max(0, OUTPUT_CAP - stdout.length));
    });
    child.stderr!.on("data", (s: string) => (stderr = excerpt(stderr + s)));
    const result = new Promise<Result>((resolve, reject) => {
      let error: Error | undefined;
      const timeoutMs = wait
        ? Math.min((this.waitSecs + 30) * 1000, 2_147_000_000)
        : this.commandTimeout;
      const timer = setTimeout(
        () => {
          error = new Error(
            `river-pilot ${args.slice(0, 2).join(" ")} timed out after ${timeoutMs}ms`,
          );
          child.kill("SIGKILL");
        },
        Math.min(timeoutMs, 2_147_000_000),
      );
      timer.unref();
      child.once("error", (cause) => {
        const missing = (cause as NodeJS.ErrnoException).code === "ENOENT";
        error ??= acpError(
          missing
            ? `River Pilot CLI "${this.base.bin}" was not found. Install River Pilot and put its CLI on PATH, or set ${RIVER_PILOT_COMMAND} to the executable. ${cause.message}`
            : `could not launch ${this.base.bin}: ${cause.message}`,
        );
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve({ code, signal, stdout, stderr, stdinError });
      });
    });
    return { child, result };
  }

  async exec(args: string[]): Promise<Json> {
    const r = this.run(args, false);
    const result = await r.result;
    if (result.code !== 0) {
      throw acpError(
        `river-pilot ${args.slice(0, 2).join(" ")} exited ${result.code ?? result.signal}: ${excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic")}`,
      );
    }
    return json(result.stdout, args.join(" "));
  }

  async call(request: Json): Promise<Json> {
    const reply = await this.exec(["call", JSON.stringify(request), "--json"]);
    if (reply.error !== null && reply.error !== undefined) {
      throw acpError(
        `River Pilot refused ${String(request.request)}: ${excerpt(JSON.stringify(reply.error))}`,
      );
    }
    return isObject(reply.result) ? reply.result : reply;
  }
}

export function parseRiverPilotJson(stdout: string): Json {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Json;
  // A stock launcher may print a desktop-launch line before returning JSON.
  // Accept only a complete JSON line, never terminal control output.
  for (const line of trimmed.split("\n")) {
    if (line.trimStart().startsWith("{")) return JSON.parse(line) as Json;
  }
  throw acpError("no JSON object in stdout");
}

function json(stdout: string, args: string): Json {
  try {
    return parseRiverPilotJson(stdout);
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
  const values = session.models.map((m) => ({ value: m.id, name: m.name }));
  if (!session.models.some((m) => m.id === session.model))
    values.unshift({
      value: session.model,
      name: session.model === DEFAULT ? "River Pilot default" : session.model,
    });
  const efforts = new Set(modelEfforts(session, session.model));
  const effortOptions = [...efforts].map((value) => ({ value, name: value }));
  if (!efforts.has(session.effort))
    effortOptions.push({
      value: session.effort,
      name: session.effort === DEFAULT ? "River Pilot default" : session.effort,
    });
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
    .map((m) => ({
      id: text(m.id) ?? "",
      name: text(m.model) ?? text(m.name) ?? (m.id as string),
      efforts: Array.isArray(m.efforts)
        ? m.efforts.filter((e): e is string => typeof e === "string")
        : undefined,
    }))
    .filter((m) => m.id);
}

export class RiverPilotAcp {
  cli: RiverPilotCli;
  sessions = new Map<string, Session>();

  constructor(env = process.env) {
    this.cli = new RiverPilotCli(env);
  }

  initialize(_params: InitializeRequest): InitializeResponse {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "river-pilot-acp", title: "River Pilot", version: VERSION },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
      },
    };
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    if (!params.cwd)
      throw RequestError.invalidParams(
        undefined,
        "An absolute cwd is required to create a River Pilot thread.",
      );
    let models: Model[] = [];
    try {
      const listed = await this.cli.call({ request: "backend", method: "models", params: {} });
      models = choices(listed);
    } catch (error) {
      // An unavailable provider listing must not make an otherwise usable daemon
      // unavailable. Explicit model values are still valid on workflow create.
      process.stderr.write(`river-pilot-acp: could not list models: ${(error as Error).message}\n`);
    }
    const id = randomUUID();
    const input: Json = {
      cwd: params.cwd,
      title: this.cli.env.HERDR_SWARM_RIVER_PILOT_TITLE || "herdr-swarm ACP session",
      newWorktree: false,
    };
    if (this.cli.env.HERDR_SWARM_RIVER_PILOT_MODEL)
      input.model = this.cli.env.HERDR_SWARM_RIVER_PILOT_MODEL;
    if (this.cli.env.HERDR_SWARM_RIVER_PILOT_EFFORT)
      input.effort = this.cli.env.HERDR_SWARM_RIVER_PILOT_EFFORT;
    const created = await this.cli.call({
      request: "workflow",
      // session::Request renames variant fields, not just variants, to camelCase.
      threadId: id,
      operation: "create",
      input,
    });
    const sessionId = threadId(created) ?? text(created.id);
    const model = text(created.model);
    const effort = text(created.effort);
    // Creation resolves both, including the daemon's defaults. That concrete
    // pair makes later set_model calls preserve the untouched setting.
    if (!sessionId || !model || !effort)
      throw acpError(`River Pilot create response for ${id} did not include id, model, and effort`);
    const session: Session = { id: sessionId, cwd: params.cwd, model, effort, models };
    this.sessions.set(sessionId, session);
    // No firstMessage and no workflow act/send: an ACP client always prompts
    // separately. mcpServers stay with that client and the remote thread's own
    // configuration; this adapter never claims to install or proxy MCP servers.
    return { sessionId, configOptions: config(session) };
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
    if (params.configId !== "model" && params.configId !== "effort")
      throw RequestError.invalidParams(
        undefined,
        `Unknown River Pilot config option: ${params.configId}`,
      );
    const options = config(session);
    const option = options.find((o) => o.id === params.configId);
    if (
      typeof params.value !== "string" ||
      !option ||
      option.type !== "select" ||
      !options.some(
        (o) =>
          o.id === params.configId &&
          o.type === "select" &&
          o.options.some((v) => "value" in v && v.value === params.value),
      )
    ) {
      throw RequestError.invalidParams(
        undefined,
        `Unknown value ${params.value} for ${params.configId}`,
      );
    }
    if (session.running)
      throw RequestError.invalidRequest(
        undefined,
        "Change model or effort after the current turn.",
      );
    const model = params.configId === "model" ? params.value : session.model;
    let effort = params.configId === "effort" ? params.value : session.effort;
    if (params.configId === "model") {
      const efforts = modelEfforts(session, model);
      // Like River Pilot's model picker, an explicitly empty list leaves the
      // effort alone: that model takes no effort setting.
      if (!efforts.includes(effort) && efforts.length > 0)
        effort = efforts.includes("medium") ? "medium" : efforts[0]!;
    }
    await this.cli.call({
      request: "act",
      action: { action: "set_model", id: session.id, model, effort, window: 0 },
    });
    session.model = model;
    session.effort = effort;
    return { configOptions: config(session) };
  }

  message(params: PromptRequest): string {
    const prompt = params.prompt
      .filter((p): p is ContentBlock & { type: "text" } => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    if (!prompt.trim())
      throw RequestError.invalidParams(
        undefined,
        "River Pilot ACP accepts a non-empty text prompt.",
      );
    if (params.prompt.some((p) => p.type !== "text"))
      throw RequestError.invalidParams(
        undefined,
        "River Pilot ACP accepts text blocks only; attachments and embedded context are not supported.",
      );
    return prompt;
  }

  async update(client: AgentContext, id: string, value: string): Promise<void> {
    await client.notify(methods.client.session.update, {
      sessionId: id,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } },
    });
  }

  async stopThread(id: string): Promise<void> {
    try {
      await this.cli.exec(["thread", "stop", id, "--json"]);
    } catch (error) {
      process.stderr.write(
        `river-pilot-acp: could not stop thread ${id}: ${excerpt((error as Error).message)}\n`,
      );
    }
  }

  stop(session: Session): Promise<void> {
    // Killing only the waiting CLI leaves the daemon's turn running. Both must
    // happen, including the otherwise-idle cancel an ACP client may send.
    return session.running?.cancel() ?? this.stopThread(session.id);
  }

  cancel(id: string): void {
    void this.stop(this.session(id));
  }

  async prompt(client: AgentContext, params: PromptRequest): Promise<PromptResponse> {
    const session = this.session(params.sessionId);
    if (session.running)
      throw RequestError.invalidRequest(
        undefined,
        "A River Pilot prompt is already running for this session.",
      );
    const message = this.message(params);
    const args = [
      "thread",
      "send",
      session.id,
      "-",
      "--wait",
      "--json",
      "--timeout",
      String(Math.ceil(this.cli.waitSecs)),
    ];
    return this.waitTurn(client, session, args, message);
  }

  async waitTurn(
    client: AgentContext,
    session: Session,
    sendArgs: string[],
    message: string,
  ): Promise<PromptResponse> {
    let child: ChildProcess | undefined;
    let cancelled = false;
    let stopping: Promise<void> | undefined;
    const cancelledResult = async (): Promise<PromptResponse> => {
      // A cancelled ACP response and a follow-up prompt must never overtake
      // the remote stop, regardless of which local operation observed it.
      await stopping;
      return { stopReason: "cancelled" };
    };
    const cancel = (): Promise<void> => {
      cancelled = true;
      child?.kill("SIGTERM");
      stopping ??= this.stopThread(session.id);
      return stopping;
    };
    session.running = { cancel };
    try {
      let args = sendArgs;
      let requestId: string | undefined;
      for (;;) {
        if (cancelled) return cancelledResult();
        const invocation = this.cli.run(args, true, args[1] === "send" ? message : undefined);
        child = invocation.child;
        let result: Result;
        try {
          result = await invocation.result;
        } catch (error) {
          if (cancelled) return cancelledResult();
          throw acpError(
            `${(error as Error).message}; thread ${session.id}${requestId ? ` request ${requestId}` : ""} may still be running. Check ${this.handoffUrl(session.id)}.`,
          );
        } finally {
          child = undefined;
        }
        if (cancelled) return cancelledResult();
        const stdinFailure = result.stdinError
          ? ` Prompt stdin delivery failed: ${result.stdinError}.`
          : "";
        const diagnostic = excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic");
        // Failure codes need no JSON to get their documented, useful diagnosis.
        if (result.code === 69)
          throw acpError(
            `River Pilot is unreachable or too old. Start or upgrade River Pilot, then retry. ${diagnostic}${stdinFailure}`,
          );
        if (result.code === 70)
          throw acpError(
            `River Pilot refused the CLI call (approval or permissions). Allow the daemon connection, then retry. ${diagnostic}${stdinFailure}`,
          );
        // A status cannot turn a partially delivered prompt into a successful
        // turn. Keep the CLI's own output in the error for diagnosis.
        if (result.code === 0 && result.stdinError)
          throw acpError(
            `River Pilot returned success but its prompt stdin write failed: ${result.stdinError}. ${diagnostic}`,
          );
        // Never require or resume from a status when the original prompt was
        // truncated. A launcher can leave only a non-JSON banner on stdout.
        if (result.stdinError)
          throw acpError(
            `river-pilot ${args.slice(0, 3).join(" ")} exited ${result.code ?? result.signal}: ${diagnostic}${stdinFailure}`,
          );
        const status = result.stdout.trim() ? json(result.stdout, args.join(" ")) : {};
        requestId ??= text(status.requestId);
        const id = threadId(status) ?? session.id;
        const detail = `${text(status.outcome) ?? text(status.state) ?? "unknown"}${status.reply ? `: ${status.reply}` : ""}`;
        if (result.code === 0) {
          if (status.state !== "completed" && status.outcome !== "replied")
            throw acpError(`River Pilot returned success without a completed turn: ${detail}`);
          await this.update(
            client,
            session.id,
            text(status.reply)?.trim() || "(River Pilot completed with an empty reply)",
          );
          return { stopReason: "end_turn" };
        }
        if (result.code === 1)
          throw acpError(
            `River Pilot turn ${id}${requestId ? ` request ${requestId}` : ""} failed or stopped (${detail}). ${excerpt(result.stderr.trim())}${stdinFailure}`,
          );
        if (result.code === 3) {
          if (!requestId)
            throw acpError(
              `River Pilot timed out before returning a requestId for ${id}. No prompt was resent; check thread ${id}.`,
            );
          args = [
            "thread",
            "wait",
            id,
            requestId,
            "--json",
            "--timeout",
            String(Math.ceil(this.cli.waitSecs)),
          ];
          continue;
        }
        if (result.code !== 2)
          throw acpError(
            `river-pilot ${args.slice(0, 3).join(" ")} exited ${result.code ?? result.signal}: ${excerpt(result.stderr.trim() || result.stdout.trim() || "no diagnostic")}`,
          );
        let proceed: boolean;
        if (isObject(status.approval))
          proceed = await this.approve(client, session, status.approval);
        else if (isObject(status.question))
          proceed = await this.answer(client, session, status, requestId);
        else
          proceed = await this.handoff(
            client,
            session,
            text(status.question) ??
              text(status.state) ??
              "The thread's queue is paused or needs a human",
            requestId,
          );
        if (cancelled) return cancelledResult();
        if (!proceed) {
          await this.stop(session);
          return { stopReason: "cancelled" };
        }
        if (!requestId)
          throw acpError(
            `River Pilot did not include a requestId for human handoff on ${id}; no prompt was resent. Resolve it at ${this.handoffUrl(id)}.`,
          );
        args = [
          "thread",
          "wait",
          id,
          requestId,
          "--json",
          "--timeout",
          String(Math.ceil(this.cli.waitSecs)),
        ];
      }
    } finally {
      session.running = undefined;
    }
  }

  async permission(
    client: AgentContext,
    session: Session,
    kind: "approval" | "question",
    id: string,
    title: string,
    options: PermissionOption[],
  ): Promise<string | undefined> {
    const response = await client.request(methods.client.session.requestPermission, {
      sessionId: session.id,
      toolCall: {
        toolCallId: `river-pilot-${kind}-${id}`,
        title,
        kind: "other",
        status: "pending",
      },
      options,
    });
    return response.outcome.outcome === "selected" ? response.outcome.optionId : undefined;
  }

  async approve(client: AgentContext, session: Session, approval: Json): Promise<boolean> {
    const id = text(approval.id);
    if (!id) throw acpError("River Pilot returned an approval without an id");
    const title = text(approval.title) ?? `Allow ${text(approval.tool) ?? "this tool"}?`;
    const context = text(approval.context);
    const option = await this.permission(
      client,
      session,
      "approval",
      id,
      title + (context ? `\n\n${context}` : ""),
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
    if (!option) return false;
    // ACP allow_always cannot be invented as a persistent River Pilot approval;
    // only the one-shot daemon operation exists, as its option name makes clear.
    await this.cli.exec([
      "approve",
      session.id,
      "--approval",
      id,
      ...(option === "reject_once" ? ["--deny"] : []),
      "--json",
    ]);
    return true;
  }

  handoffUrl(id: string, question?: string): string {
    return `river-pilot://thread/${encodeURIComponent(id)}${question ? `?question=${encodeURIComponent(question)}` : ""}`;
  }

  async handoff(
    client: AgentContext,
    session: Session,
    body: string,
    requestId?: string,
    id?: string,
  ): Promise<boolean> {
    await this.update(
      client,
      session.id,
      `River Pilot needs a human answer:\n\n${body}\n\nOpen ${this.handoffUrl(session.id, id)} to answer in River Pilot. This prompt will keep waiting${requestId ? ` for request ${requestId}` : ""}.`,
    );
    return true;
  }

  async answer(
    client: AgentContext,
    session: Session,
    status: Json,
    requestId?: string,
  ): Promise<boolean> {
    const question = status.question as Json;
    const id = questionId(status);
    if (!id) throw acpError("River Pilot returned a question without an id");
    const options = Array.isArray(question.options)
      ? question.options.filter((v): v is string => typeof v === "string" && v.length > 0)
      : [];
    const body = `${text(question.question) ?? "Question"}${question.context ? `\n\n${text(question.context)}` : ""}`;
    if (question.multiple || options.length === 0) {
      await this.handoff(
        client,
        session,
        body +
          `\n\nThis ${question.multiple ? "multiple-selection" : "free-text"} question cannot be represented by ACP's single optionId permission response.`,
        requestId,
        id,
      );
      return true;
    }
    const opts: PermissionOption[] = options.map((value, n) => ({
      optionId: `option-${n}`,
      name: value,
      // Generic bypass picks the first allow option, which must be the safe
      // handoff below, never a substantive answer to a question.
      kind: "reject_once",
    }));
    opts.push({
      optionId: "defer",
      name: "Answer in River Pilot (free text)",
      kind: "allow_once",
    });
    const recommended = Array.isArray(question.recommendation)
      ? question.recommendation.join(", ")
      : text(question.recommendation);
    const picked = await this.permission(
      client,
      session,
      "question",
      id,
      body + (recommended ? `\n\nRecommendation: ${recommended}` : ""),
      opts,
    );
    if (!picked) return false;
    if (picked === "defer") {
      await this.handoff(client, session, body, requestId, id);
      return true;
    }
    const selected = opts.find((o) => o.optionId === picked)?.name;
    if (!selected) throw acpError(`Unknown ACP permission option: ${picked}`);
    await this.cli.exec(["answer", session.id, "--question", id, "--choose", selected, "--json"]);
    return true;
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
    .onRequest(methods.agent.session.setConfigOption, ({ params }) =>
      adapter.setConfigOption(params),
    );
  const connection = app.connect(
    ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
  let stopping: Promise<unknown> | undefined;
  const shutdown = (): Promise<unknown> => {
    stopping ??= Promise.allSettled([...adapter.sessions.values()].map((s) => adapter.stop(s)));
    return stopping;
  };
  // A bridge killed without a final cancel must not leave a River Pilot turn
  // running. Both hooks are idempotent with an explicit session/cancel.
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  try {
    await connection.closed;
  } finally {
    process.stdin.off("end", shutdown);
    process.stdin.off("close", shutdown);
    await shutdown().catch((error: unknown) => {
      process.stderr.write(
        `river-pilot-acp: shutdown failed: ${excerpt((error as Error).message)}\n`,
      );
    });
  }
}
