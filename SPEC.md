# Graveyard Shift: build spec

This is the spec the crew is built from. Tirion builds from it phase by phase (see [BUILD_PROMPTS.md](BUILD_PROMPTS.md)).
Read the whole file before writing code.

Sections 1 to 14 are the core crew (phases 0 to 6). Sections 15 to 25 are the full version
(phases 7 to 15). They extend the core without breaking it: after every phase, `night` still works.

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
| `kill-mutant` | `mutant:<source path>:<startLine>:<startCol>-<endLine>:<endCol>:<mutatorName>:<sha256(replacement)[0..8]>` | `{ unit, mutant }` | the unit's priority |
| `rescore-unit` | `rescore:<source path>` | `{ unit }` | `low` |

- **Heartbeat:** while a job runs, renew its lease every 10 s with `renewLease`. Stryker runs take
  minutes, far longer than a lease.
- **Fence:** lease with `fenceFor: () => ({ pid: process.pid, startedAt })` so a restarted process
  can log whose lease it found.
- **Failure:** `fail(leaseId, reason, { retryInMs: 60_000 })`. A mutant gets 3 runs in total, then the
  item is `dead` and goes to the report's "needs you" list. Omega dead-letters an item when its
  attempts exceed `maxAttempts` (strict `>`), so enqueue `kill-mutant` jobs with `maxAttempts: 2`.
  An expired lease (a kill) also uses up one attempt.
- **Equivalent mutant:** `complete(leaseId, { result: { verdict: "equivalent", reason } })`. That
  is a result, not a failure.
- **A unit whose own tests fail.** When Stryker stops because the unit's tests fail on the original
  code, before any mutant (its initial test run), trying again cannot help: the job is `dead` at once
  (`fail` with no retry left) with the reason `its own tests fail on this machine: <first failing test
  name>`, and it goes to "needs you". On the first real night dayjs's timezone tests failed under
  the machine's time zone (Asia/Kolkata) and the scan was retried for nothing.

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
3a. **already killed?** (tool step) When the unit's graveyard file has new commits since the unit was
   scanned, run the single-mutant Stryker run against the committed file first. If the mutant is
   killed, the job completes as `killed` with `by: <the committed test names that fail on it>` and
   no new test or commit; the log says `already killed by tonight's tests: <name>`, and the report
   lists it with those tests. On the first real night eight mutants of one regex on duration line
   12 each got their own writer run, and some of them may have been caught by earlier tests.
4. **write** (tool step): first reset the graveyard file to its last committed state (delete it if
   it was never committed), so a killed writer leaves no half-written test. Then call the writer
   (section 10). The writer adds one `test(...)` block named
   `graveyard: <mutator> at L<line> <short description>` to the graveyard file.
