# Build prompts for Tirion

Graveyard Shift is built by Tirion in seven phases, one prompt each. Each phase ends green
(`npm test` and `npm run typecheck`) before the next starts.

Run a phase in Tirion Desktop (paste the prompt), or headless from the repo root:

```powershell
tirion --cd . --mode build --access workspace --prompt-permission-mode auto-approve-ask --prompt "<phase prompt>"
```

Rules for every phase, repeated in each prompt:
- `SPEC.md` is the source of truth. Do not edit it. If it is wrong or unclear, stop and say so.
- Write all code yourself, from the spec and the Omega docs. Do not copy code from other repositories.
- Do not commit or push. A human reviews and commits each phase.
- Never write secrets into any file. They come from `.env` or the environment.

---

## Phase 0: scaffold

```text
Read SPEC.md in full. Then build phase 0 of Graveyard Shift: the project skeleton.

1. package.json: name "graveyard-shift", private, "type": "module", engines node >=22.18,
   dependency @future-agi/omega-core@^1.9.0, dev dependencies typescript and @types/node.
   Scripts: "start" (node src/cli.ts), "typecheck" (tsc --noEmit), "test" (node --test with the
   spec reporter over test/**/*.test.ts), "test:coverage" (the same, plus Node's built-in coverage
   with an lcov reporter writing coverage/lcov.info; see SPEC.md section 4).
2. tsconfig.json as SPEC.md section 4 says.
3. src/config.ts: load graveyard.config.json and .env (a small parser of your own: KEY=VALUE
   lines, # comments, no dependency), merge with process.env (environment wins), and validate
   every field the spec uses with clear errors. Export typed config.
4. src/log.ts: the night-shift.log and events.jsonl writers from SPEC.md section 12. Atomic
   append is enough for the log; one JSON object per line for events.
5. src/cli.ts: command routing for the commands in SPEC.md section 11, with --help. Commands
   other than help print "not built yet" for now.
6. .github/workflows/sonar.yml: on push to main and on pull requests: checkout with
   fetch-depth 0, setup-node 22, npm ci, npm run typecheck, npm run test:coverage, then
   SonarSource/sonarqube-scan-action with SONAR_TOKEN from secrets.
   sonar-project.properties: sonar.projectKey=prayag-1771_Graveyard-Shift,
   sonar.organization=prayag-1771, sonar.sources=src, sonar.tests=test,
   sonar.javascript.lcov.reportPaths=coverage/lcov.info, sonar.exclusions for test/fixtures.
7. Tests for config (valid, missing field, .env parsing, env override) and log (line format,
   local time HH:MM, events JSON).

Run npm install, npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 1: tools

```text
Read SPEC.md sections 3, 4, 7 and 10. Build phase 1: the tools in src/tools/.

1. src/tools/git.ts: run git with an argument array and a timeout. Functions: status (porcelain,
   parsed), changed paths, reset one file to HEAD (or delete it if untracked), checkout or create
   a branch, commit one file with a message, find a commit whose message has a given trailer
   ("Mutant-Id: <key>"), push a branch.
2. src/tools/testRunner.ts: run a unit's test command (target.testCommand with {tests}
   substituted) with extra environment variables and a timeout; return passed, exit code,
   duration and the last 4000 characters of output. A helper runs a file once per
   target.verifyEnv entry and reports how many runs passed.
3. src/tools/stryker.ts:
   - Write a Stryker config for one unit (command runner, mutate = the unit source, coverage
     analysis off, concurrency and timeout from config, JSON reporter to a path we choose).
   - Run it in the target with a timeout. Parse the JSON report into typed mutants
     (id, mutatorName, replacement, location, status) and a score summary
     (killed + timeout over total, as Stryker counts it).
   - A survivor list: status Survived or NoCoverage.
   - The mutant key from SPEC.md section 6.
   - A single-mutant run: mutate "<file>:<startLine>:<startCol>-<endLine>:<endCol>", test
     command running only the graveyard file. Return the status of the mutant with the same
     mutatorName and replacement (Stryker may produce several mutants in a range).
