# Graveyard Shift: build spec

This is the spec the crew is built from. Tirion builds from it phase by phase (see [BUILD_PROMPTS.md](BUILD_PROMPTS.md)).
Read the whole file before writing code.

## 1. What it does

Code coverage says which lines your tests run, not whether they would catch a bug. Mutation testing
answers that: it plants a small bug (a *mutant*) in the code and checks whether any test fails. A
mutant that no test catches *survives*, and each survivor is a bug your tests would miss.

Almost no team runs mutation testing, because it takes hours and leaves hundreds of survivors to
deal with by hand. Graveyard Shift runs it overnight. For each survivor it writes a test, proves
that the test kills that mutant, and commits it. In the morning there is one PR and a report.

It never touches product code. It only adds test files, and every added test is checked by a
program, not by a model's opinion.

Target for the hackathon run: a fork of [iamkun/dayjs](https://github.com/iamkun/dayjs), a date
library with Jest tests and about 35 plugin files.

## 2. Tools and how they fit

| Tool | Role |
|---|---|
| **Tirion** (Sonar) | Builds this project. At night it is also the crew's test writer, run as a command-line subagent, with its SonarQube checks (Vortex) reviewing each test it writes. |
| **SonarQube Cloud** (Sonar) | Ranks which files to attack first (cognitive complexity and coverage). Gates the night's PR. Gates this repo's `main`. |
| **Omega** (Future AGI) | Runs the night: a durable work queue (leases, retries, dead-letter list), checkpointed workflows that resume after a kill, a supervised CLI subagent (Tirion), LLM agents with spend caps, and traces. |
| **Stryker** | The mutation engine. It plants the mutants and says which survived. |

## 3. Words used in this spec

- **target**: the repo being improved, cloned to `work/target`.
- **unit**: one source file plus the test files that cover it, for example
  `src/plugin/duration/index.js` with `test/plugin/duration.test.js`.
- **mutant**: one Stryker mutant: id, file, mutator name, location, replacement, status.
- **survivor**: a mutant whose status is `Survived` or `NoCoverage`.
- **graveyard file**: the test file the crew writes for a unit, next to its existing test:
  `test/plugin/duration.graveyard.test.js`. The crew writes only to graveyard files.
- **night**: one run, named by its start date, for example `2026-12-23`. Its data lives in `runs/<night>/`.

## 4. Stack and rules for the code

- Node.js 22.18 or later (this machine: 24.14). ESM only (`"type": "module"`).
- TypeScript run directly by Node's type stripping: `node src/cli.ts`. Use only erasable syntax:
  no `enum`, no `namespace`, no parameter properties. Imports use `.ts` extensions.
  `tsconfig.json`: `noEmit`, `allowImportingTsExtensions`, `erasableSyntaxOnly`,
  `verbatimModuleSyntax`, `strict`. Type check with `tsc --noEmit`.
- Runtime dependency: `@future-agi/omega-core` only. Use `fetch` for the GitHub and SonarQube APIs
  and `node:child_process` for git, Stryker and Tirion. Dev dependencies: `typescript`, `@types/node`.
- Tests: `node --test`. Coverage: `node --test --experimental-test-coverage --test-reporter=lcov
  --test-reporter-destination=coverage/lcov.info` (plus a `spec` reporter to stdout). SonarQube
  reads `coverage/lcov.info`.
- Tests use Omega's scripted models (`scriptedModel` from `@future-agi/omega-core/testing`) and
  small fixture repos and Stryker JSON reports in `test/fixtures/`. No test calls a real model or
  the network.
- Every external command has a timeout. Every file write that must survive a kill is atomic:
  write `<file>.tmp`, then rename it.
- Secrets come from `.env` (git-ignored) and the environment, never from committed files. Do not
  log secret values.
- Windows is the main platform, with Linux and macOS also working. Use `path` and `node:os`, never
  hard-coded `/`. Use `shell: false` and pass arguments as arrays.

## 5. Layout

```
graveyard.config.json      target, units, models, budget, schedule
src/cli.ts                 commands (section 11)
src/config.ts              load and validate config and .env
src/log.ts                 night-shift.log (human) and events.jsonl (machine)
src/queue.ts               Omega work queue wrapper (section 6)
src/night.ts               the supervisor loop (section 8)
src/jobs/mutateUnit.ts     job: run Stryker on a unit, enqueue its survivors
src/jobs/killMutant.ts     job: the kill-mutant workflow (section 7)
src/jobs/rescoreUnit.ts    job: re-run Stryker on a unit after the night's tests
src/agents/triage.ts       Omega agent: killable or equivalent?
src/agents/omegaWriter.ts  Omega agent that writes a test (fallback writer)
src/agents/tirionWriter.ts Tirion as a CLI subagent (main writer)
src/tools/stryker.ts       run Stryker, parse its JSON report
src/tools/git.ts           status, reset a file, commit, find a commit by trailer, push
src/tools/testRunner.ts    run a test command, count passes
src/tools/sonar.ts         SonarQube Cloud Web API client
src/tools/github.ts        GitHub REST client: open a draft PR
src/report/morningReport.ts  morning-report.md and morning-report.html
test/**/*.test.ts
.github/workflows/sonar.yml  tests with coverage, then SonarQube Cloud scan
sonar-project.properties
```

## 6. The queue

One Omega work queue per night: `createWorkQueue({ filePath: runs/<night>/queue.jsonl,
leaseVisibilityMs: 45_000 })`. Every change goes to the event log first, so reopening the queue
after a kill rebuilds its state.

| kind | idempotencyKey | payload | priority |
|---|---|---|---|
| `mutate-unit` | `unit:<source path>` | `{ unit }` | from the Sonar rank (section 9) |
| `kill-mutant` | `mutant:<source path>:<line>:<col>:<mutatorName>:<sha1(replacement)[0..8]>` | `{ unit, mutant }` | the unit's priority |
| `rescore-unit` | `rescore:<source path>` | `{ unit }` | `low` |

- **Heartbeat:** while a job runs, renew its lease every 10 s with `renewLease`. Stryker runs take
  minutes, far longer than a lease.
- **Fence:** lease with `fenceFor: () => ({ pid: process.pid, startedAt })` so a restarted process
  can log whose lease it found.
- **Failure:** `fail(leaseId, reason, { retryInMs: 60_000 })`. Default `maxAttempts` is 3; after
  that the item is `dead` and goes to the report's "needs you" list. Note that an expired lease
  (a kill) also uses up one attempt.
- **Equivalent mutant:** `complete(leaseId, { result: { verdict: "equivalent", reason } })`. That
  is a result, not a failure.

## 7. The kill-mutant workflow

Each `kill-mutant` job runs an Omega workflow (`defineWorkflow`, `AgentWorkflowRunner`) with a
checkpoint after every superstep. The `onEvent` handler writes `workflow.checkpointed` events to
`runs/<night>/checkpoints/<mutant key hash>.json` atomically, before the next step starts. When a
job starts and a checkpoint exists for it, the runner calls `resume(workflow, { input }, {
checkpoint })` instead of `run`, so finished steps are not run again. Log:
`picked up again from step <n> of 6 (<step name>) for <mutant label>`.

Steps:

1. **input**: `{ unit, mutant, attempt, previousFailures[] }`. Previous failures are read from
   `runs/<night>/attempts/<mutant key hash>.json`.
2. **context** (tool step): the source lines around the mutant (25 either side), the original and
   mutated text, the first 80 lines of the unit's existing test file (for style and imports), the
   graveyard file path, and the test command.
3. **triage** (agent step, `src/agents/triage.ts`, JSON output): `{ verdict: "killable" |
   "equivalent", reason, hint }`. An equivalent mutant is one where the mutated code behaves the
   same as the original for every input. When triage says equivalent, steps 4 to 6 return
   `{ skipped: true }` and the job completes with that verdict. `NoCoverage` mutants skip triage
   (they are always killable).
4. **write** (tool step): first reset the graveyard file to its last committed state (delete it if
   it was never committed), so a killed writer leaves no half-written test. Then call the writer
   (section 10). The writer adds one `test(...)` block named
   `graveyard: <mutator> at L<line> <short description>` to the graveyard file.
5. **verify** (tool step, no model): all of these must hold, or the step returns `{ ok: false,
   reason }`:
   1. `git status --porcelain` in the target shows changes only to graveyard files. Anything else
      is reverted, and the attempt fails with "writer touched <path>".
   2. The graveyard file passes against the original code three times in a row, once under each
      environment in `target.verifyEnv` (for dayjs, three time zones), so a test that depends on
      the machine's clock or time zone is rejected.
   3. Stryker, run on that mutant's location only (`--mutate <file>:<startLine>:<startCol>-<endLine>:<endCol>`,
      command runner running only the graveyard file), reports the matching mutant (same mutator
      and replacement) as `Killed`.
