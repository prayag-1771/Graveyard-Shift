// Job: the nine-step workflow that writes, verifies and commits a test for one mutant. SPEC.md section 7.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  ToolRegistry,
  toolStep,
  type AgentWorkflowCheckpoint,
  type JsonObject,
  type ModelProvider,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { AllowanceError } from "../agents/allowance.ts";
import { ladderOf, readWriterRecord, updateWriterRecord } from "../agents/ladder.ts";
import { createModel, fallbackModel, metered, registryOf, spendPolicy, type Refusal } from "../agents/models.ts";
import { ModelQuota, usedUpForMs } from "../agents/quota.ts";
import { omegaWriter, type WriteRequest } from "../agents/omegaWriter.ts";
import { clearOutages, OUTAGE_LIMIT, OutageError, outageDelayMs, readOutages, writeOutages } from "../agents/outage.ts";
import { DeferredError, RateLimitError } from "../agents/rateLimit.ts";
import { findTirion, tirionAsk, tirionWriter, type TirionOptions, type TirionRunOptions } from "../agents/tirionWriter.ts";
import { parseReview, reviewerAgent, type Review } from "../agents/reviewer.ts";
import { tirionReviewer } from "../agents/tirionReviewer.ts";
import { parseProbes, proberAgent, proberQuestion, type ProbeRound } from "../agents/prober.ts";
import { parseTriage, triageAgent, triageTask, type Triage } from "../agents/triage.ts";
import { DEFAULT_WORKERS, modelList, WITNESS_DEFAULTS, type Rung, type UnitConfig } from "../config.ts";
import { moneySpent, readJson, writeJson, type JobHandler, type NightContext } from "../night.ts";
import { jobLabel, mutantOf, unitOf } from "../queue.ts";
import type { WorkQueueItem } from "@future-agi/omega-core/harness-os-process-queue";
import { graveyardPath } from "../state/hashes.ts";
import { failedTests } from "../eval/flakeSweep.ts";
import { changedPaths, commitFile, findCommitByTrailer, git, removeUntracked, resetFile, status } from "../tools/git.ts";
import { applyMutant, restoreMutant } from "../tools/mutantPatch.ts";
import { readEvidence, runProbe, writeEvidence, type Witness } from "../tools/probe.ts";
import { commandLine, mutantKey, type Mutant } from "../engines/engine.ts";
import { pythonOf } from "../engines/mutmut.ts";
import { engineFor } from "../engines/select.ts";
import type { runSingleMutant } from "../engines/stryker.ts";
import { pyBlocks, pyParses } from "../tools/pythonTests.ts";
import { parses, putBack } from "../tools/graveyardFile.ts";
import { runLint } from "../tools/lint.ts";
import { lintAddedTests } from "../tools/testLint.ts";
import { runTests, runUnderEnvs } from "../tools/testRunner.ts";

export const STEPS = ["input", "context", "witness", "triage", "recheck", "write", "verify", "review", "commit"] as const;

const SOURCE_CONTEXT_LINES = 25;
const TEST_HEAD_LINES = 80;
const TEST_TIMEOUT_MS = 5 * 60_000;
const FAILURE_OUTPUT_CHARS = 1500;

export interface KillMutantOptions {
  /** Default to the models named in the config. */
  triageModel?: ModelProvider;
  writerModel?: ModelProvider;
  writerStrongModel?: ModelProvider;
  proberModel?: ModelProvider;
  reviewerModel?: ModelProvider;
  /** Builds the provider of a model named in the config. */
  createModel?: (name: string) => ModelProvider;
  /** How to run the tirion writer. */
  tirion?: TirionOptions;
  /** The single-mutant Stryker run. */
  runMutant?: typeof runSingleMutant;
  /** The first wait after a provider outage; it doubles from there. */
  outageBaseMs?: number;
}

export interface Failure {
  attempt: number;
  reason: string;
  testCode: string;
}

type Verdict =
  /** `by` names the committed tests that already kill the mutant. */
  | { skipped: true; reason: string; by?: string[] }
  | { skipped: false; ok: false; reason: string; testCode: string }
  /** `note` goes into the commit body. */
  | { skipped: false; ok: true; testName: string; bug: string; testCode: string; note?: string; commit?: string };

export { graveyardPath };

export const keyHash = (key: string) => createHash("sha256").update(key).digest("hex");

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

/** The text a report location covers. Lines and columns start at 1; the end column is exclusive. */
export function originalText(source: string, { start, end }: Mutant["location"]): string {
  const lines = source.split(/\r?\n/).slice(start.line - 1, end.line);
  const last = lines.length - 1;
  if (last < 0) return "";
  lines[last] = lines[last]!.slice(0, end.column - 1);
  lines[0] = lines[0]!.slice(start.column - 1);
  return lines.join("\n");
}

export function mutantContext(targetDir: string, unit: UnitConfig, mutant: Mutant, graveyardFile: string, testCommand: string) {
  const source = readFileSync(path.join(targetDir, unit.source), "utf8");
  const first = Math.max(1, mutant.location.start.line - SOURCE_CONTEXT_LINES);
  const sourceLines = source
    .split(/\r?\n/)
    .slice(first - 1, mutant.location.end.line + SOURCE_CONTEXT_LINES)
    .map((line, i) => `${first + i}: ${line}`);
  return {
    file: unit.source,
    line: mutant.location.start.line,
    mutator: mutant.mutatorName,
    source: sourceLines.join("\n"),
    original: originalText(source, mutant.location),
    mutated: mutant.replacement,
    existingTest: readText(path.join(targetDir, unit.tests[0]!)).split(/\r?\n/).slice(0, TEST_HEAD_LINES).join("\n"),
    existingTestFile: unit.tests[0]!,
    graveyardFile,
    testCommand: commandLine(testCommand, [graveyardFile]),
  };
}

