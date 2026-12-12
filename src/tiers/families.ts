/**
 * Which benchmarks are one benchmark. The sources overlap: Terminal-Bench
 * arrives from four of them and in several versions, and a model good at
 * it would be counted fourteen times. Results are merged by family before
 * the fit, so a family is one piece of evidence however many places
 * publish it.
 */

/** A pattern on a benchmark's name (lower case, letters and digits only) and the family it names. */
const STEMS: Array<[RegExp, string]> = [
  [/terminalbench|^tbench/, "terminalbench"],
  [/deepswe/, "deepswe"],
  [/frontierswe/, "frontierswe"],
  [/frontiercode/, "frontiercode"],
  // SWE-rebench is not one of these: its tasks are new each month, which is the point of it.
  [/swerebench/, "swerebench"],
  [/swe(bench|verified|pro|multi)|^swe$/, "swebench"],
  [/cursorbench/, "cursorbench"],
  [/arcagi|arcai/, "arcagi"],
  [/frontiermath/, "frontiermath"],
  [/gpqa/, "gpqa"],
  [/^hle|humanity/, "hle"],
  [/^tau/, "tau"],
  [/osworld/, "osworld"],
  [/mmlu/, "mmlu"],
  [/aime|otis/, "aime"],
  [/livecodebench|^lcb/, "livecodebench"],
  [/gdpval|gdppdf/, "gdpval"],
  [/toolathlon/, "toolathlon"],
  [/simpleqa/, "simpleqa"],
  [/scicode/, "scicode"],
  [/critpt/, "critpt"],
  [/weirdml/, "weirdml"],
  [/mmmu/, "mmmu"],
  [/omniscience/, "omniscience"],
  [/legalagent/, "legalagent"],
  [/spireclimb/, "spireclimb"],
  [/clbench/, "clbench"],
  [/proofbench/, "proofbench"],
  [/programbench/, "programbench"],
  [/vibecode|^vcb/, "vibecode"],
  [/codemigration/, "codemigration"],
  [/chartography/, "chartography"],
  [/officeqa/, "officeqa"],
  [/posttrainbench/, "posttrainbench"],
  [/^hlab|harveylab/, "harveylab"],
  [/mcpatlas/, "mcpatlas"],
  [/browsecomp/, "browsecomp"],
  [/cwebench/, "cwebench"],
  [/jevbench/, "jevbench"],
  [/automationbench/, "automationbench"],
];

/**
 * The family of a benchmark id (`vals:terminal-bench-4`, `benchlm:aaGpqaDiamond`).
 * One on no pattern is its own family, less the source, a publisher's
 * prefix (`aa`, `vals`) and a trailing version.
 */
export function familyOf(bench: string): string {
  // LiveBench's categories are tasks of its own under everyday names: `math` there is not
  // another source's `math500`.
  if (bench.startsWith("livebench:"))
    return `livebench${bench
      .slice(10)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")}`;
  const name = bench
    .slice(bench.indexOf(":") + 1)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^(aa|vals)(?=[a-z])/, "");
  for (const [pattern, family] of STEMS) if (pattern.test(name)) return family;
  return name.replace(/(v?\d+)+$/, "") || name;
}

/** The families where an agent works in a repository or a terminal. */
export const CODING_FAMILIES = new Set([
  "terminalbench",
  "deepswe",
  "cursorbench",
  "frontierswe",
  "frontiercode",
  "swebench",
  "swerebench",
  "mirrorcode",
  "gso",
  "programbench",
  "codemigration",
  "vibecode",
  "srebench",
  "skillsbench",
  "coding",
  "livebenchcoding",
  "livebenchlongagentic",
]);