4. Tests: parse test/fixtures/stryker-report.duration.json (a real report: 308 mutants, 210
   killed, 62 timeout, 36 survived) and check the counts, score and keys. Git tests run against a
   temporary repo created by the test. testRunner tests use a tiny node script as the command.
   Do not run real Stryker in unit tests.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 2: queue and night loop

```text
Read SPEC.md sections 6, 8, 11 and 12. Build phase 2: the queue, the mutate-unit job, the night
loop and the status command.

1. src/queue.ts: open the night's Omega work queue (createWorkQueue from
   @future-agi/omega-core, JSONL event log at runs/<night>/queue.jsonl, leaseVisibilityMs
   45000). Enqueue helpers per kind with the idempotency keys from section 6. lease with
   fenceFor recording pid and start time. A heartbeat helper that calls renewLease every 10 s
   until stopped. Counts by state and kind.
2. src/jobs/mutateUnit.ts: run Stryker on the unit (tools/stryker.ts), save the report under
   runs/<night>/stryker/, record the baseline score in runs/<night>/scores.json (atomic write),
   enqueue one kill-mutant job per survivor, log "<unit>: <n> mutants, <n> survived (score x%)".
3. src/night.ts: the loop from section 8 (steps 1 to 3; leave PR and report as a call to a
   function that phase 5 fills in). Dispatch by kind through a handler map so tests can pass
   fake handlers. Handle --until and --budget-usd, SIGINT, and restarts: log the restart counts
   and the stale lease (with the pid from its fence), wait for it to expire, then lease it.
4. cli.ts: wire "night" and "status".
5. Tests with fake handlers: jobs run in priority order; a failing job retries, then goes dead;
   --until stops leasing kill-mutant jobs; and a crash test: spawn the night loop as a child
   process with a handler that hangs, kill it with SIGKILL, start it again, and check that done
   jobs are not run again and the hung job runs exactly once more. Use a short lease in tests.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 3: the kill-mutant workflow

```text
Read SPEC.md sections 7 and 10. Build phase 3: the kill-mutant workflow and the Omega agents.

1. src/agents/triage.ts: an Omega agent (model from config.models.triage) with no tools that
   returns JSON { verdict: "killable" | "equivalent", reason, hint }. Validate the JSON; treat
   anything invalid as "killable" with the reason "triage output invalid".
2. src/agents/omegaWriter.ts: an Omega agent (config.models.writer) with the three tools from
   section 10, each confined to the target directory and the graveyard file. Use spendBudget
   from config and maxTurns 12.
3. src/jobs/killMutant.ts: the six-step workflow from section 7, built with defineWorkflow,
   inputStep, toolStep, agentStep and outputStep, run by AgentWorkflowRunner. Save every
   workflow.checkpointed event atomically to runs/<night>/checkpoints/<hash>.json before the next
   step starts. On start, resume from a saved checkpoint if there is one and log
   "picked up again from step <n> of 6 (<step>)". The writer is chosen by config.writer; until
   phase 4, "tirion" falls back to the Omega writer with a log line.
4. Tests with scriptedModel from @future-agi/omega-core/testing and a temporary git repo as the
   target, where the "test command" is a small node script and a fake verify (inject the
   Stryker single-mutant function): the happy path commits once with the Mutant-Id trailer; an
   equivalent verdict skips steps 4 to 6; a writer that edits a source file is reverted and the
   attempt fails; a SIGKILL during verify followed by a restart resumes at verify, does not call
   the model again for triage, and makes exactly one commit.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 4: Tirion as the night's test writer

```text
Read SPEC.md section 10. Build phase 4: src/agents/tirionWriter.ts.

Run Tirion as an Omega CLI subagent: CommandSubagentRunner with createShellSubagentProfile and
a LocalSandbox rooted at the target directory that does not inherit the environment. Pass only
the variables listed in the spec. The task goes on stdin. Use the arguments from the spec.
Parse the result JSON (final_text, outcome.status, session_id, usage), log the session id, and
return what the workflow's write step needs. Find the tirion executable on PATH, or in
%LOCALAPPDATA%\Programs\tirion on Windows. Wire it into killMutant.ts as the "tirion" writer.

Tests: a small node script stands in for tirion (reads stdin, writes a test into the graveyard
file, prints a result JSON). Check the arguments it received, that only the allowed environment
variables reached it, a timeout, and a non-zero exit.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 5: SonarQube, GitHub, rescoring and the morning report

```text
Read SPEC.md sections 8, 9, 11 and 13. Build phase 5.

