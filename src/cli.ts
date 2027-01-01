import path from "node:path";
import { parseArgs } from "node:util";

import { runA2a } from "./a2a.ts";
import { formatAgents, listAgents } from "./agents.ts";
import { runBridge, type Permissions } from "./bridge.ts";
import { parseCtlArgs, runCtl } from "./ctl.ts";
import {
  CASES_DIR,
  evaluate,
  formatCase,
  formatEvaluation,
  labelCase,
  loadCases,
} from "./gsd/corpus.ts";
import { nodeRunner } from "./gsd/io.ts";
import { makeBackend } from "./gsd/triage.ts";
import { runMcp } from "./mcp.ts";
import { isOp, OPS_USAGE, runOp } from "./ops.ts";
import {
  formatLimits,
  formatRunnable,
  formatRuns,
  loadTiers,
  localLimits,
  localOffers,
  pickForSpawn,
  pickHere,
  runnable,
  type LevelArgs,
} from "./levels.ts";
import { requireFolder, runSpawn, shepherdFlags } from "./spawn.ts";
import { formatSwarm, listSwarm } from "./swarm.ts";
import { runTunnel } from "./tunnel.ts";
import { ensureNodeOnPath } from "./paths.ts";
import { listSessions } from "./sessions.ts";
import { runUsage } from "./usage.ts";
import { VERSION } from "./version.ts";
import { errorMessage, positiveNumber } from "./util.ts";

const USAGE = `herdr-swarm ${VERSION}

usage:
  herdr-swarm run <agent> [--resume ID] [--additional-directory DIR] [--cwd DIR] [--permissions bypass|parent] [--task TEXT] [--model VALUE] [--effort VALUE] [--mode ID] [--name NAME] [--no-swarm-tools] [--shepherd [--gsd [--golden [--triage SPEC]]]]
  herdr-swarm agents [--json]
  herdr-swarm sessions <agent> [--cwd DIR] [--all] [--cursor TOKEN] [--json]
  herdr-swarm triage-label [<id> <class>] [--unlabelled] [--cases DIR]     (list the triage cases, or label one)
  herdr-swarm triage-eval --triage SPEC [--cases DIR] [--json]        (score a backend on the labelled cases)
  herdr-swarm ctl <terminal|port> <method> [json-params] [--wait] [--token T]
  herdr-swarm spawn <agent> [--resume ID] [--additional-directory DIR] [--template NAME] [--task TEXT] [--cwd DIR] [--permissions MODE] [--space ID] [--tab ID] [--on MACHINE] [--name NAME] [--model VALUE] [--effort VALUE] [--shepherd [--gsd [--golden [--triage SPEC]]]]
  herdr-swarm spawn [<agent>] --level LEVEL [--avoid MODEL,... [--strict]] [--fast] [--resellers] ...   (the model picked by level: frontier|strong|standard|cheap|weak)
  herdr-swarm models [--level LEVEL [--count N] [--avoid MODEL,... [--strict]] [--fast]] [--agent NAME] [--resellers] [--json]   (what can be run here by level, or picks at one)
  herdr-swarm usage [--json] [--30d]                                (tokens used and quota left by provider, via CodexBar)
  herdr-swarm ls [--json] [--all]
  herdr-swarm prompt|wait|read|cancel|kill|answer|keys|answer-menu|command <terminal> ... [--json]  (prompt --help)
  herdr-swarm config <terminal> [<id|model|effort> <value>] [--json]            (model, effort, mode of a bridge)
  herdr-swarm stop <shepherd> | adopt <shepherd> <terminal> | release <shepherd> <terminal> [--json]
  herdr-swarm tunnel <machine>/<terminal>                             (a loopback port here to a bridge on an ssh machine)
  herdr-swarm mcp
  herdr-swarm a2a start|stop|status|serve|remotes|card|send|task|cancel ... (a2a --help)
`;

/** The shepherd flags of `run` and `spawn`, for `parseArgs`. */
const SHEPHERD_OPTIONS = {
  shepherd: { type: "boolean" },
  gsd: { type: "boolean" },
  golden: { type: "boolean" },
  triage: { type: "string" },
} as const;