/** The task text, the same for both writers. */
export function writerTask(
  context: ReturnType<typeof mutantContext>,
  triage: Triage,
  failures: Failure[],
  witness?: Witness,
): string {
  const { line, mutator } = context;
  const parts = [
    `A bug planted in ${context.file} at line ${line} (${mutator}) is not caught by any test.`,
    `Original:\n${context.original}`,
    `Mutated:\n${context.mutated}`,
    `Source:\n${context.source}`,
    `Start of the existing test file ${context.existingTestFile}:\n${context.existingTest}`,
    `Graveyard file: ${context.graveyardFile}\nTest command: ${context.testCommand}`,
    ...(triage.hint ? [`Hint: ${triage.hint}`] : []),
    ...(witness
      ? [
          `Witness: on \`${witness.case}\` the original gives \`${JSON.stringify(witness.original)}\`, ` +
            `the mutant gives \`${JSON.stringify(witness.mutant)}\``,
        ]
      : []),
    ...failures.map((f) => `Attempt ${f.attempt} failed: ${f.reason}\nIts graveyard file:\n${f.testCode}`),
    [
      "Rules:",
      "- Change only the graveyard file. Never edit source files or existing tests.",
      context.graveyardFile.endsWith(".py")
        ? `- Add exactly one top-level pytest function, test_graveyard_<what it checks>, whose docstring is """graveyard: ${mutator} at L${line} <short description of the bug>""".`
        : `- Add exactly one test(...) block, named "graveyard: ${mutator} at L${line} <short description of the bug>".`,
      "- It must pass on the current code and fail on the mutated line.",
      "- Assert on behaviour (return values, thrown errors), not on implementation details.",
      "- Match the style and imports of the existing test file.",
      "- To run the mutated code, copy what you need to a folder in the system temp folder, outside the repo, and delete it afterwards. Leave nothing in the repo but the graveyard file.",
      "- If you find that no test can catch this mutant, say why in your answer and add no test.",
    ].join("\n"),
  ];
  return parts.join("\n\n");
}