6. **commit** (tool step): if `git log --grep "Mutant-Id: <key>"` on the night branch finds a
   commit, return it (no second commit after a kill). Otherwise commit only the graveyard file:

   ```
   test(<unit name>): kill <mutatorName> mutant at L<line>

   <one line: the bug this test now catches>

   Mutant-Id: <key>
   ```

When verify fails, append `{ attempt, reason, testCode }` to the attempts file, reset the
graveyard file, and `fail` the job. The next attempt's writer sees the earlier failures.

## 8. The night (supervisor)

`node src/cli.ts night [--until 07:30] [--budget-usd 5]` does this:

1. Load config. Create `runs/<night>/`. Clone or update the target in `work/target`, check out
   `graveyard/night-<night>` from the base branch, or reuse it if it exists. Run
   `target.install`, then `npm install --no-save @stryker-mutator/core` in the target if it is
   missing. Delete a leftover `.stryker-tmp`.
2. Open the queue. If it is empty, enqueue a `mutate-unit` job for every unit in config (ranked as
   in section 9). If it is not empty, this is a restart: log `restart: <n> done, <n> queued, <n>
   leased (stale, held by pid <pid>)`.
3. Loop, one job at a time (Stryker already uses every core):
   - `lease("night-worker")`. If nothing is leasable but leases are held, wait for them to expire,
     logging it once. If nothing is queued or leased, go to step 4.
   - Dispatch on `kind`. Renew the lease while running. Then `complete` or `fail`.
   - Stop leasing `kill-mutant` jobs when the budget is spent or it is 45 minutes before `--until`.
     Then enqueue `rescore-unit` for every unit that got a commit, and drain those.