/** `--avoid a,b`, `--fast` and `--resellers` as a pick takes them. */
function levelFlags(values: {
  avoid?: string | undefined;
  fast?: boolean | undefined;
  resellers?: boolean | undefined;
  strict?: boolean | undefined;
}): Pick<LevelArgs, "avoid" | "fast" | "resellers" | "strict"> {
  const avoid = (values.avoid ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return {
    ...(avoid.length ? { avoid } : {}),
    ...(values.fast ? { fast: true } : {}),
    ...(values.resellers ? { resellers: true } : {}),
    ...(values.strict ? { strict: true } : {}),
  };
}

function permissions(value: string | undefined): Permissions {
  if (value === undefined || value === "bypass") return "bypass";
  if (value === "parent") return "parent";
  throw new Error(`--permissions must be bypass or parent, not ${value}`);
}

async function main(argv: string[]): Promise<number> {
  ensureNodeOnPath();
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(USAGE);
      return command === undefined ? 1 : 0;
    case "-V":
    case "--version":
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case "run": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        allowNegative: true,
        options: {
          cwd: { type: "string" },
          resume: { type: "string" },
          "additional-directory": { type: "string", multiple: true },
          permissions: { type: "string" },
          task: { type: "string" },
          mode: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          name: { type: "string" },
          "swarm-tools": { type: "boolean" },
          ...SHEPHERD_OPTIONS,
        },
      });
      const agent = positionals[0];
      if (!agent || positionals.length > 1) throw new Error("run takes exactly one agent name");
      if (values.cwd !== undefined) requireFolder({ cwd: values.cwd });
      if (values.resume !== undefined && !values.resume.trim())
        throw new Error("--resume needs a session ID");
      if (values["additional-directory"]?.length && !values.resume)
        throw new Error("--additional-directory requires --resume");
      if (values["additional-directory"]?.some((d) => !path.isAbsolute(d)))
        throw new Error("Additional directories must be absolute");
      const opts = {
        agent,
        cwd: path.resolve(values.cwd ?? process.cwd()),
        permissions: permissions(values.permissions ?? (values.resume ? "parent" : undefined)),
        ...(values.resume ? { resume: values.resume } : {}),
        ...(values["additional-directory"]?.length
          ? { additionalDirectories: values["additional-directory"] }
          : {}),
        ...(values.task !== undefined ? { task: values.task } : {}),
        ...(values.mode !== undefined ? { mode: values.mode } : {}),
        ...(values.model ? { model: values.model } : {}),
        ...(values.effort ? { effort: values.effort } : {}),
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values["swarm-tools"] !== undefined ? { swarmTools: values["swarm-tools"] } : {}),
        ...shepherdFlags(values),
      };
      // The bridge starts the adapters: a `node` on PATH must be one that starts in their folder.
      ensureNodeOnPath(process.env, opts.cwd);
      await runBridge(opts);
      return 0;
    }
    case "sessions": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          cwd: { type: "string" },
          all: { type: "boolean" },
          cursor: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (positionals.length !== 1) throw new Error("sessions takes exactly one agent");
      const cwd = path.resolve(values.cwd ?? process.cwd());
      requireFolder({ cwd });
      ensureNodeOnPath(process.env, cwd);
      const page = await listSessions(positionals[0]!, cwd, values.all === true, values.cursor);
      process.stdout.write(JSON.stringify(page, null, values.json ? 2 : 0) + "\n");
      return 0;
    }
    case "agents": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      const agents = listAgents();
      process.stdout.write(
        values.json ? `${JSON.stringify(agents, null, 2)}\n` : `${formatAgents(agents)}\n`,
      );
      return 0;
    }
    case "triage-label": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { cases: { type: "string" }, unlabelled: { type: "boolean" } },
      });
      const dir = values.cases ?? CASES_DIR;
      if (positionals.length === 2) {
        labelCase(positionals[0]!, positionals[1]!, dir);
        process.stdout.write(`${positionals[0]}: ${positionals[1]}\n`);
        return 0;
      }
      if (positionals.length !== 0) throw new Error("triage-label takes <id> <class>, or nothing");
      const lines = loadCases(dir)
        .filter((r) => !values.unlabelled || r.label === null)
        .map(formatCase);
      process.stdout.write(lines.length ? `${lines.join("\n")}\n` : `no cases in ${dir}\n`);
      return 0;
    }
    case "triage-eval": {
      const { values } = parseArgs({
        args: rest,
        options: {
          triage: { type: "string" },
          cases: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (!values.triage) throw new Error("triage-eval needs --triage SPEC");
      const dir = values.cases ?? CASES_DIR;
      const result = await evaluate(loadCases(dir), makeBackend(values.triage, nodeRunner));
      process.stdout.write(
        values.json
          ? `${JSON.stringify({ cases: dir, ...result }, null, 2)}\n`
          : `${formatEvaluation(result, dir)}\n`,
      );
      return result.score.passes_veto_bar ? 0 : 1;
    }
    case "ctl":
      return runCtl(parseCtlArgs(rest));
    case "mcp":
      if (rest.length > 0) throw new Error("mcp takes no arguments");
      return runMcp();
    case "a2a":
      return runA2a(rest);
    case "tunnel": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      if (positionals.length !== 1)
        throw new Error("tunnel takes exactly one <machine>/<terminal>");
      return runTunnel(positionals[0]!);
    }
    case "ls": {
      const { values } = parseArgs({
        args: rest,
        options: { json: { type: "boolean" }, all: { type: "boolean" } },
      });
      const members = await listSwarm({ all: values.all === true });
      const text = values.json ? JSON.stringify(members, null, 2) : formatSwarm(members);
      if (text) process.stdout.write(`${text}\n`);
      return 0;
    }
    case "usage": {
      const { values } = parseArgs({
        args: rest,
        options: {
          json: { type: "boolean" },
          "30d": { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      });
      if (values.help) {
        process.stdout.write(
          "herdr-swarm usage [--json] [--30d]\nTokens today and since the weekly reset (otherwise the last 7 days), with quota left per provider.\n--30d adds the last 30 days.\n",
        );
        return 0;
      }
      return runUsage(values.json === true, values["30d"] === true);
    }
    case "models": {
      const { values } = parseArgs({
        args: rest,
        options: {
          level: { type: "string" },
          count: { type: "string" },
          avoid: { type: "string" },
          fast: { type: "boolean" },
          resellers: { type: "boolean" },
          strict: { type: "boolean" },
          agent: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (values.level === undefined) {
        if (values.count || values.avoid || values.fast || values.strict)
          throw new Error("--count, --avoid, --strict and --fast go with --level");
        const out = formatLimits(localLimits());
        if (out && !values.json) process.stderr.write(`out of tokens, left out: ${out}\n`);
        const file = loadTiers();
        const rows = runnable(file, localOffers(file), values.resellers === true).filter(
          (row) => !values.agent || row.agent === values.agent,
        );
        process.stdout.write(
          values.json ? `${JSON.stringify(rows, null, 2)}\n` : `${formatRunnable(rows)}\n`,
        );
        return 0;
      }
      let count: number | undefined;
      if (values.count !== undefined) {
        const parsed = positiveNumber("count", values.count, 1);
        if (!Number.isInteger(parsed))
          throw new Error(`--count must be a whole number >= 1, not ${values.count}`);
        count = parsed;
      }
      const picked = pickHere({
        level: values.level,
        ...(count !== undefined ? { count } : {}),
        ...levelFlags(values),
        ...(values.agent ? { agent: values.agent } : {}),
      });
      const { runs, level, ...flags } = picked;
      const out = formatLimits(localLimits());
      if (out && !values.json) process.stderr.write(`out of tokens, left out: ${out}\n`);
      process.stdout.write(
        values.json
          ? `${JSON.stringify({ level, picks: runs, ...flags }, null, 2)}\n`
          : `${formatRuns(runs)}\n`,
      );
      if (!values.json && flags.short)
        process.stderr.write(`${flags.short} fewer than asked: no more models at ${level} here\n`);
      if (!values.json && flags.alikeRepeated)
        process.stderr.write("the unlike models ran out: two of these are alike\n");
      if (!values.json && flags.avoidUnknown.length)
        process.stderr.write(
          `avoid: no model or lab found for ${flags.avoidUnknown.join(", ")}: nothing was avoided for it\n`,
        );
      if (!values.json && flags.avoidIgnored)
        process.stderr.write("only models like one to avoid were left\n");
      return runs.length ? 0 : 1;
    }
    case "spawn": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          task: { type: "string" },
          cwd: { type: "string" },
          resume: { type: "string" },
          "additional-directory": { type: "string", multiple: true },
          permissions: { type: "string" },
          space: { type: "string" },
          tab: { type: "string" },
          on: { type: "string" },
          name: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          template: { type: "string" },
          level: { type: "string" },
          avoid: { type: "string" },
          fast: { type: "boolean" },
          resellers: { type: "boolean" },
          strict: { type: "boolean" },
          ...SHEPHERD_OPTIONS,
        },
      });
      if (positionals.length > 1) throw new Error("spawn takes exactly one agent name");
      let agent = positionals[0];
      if (values.level !== undefined) {
        if (values.resume !== undefined)
          throw new Error("--level cannot be combined with --resume");
        if (values.model || values.effort || values.template !== undefined)
          throw new Error(
            "--level picks the model and the effort: leave out --model, --effort and --template",
          );
        // What the agents offer is known for this machine only.
        if (values.on)
          throw new Error("--level picks among the agents on this machine: leave out --on");
        const pick = pickForSpawn({
          level: values.level,
          ...levelFlags(values),
          ...(agent ? { agent } : {}),
        });
        for (const warning of pick.warnings) process.stderr.write(`warning: ${warning}\n`);
        process.stderr.write(
          `picked at ${pick.level}: ${pick.run.agent} ${pick.run.model}${pick.run.effort ? ` ${pick.run.effort}` : ""}\n`,
        );
        agent = pick.run.agent;
        values.model = pick.run.model;
        if (pick.run.effort) values.effort = pick.run.effort;
      } else if (values.avoid || values.fast || values.resellers || values.strict) {
        throw new Error("--avoid, --strict, --fast and --resellers go with --level");
      }
      if (!agent) throw new Error("spawn takes an agent name, or --level");
      const template = values.template;
      if (template === "") throw new Error("--template needs a name");
      if (values.resume !== undefined && !values.resume.trim())
        throw new Error("--resume needs a session ID");
      if (values.resume && template !== undefined)
        throw new Error("--resume cannot be combined with --template");
      if (values["additional-directory"]?.length && !values.resume)
        throw new Error("--additional-directory requires --resume");
      if (values["additional-directory"]?.some((d) => !path.isAbsolute(d)))
        throw new Error("Additional directories must be absolute");
      // With a template, the shepherd flags are checked once merged with its own.
      const shepherd =
        template !== undefined
          ? {
              ...(values.shepherd ? { shepherd: true } : {}),
              ...(values.gsd ? { gsd: true } : {}),
              ...(values.golden ? { golden: true } : {}),
              ...(values.triage !== undefined ? { triage: values.triage } : {}),
            }
          : shepherdFlags(values);
      return runSpawn({
        agent,
        ...(template !== undefined ? { template } : {}),
        ...(values.resume ? { resume: values.resume } : {}),
        ...(values["additional-directory"]?.length
          ? { additionalDirectories: values["additional-directory"] }
          : {}),
        ...(values.task !== undefined ? { task: values.task } : {}),
        ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
        ...(values.permissions !== undefined
          ? { permissions: permissions(values.permissions) }
          : {}),
        ...(values.space !== undefined ? { space: values.space } : {}),
        ...(values.tab !== undefined ? { tab: values.tab } : {}),
        ...(values.on !== undefined ? { on: values.on } : {}),
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values.model ? { model: values.model } : {}),
        ...(values.effort ? { effort: values.effort } : {}),
        ...shepherd,
      });
    }
    default:
      // The ops: `ops.ts` holds their one list.
      if (isOp(command)) {
        if (rest.includes("--help") || rest.includes("-h")) {
          process.stdout.write(`${OPS_USAGE}\n`);
          return 0;
        }
        return runOp(command, rest);
      }
      process.stderr.write(`unknown command: ${command}\n${USAGE}`);
      return 1;
  }
}

// ACP owns the process's stdio; bypass the ordinary commands and their setup.
if (process.argv[2] === "river-pilot-acp") {
  const { runRiverPilotAcp } = await import("./river-pilot-acp.ts");
  await runRiverPilotAcp();
} else {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`error: ${errorMessage(err)}\n`);
      process.exitCode = 1;
    },
  );
}