1. src/tools/sonar.ts: a SonarQube Cloud Web API client (base URL from config.sonar.cloud: us is
   https://sonarqube.us, eu is https://sonarcloud.io; Bearer SONAR_TOKEN): file measures
   (component_tree with paging), the ranking from section 9, and the quality gate of a pull request.
2. src/tools/github.ts: a GitHub REST client (token from GITHUB_TOKEN, or `gh auth token` when
   unset): open a draft pull request on the fork (never upstream), find an existing one for the
   branch, and mark it ready for review.
3. src/jobs/rescoreUnit.ts: re-run Stryker on a unit with the graveyard tests included and store
   the after score.
4. src/report/morningReport.ts: build morning-report.md and a self-contained
   morning-report.html from the night's events, scores, queue and checkpoints, with the sections
   in section 13. The HTML must be readable on a phone, with no external assets.
5. Finish night.ts step 4 (push, PR, gate, report), and the plan, report and setup-fork
   commands.
6. Tests: the Sonar and GitHub clients against a fetch stub; the ranking; the report built from a
   fixture night (check every section and the numbers).

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 6: first real run

```text
Run a short real night on the dayjs fork: node src/cli.ts night --until <now + 40 minutes>
with only the two smallest units enabled (pass a units filter or a temporary config). Watch the
log. Fix every problem you find in the code (not in SPEC.md), then run npm test and
npm run typecheck again. Report what happened: mutants found, killed, equivalent, dead, and
any step that misbehaved.
Do not commit.
```

---

# Full version (phases 7 to 15)

The core works after phase 6. Each phase below adds one part of the full version (SPEC.md
sections 15 to 25) and must leave `night` working.

## Phase 7: ledger, incremental nights and the writer ladder

```text
Read SPEC.md sections 6, 7, 15 and 16. Build phase 7.

1. src/state/hashes.ts: sha256 of a unit's source file, and of its test files concatenated in
   sorted path order (graveyard file included).
2. src/state/ledger.ts: the append-only ledger in state/<target name>/ledger.jsonl. Load it into
   a map (last entry per type and key wins), append atomically (one full line per write, fsync),
   and tolerate a torn last line after a kill (skip it and log it).
3. night.ts: at the start of a night, decide per unit as section 16 says (full scan, scan without
   known-equivalent mutants, or only retry old dead mutants). Log the decision per unit. Write
   unit-scan entries after mutate-unit jobs and mutant entries when kill-mutant jobs finish.
4. src/agents/ladder.ts and killMutant.ts: pick the writer for each attempt from config.ladder.
   Record writer and cost per mutant.
5. Tests: incremental decisions for each of the three cases; a torn ledger line; the ladder picks
   the right writer for attempts 1 to 3; a second night on an unchanged fixture repo runs no full
   scan.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 8: witness search

```text
Read SPEC.md sections 7 and 17. Build phase 8.

1. src/tools/mutantPatch.ts: apply one mutant (replace its location range with its replacement,
   using Stryker's 1-based lines and 0-based columns as the report gives them), and restore the
   file with git checkout HEAD -- <file>. The patch journal runs/<night>/patch.json is written
   before patching and removed after restoring; at startup a leftover journal restores its file.
2. src/tools/probe.ts: write the probe test file in <testDir>/.graveyard-probe/, add that folder
   to the target's .git/info/exclude, run it on the original and on the mutant, read both result
   files, and compare case by case with the serializer from section 17.
3. src/agents/prober.ts: an Omega agent on models.prober with JSON output: up to 30 cases and
   the imports they need. On later rounds it gets the earlier cases and results.
4. killMutant.ts: add the witness step (8 steps in total, as section 17 lists them). A witness
   skips triage and goes to the writer; no witness after the rounds goes to triage with the count.
   Update the checkpoint log line to "step <n> of 8".
5. Tests: the serializer (every special value); patch and restore; a leftover journal is
   restored at startup; a fixture where the mutant changes a result gives a witness; a fixture
   where it does not gives none after the rounds; a probe that throws on the original code.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 9: test review

```text
Read SPEC.md sections 10 and 18. Build phase 9.

1. src/tools/testLint.ts: the rules from section 18, each with a name, run on the test block the
   writer added (find it by its "graveyard:" test name). Call it from verify before Stryker.
2. src/agents/reviewer.ts: the Omega reviewer on models.reviewer, JSON output.
3. src/agents/tirionReviewer.ts: Tirion in ask mode (--mode ask --access workspace --format
   result-json), Omega CommandSubagentRunner as in phase 4, same environment allowlist, asked to
   review the graveyard test and run its SonarQube checks on that file, answering JSON.
4. killMutant.ts: the review step between verify and commit, with the rules for approve, revise
   and the last attempt.
5. Tests: every lint rule passes and fails on small examples; reviewer approve and revise with
   scripted models; the Tirion reviewer with a stand-in script; a revise on the last attempt with
   no Sonar issues is committed with the notes in the body.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 10: parallel workers

```text
Read SPEC.md sections 6, 8 and 19. Build phase 10: src/workers.ts and the changes in night.ts.

Worktrees per worker with a node_modules junction or symlink, sharded queues by
sha256(unit) mod workers, the supervisor running mutate-unit and rescore-unit jobs, Stryker
concurrency split for verify runs, merging worker branches into the night branch every 30
minutes and at the end, and reuse of worktrees and queues after a restart.

Tests: shard assignment is stable; two workers on a fixture repo commit to their own branches and
the merge has no conflicts; a SIGKILL during a merge and a restart leave the night branch with
every commit exactly once.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 11: live dashboard

```text
Read SPEC.md sections 12 and 20. Build phase 11: src/dashboard/server.ts, src/dashboard/page.ts
and the dashboard command.

node:http only, bound to 127.0.0.1. GET / (self-contained page), GET /events (server-sent events
tailing events.jsonl), GET /summary (JSON). The page draws the kills chart with inline SVG, no
libraries. It must work for a finished night.

Tests: /summary from a fixture events.jsonl (every number); /events sends lines appended after
the client connects; the server refuses to bind to anything but 127.0.0.1.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 12: fleet

```text
Read SPEC.md sections 8 and 21. Build phase 12: src/fleet.ts, config support for targets[]
(target alone still works), per-target data folders and ledgers, the time and budget split by
weight with hand-over, one PR per target, and one morning report with a section per target and a
fleet summary.

Tests: config with target and with targets; the split and hand-over; the report for two fixture
targets.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 13: scheduling and resume on boot

```text
Read SPEC.md sections 8 and 22. Build phase 13: src/schedule.ts, the schedule install and remove
commands, night --resume-only, and templates/graveyard-nightly.yml.

On Windows use schtasks with argument arrays (no shell). On Linux and macOS print the crontab
lines and change nothing.

Tests: the schtasks arguments built for install and remove (run against a stand-in, never the
real schtasks); --resume-only exits at once with no queue, with a finished queue, and outside the
window, and resumes inside it; the workflow template parses as YAML.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 14: evaluation and ablation

```text
Read SPEC.md sections 13 and 23. Build phase 14: src/eval/flakeSweep.ts, src/eval/metrics.ts,
src/eval/ablation.ts and the eval command. Add the metrics and flaky tests to the morning report.

Tests: metrics from a fixture night (every number); the flake sweep marks a test that fails once
in ten runs; the ablation sample is the same for the same seed and never touches the night branch.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```

## Phase 15: a second engine (Python, mutmut)

```text
Read SPEC.md sections 7, 17 and 24. Build phase 15: src/engines/engine.ts, move the Stryker code
behind it (no behaviour change; all existing tests still pass), and src/engines/mutmut.ts with the
Python probe and graveyard file naming. Add a small Python fixture package with pytest tests.

Tests: the mutmut result parser on a fixture; the mutant key for Python mutants; a single-mutant
run against a stand-in; the Stryker engine still passes every earlier test.

Run npm run typecheck and npm test. Fix until both pass.
SPEC.md is the source of truth; do not edit it. Write all code yourself. Do not commit.
```
