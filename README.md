# Graveyard Shift

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=prayag-1771_Graveyard-Shift&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=prayag-1771_Graveyard-Shift)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=prayag-1771_Graveyard-Shift&metric=coverage)](https://sonarcloud.io/summary/new_code?id=prayag-1771_Graveyard-Shift)
[![Tests and analysis](https://github.com/prayag-1771/Graveyard-Shift/actions/workflows/sonar.yml/badge.svg)](https://github.com/prayag-1771/Graveyard-Shift/actions/workflows/sonar.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Your tests pass. Would they catch a bug? Graveyard Shift checks overnight, and writes the tests for the bugs they would miss.**

Code coverage tells you which lines your tests run, not whether they would catch a bug. Mutation
testing answers that: it plants small bugs (mutants) in your code and checks whether any test
fails. Almost no team runs it, because it takes hours and leaves hundreds of surviving mutants
to deal with by hand.

Graveyard Shift is a crew of AI agents that runs mutation testing while you sleep. For each
mutant your tests miss, it writes a test, proves that the test kills that mutant, and commits it.
In the morning you get one pull request and a short report. It never touches product code: it only
adds tests, and a test counts only when programs have shown that it passes on the real code and
fails on the mutant.

Built for the [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with
**Tirion** and **SonarQube** (Sonar) and **Omega** (Future AGI).

| Look here | |
| --- | --- |
| The demo video (2 min 34 s) | [youtu.be/gH4fYTmuOPA](https://youtu.be/gH4fYTmuOPA): Tirion building it, the agents at work, and the pull-the-plug test |
| The pull request from the first real night | [prayag-1771/dayjs#3](https://github.com/prayag-1771/dayjs/pull/3): 81 tests, quality gate passed |
| The run log (6 h 19 min unattended in a row) | [runs/2026-12-23/night-shift.log](runs/2026-12-23/night-shift.log) |
| The morning report | [runs/2026-12-23/morning-report.md](runs/2026-12-23/morning-report.md) (also [as a page](runs/2026-12-23/morning-report.html)) |
| Results and metrics | [results.md](runs/2026-12-23/results.md), [metrics.json](runs/2026-12-23/metrics.json), every agent step in [trace.json](runs/2026-12-23/trace.json) |
| This repo on SonarQube Cloud | [prayag-1771_Graveyard-Shift](https://sonarcloud.io/project/overview?id=prayag-1771_Graveyard-Shift) |
| The spec Tirion built it from | [SPEC.md](SPEC.md) and [BUILD_PROMPTS.md](BUILD_PROMPTS.md) |

## The first real night

On 23 December 2026 the crew worked on a fork of [dayjs](https://github.com/iamkun/dayjs), a
popular date library with a large test suite. Stryker still found 288 mutants that no dayjs test
caught.

| | |
| --- | --- |
| Tests added, each proven to kill a mutant the suite missed | **81** |
| Mutation score of the 38 units scanned | **87.5% → 91.4%** |
| Biggest gains | devHelper 72.3% → 95.4%, customParseFormat 88.0% → 96.3%, duration 87.0% → 96.1%, core 93.4% → 95.4% |
| Unattended in a row | **6 h 19 min** (12:02 to 18:21) |
| Flaky tests (each graveyard file run 10 times per environment) | **0** |
| Pull request | [one, on the fork](https://github.com/prayag-1771/dayjs/pull/3), SonarQube quality gate **passed** |
| Spent | **$0.00** (Gemini free tier; Tirion's estimated $13.59 is covered by its subscription) |

The night started at 07:11. At 07:35 the laptop went to sleep because its lid was closed, and it
slept until 11:59. At 12:01 the stuck process was killed and the night was started again: it found
its two stale leases, picked the jobs up from their last saved step, and ran untouched until 18:21.
The morning report counts 6.6 hours of work and says that the machine slept from 07:35 to 11:59.

[![The top of the first night's morning report](docs/images/morning-report.png)](runs/2026-12-23/morning-report.md)

### One of the 81

dayjs prints `A` as `AM` or `PM` with `hour < 12 ? 'AM' : 'PM'`. Stryker changed it to
`hour <= 12`, so 12:00 noon would print as `AM`. Every dayjs test still passed. On the night, the
free Gemini quotas had run out, so the job waited at its write step. When Tirion's allowance came
back at 16:50, Tirion wrote this test, and the crew proved under three time zones that it passes on
the real code and fails on the mutant:

```js
test('graveyard: EqualityOperator at L281 noon is formatted as PM', () => {
  const noon = dayjs(new Date(2020, 0, 1, 12, 0, 0))
  expect(noon.format('A a')).toBe('PM pm')
})
```

```
15:34 hunter   witness search skipped for core EqualityOperator at L281: no model free
16:57 hunter   attempt 1 for core EqualityOperator at L281: writer tirion
16:59 hunter   killed core EqualityOperator at L281 (test passes 3/3)
```

The commit, [4f64afc](https://github.com/prayag-1771/dayjs/commit/4f64afc), says what it caught and
that no reviewer was free at that time:

```
test(core): kill EqualityOperator mutant at L281

noon is formatted as PM

Review: skipped (no reviewer free)

Mutant-Id: mutant:src/index.js:281:18-281:27:EqualityOperator:3502059c
```

Each commit carries a `Mutant-Id:` trailer, so the next night knows the mutant is dead and does
not work on it again.

## How it works

```mermaid
flowchart LR
  SQ[SonarQube Cloud<br/>ranks risky files] --> Q[(Omega work queue)]
  Q -- mutate-unit --> ST[Stryker<br/>plants mutants]
  ST -- survivors --> Q
  Q -- kill-mutant --> W[Omega workflow<br/>witness, triage, write,<br/>verify, review, commit]
  W -- writer --> T[Tirion]
  W -- verify --> ST
  W --> G[(night branch)]
  G -- draft PR --> SQ
  SQ -- quality gate --> R[Morning report]
```

1. **Scout.** SonarQube ranks the target's files by cognitive complexity and missing coverage.
2. **Mutator.** Stryker plants every mutant it can in each unit and runs that unit's tests. Every
   mutant that survives becomes one `kill-mutant` job in an Omega work queue.
3. **Hunter.** For each survivor, an Omega workflow with a checkpoint after every step:
   - **witness**: a prober agent looks for an input where the real code and the mutant give
     different answers, and the crew runs both versions to check it;
   - **triage**: an agent decides whether the mutant can be caught at all, or is equivalent;
   - **recheck**: when tonight's tests in the unit's graveyard file may already catch it, Stryker
     runs them against the mutant first, so no writer is spent on a mutant that is already dead;
   - **write**: Tirion writes one test into the unit's graveyard file. If that fails, an Omega
     writer tries, then a stronger model;
   - **verify** (programs only): only the graveyard file changed; the test passes the crew's test
     lint (at least one `expect`, no `.only`, `.skip` or snapshots, no real clock, timers, network or
     `console`, at most 40 lines) and the project's own linter (for dayjs, its eslint, after
     `eslint --fix`); it passes on the real code three times under three time zones; and Stryker
     reports the mutant killed;
   - **review**: the other side reviews it. Tirion with its SonarQube checks reviews tests that
     Omega wrote, and an Omega reviewer reviews tests that Tirion wrote;
   - **commit** with a `Mutant-Id:` trailer.
4. **Morning.** The crew merges the workers' branches, rescores each unit, pushes the night branch
   to the fork and opens a draft PR there (never upstream). When SonarQube's quality gate passes,
   the PR is marked ready for review; when it fails, the PR stays a draft and the report says why.
   The morning report lists every bug the tests now catch, what needs a human, and the scores
   before and after.

More detail: [docs/architecture.md](docs/architecture.md). Every rule: [SPEC.md](SPEC.md).

## How Tirion, SonarQube and Omega work together

- **Built with Tirion, checked by SonarQube.** One Tirion session (`sess_c65fd18e8e4b6ffb`) built
  the whole repo from [SPEC.md](SPEC.md), phase by phase. SonarQube Cloud checks every push; when
  it found issues on `main`, they were fixed in the open
  ([f555b44](https://github.com/prayag-1771/Graveyard-Shift/commit/f555b44)), and the quality gate
  passes on `main`.
- **The Omega agents act on SonarQube's results.** The scout ranks the target's files by SonarQube's
  cognitive complexity and missing coverage, so the night starts where bugs are most likely (on the
  first night: 39 units, 10 of them high). The morning report names the units SonarQube finds
  hardest to test.
- **Tirion writes or reviews the tests.** Tirion is the first writer for every surviving mutant.
  When it can't (its allowance ran out, or its test failed), an Omega writer takes over, and Tirion
  with its SonarQube checks reviews that test before it is committed. A test Tirion wrote is
  reviewed by an Omega reviewer instead, so no test reviews itself. On the first night Tirion wrote
  56 of the 81 tests. When no reviewer was free (28 times, while the quotas were used up), the
  program checks decided alone, and the commit says so. To send every test through Tirion, set
  `"ladder": ["tirion"]` in the config: when Tirion's allowance runs out, the crew then waits for it
  instead of handing the mutant to another writer.
- **Nothing is merged until SonarQube passes it.** The crew never merges. It opens a draft PR on
  the fork, and marks it ready for review only when SonarQube's quality gate passes on it. A
  person merges.

## The numbers behind the night

From [results.md](runs/2026-12-23/results.md), which `node src/cli.ts eval` writes:

| | |
| --- | --- |
| Surviving mutants at the start | 288 |
| Killed, with a committed test | 81 |
| Equivalent (no test can tell them apart), each with probe evidence | 5 |
| Not reached when the night ended (saved for the next night) | 202 |
| Killed on the first attempt | 64.3% (74 of 115) |
| ... when the prober had found a witness input first | **96.3%** (26 of 27) |
| ... without a witness | 54.5% (48 of 88) |
| ... with Tirion as the writer | 72.2% (52 of 72) |
| ... with the Omega writer (Gemini) | 51.2% (22 of 43) |
| Approved by a reviewer agent | 53 of 81; for the other 28 no reviewer was free, so the program checks decided alone, and the commit says so |
| Median time per kill | 4.2 minutes |

Finding a witness input first is what makes the writer reliable: with one, nearly every first
attempt killed its mutant.

Why 202 were not reached: the free Gemini quotas ran out between 14:05 and 15:55, and Tirion's
allowance from 15:24 to 16:50. The crew wrote each quota down, waited without using up attempts,
and stopped taking new mutants 45 minutes before the end. Every unfinished job is saved at its
last step for the next night.

## Built to be left running

A team can start it at night and go to bed:

- **Kill it any time.** The queue is an append-only event log with leases. Workflows checkpoint
  after every step. Git work happens in worktrees that are checked when the crew starts. Run
  `night` again and it carries on where it stopped, with no duplicate commits.
- **It knows when to stop.** It stops taking new mutants 45 minutes before `--until`, keeps to
  `--budget-usd`, and wraps up early when the disk gets low.
- **Free models run out, and it plans for that.** Each model role is a list. When a model's daily
  quota is used up, the crew writes it down and moves to the next model, and it does the same
  when Tirion's allowance runs out. When a provider is down, the job waits and tries again later
  without using up an attempt.
- **It notices when the machine slept.** While a night runs it asks the OS not to sleep when idle.
  If the machine sleeps anyway, the report leaves that time out of the hours worked and says so.
- **Nothing is taken on trust.** A test counts only when Stryker says it kills the mutant, and a
  kill counts only once the commit is on the base branch.
- **Everything is logged.** `runs/<night>/night-shift.log` for people, `events.jsonl` for
  programs, and a trace of every agent step in `trace.json` (and in Future AGI, when its keys are set).

## Pull the plug yourself

The crew is meant to be killed at any moment. To see it carry on, run a short night on one small unit:

1. Start it: `node src/cli.ts night --night plug-test --units relativeTime --ledger plug-test --until <two hours from now, HH:MM>`
   (a night stops taking new jobs 45 minutes before `--until`).
2. Wait until `runs/plug-test/night-shift.log` shows `attempt 1 for relativeTime ...: writer ...`
   (about 10 minutes: setting up the target, then the first Stryker scan).
3. Kill it: close the terminal window, or `taskkill /F /PID <pid>` (`kill -9` on Linux or macOS).
4. Run the same command again.

The log then says what it found. These lines are from a rehearsal on 23 December, killed with
`taskkill /F` 15 seconds after Tirion started writing:

```
20:33 hunter   attempt 1 for relativeTime EqualityOperator at L42:21: writer tirion
20:33 system   restart: 1 done, 7 queued, 1 leased (stale, held by pid 21832)
20:33 system   waiting for the stale lease to expire at 20:34
20:34 system   lease expired on relativeTime EqualityOperator at L42:21: queued again
20:40 hunter   killed relativeTime ConditionalExpression at L44:11 (test passes 3/3)
```

The killed job goes back into the queue behind the jobs already waiting, and one unit's jobs run on
one worker, one at a time, so on relativeTime it comes back 15 to 25 minutes later. It then goes on
from its last saved step and the log says `picked up again from step <n> of 9 (<step>) for <mutant>`.
On the first real night, killed at 12:01 after the laptop had slept, it looked like this (that
night's workflow had 8 steps; `recheck` came later):

```
12:02 system   restart: 1 done, 85 queued, 2 leased (stale, held by pid 23040)
12:02 system   lease expired on customParseFormat Regex at L3: queued again
15:32 system   picked up again from step 5 of 8 (write) for customParseFormat Regex at L3
```

Finished steps are not run again, and no test is committed twice: each commit carries a `Mutant-Id:`
trailer, and the crew checks for it before it commits.

## Run it

You need Node.js 22.18 or later, git, and a GitHub fork of the target repo.

1. Clone this repo and run `npm ci`.
2. Copy `.env.example` to `.env` and fill it in. Never commit `.env`.
   - `SONAR_TOKEN`: a SonarQube Cloud token.
   - `GEMINI_API_KEY`: a Google AI Studio key, for the Omega agents.
   - `FI_API_KEY` and `FI_SECRET_KEY`: Future AGI keys, to send traces there (optional).
   - `GITHUB_TOKEN`: optional if `gh auth login` is done.
3. Edit `graveyard.config.json`: the target repo, its test command and the units to mutate.
   For several repos in one night, replace `target`, `units` and `github` with `targets`: a list of
   target objects, each with its own `units`, `github`, `sonar.projectKey` and `weight` (default 1).
   The night's time and budget are split by weight.
4. Once per fork: `node src/cli.ts setup-fork`, which adds the SonarQube workflow to the fork.
5. Check the plan, then start the night:

```
node src/cli.ts plan
node src/cli.ts night --until 07:00
```

| Command | What it does |
| --- | --- |
| `plan` | Prints the ranked units and tonight's work. Changes nothing. |
| `night [--until HH:MM] [--budget-usd N]` | Runs or resumes tonight's shift. |
| `night --resume-only [--until HH:MM]` | Resumes an unfinished night inside its window, else exits. |
| `schedule install --at HH:MM [--until HH:MM]` | Starts a night every day (see below). |
| `schedule remove` | Undoes `schedule install`. |
| `status` | Queue counts, the current job, money spent. |
| `report [--night <name>]` | Rebuilds the morning report. |
| `dashboard [--port N] [--night <name>]` | A live page of the night on `127.0.0.1`; only reads. |
| `eval [--night <date>]` | Runs each graveyard test file 10 times per environment and writes `metrics.json` and `results.md`. |
| `eval ablation [--sample N] [--seed N]` | The same survivors with and without witness search; commits nothing to a branch. |
| `setup-fork [--force]` | Adds the SonarQube workflow to the fork's base branch. |

## Run it every night

```
node src/cli.ts schedule install --at 01:30 --until 08:30
```

On Windows this creates two Task Scheduler tasks: one starts the night daily, one resumes an
unfinished night when you log on. They run as you, only while you are logged on. On Linux and macOS
it prints two crontab lines for you to add.

While a night runs, the machine is asked not to sleep when idle (`"awake": false` in the config
turns that off). Closing a laptop lid can still put it to sleep: `plan` warns when it will.

### On GitHub Actions

1. Add a self-hosted runner to the repo that holds `graveyard.config.json`. It needs git, a git
   identity for commits, and push access to the fork.
2. Copy `templates/graveyard-nightly.yml` to `.github/workflows/`.
3. Add the secrets `GEMINI_API_KEY`, `SONAR_TOKEN`, `GRAVEYARD_GITHUB_TOKEN` (a token that can open
   the pull request) and, to send traces, `FI_API_KEY` and `FI_SECRET_KEY`.
4. If the writer is Tirion, install and sign in to it on the runner.
5. Set the cron time in the workflow (UTC) and `until` in the config.

## Python targets

Set `"engine": "mutmut"` in the target (the default is `stryker`), with a pytest `testCommand` such as
`python -m pytest {tests}`. Graveyard files are named `test_<name>_graveyard.py`. mutmut 3.10 or later
is needed; the crew installs it with pip.

## Known limits

- **The first night ran without the project's own linter.** Three of the six graveyard files had
  unused imports, so dayjs's lint failed on the PR until they were fixed by hand
  ([22ac2c5](https://github.com/prayag-1771/dayjs/commit/22ac2c5)). Verify now runs dayjs's eslint
  on each new test ([34f902a](https://github.com/prayag-1771/Graveyard-Shift/commit/34f902a)), but
  no full night has run with it yet.
- **"What went wrong" at the top of the morning report is specified, not built.** SPEC.md §13
  item 1b was written on 23 December, but Tirion's allowance ran out before it could build it.
  Until then the same facts are in the report's What I did section.
- **One red check on the PR is dayjs's own.** dayjs's `test/plugin/timezone.test.js` fails on the
  fork's CI, on the base branch `dev` too ([run](https://github.com/prayag-1771/dayjs/actions/runs/51142304612)),
  and under India time on this machine. The crew left that unit out, and the PR does not touch it.
- **Free quotas set the pace.** On the free Gemini tier the models ran out by mid-afternoon, so 202
  survivors were not reached. A paid model, or a night that starts after the quotas reset, gets further.
- **A closed lid still sleeps the laptop.** The crew can ask the OS to stay awake, notice a sleep
  and report it, but it cannot keep a closed laptop awake.
- **Python is wired up but not yet run on a real project.** On Windows, Application Control can
  block the libraries mutmut and pytest load; run Python targets on Linux or in WSL.

## Inside the repo

```
src/cli.ts                      the commands
src/night.ts                    the supervisor of one night: queue, leases, restarts
src/workers.ts                  parallel workers, one git worktree each, and merging their branches
src/finish.ts                   the morning: push, pull request, quality gate, report
src/jobs/                       mutate-unit, kill-mutant (the workflow above), rescore-unit
src/agents/                     prober, triage, writers, reviewers, model lists, quotas
src/engines/                    Stryker and mutmut behind one interface
src/report/, src/eval/          the morning report, the flake sweep and metrics
src/dashboard/                  the live page
runs/<night>/                   each night's log, report, trace and results
```

## Tools

- **Tirion**: built this repo from [SPEC.md](SPEC.md) and [BUILD_PROMPTS.md](BUILD_PROMPTS.md), and
  writes and reviews tests during the night.
- **SonarQube Cloud**: the quality gate on this repo and on every night's PR, and the ranking of
  which files to work on first.
- **Omega** (`@future-agi/omega-core`): the work queue, workflows with checkpoints, the agents
  (prober, triage, writer, reviewer) and tracing.
- **Stryker**: mutation testing.
- **Gemini** (free tier): the models behind the Omega agents.
- **GitHub Actions**: runs SonarQube analysis and the tests.

## License

[MIT](LICENSE)