5. **verify** (tool step, no model): all of these must hold, or the step returns `{ ok: false,
   reason }`:
   1. `git status --porcelain` in the target shows changes only to graveyard files. A tracked file
      that changed is reverted, and the attempt fails with "writer touched <path>". New untracked
      paths (a writer's scratch copies) are deleted instead, without following links and only inside
      the target, and the log says `removed <n> scratch path(s) the writer left`; the attempt goes on.
      On the first real night Tirion copied the source into `mutant-tmp/` to try the mutant, and the
      attempt was thrown away for it.
   1a. Every test already committed in the graveyard file is still there, by name. A test the
      writer dropped is put back from HEAD (its whole `test(...)` block, appended at the end), and
      the log says `put back <n> earlier test(s) the writer dropped`. On the trial night a free
      model rewrote the file without the earlier test 13 times in a row, and each cost an attempt.
      Only when putting a test back makes the file fail to parse does the attempt fail, with
      "writer removed an earlier test".
   1b. **The target's own linter**, when `target.lintCommand` is set: a command containing
      `{files}`, run in the target the same way as `testCommand`. If `target.lintFixCommand` is also
      set, it runs first on the graveyard file and may change only that file. Then `lintCommand`
      runs on the graveyard file; if it fails, the attempt fails with `lint: <the first 600
      characters of its output>`, so the next attempt's writer sees the errors. Before a unit's
      first write of the night, the crew runs `lintCommand` on the graveyard file as committed (when
      it exists). If that already fails, the log says once `not linting <file>: it fails lint as
      committed`, and that unit's tests are not linted that night; the result is kept in
      `runs/<night>/lint.json` with the committed file's hash, so it is checked once per version.
      Both keys are optional; the Python engine sets neither. For dayjs:
      `"lintCommand": "npx eslint --rule linebreak-style:off {files}"` and
      `"lintFixCommand": "npx eslint --fix --rule linebreak-style:off {files}"` (git on Windows
      checks files out with CRLF line endings; dayjs's CI checks them on Linux). On the first real
      night there was no such step, and three of the six graveyard files in PR #3 failed dayjs's
      eslint (unused imports), so the PR's lint check failed until they were fixed by hand.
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

**Disk space.** A full disk in the middle of a queue append or a checkpoint write is the one crash
that can damage state, and an unattended night on a nearly full drive will meet it. So the night
checks free space (`fs.statfs`) on the drive that holds `runs/` and on the drive that holds
`work/target`, at startup and before each job:

- Below `disk.minFreeMb` (default 1024) on either: lease nothing new and go to wrap-up (step 3's
  rescore and step 4), logging `disk low: <n> MB free on <drive>, wrapping up`. The report says so
  under "Needs you".
- Below `disk.stopFreeMb` (default 256): stop at once after the current step, as on `SIGINT`,
  without wrap-up, logging `disk almost full: <n> MB free on <drive>, stopped; free space and run
  night again`. Wrap-up writes a report and pushes a branch, which may not fit.
- At startup, below `disk.minFreeMb`: refuse to start, with the same message and exit code 3.
- Each night deletes its Stryker sandboxes (`.stryker-tmp`) after every unit, and keeps only the
  last JSON report per unit in `runs/<night>/stryker/`.
- `plan` and `status` print the free space on both drives.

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
- To run the mutated code, copy what you need to a folder in the system temp folder, outside the
  repo, and delete it afterwards. Leave nothing in the repo but the graveyard file.
- If you find that no test can catch this mutant, say why in your answer and add no test.

When a writer ends without adding a test, the attempt fails with `writer added no test: <its answer,
first 300 characters, on one line>`, so the next attempt's writer and the morning report see the
reason (the earlier text was only `writer added no test`, which hid a sound argument Tirion made on
the first real night).

**Tirion writer** (`src/agents/tirionWriter.ts`): Omega's `CommandSubagentRunner` with
`createShellSubagentProfile({ command: <tirion path>, args: [...], env, timeoutMs: 600_000 })` and a
`LocalSandbox` rooted at `work/target`. The task text goes on stdin. Arguments:

```
--cd <work/target> --prompt - --mode build --access workspace
--prompt-permission-mode auto-approve-ask --format result-json
--timeout 540 --max-model-requests 25
```

Pass only the variables Tirion needs: `PATH`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`,
`TIRION_HOME` if set, the model choice (`TIRION_BUILD_PROVIDER_PROFILE`, `TIRION_BUILD_BASE_MODEL`,
`TIRION_REASONING_EFFORT`) if set, and, when Sonar is configured, `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD`,
`TIRION_VORTEX_ORGANIZATION` and `TIRION_VORTEX_PROJECT`, so Vortex reviews each test. Parse
`final_text`, `outcome.status`, `session_id` and `usage` from stdout. Log the session id: the
session can be opened later in Tirion Desktop.

The model Tirion uses comes from `config.tirion` (`{ "providerProfile": "claude_code", "baseModel":
"claude-sonnet-5-6" }`, both optional), passed to it as `TIRION_BUILD_PROVIDER_PROFILE` and
`TIRION_BUILD_BASE_MODEL`; a value already in the environment wins. A night started by the scheduler
(section 22) has no shell environment, so the config is what makes it work there.

**Omega writer** (`src/agents/omegaWriter.ts`): an Omega agent (`config.models.writer`, for
example `google:gemini-3.5-flash`) with three tools, all limited to the target directory:
`read_file(path)`, `add_graveyard_test(code)` (appends one or more new `test(...)` blocks to the
graveyard file, creating it with the unit's imports in the style of the existing test file when it
is missing; import lines in `code` that the file already has are dropped, new ones go at the top;
it can never remove or change an earlier test), and
`run_graveyard_test()` (runs only the graveyard file, returns pass/fail and output). `maxTurns`
12, with `spendBudget` from config.

**Triage** (`src/agents/triage.ts`): an Omega agent on `config.models.triage` (a cheap model)
with no tools and structured JSON output.

**Model choice and rate limits.** The hackathon key is on Gemini's free tier: Pro models have no free
quota, and each model has its own requests-per-minute and per-day limits. So the roles are spread
over models (triage and writer `gemini-3.5-flash`, the ladder's strong writer `gemini-3.8-flash`; later
roles in sections 17 and 18 take `gemini-3.5-flash-lite` and others), and a rate-limit answer (HTTP 429, `RESOURCE_EXHAUSTED`)
is not an attempt failure: the job is deferred (`defer`) by the delay the provider gives
(`retryDelay`, default 60 s, at most 15 min), logged once per model per minute as
`<model> rate-limited, retrying in <n> s`. When a model is rate-limited for the rest of the day,
the ladder (section 16) skips it.

**Daily quotas and fallbacks.** A free-tier model can run out for the day within an hour: on the
trial night `gemini-3.5-flash` answered 429 with quota `GenerateRequestsPerDayPerProjectPerModel-FreeTier`
and a `retryDelay` of 44 139 s. So:

- Every role in `models` (`triage`, `writer`, `writerStrong`, and later `prober` and `reviewer`)
  is a model or a list of models, tried in order. A one-model string still works.
- A model is **used up** when a 429 names a per-day quota (a `quotaId` containing `PerDay`) or gives
  a `retryDelay` over one hour. It stays used up until now plus that delay (no delay given: one
  hour). This is kept in `runs/<night>/quota.json` (`{ "<model>": <until, epoch ms> }`, written
  atomically), so a restart remembers it, and logged once as
  `<model> used up its daily quota until HH:MM; <role> now uses <next model>`.
- A per-minute limit on one model does not hold a job while another model for the role is free: the
  call moves to the next model that is neither used up nor limited. The job is deferred (as above)
  only when every model for the role is limited, by the shortest remaining delay among them.
- `triage` may list `tirion`: Tirion answers the triage question with `--mode ask --access workspace
  --format result-json` and the same JSON schema, its cost recorded as in section 16. Tirion does
  not count against a Gemini quota.
- When no model for `triage` is free and `tirion` is not in its list, triage is skipped: the job goes
  straight to the writer (triage saves work; it is not a gate), logged as
  `triage skipped for <mutant>: no model free`. An `equivalent` verdict needs a triage answer, so
  a mutant whose writer fails on every attempt without triage is `dead`, never `equivalent`.
- A ladder rung whose Omega writer has no free model is skipped for that attempt, and the next rung
  is used; the attempt is not counted for the skipped rung. If no rung can run, the job is deferred
  until the earliest model is free again.
- Tirion has an allowance of its own with its provider. When Tirion fails with `quota exhausted;
  resets in <duration> (<time>)`, Tirion is used up until that time, recorded in `quota.json` under
  the name `tirion` like any model: the ladder skips its rung and triage skips it in its list, until
  then. No time given: one hour.
- The report's "What I did" lists, per model, the calls made and when it was used up, if it was.

The outage count (next paragraph) is reset only when a whole workflow step completes or an attempt fails for
another reason, not by any single successful call, so the 10-deferral cap also holds when one call
of a step keeps failing after others succeeded.

**Provider outages.** An overloaded or briefly unreachable provider is not an attempt failure
either: HTTP 500, 502, 503 or 504, status `UNAVAILABLE`, `INTERNAL` or `DEADLINE_EXCEEDED`, or a
network error (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `EAI_AGAIN`, `fetch failed`), or a stalled
answer (Omega's `Model stream stalled`: no first byte within `firstByteTimeoutMs`). The job is
deferred with exponential backoff (30 s, 60 s, 120 s, ..., at most 15 min), logged once per model
per minute as `<model> unavailable, retrying in <n> s`. So that an outage cannot hold a job for the
whole night, the 10th outage deferral in a row for the same job counts as an attempt failure with
reason `provider unavailable`. The same rules apply to Tirion when it exits with an outage from
its provider.

**Prices.** `models.prices` (optional) maps a model to `{ inputPerMillionUsd, outputPerMillionUsd }`.
Omega needs a price to enforce `--budget-usd`. On a free tier there is nothing to pay, so prices
are left out: each agent run is then capped at 500 000 tokens, the log says once per model that its
spend is not counted, and the provider's own quota (above) is the real limit.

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

  A `kill-mutant` job is named `<unit> <mutator> at L<line>:<column>` in the log, the dashboard and
  the report (column from 1), because one line can hold several mutants with the same mutator: on
  the first real night two Regex mutants on line 3 of customParseFormat both showed as "at L3". Test
  names and commit subjects keep `at L<line>`.

  Agents are named `scout`, `mutator`, `hunter` (the writer and verifier), `triage`, `sonar`,
  `report` and `system`. This file is committed after the night as the run log.
- `runs/<night>/events.jsonl`: the same events as JSON with full detail.
- **Repeats stay out of night-shift.log.** It is read by people, so a line that would repeat for many
  jobs is written once per stretch; `events.jsonl` still gets every event. `skipping writer <w> ...: no
  model free` is logged once per writer until a model of that writer is free again. When no writer at
  all is free, the night logs `no writer free until HH:MM; <n> job(s) wait` once and leases no
  `kill-mutant` job until then, instead of leasing each job only to skip it. A job taken again after
  such a wait, or after an outage deferral, does not log `picked up again`: that line is for a
  restart. On the first real night, 4,000 of the log's 5,051 lines were these repeats, written
  between 15:24 and 16:50 while every model had used up its quota.
- `runs/<night>/trace.json`: Omega trace events from every Omega runtime of the night (triage,
  writers, and later prober and reviewer), all in one file, written by Omega's `FileTraceSink` (a
  JSON array, one event per line). It is committed with the log.

**Tracing to Future AGI** (`src/tracing.ts`). One trace sink per night process, built once at
startup and passed as `trace` to every `OmegaRuntime`, with `autoTracing: false`:

- Always the file sink above.
- When `FI_API_KEY` and `FI_SECRET_KEY` are in `.env` (or the environment), also Omega's
  `FutureAgiTraceSink`, built with those keys passed to it directly: `projectName` from
  `FI_PROJECT_NAME` (default `graveyard-shift`), `url` from `FI_BASE_URL` when set (through
  Omega's `futureAgiTracesUrl`), and `captureContent` only when `tracing.captureContent` is true in
  the config (default false: structure, timing, names, token counts and ids only, no prompts or
  code). The two sinks are combined with Omega's `CompositeTraceSink`.
- The keys are never written into `process.env`: Jest, Stryker and Tirion inherit it, and the
  model-written tests run there. A test asserts that a child started by `src/tools/exec.ts` during
  a traced night sees neither key.
- Where Omega takes a session or run id for an agent run, it is `<night>:<mutant key>`, so one
  mutant's calls group together in Future AGI.
- The log says once, at startup, `tracing to Future AGI as project <name>` or
  `tracing to runs/<night>/trace.json only (no Future AGI keys)`.
- At wrap-up, after the report: `flush()` the Future AGI sink with a 20-second limit, then
  `close()` it. A failed or slow flush is logged and never fails the night.

## 13. Morning report

`runs/<night>/morning-report.md` and a self-contained `morning-report.html` (no external assets,
readable on a phone). Sections, in order:

1. **Headline:** "Your tests got stronger overnight." Mutation score before → after for the units
   worked on; mutants killed; tests added; PR link; quality gate status.
1b. **What went wrong:** right after the headline, at most 6 short lines in plain words, each built
   from the night's own data, and only the ones that happened: the machine slept (`The machine
   slept from 07:35 to 11:59 (4 h 24 min); that time is not counted as work.`); restarts (`It was
   restarted once, at 12:02, and carried on from its saved steps.`); models that ran out, in one
   line (`Free model quotas ran out: gemini-3.8-flash at 14:05, ...; Tirion's allowance from 15:24
   to 16:50. The crew waited instead of failing.`); tests committed without a review (`28 tests
   were committed without a reviewer, because none was free; the program checks decided alone.`);
   mutants not reached (`202 mutants were not reached; they wait for the next night.`); jobs that
   gave up (`1 job gave up: mutate-unit timezone. See Needs you.`). With none: `Nothing went wrong.`
   The Best Morning Report prize asks for a report that is honest about what went wrong; on the
   first real night these facts were spread through What I did.
2. **What I did:** start and end time, hours worked, restarts (each with the step it resumed
   from), jobs by outcome, model spend.
3. **Bugs your tests now catch:** per unit, a table with line, mutator, the bug in one sentence,
   and the test name.
4. **Needs you:** equivalent mutants (with triage's reason), dead jobs (with the last failure),
   and hard-to-test units (with the Sonar complexity).
5. **How to check:** `git checkout graveyard/night-<date>` and the command that runs only the
   graveyard tests.

Keep it short: no list in "What I did" grows with the night.

- **A restart is one line.** The jobs it resumed are counted once each, however often the log says
  one was picked up again. Name the first 3 in the order they resumed, with their step, then
  `and <n> more`: `Restarted at 12:02: resumed 63 job(s) from their last saved step:
  customParseFormat Regex at L3 (step 5 of 8, write); ...; and 60 more`. With none:
  `Restarted at 12:02: no step to resume`. On the first real night this line was 51 KB.
- **Jobs stopped part way:** with 5 or fewer, one line each as now. With more, one line:
  `Stopped part way, saved for the next night: 184 mutant(s): customParseFormat 52, utc 41, ...`,
  units by count, largest first. On the first real night there were 184 such lines.
- Both rules hold for the HTML report too.

## 14. Done means

- `npm test` passes, with coverage written. `tsc --noEmit` passes. The Sonar gate passes on `main`.
- A test kills a `night` child process with SIGKILL in the middle of a workflow, restarts it, and
  checks that finished steps did not run again and that there is no duplicate commit.
- `night` runs on the real dayjs fork for 6 hours or more without anyone touching it. The log and
  morning report go in `runs/<night>/`.

---

# Full version

## 15. What the full version adds

The core crew kills survivors one at a time with one writer. The full version is what a team would
install and leave running every night for months:

| Section | Adds | Why a team needs it |
|---|---|---|
| 16 | A ledger that outlives a night, incremental nights, a writer ladder | The second night costs a fraction of the first. Nothing is retried blindly. |
| 17 | Witness search: find an input where the original and the mutant differ, before writing | Tests are written from a concrete failing case, not a guess. "Equivalent" comes with evidence. |
| 18 | Test review: mechanical lint, an Omega reviewer agent, Tirion with SonarQube checks as a second reviewer | Tests a human would approve, not tests that merely pass. |
| 19 | Parallel workers in their own git worktrees | More kills per night on the same machine. |
| 20 | A live dashboard | Anyone can see what the crew is doing without reading logs. |
| 21 | A fleet: several targets in one night | One install covers a team's repos. |
| 22 | Scheduling and resume on boot | Starts by itself every night; a power cut costs minutes, not the night. |
| 23 | An evaluation harness and an ablation | Numbers that show the crew works, and which parts matter. |
| 24 | A second mutation engine (Python, mutmut) | Not tied to one language. |

New files (in addition to section 5):

```
src/state/ledger.ts          the cross-night ledger (section 16)
src/state/hashes.ts          content hashes of units and their tests
src/agents/ladder.ts         picks the writer for an attempt (section 16)
src/agents/prober.ts         Omega agent that writes probe cases (section 17)
src/tools/probe.ts           runs a probe on the original and on the mutant, compares
src/tools/mutantPatch.ts     applies one mutant to a source file, restores it from HEAD
src/agents/reviewer.ts       Omega reviewer agent (section 18)
src/agents/tirionReviewer.ts Tirion in ask mode with SonarQube checks (section 18)
src/tools/testLint.ts        mechanical checks on a test block
src/workers.ts               worker pool, sharded queues, worktrees, branch merge (section 19)
src/dashboard/server.ts      local HTTP server with server-sent events (section 20)
src/dashboard/page.ts        the dashboard page, self-contained HTML
src/fleet.ts                 several targets in one night (section 21)
src/schedule.ts              schtasks / cron install and remove (section 22)
src/eval/flakeSweep.ts       re-runs every graveyard test many times (section 23)
src/eval/metrics.ts          metrics.json and the results table
src/eval/ablation.ts         witness on vs off on a sample
src/engines/engine.ts        the MutationEngine interface (section 24)
src/engines/stryker.ts       Stryker behind that interface (moves src/tools/stryker.ts logic)
src/engines/mutmut.ts        mutmut for Python targets
templates/graveyard-nightly.yml  GitHub Actions workflow for a self-hosted runner
docs/architecture.md         how the parts fit, with a diagram
```

## 16. The ledger, incremental nights and the writer ladder

**Ledger.** `state/<target name>/ledger.jsonl` in this repo's working directory (git-ignored,
append-only, one JSON object per line, rebuilt into a map on load). It outlives nights. Entries:

| type | key | fields |
|---|---|---|
| `unit-scan` | unit source path | `sourceHash`, `testsHash`, `night`, `mutants`, `survivors` (the list of surviving and `NoCoverage` mutants, each with everything a `kill-mutant` job needs), `score` |
| `mutant` | mutant key (section 6) | `verdict`: `killed` / `equivalent` / `dead`, `night`, `commit` (if killed), `reason`, `writer`, `attempts`, `costUsd`, `witness` (if any), `mutant` |

`sourceHash` is the sha256 of the unit source file; `testsHash` is the sha256 of its test files
concatenated in sorted path order, graveyard file included. Both are taken on the base branch, as
the night starts, before any of the night's commits.

**A kill counts only once it is on the base branch.** A night's tests live on its night branch
until its PR is merged. At the start of a night, read every `Mutant-Id:` trailer in the history of
the base branch (one `git log <base> --format=%B`; merge, rebase and GitHub's default squash
message all keep the trailers). A `killed` verdict whose key is not among them is treated as no
verdict: its test was never merged, or not yet. This covers trial nights and PRs closed unmerged
without any special case.

**Incremental nights.** At the start of a night, for each unit:

- No `unit-scan` entry, or `sourceHash` changed: full `mutate-unit` job, as in the core.
- `sourceHash` same, `testsHash` changed (someone edited tests): `mutate-unit` job, but mutants the
  ledger says are `equivalent` are not re-enqueued.
- Both same: no Stryker run. Re-enqueue, with a fresh attempt count, every mutant in the last
  scan's `survivors` that has no verdict (never attempted, because an earlier night ran out of time
  or budget), a `killed` verdict not on the base branch, or a `dead` verdict whose last attempt is
  older than `ledger.retryDeadAfterDays` (default 7). `equivalent` mutants are not re-enqueued.

The log says, per unit, which case applied and how many mutants were re-enqueued for each reason.

**Separate ledgers.** `night --ledger <name>` reads and writes `state/<target name>/<name>.jsonl`
instead of `ledger.jsonl`, so a trial can start from nothing and leave the real ledger untouched.
`<name>` must match `^[A-Za-z0-9._-]{1,64}$` and must not start with a dot; anything else is
refused before the night starts. `status` and `report` take the same option.

A mutant key includes the line and column, so a mutant moved by an edit elsewhere in the file is a
new key; that is accepted (the source hash changed, so the unit is rescanned anyway).

**Writer ladder.** `config.ladder` is a list of writers by attempt, for example
`["tirion", "omega:writer", "omega:writerStrong"]`: attempt 1 uses Tirion, attempt 2 the Omega
writer on `models.writer`, attempt 3 the Omega writer on `models.writerStrong`. Each writer sees
all earlier failures and the witness. The ledger records which writer killed each mutant and the
cost, so the report shows kills and cost per writer.

## 17. Witness search

A new workflow step between **context** and **triage**: **witness** (tool step that calls an
agent). The kill-mutant workflow becomes 8 steps: input, context, witness, triage, write, verify,
review, commit.

1. The **prober** (`src/agents/prober.ts`, Omega agent on `models.prober`, JSON output) gets the
   context and returns up to 30 probe cases: `{ name, code }`, where `code` is a JavaScript
   expression that calls the unit's public API, for example
   `dayjs.duration(-1, 'days').humanize(true)`. It also returns the imports the cases need, in
   the style of the existing test file.
2. `src/tools/probe.ts` writes a probe test file at `<testDir>/.graveyard-probe/<hash>.test.js` in
   the target (listed in the target's `.git/info/exclude`, never committed). For each case it
   evaluates the expression inside `try` and records the result with a fixed serializer: JSON,
   with `undefined`, `NaN`, `±Infinity`, `-0`, `Date` (as ISO string), `Map`, `Set` and thrown
   errors (`{ threw: name, message }`) encoded explicitly. Results go to the file named by
   `GRAVEYARD_PROBE_OUT`. The probe runs with the target's test command and the first
   `target.verifyEnv` entry.
3. It runs the probe on the original code, then applies the mutant (`src/tools/mutantPatch.ts`:
   replace the mutant's location range with its `replacement`), runs the probe again, and restores
   the source file with `git checkout HEAD -- <file>`. Before patching, write
   `runs/<night>/patch.json` (`{ file, mutantKey }`) atomically; after restoring, delete it. At
   startup, if `patch.json` exists, restore that file from HEAD first: the crew never changes
   source files, so HEAD is always the right content.
4. A **witness** is the first case whose two results differ: `{ case, original, mutant }`. If
   none differ, the prober gets the cases and results back and tries again, up to
   `witness.rounds` (default 3) rounds.
5. With a witness, the mutant is killable: triage is skipped, and the writer gets the witness
   ("on `<case>` the original gives `<a>`, the mutant gives `<b>`"). Without one, triage decides,
   and it is told that `<n>` probe cases found no difference; an `equivalent` verdict stores that
   count as evidence in the ledger and the report.
6. **Enough evidence.** An `equivalent` verdict is accepted only when at least `witness.minCases`
   (default 10) probe cases ran on both versions with no difference. With fewer, the prober is asked
   for one more round aimed at what triage says the mutant changes; if there are still fewer cases,
   the mutant is treated as killable and goes to the writers, who get triage's reason as a note. The
   log says `not enough evidence for equivalent (<n> probe cases); trying to write a test`. On the
   first real night triage called a loop-bound mutant equivalent on 3 probe cases, with the reason
   that hour 24 is "rarely or never" used, which is a guess, not evidence.

A probe that does not finish within `witness.timeoutMs` (default 120 000), or that fails on the
original code, counts as a round without a witness; its error goes to the prober's next round.

## 18. Test review

After **verify** passes, the **review** step runs, then **commit**.

1. **Lint** (`src/tools/testLint.ts`, no model), run inside verify, before Stryker. The new test
   block must: contain at least one `expect(`; not use `.only`, `.skip`, `.todo` or snapshots; not
   read the real clock (`Date.now()`, `new Date()` with no arguments, or the library's own
   no-argument constructor such as `dayjs()`) unless the existing test file mocks the clock; not
   use timers, the network or `console`; be at most 40 lines. A failure is a verify failure with
   the rule's name.
2. **Reviewer.** If the test was written by an Omega writer, the reviewer is **Tirion with its
   SonarQube checks** (`src/agents/tirionReviewer.ts`: `--mode ask --access workspace
   --format result-json`, Vortex variables passed as in section 10). If it was written by Tirion,
   the reviewer is the **Omega reviewer** (`src/agents/reviewer.ts`, `models.reviewer`). Either way
   the reviewer gets the test, the mutant, the witness and the existing test file's first 80 lines,
   and answers JSON: `{ verdict: "approve" | "revise", notes, sonarIssues[] }`. It checks that the
   assertion is about behaviour, that the test name says what bug it catches, that it matches the
   file's style, and (Tirion) that SonarQube reports no new issue in the graveyard file.
3. `approve`: go to commit. `revise`: reset the graveyard file and fail the attempt with
   `reviewer: <notes>`; the next attempt's writer sees the notes and the rejected test. On the last
   attempt, a `revise` with no `sonarIssues` is accepted and the notes go into the commit body,
   because a verified test with a style note is still worth a human's look.
4. **When a reviewer is not free.** `models.reviewer` is a role with fallbacks (section 10). When
   `tirion` is used up, a test written by an Omega writer goes to the Omega reviewer instead. When no
   reviewer is free at all, lint alone decides, and the commit body says `Review: skipped (no
   reviewer free)`. Verification already proved the test kills the mutant; review is about style.
5. **When an answer is not readable.** A reviewer answer that is not the JSON above (no JSON, a
   verdict other than `approve` or `revise`, or an empty answer) is tried once more on the same
   model, then on the next model of the role, then on the other reviewer (Tirion or Omega). Only
   when every reviewer gave no readable answer does lint alone decide, with `Review: skipped (no
   readable verdict from <models tried>)` in the commit body. On the trial night a free model
   answered in prose and the test was committed unreviewed on the first unreadable answer.

## 19. Parallel workers

`config.workers` (default 2). The supervisor process runs the workers as async loops in the same
process.

- **Worktrees.** Worker `n` has a git worktree `work/target-w<n>` on branch
  `graveyard/night-<night>-w<n>`, created from the night branch, each with its own
  `node_modules` junction (Windows) or symlink to `work/target/node_modules`.
- **Sharded queues.** Each unit belongs to one worker, so two workers never touch the same graveyard
  file and need no locks. A unit is assigned when its scan finishes, to the worker with the fewest
  `kill-mutant` jobs not yet done (ties: the lower worker number), and the assignment is recorded
  atomically in `runs/<night>/assignments.json` before its jobs are enqueued; a restart reads that
  file and never reassigns a unit. (Hashing the unit path, as first built, put both units of a
  two-unit trial on one worker and left the other idle.) Each worker has its own queue file
  `runs/<night>/queue-w<n>.jsonl` for its `kill-mutant` jobs. `mutate-unit` and `rescore-unit`
  jobs stay in the main queue and are run by the supervisor, one at a time.
- **Idle workers.** A worker with nothing queued waits for the next assignment and logs
  `worker w<n> idle` once per idle stretch; the night does not wrap up while any unit is still
  being scanned.
- **CPU.** Stryker concurrency for full runs is `stryker.concurrency`; single-mutant verify runs use
  `max(1, floor(stryker.concurrency / workers))`.
- **Merging.** Every 30 minutes and at the end, the supervisor merges each worker branch into the
  night branch (`git merge --no-ff --no-edit`). The files are disjoint, so a conflict is a bug: stop
  merging that worker, log it, and put it in "needs you". The commit idempotency check (section 7,
  step 6) searches the worker's branch and the night branch.
- A hard kill leaves worktrees in place; the restart reuses them (`git worktree list`), and each
  worker reopens its own queue and checkpoints.

## 20. Live dashboard

`node src/cli.ts dashboard [--port 4321] [--night <date>]` serves a local page on `127.0.0.1` only.

- `GET /`: a self-contained HTML page (no external assets).
- `GET /events`: server-sent events; the server tails `runs/<night>/events.jsonl` (poll its size
  every second) and sends each new line.
- `GET /summary`: JSON built from `events.jsonl`: queue counts by state and kind, what each worker
  is doing (job and step), kills over time, mutation score per unit before and after, money spent,
  restarts, the last 50 log lines.

The page shows: a header with the night's elapsed time, kills and spend; one row per worker with
its current mutant and step; a kills-over-time chart; a per-unit table (survivors, killed,
equivalent, dead, score before → after); the restart list; the live log. It works with the night
stopped, so it can be opened in the morning.

## 21. Fleet

`config.targets` is a list of target objects (the core `target` object is the one-element case).
Each target has `name`, `weight` (default 1) and its own units, Sonar project key and GitHub repo.

- Data per target: `runs/<night>/<target name>/` (queue, checkpoints, attempts, log), and
  `state/<target name>/ledger.jsonl`.
- The night splits its window and budget across targets by weight. Targets run one after another
  in rank order (sum of unit priorities); a target that finishes early hands its remaining time and
  budget to the next.
- One PR per target. One morning report with a section per target and a fleet summary at the top.

## 22. Scheduling and resume on boot

`node src/cli.ts schedule install --at 01:30 --until 08:30` and `schedule remove`.

- **Windows:** two Task Scheduler tasks via `schtasks`: `GraveyardShift-Night` daily at `--at`,
  and `GraveyardShift-Resume` at logon, which runs `night --resume-only`. `--resume-only` exits at
  once unless a night's queue exists, is unfinished, and the time is inside that night's window. So
  after a power cut, the crew is back within a minute of the machine coming up.
- **Linux and macOS:** print the two crontab lines (`@reboot` for resume) and do not edit the
  crontab.
- **GitHub Actions:** `templates/graveyard-nightly.yml` for a self-hosted runner: a `schedule`
  trigger, `concurrency` so two nights never overlap, and `actions/cache` keyed by night date for
  `runs/` and `state/`, so a cancelled job resumes on the next run. Install steps in the README.
- **Staying awake** (`src/awake.ts`). While `night` runs, it asks the system not to sleep when idle,
  and lets go when it ends, also when it is killed. Windows: a hidden `powershell` child that calls
  `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` and exits when the night's process is
  gone (it checks the parent pid every 30 s). macOS: `caffeinate -i -w <pid>`. Linux: `systemd-inhibit
  --what=idle:sleep` around a wait on the pid, when `systemd-inhibit` exists. Where none works, the log
  says `could not keep the machine awake: <reason>` and the night goes on. The log says `keeping the
  machine awake while the night runs` once. `awake: false` in the config turns it off.
- **Lid warning.** A closed laptop lid still sleeps the machine. On Windows, `plan` and the start of
  `night` read the lid action for the current power scheme (`powercfg /q SCHEME_CURRENT SUB_BUTTONS
  LIDACTION`, plugged in and on battery) and, when it is sleep or hibernate, say `closing the lid
  will put the machine to sleep; keep it open or set the lid to do nothing`. It never changes the
  setting.
- **Noticing sleep.** A timer ticks every 30 s (unref'd, so it never keeps the process alive). Timers do
  not fire while the machine sleeps, and the night never blocks its event loop for minutes, so when
  two ticks are more than 2 minutes apart by the wall clock, the machine slept in between (whether a
  monotonic clock counts sleep differs by system, so it is not used):
  the log says `the machine slept from HH:MM to HH:MM`, `events.jsonl` gets a `slept` event, and the
  morning report lists each sleep under What I did (`Slept: 07:35 to 11:59 (4 h 24 min)`), and counts
  hours worked without it. On the first real night the lid was closed at 07:35 and the machine slept
  until 11:59 with no line in the log about it.
  The report also finds sleeps the timer did not see (a night begun before it existed, or a process
  that slept and was then killed): while a job is leased, its lease is renewed every 10 s, so a gap of
  more than 2 minutes between two events of the same lease in a queue file is a sleep from the first
  to the second. Sleeps found both ways are merged.

## 23. Evaluation

`node src/cli.ts eval [--night <date>]` writes `runs/<night>/metrics.json` and
`runs/<night>/results.md`.

- **Flake sweep** (`src/eval/flakeSweep.ts`): run every graveyard test file 10 times under each
  `target.verifyEnv` entry. Any failure marks that test flaky in the metrics and the report.
- **Metrics:** survivors at the start; killed, equivalent (with and without probe evidence), dead;
  first-attempt kill rate overall, by writer, and with versus without a witness; median minutes per
  kill; dollars per kill; mutation score before and after per unit and overall (from rescore);
  restarts and the steps they resumed from; flaky tests.
  In `results.md` the Restarts table follows the morning report's rule (section 13, "Keep it
  short"): one row per restart, each job counted once, the first 3 named, then `and <n> more`;
  `metrics.json` keeps the full list. On the first real night that table had one 51 KB row.
- **Ablation** (`node src/cli.ts eval ablation --sample 20`): take 20 survivors at random (seeded),
  run each through the workflow twice in a scratch worktree, once with witness search and once
  without, with the same writer, and compare kill rates and attempts. Results go into
  `results.md`. Nothing from the ablation is committed to the night branch.

## 24. A second engine: Python with mutmut

`src/engines/engine.ts` defines what the crew needs from a mutation engine:

```ts
interface MutationEngine {
  name: string;
  prepare(target): Promise<void>;                       // install the engine in the target
  runUnit(target, unit, opts): Promise<UnitReport>;     // all mutants of one unit
  runOne(target, unit, mutant, testFile, opts): Promise<MutantStatus>;
  applyMutant(target, mutant): Promise<void>;           // for witness search
}
```

Stryker moves behind it unchanged. `src/engines/mutmut.ts` implements it for Python targets with
pytest: run mutmut on one file, read its results, map them to the same mutant shape (the mutant key
uses mutmut's mutant name for the location part), and run one mutant with only the graveyard file
(`test_<name>_graveyard.py`). A target picks its engine with `target.engine` (default `stryker`).
The probe for Python targets is a pytest file that writes the same serialized results.

## 25. Full version done means

- Everything in section 14.
- A second night on the same target with no code changes runs no Stryker full scans and finishes
  in minutes; the report says why.
- The witness step finds a witness for most killable survivors on dayjs, and the ablation shows
  its effect on first-attempt kill rate (whatever the numbers are, they are reported as measured).
- Two workers run at once with no merge conflicts, and a hard kill during a merge resumes cleanly.
- The dashboard shows a live night and a finished one.
- `schedule install` creates both tasks on Windows, and the resume task brings back a killed night.
- `eval` writes metrics and a results table; the flake sweep reports zero flaky tests, or names them.
- A Python target runs through the same crew with mutmut.