4. Push the night branch to the fork. Open a **draft** PR against the fork's base branch (never
   upstream, never a push to the base branch). Wait up to 15 minutes for the SonarQube quality
   gate on that PR. Write the morning report. Log `morning report written`.
5. Exit 0.

Signals: `SIGINT` (Ctrl+C) finishes the current step, saves, and exits. A hard kill (closing the
window, `taskkill /F`, pulling the power) is the case the queue and checkpoints are for: run the
same command again and it resumes.

**Pull-the-plug test (manual, for the video):** start `night`, wait until the log shows a job in
`verify`, kill the process, run `night` again. Expected: the log shows the restart counts, the
stale lease being reclaimed, and `picked up again from step 5 of 6 (verify)`. Nothing already
committed is redone, and no second commit appears.

## 9. SonarQube

- **Ranking (Scout):** if `SONAR_TOKEN` and the fork's project key are set, read
  `GET /api/measures/component_tree?component=<key>&metricKeys=cognitive_complexity,coverage,ncloc&qualifiers=FIL&ps=500`.
  Rank units by `cognitive_complexity × (1 + (100 − coverage) / 100)`: the top quarter is `high`,
  the middle half `normal`, the rest `low`. Without Sonar, rank by line count and log that.
- **PR gate:** `GET /api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>`. The PR
  is marked ready for review only when the gate passes; otherwise it stays draft and the report
  says why.
- **Report:** units still above a cognitive-complexity threshold (default 25) with many dead or
  equivalent mutants go into "hard to test, consider refactoring", with the Sonar number.
- **This repo:** `.github/workflows/sonar.yml` runs type check, tests with coverage, then the
  SonarQube Cloud scan on every push to `main` and every PR. The event's quality gate must pass on
  `main`, and it must not be changed or weakened.
- **The fork:** `cli.ts setup-fork` adds the same kind of workflow to the fork's base branch
  (dayjs: Jest coverage at `coverage/lcov.info`), so every night PR gets a Sonar analysis.

## 10. Writers

`config.writer` is `"tirion"` (default) or `"omega"`. Both get the same task text: the context
from step 2, the triage hint, earlier failures, and these rules:

- Change only the graveyard file. Never edit source files or existing tests.
- Add exactly one `test(...)` block that passes on the current code and would fail on the mutated
  line. Assert on behaviour (return values, thrown errors), not on implementation details.