export function testNames(code: string): string[] {
  // A backslash can only start an escape, so there is one way to read a name and no backtracking.
  const python = pyBlocks(code).map((block) => block.name);
  if (python.length > 0) return python;
  return [...code.matchAll(/\b(?:test|it)\(\s*(['"`])(graveyard: (?:\\.|(?!\1|\\).)*)\1/g)].map((match) => match[2]!);
}

/** Whether tonight's branch has commits to the file that the base branch does not. */
async function committedSince(repo: string, baseBranch: string, file: string): Promise<boolean> {
  if ((await git(repo, ["for-each-ref", "--format=%(refname)", `refs/remotes/origin/${baseBranch}`])) === "") return false;
  return (await git(repo, ["log", "--format=%H", `origin/${baseBranch}..HEAD`, "--", file])) !== "";
}

/** The committed tests the recheck step found to kill the mutant, when it did. */
function killedBy(content: string): string[] | undefined {
  try {
    return (JSON.parse(content) as { alreadyKilledBy?: string[] }).alreadyKilledBy;
  } catch {
    return undefined;
  }
}

async function committedText(repo: string, file: string, ref = "HEAD"): Promise<string> {
  if ((await git(repo, ["ls-tree", "--name-only", ref, "--", file])) === "") return "";
  return git(repo, ["show", `${ref}:${file}`]);
}

/** By unit: whether the committed graveyard file with this hash passed the target's linter. */
type LintRecords = Record<string, { hash: string; passed: boolean }>;

const lintRecords = (nightDir: string) => readJson<LintRecords>(path.join(nightDir, "lint.json")) ?? {};

/** A workflow step run by plain code. Its arguments are the previous step's output. */
function step(id: string, run: (args: JsonObject) => Promise<object | string>) {
  const tool: ToolDefinition = {
    name: id,
    description: id,
    inputSchema: { type: "object" },
    execute: async (args) => JSON.parse(JSON.stringify(await run(args))),
  };
  return toolStep(id, tool);
}

export function killMutantJob(options: KillMutantOptions = {}): JobHandler {
  const unpriced = new Set<string>();
  // Read once per night, then kept: per-minute limits last from one job to the next.
  let cached: ModelQuota | undefined;
  const quotaOf = ({ nightDir, log, now }: NightContext) => {
    if (cached?.nightDir !== nightDir) cached = new ModelQuota(nightDir, log, now);
    return cached;
  };
  /** The jobs this process has taken: a checkpoint of any other was left by an earlier process. */
  const taken = new Set<string>();

  const writerFreeAt = (context: NightContext): number => {
    const { config } = context;
    const models = ladderOf(config).flatMap((rung) => {
      if (rung === "tirion") return ["tirion"];
      const role = rung === "omega:writerStrong" ? "writerStrong" : "writer";
      const given = options[`${role}Model`];
      return given ? [given.id] : modelList(config.models[role]!);
    });
    return quotaOf(context).nextFree(models);
  };

  const handler = async (item: WorkQueueItem, context: NightContext): Promise<JsonObject> => {
    const { config, targetDir, nightDir, log, signal } = context;
    const restarted = !taken.has(`${nightDir}\n${item.idempotencyKey}`);
    taken.add(`${nightDir}\n${item.idempotencyKey}`);
    const unit = unitOf(item);
    const mutant = mutantOf(item);
    const label = jobLabel(item);
    const key = mutantKey(mutant);
    const hash = keyHash(key);
    const trailer = `Mutant-Id: ${key}`;
    const { testCommand, verifyEnv } = config.target;
    const graveyardFile = graveyardPath(config.target.graveyardFile, unit);
    const graveyardFiles = new Set(config.units.map((other) => graveyardPath(config.target.graveyardFile, other)));
    const checkpointFile = path.join(nightDir, "checkpoints", `${hash}.json`);
    const attemptsFile = path.join(nightDir, "attempts", `${hash}.json`);
    /** The committed graveyard file a verified test was added to. */
    const verifiedFile = path.join(nightDir, "verified", `${hash}.json`);
    mkdirSync(path.dirname(checkpointFile), { recursive: true });
    mkdirSync(path.dirname(attemptsFile), { recursive: true });
    const failures = () => readJson<Failure[]>(attemptsFile) ?? [];

    // A worker's commit is on its own branch until it is merged, so both are searched.
    const refs = context.worker !== undefined && context.nightBranch ? ["HEAD", context.nightBranch] : [];
    // A kill between the commit and the queue's record of it must not redo the work.
    const committed = await findCommitByTrailer(targetDir, trailer, ...refs);
    if (committed) {
      rmSync(checkpointFile, { force: true });
      // The report needs what the lost result held.
      const bug = (await git(targetDir, ["log", "-1", "--format=%b", committed])).split("\n")[0]!.trim();
      const prefix = `graveyard: ${mutant.mutatorName} at L${mutant.location.start.line}`;
      const testName = testNames(await committedText(targetDir, graveyardFile, committed)).find(
        (name) => name.startsWith(prefix) && name.endsWith(bug),
      );
      const { writer } = readWriterRecord(nightDir, key);
      return { verdict: "killed", commit: committed, bug, testName: testName ?? prefix, ...(writer && { writer }) };
    }

    // One mutant's calls group together in the trace.
    const sessionId = `${context.night}:${key}`;
    const traced = { ...(context.trace && { trace: context.trace }), autoTracing: false };

    const quota = quotaOf(context);
    const free = (name: string) => quota.isFree(name);

    // Set when a step could not finish for a reason that puts the job back on the queue.
    let deferral: DeferredError | undefined;
    const spend = (usd: number) => {
      context.spend(usd);
      updateWriterRecord(nightDir, key, { addUsd: usd });
    };
    type Role = "triage" | "writer" | "writerStrong" | "prober" | "reviewer";
    const namesFor = (role: Role) => {
      const given = options[`${role}Model`];
      return given ? [given.id] : modelList(config.models[role]!);
    };
    const providerFor = (role: Role, name: string) => {
      const provider = options[`${role}Model`] ?? options.createModel?.(name) ?? createModel(name, config.env);
      const price = config.models.prices?.[provider.id];
      if (!price && !unpriced.has(provider.id)) {
        unpriced.add(provider.id);
        log.log("system", `no price for ${provider.id} in models.prices: its spend is not counted, runs are capped by tokens`);
      }
      return { name, model: metered(provider, price, spend) };
    };

    /** Runs an agent on the role's models. Undefined when none of them was free for it. */
    const onModels = async <T>(
      role: Role,
      names: string[],
      use: (model: ModelProvider, budget: ReturnType<typeof spendPolicy>) => Promise<T>,
    ): Promise<T | undefined> => {
      let why = undefined as Refusal;
      const entries = names.map((name) => providerFor(role, name));
      const model = fallbackModel(entries, quota, role, (reason) => (why = reason));
      const remaining = context.budgetUsd - moneySpent(nightDir);
      try {
        return await use(model, spendPolicy(model, config.models.prices?.[model.id], remaining));
      } catch (error) {
        if (why === "limited") return undefined;
        deferral = why;
        throw error;
      }
    };

    const tirionOptions: TirionRunOptions = {
      ...options.tirion,
      now: context.now,
      onSession: (sessionId) => log.log("hunter", `tirion session ${sessionId} for ${label}`, { key, sessionId }),
      onCost: ({ estimatedUsd, coveredUsd }) => {
        const counted = Math.max(0, estimatedUsd - coveredUsd);
        if (counted > 0) context.spend(counted);
        const covered = Math.min(coveredUsd, estimatedUsd);
        updateWriterRecord(nightDir, key, { addUsd: estimatedUsd, addCoveredUsd: covered });
      },
    };
    /** As onModels, for Tirion, which is its own provider. */
    const onTirion = async <T>(role: Role, roleModels: string[], use: () => Promise<T>): Promise<T | undefined> => {
      quota.called("tirion");
      try {
        return await use();
      } catch (error) {
        if (error instanceof AllowanceError) {
          quota.useUp("tirion", error.until, "allowance", role, roleModels);
          return undefined;
        }
        if (error instanceof RateLimitError) {
          quota.takeOut("tirion", error.retryInMs, usedUpForMs(error.cause), role, roleModels);
          return undefined;
        }
        deferral = error instanceof DeferredError ? error : undefined;
        throw error;
      }
    };

    const describe = () => mutantContext(targetDir, unit, mutant, graveyardFile, testCommand);

    const witnessSettings = config.witness ?? WITNESS_DEFAULTS;
    const probing = options.proberModel !== undefined || config.models.prober !== undefined;
    const history: ProbeRound[] = [];

    /** One round of probe cases. False when there is no point in another: a witness, or no model. */
    const probeRound = async (triageSays?: string): Promise<boolean> => {
        const { timeoutMs } = witnessSettings;
        const aim = triageSays && `Triage calls this mutant equivalent: ${triageSays} Aim the cases at what it says the mutant changes.`;
        const question = proberQuestion({ ...describe(), ...(aim && { triage: aim }) }, history);
        const reply = await onModels("prober", namesFor("prober"), async (model, spendBudget) => {
          // Spend is counted in generate(), so calls must not stream.
          const runtime = new OmegaRuntime({ ...traced, providers: registryOf(model), spendBudget, streaming: "off" });
          return String((await runtime.run(proberAgent(model.id, unit.source.endsWith(".py")).spec, { input: question, sessionId })).content);
        });
        if (reply === undefined) {
          log.log("hunter", `witness search skipped for ${label}: no model free`, { key });
          return false;
        }
        let probes: ReturnType<typeof parseProbes>;
        try {
          probes = parseProbes(reply);
        } catch (error) {
          history.push({ cases: [], error: (error as Error).message });
          return true;
        }
        const env = verifyEnv[0]!;
        const where = { targetDir, nightDir, worker: context.worker };
        const outcome = await runProbe({ ...where, unit, mutant, key, testCommand, env, timeoutMs, ...probes });
        // A probe that Ctrl+C ended says nothing, and the step must run again.
        signal?.throwIfAborted();
        if ("error" in outcome) {
          history.push({ cases: probes.cases, error: outcome.error });
          return true;
        }
        const compared = (readEvidence(nightDir, key).cases ?? 0) + probes.cases.length;
        if (outcome.witness) {
          writeEvidence(nightDir, key, { witness: outcome.witness, cases: compared });
          log.log("hunter", `witness for ${label}: ${outcome.witness.case}`, { key, witness: outcome.witness });
          return false;
        }
        history.push({ cases: probes.cases, results: outcome.results });
        writeEvidence(nightDir, key, { cases: compared });
        return true;
    };

    /** Looks for an input that tells the mutant from the original. It is off without a prober. */
    const search = async () => {
      writeEvidence(nightDir, key);
      history.length = 0;
      for (let round = 1; probing && round <= witnessSettings.rounds; round++) {
        if (!(await probeRound())) break;
      }
      return { found: readEvidence(nightDir, key).witness !== undefined };
    };

    const witnessed = () => JSON.stringify({ verdict: "killable", reason: "a probe case tells them apart", hint: "" });

    /** Triage's answer, unless it says equivalent on too little evidence: then a test is tried. */
    const weigh = async (reply: string): Promise<string> => {
      const decision = parseTriage(reply);
      if (decision.verdict !== "equivalent" || !probing) return reply;
      const enough = () => (readEvidence(nightDir, key).cases ?? 0) >= witnessSettings.minCases;
      if (!enough()) await probeRound(decision.reason);
      if (readEvidence(nightDir, key).witness) return witnessed();
      if (enough()) return reply;
      const cases = readEvidence(nightDir, key).cases ?? 0;
      log.log("triage", `not enough evidence for equivalent (${cases} probe cases); trying to write a test`, { key, label });
      const hint = `Triage called this mutant equivalent, without enough evidence: ${decision.reason}`;
      return JSON.stringify({ verdict: "killable", reason: "not enough evidence for equivalent", hint });
    };

    const noDifference = (cases: number) => `${cases} probe cases found no difference`;

    /** The first free model's answer. With none free it is skipped: it saves work, it is not a gate. */
    const decide = async (): Promise<string> => {
      const { witness, cases } = readEvidence(nightDir, key);
      if (witness) return witnessed();
      const names = namesFor("triage");
      for (const name of names.filter(free)) {
        const question = JSON.stringify({ ...describe(), ...(cases && { probe: noDifference(cases) }) });
        const reply =
          name === "tirion"
            ? await onTirion("triage", names, async () => {
                const request = { task: triageTask(question), targetDir };
                return (await tirionAsk(request, config, tirionOptions)).finalText;
              })
            : await onModels("triage", [name], async (model, spendBudget) => {
                // Spend is counted in generate(), so calls must not stream.
                const runtime = new OmegaRuntime({ ...traced, providers: registryOf(model), spendBudget, streaming: "off" });
                return String((await runtime.run(triageAgent(model.id).spec, { input: question, sessionId })).content);
              });
        if (reply !== undefined) return weigh(reply);
      }
      // Once its allowance is gone, tirion is as good as not in the list.
      if (names.includes("tirion") && !quota.isUsedUp("tirion")) {
        deferral = quota.deferral(names);
        throw deferral;
      }
      log.log("triage", `triage skipped for ${label}: no model free`, { key });
      return JSON.stringify({ verdict: "killable", reason: "no model free", hint: "" });
    };

    const roleOf = (rung: Rung): Role => (rung === "omega:writerStrong" ? "writerStrong" : "writer");
    const rungModels = (rung: Rung) => (rung === "tirion" ? ["tirion"] : namesFor(roleOf(rung)));

    /** Runs Stryker (or mutmut) on this mutant alone, with only the graveyard file. */
    const runAlone = async () => {
      const dir = path.join(nightDir, "stryker");
      mkdirSync(dir, { recursive: true });
      // One report per unit is kept, the last. A worker writes its own first: the supervisor may
      // be scanning the unit again at the same time.
      const report = path.join(dir, `${unit.name}.json`);
      const reportPath = context.worker === undefined ? report : path.join(dir, `mutant-${hash}.report.json`);
      const engine = engineFor(config.target);
      const runOne: typeof runSingleMutant =
        options.runMutant ??
        (({ strykerBin: bin, ...opts }) =>
          engine.runOne({ dir: targetDir, config: config.target }, unit, opts.mutant, opts.graveyardFile, { ...opts, bin }));
      const status = await runOne({
        targetDir,
        configPath: path.join(dir, `mutant-${hash}.config.json`),
        reportPath,
        testCommand,
        // The workers verify side by side, so they share the cores.
        concurrency: Math.max(1, Math.floor(config.stryker.concurrency / (config.workers ?? DEFAULT_WORKERS))),
        mutantTimeoutMs: config.stryker.timeoutMs,
        runTimeoutMs: config.stryker.unitTimeoutMinutes * 60_000,
        mutant,
        graveyardFile,
      });
      if (reportPath !== report && existsSync(reportPath)) renameSync(reportPath, report);
      return { status, reporter: engine.name === "mutmut" ? "mutmut" : "Stryker" };
    };

    /** The committed tests that fail on the mutant; all of them when the output does not say. */
    const killers = async (): Promise<string[]> => {
      const code = readText(path.join(targetDir, graveyardFile));
      await applyMutant(targetDir, nightDir, mutant, key, context.worker);
      try {
        // Python would take a cached .pyc for the patched source.
        const fresh = { PYTHONDONTWRITEBYTECODE: "1", PYTHONPYCACHEPREFIX: path.resolve(nightDir, "pycache", hash) };
        const env = { ...verifyEnv[0], ...(graveyardFile.endsWith(".py") && fresh) };
        const run = await runTests({ cwd: targetDir, testCommand, tests: [graveyardFile], env, timeoutMs: TEST_TIMEOUT_MS });
        const failed = failedTests(code, run.output).filter((name) => name !== null);
        return failed.length > 0 ? failed : testNames(code);
      } finally {
        await restoreMutant(targetDir, nightDir, context.worker);
      }
    };

    /** Step 3a: a test committed since the unit was scanned may already kill the mutant. */
    const recheck = async (args: JsonObject) => {
      const decision = parseTriage(String(args.content));
      const passed = JSON.stringify(decision);
      if (decision.verdict === "equivalent") return passed;
      await resetFile(targetDir, graveyardFile);
      if (!(await committedSince(targetDir, config.target.baseBranch, graveyardFile))) return passed;
      try {
        const { status } = await runAlone();
        signal?.throwIfAborted();
        return status === "Killed" ? JSON.stringify({ alreadyKilledBy: await killers() }) : passed;
      } catch (error) {
        signal?.throwIfAborted();
        // The check only saves work: without it the writer gets the mutant.
        log.log("hunter", `could not check ${label} against tonight's tests: ${(error as Error).message}`, { key });
        return passed;
      }
    };

    /**
     * Runs the target's linter on the graveyard file as committed, once per version. A file that
     * already fails is not the writer's fault, so verify does not lint it.
     */
    const lintCommitted = async () => {
      const { lintCommand } = config.target;
      if (lintCommand === undefined) return;
      await resetFile(targetDir, graveyardFile);
      const committed = await committedText(targetDir, graveyardFile);
      const hashOfFile = keyHash(committed);
      if (committed === "" || lintRecords(nightDir)[unit.name]?.hash === hashOfFile) return;
      const { passed } = await runLint(targetDir, lintCommand, graveyardFile, TEST_TIMEOUT_MS);
      // A run that Ctrl+C ended says nothing about the file.
      signal?.throwIfAborted();
      // No await from here to the write: the other workers keep their records in the same file.
      const records = lintRecords(nightDir);
      if (!passed && records[unit.name]?.passed !== false) {
        log.log("hunter", `not linting ${graveyardFile}: it fails lint as committed`, { key, unit: unit.name });
      }
      writeJson(path.join(nightDir, "lint.json"), { ...records, [unit.name]: { hash: hashOfFile, passed } });
    };

    const write = async (args: JsonObject) => {
      const by = killedBy(String(args.content));
      if (by) return { skipped: true, reason: "already killed", by };
      const decision = parseTriage(String(args.content));
      if (decision.verdict === "equivalent") return { skipped: true, reason: decision.reason };
      const request: WriteRequest = {
        task: writerTask(describe(), decision, failures(), readEvidence(nightDir, key).witness),
        targetDir,
        graveyardFile,
        testCommand,
        existingTestFile: unit.tests[0]!,
      };
      await lintCommitted();
      const attempt = item.attempts + 1;
      const ladder = ladderOf(config);
      const all = ladder.flatMap(rungModels);
      // This attempt's rung, or the next one that has a free model. A skipped rung costs no attempt.
      const start = Math.min(attempt, ladder.length) - 1;
      for (const rung of [...ladder.slice(start), ...ladder.slice(0, start)]) {
        const names = rungModels(rung);
        if (!names.some(free)) {
          const skip = `skipping writer ${rung} for ${label}: no model free`;
          if (quota.firstSkip(rung, names)) log.log("hunter", skip, { key, writer: rung });
          else log.note("hunter", skip, { key, writer: rung });
          continue;
        }
        await resetFile(targetDir, graveyardFile);
        updateWriterRecord(nightDir, key, { writer: rung });
        log.log("hunter", `attempt ${attempt} for ${label}: writer ${rung}`, { key, writer: rung });
        const written =
          rung === "tirion"
            ? await onTirion("writer", all, async () => {
                const run = await tirionWriter(request, config, tirionOptions);
                log.log("hunter", `tirion ${run.status} for ${label}`, { key, finalText: run.finalText, usage: run.usage });
                return run.finalText;
              })
            : await onModels(roleOf(rung), names, (model, spendBudget) =>
                omegaWriter(request, model, spendBudget, { trace: context.trace, sessionId }),
              );
        if (written !== undefined) return { skipped: false, reason: decision.reason, answer: written };
      }
      deferral = quota.deferral(all);
      throw deferral;
    };

    const verify = async (args: JsonObject): Promise<Verdict> => {
      const written = args.content as unknown as { skipped: boolean; reason: string; by?: string[]; answer?: string };
      if (written.skipped) return { skipped: true, reason: written.reason, ...(written.by && { by: written.by }) };
      const file = path.join(targetDir, graveyardFile);
      let testCode = readText(file);
      const fail = (reason: string): Verdict => ({ skipped: false, ok: false, reason, testCode });

      /** Undoes every change but the graveyard file's and returns the files that may not change. */
      const undoOthers = async (): Promise<string[]> => {
        // Stryker's own leftovers are not the writer's work.
        const theirs = (p: string) => p !== graveyardFile && !p.startsWith(".stryker-tmp/");
        // New untracked paths are a writer's scratch copies. Removed first, so that no link is
        // left for the restoring below to write through.
        const untracked = (await status(targetDir)).filter((e) => e.index === "?" && theirs(e.path) && !graveyardFiles.has(e.path));
        const removed = await removeUntracked(targetDir, untracked.map((e) => e.path), graveyardFiles);
        if (removed.length > 0) {
          log.log("hunter", `removed ${removed.length} scratch path(s) the writer left`, { key, label, paths: removed });
        }
        const changed = (await changedPaths(targetDir)).filter(theirs);
        for (const other of changed) await resetFile(targetDir, other);
        // Another unit's graveyard file is allowed to differ, but nothing unverified is kept.
        return changed.filter((p) => !graveyardFiles.has(p));
      };
      const touched = await undoOthers();
      if (touched.length > 0) return fail(`writer touched ${touched.join(", ")}`);

      const before = await committedText(targetDir, graveyardFile);
      if (testCode === "" || testCode === before) {
        const answer = (written.answer ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
        return fail(answer ? `writer added no test: ${answer}` : "writer added no test");
      }
      const restored = putBack(before, testCode);
      if (restored.dropped.length > 0) {
        const scratch = path.join(nightDir, `parse-${hash}`);
        const readable = graveyardFile.endsWith(".py")
          ? await pyParses(restored.code, scratch, pythonOf(testCommand))
          : await parses(restored.code, scratch, /\.[cm]?tsx?$/.test(graveyardFile));
        if (!readable) {
          return fail(`writer removed an earlier test: ${restored.dropped.join(", ")}`);
        }
        testCode = restored.code;
        writeFileSync(file, testCode);
        log.log("hunter", `put back ${restored.dropped.length} earlier test(s) the writer dropped`, {
          key,
          tests: restored.dropped,
        });
      }

      const { lintCommand, lintFixCommand } = config.target;
      const record = lintRecords(nightDir)[unit.name];
      if (lintCommand !== undefined && !(record?.hash === keyHash(before) && !record.passed)) {
        if (lintFixCommand !== undefined) {
          // Its exit code does not matter: lintCommand judges what it leaves.
          await runLint(targetDir, lintFixCommand, graveyardFile, TEST_TIMEOUT_MS);
          signal?.throwIfAborted();
          testCode = readText(file);
          const fixed = await undoOthers();
          if (fixed.length > 0) return fail(`writer touched ${fixed.join(", ")}`);
        }
        const linted = await runLint(targetDir, lintCommand, graveyardFile, TEST_TIMEOUT_MS);
        signal?.throwIfAborted();
        if (!linted.passed) return fail(`lint: ${linted.output}`);
      }
      const names = testNames(testCode);

      const runs = await runUnderEnvs(
        { cwd: targetDir, testCommand, tests: [graveyardFile], timeoutMs: TEST_TIMEOUT_MS },
        verifyEnv,
      );
      if (!runs.passed) {
        const output = runs.runs.find((run) => !run.passed)?.output.slice(-FAILURE_OUTPUT_CHARS) ?? "";
        return fail(`the test passed ${runs.passedRuns}/${runs.totalRuns} runs on the original code:\n${output}`);
      }

      const existingTest = readText(path.join(targetDir, unit.tests[0]!));
      const lint = lintAddedTests(before, testCode, { existingTest, clockNames: [config.target.name, "moment"] });
      if (lint !== undefined) return fail(lint);

      const { status: judged, reporter } = await runAlone();
      mkdirSync(path.dirname(verifiedFile), { recursive: true });
      writeJson(verifiedFile, { base: keyHash(before) });
      if (judged !== "Killed") return fail(`${reporter} reports the mutant as ${judged ?? "not found"}, not Killed`);

      const testName = names.find((name) => !testNames(before).includes(name)) ?? "";
      const described = testName.replace(/^graveyard: \S+ at L\d+\s*/, "");
      const bug = described || `the change at line ${mutant.location.start.line} of ${unit.source} now fails a test`;
      return { skipped: false, ok: true, testName, bug, testCode };
    };

    /**
     * A test an Omega writer wrote goes to Tirion, or to the Omega reviewer when Tirion is not to be
     * had; a test Tirion wrote goes to the Omega reviewer. With none free, lint has already decided.
     */
    const review = async (args: JsonObject): Promise<Verdict> => {
      const verdict = args.content as unknown as Verdict;
      if (verdict.skipped || !verdict.ok) return verdict;
      // A deferral resets the graveyard file, and Tirion reads it from disk.
      writeFileSync(path.join(targetDir, graveyardFile), verdict.testCode);

      const omega = options.reviewerModel || config.models.reviewer !== undefined ? namesFor("reviewer") : [];
      const tirion =
        readWriterRecord(nightDir, key).writer !== "tirion" &&
        (options.tirion?.command ?? findTirion(config.env)) !== undefined &&
        quota.isFree("tirion");
      const { file, line, mutator, original, mutated, existingTest, existingTestFile } = describe();
      const { witness } = readEvidence(nightDir, key);
      const question = JSON.stringify({
        testName: verdict.testName,
        graveyardFile,
        test: verdict.testCode,
        mutant: { file, line, mutator, original, mutated },
        ...(witness && { witness }),
        existingTestFile,
        existingTest,
      });

      const askTirion = () =>
        onTirion("reviewer", ["tirion", ...omega], async () => {
          const request = { question, graveyardFile, targetDir };
          return (await tirionReviewer(request, config, tirionOptions)).finalText;
        });
      const askOmega = (names: string[]) =>
        onModels("reviewer", names, async (model, spendBudget) => {
          // Spend is counted in generate(), so calls must not stream.
          const runtime = new OmegaRuntime({ ...traced, providers: registryOf(model), spendBudget, streaming: "off" });
          try {
            return String((await runtime.run(reviewerAgent(model.id).spec, { input: question, sessionId })).content);
          } catch (error) {
            // Omega fails a run that answered nothing; here that is an unreadable answer.
            if (/no user-visible content/i.test((error as Error).message)) return "";
            throw error;
          }
        });

      let answer: Review | undefined;
      /** Those that answered, but not with a verdict. */
      const unreadable: string[] = [];
      /** Each gets a second try before the next is asked. */
      const askTwice = async (name: () => string, ask: () => Promise<string | undefined>, again = ask) => {
        for (const each of [ask, again]) {
          const reply = await each();
          if (reply === undefined) return;
          answer = parseReview(reply);
          if (answer) return;
          if (!unreadable.includes(name())) unreadable.push(name());
          log.log("hunter", `unreadable review of ${label} from ${name()}`, { key, reply: reply.slice(0, 500) });
        }
      };
      const tirionTurn = () => askTwice(() => "tirion", askTirion);
      const omegaTurns = async () => {
        let rest = omega;
        while (!answer && rest.some(free)) {
          // A model that could not be used is no longer free, so afterwards this is the one that answered.
          const name = () => rest.find(free) ?? rest[0]!;
          let used = name();
          await askTwice(
            () => used,
            async () => {
              const reply = await askOmega(rest);
              used = name();
              return reply;
            },
            () => askOmega([used]),
          );
          rest = rest.slice(rest.indexOf(used) + 1);
        }
      };

      if (tirion) await tirionTurn();
      if (!answer) await omegaTurns();
      // A test Tirion wrote goes back to it only when no Omega reviewer could be understood.
      if (!answer && !tirion && unreadable.length > 0 && readWriterRecord(nightDir, key).writer === "tirion") {
        if ((options.tirion?.command ?? findTirion(config.env)) !== undefined && quota.isFree("tirion")) await tirionTurn();
      }
      if (!answer) {
        const skipped = unreadable.length > 0 ? `no readable verdict from ${unreadable.join(", ")}` : "no reviewer free";
        log.log("hunter", `review skipped for ${label}: ${skipped}`, { key });
        return { ...verdict, note: `Review: skipped (${skipped})` };
      }
      log.log("hunter", `review of ${label}: ${answer.verdict}`, { key, review: answer });
      if (answer.verdict === "approve") return verdict;
      // One line, so that nothing in it can pass for a Mutant-Id trailer of the commit.
      const notes = answer.notes.replace(/\s+/g, " ").trim();
      if (item.attempts >= item.maxAttempts && answer.sonarIssues.length === 0) {
        return { ...verdict, note: `Reviewer notes: ${notes}` };
      }
      const issues = answer.sonarIssues.map((issue) => (typeof issue === "string" ? issue : JSON.stringify(issue)));
      const reason = `reviewer: ${notes}${issues.length > 0 ? ` (SonarQube: ${issues.join("; ")})` : ""}`;
      return { skipped: false, ok: false, reason, testCode: verdict.testCode };
    };

    const commit = async (args: JsonObject): Promise<Verdict> => {
      const verdict = args.content as unknown as Verdict;
      if (verdict.skipped || !verdict.ok) return verdict;
      const message =
        `test(${unit.name}): kill ${mutant.mutatorName} mutant at L${mutant.location.start.line}\n\n` +
        `${verdict.bug}\n\n${verdict.note ? `${verdict.note}\n\n` : ""}${trailer}\n`;
      writeFileSync(path.join(targetDir, graveyardFile), verdict.testCode);
      const hashOfCommit = (await findCommitByTrailer(targetDir, trailer, ...refs)) ?? (await commitFile(targetDir, graveyardFile, message));
      return { ...verdict, commit: hashOfCommit };
    };

    const definition = defineWorkflow({
      id: "kill-mutant",
      name: "Kill one mutant",
      steps: [
        inputStep("input"),
        step("context", async () => describe()),
        step("witness", search),
        // Code no test runs cannot be equivalent in any way that matters: it needs a test.
        mutant.status === "NoCoverage"
          ? step("triage", async () => JSON.stringify({ verdict: "killable", reason: "no test covers it", hint: "" }))
          : step("triage", decide),
        step("recheck", recheck),
        step("write", write),
        step("verify", verify),
        step("review", review),
        step("commit", commit),
        outputStep("result"),
      ],
    });
    const tools = new ToolRegistry();
    for (const tool of definition.tools) tools.register(tool);
    /** Tells the dashboard which step is starting. */
    const noteStep = (id: string | undefined) => {
      const index = STEPS.indexOf(id as (typeof STEPS)[number]);
      if (index < 0) return;
      const detail = { event: "step", worker: context.worker, label, step: index + 1, of: STEPS.length, name: id };
      log.note("hunter", `step ${index + 1} of ${STEPS.length} (${id}) for ${label}`, detail);
    };
    const runner = new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ ...traced, tools }),
      // Every step is safe to run again after a kill, so no tool journal is kept.
      journal: false,
      onEvent: (event) => {
        // Only completed steps: a failed run's last checkpoint must not replace the one to resume from.
        if (event.kind === "workflow.checkpointed" && event.checkpoint?.phase === "after_superstep") {
          writeJson(checkpointFile, { ...event.checkpoint, steps: STEPS });
          // A whole step got through, so the outages before it were not in a row with later ones.
          clearOutages(nightDir, key);
          noteStep(event.checkpoint.nextNodeIds[0]);
        }
      },
    });

    const input = {
      input: JSON.parse(JSON.stringify({ unit, mutant, attempt: item.attempts + 1, previousFailures: failures() })),
      sessionId,
      ...(signal && { drain: signal }),
    };
    const saved = readJson<AgentWorkflowCheckpoint & { steps?: string[] }>(checkpointFile);
    // A checkpoint with nothing left to run belongs to an attempt that is over. One of other steps
    // is of another graph; starting over repeats only what is safe to repeat.
    const current = saved?.steps?.join() === STEPS.join();
    let resumable = saved && saved.nextNodeIds.length > 0 && current ? saved : undefined;
    // A verified test is the whole file: if another test was committed to it since, start over.
    if (resumable && ["review", "commit"].includes(resumable.nextNodeIds[0]!)) {
      const base = keyHash(await committedText(targetDir, graveyardFile));
      if (readJson<{ base: string }>(verifiedFile)?.base !== base) resumable = undefined;
    }
    if (resumable) {
      const next = STEPS.indexOf(resumable.nextNodeIds[0] as (typeof STEPS)[number]);
      const again = `picked up again from step ${next + 1} of ${STEPS.length} (${STEPS[next]}) for ${label}`;
      // The readable log says it only after a restart, not after a wait or an outage.
      if (next >= 0 && restarted) log.log("system", again);
      else if (next >= 0) log.note("system", again, { key: item.idempotencyKey });
    }

    /** Ends an attempt that failed; the next one starts over. */
    const discard = async () => {
      clearOutages(nightDir, key);
      await resetFile(targetDir, graveyardFile);
      rmSync(checkpointFile, { force: true });
    };
    let result: Verdict;
    noteStep(resumable ? resumable.nextNodeIds[0] : STEPS[0]);
    try {
      const run = resumable
        ? await runner.resume(definition.workflow, input, { checkpoint: resumable })
        : await runner.run(definition.workflow, input);
      if (run.status !== "succeeded") {
        const error = run.steps.find((s) => s.error)?.error ?? run.statusReason ?? run.status;
        throw new Error(error);
      }
      result = (run.output as unknown as { content: Verdict }).content;
    } catch (error) {
      let failure = error;
      let wait = deferral;
      if (deferral instanceof OutageError && !signal?.aborted) {
        const count = readOutages(nightDir, key) + 1;
        if (count < OUTAGE_LIMIT) {
          writeOutages(nightDir, key, count);
          wait = new OutageError(deferral.model, outageDelayMs(count, options.outageBaseMs));
        } else {
          wait = undefined;
          failure = new Error("provider unavailable");
        }
      }
      if (wait) {
        // The checkpoint stays, so the deferred job does not repeat the calls that succeeded.
        await resetFile(targetDir, graveyardFile);
        throw wait;
      }
      // After Ctrl+C the checkpoint and the test are kept for the next start.
      if (!signal?.aborted) await discard();
      throw failure;
    }

    if (result.skipped && result.by) {
      rmSync(checkpointFile, { force: true });
      const by = result.by.join(", ");
      log.log("hunter", `already killed by tonight's tests: ${by}`, { key, label, by: result.by });
      return { verdict: "killed", by: result.by, testName: by, bug: "already killed by tonight's tests" };
    }
    if (result.skipped) {
      rmSync(checkpointFile, { force: true });
      const { cases } = readEvidence(nightDir, key);
      log.log("triage", `equivalent ${label}: ${result.reason}${cases ? ` (${noDifference(cases)})` : ""}`, { key });
      return { verdict: "equivalent", reason: result.reason };
    }
    if (!result.ok) {
      if (!signal?.aborted) {
        const attempt = item.attempts + 1;
        const earlier = failures().filter((f) => f.attempt !== attempt);
        writeJson(attemptsFile, [...earlier, { attempt, reason: result.reason, testCode: result.testCode }]);
        await discard();
      }
      throw new Error(result.reason);
    }
    rmSync(checkpointFile, { force: true });
    const passes = `${verifyEnv.length}/${verifyEnv.length}`;
    log.log("hunter", `killed ${label} (test passes ${passes})`, { key, commit: result.commit });
    const { writer, costUsd } = readWriterRecord(nightDir, key);
    const killed = { verdict: "killed", commit: result.commit!, testName: result.testName, bug: result.bug };
    return { ...killed, ...(writer && { writer }), costUsd };
  };
  return Object.assign(handler, { writerFreeAt });
}