- Match the style and imports of the existing test file.

**Tirion writer** (`src/agents/tirionWriter.ts`): Omega's `CommandSubagentRunner` with
`createShellSubagentProfile({ command: <tirion path>, args: [...], env, timeoutMs: 600_000 })` and a
`LocalSandbox` rooted at `work/target`. The task text goes on stdin. Arguments:

```
--cd <work/target> --prompt - --mode build --access workspace
--prompt-permission-mode auto-approve-ask --format result-json
--timeout 540 --max-model-requests 25
```

Pass only the variables Tirion needs: `PATH`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`,
`TIRION_HOME` if set, and, when Sonar is configured, `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD`,
`TIRION_VORTEX_ORGANIZATION` and `TIRION_VORTEX_PROJECT`, so Vortex reviews each test. Parse
`final_text`, `outcome.status`, `session_id` and `usage` from stdout. Log the session id: the
session can be opened later in Tirion Desktop.

**Omega writer** (`src/agents/omegaWriter.ts`): an Omega agent (`config.models.writer`, for
example `google:gemini-3.5-pro`) with three tools, all limited to the target directory:
`read_file(path)`, `write_graveyard_test(code)` (writes only the graveyard file), and
`run_graveyard_test()` (runs only the graveyard file, returns pass/fail and output). `maxTurns`
12, with `spendBudget` from config.

**Triage** (`src/agents/triage.ts`): an Omega agent on `config.models.triage` (a cheap model)
with no tools and structured JSON output.

## 11. Commands

| Command | What it does |
|---|---|
| `node src/cli.ts setup-fork` | Fork setup: add the Sonar workflow and `sonar-project.properties` to the fork's base branch, once. |
| `node src/cli.ts plan` | Print the ranked units and what tonight would do. Changes nothing. |
| `node src/cli.ts night [--until HH:MM] [--budget-usd N]` | Run (or resume) tonight's shift. |
| `node src/cli.ts status` | Queue counts by state and kind, current job, money spent. |
| `node src/cli.ts report [--night <date>]` | Rebuild the morning report from the night's data. |

## 12. Logs

- `runs/<night>/night-shift.log`, one line per event, local time, `HH:MM <agent> <what happened>`:

  ```
  01:02 scout    ranked 36 units (sonar): 9 high, 18 normal, 9 low
  01:09 mutator  duration: 412 mutants, 61 survived (score 85.2%)
  02:14 hunter   killed duration ConditionalExpression at L118 (test passes 3/3)
  03:12 system   process stopped
  03:13 system   picked up again from step 5 of 6 (verify) for duration L141
  05:47 sonar    quality gate on PR #3: PASSED
  06:30 report   morning report written
  ```

  Agents are named `scout`, `mutator`, `hunter` (the writer and verifier), `triage`, `sonar`,
  `report` and `system`. This file is committed after the night as the run log.
- `runs/<night>/events.jsonl`: the same events as JSON with full detail.
- `runs/<night>/trace.jsonl`: Omega trace events (`FileTraceSink`). With `FI_API_KEY` and
  `FI_SECRET_KEY` set, Omega also sends traces to Future AGI.

## 13. Morning report

`runs/<night>/morning-report.md` and a self-contained `morning-report.html` (no external assets,
readable on a phone). Sections, in order:

1. **Headline:** "Your tests got stronger overnight." Mutation score before → after for the units
   worked on; mutants killed; tests added; PR link; quality gate status.
2. **What I did:** start and end time, hours worked, restarts (each with the step it resumed
   from), jobs by outcome, model spend.
3. **Bugs your tests now catch:** per unit, a table with line, mutator, the bug in one sentence,
   and the test name.
4. **Needs you:** equivalent mutants (with triage's reason), dead jobs (with the last failure),
   and hard-to-test units (with the Sonar complexity).
5. **How to check:** `git checkout graveyard/night-<date>` and the command that runs only the
   graveyard tests.

## 14. Done means

- `npm test` passes, with coverage written. `tsc --noEmit` passes. The Sonar gate passes on `main`.
- A test kills a `night` child process with SIGKILL in the middle of a workflow, restarts it, and
  checks that finished steps did not run again and that there is no duplicate commit.
- `night` runs on the real dayjs fork for 6 hours or more without anyone touching it. The log and
  morning report go in `runs/<night>/`.
