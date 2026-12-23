# Graveyard Shift

**Your tests pass. Would they catch a bug? Graveyard Shift checks overnight, and fixes the ones that wouldn't.**

Code coverage tells you which lines your tests run, not whether they would catch a bug. Mutation
testing answers that: it plants small bugs (mutants) in your code and checks whether any test
fails. Almost no team runs it, because it takes hours and leaves hundreds of surviving mutants
to deal with by hand.

Graveyard Shift is a crew of AI agents that runs mutation testing while you sleep. For each
mutant your tests miss, it writes a test, proves that the test kills that mutant, and commits it.
In the morning you get one pull request and a report. It never touches product code: it only
adds tests, and every test it adds is checked by a program, not by a model's opinion.

Built for the [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with
**Tirion** and **SonarQube** (Sonar) and **Omega** (Future AGI).

## What a night looks like

The crew runs on a fork of [dayjs](https://github.com/iamkun/dayjs), a popular date library with a
large test suite. Even so, Stryker finds mutants that no test catches. On a trial night, one of
them changed the regex that parses ISO durations on line 12 of the duration plugin, so that it
accepted a string with junk at the end. Every dayjs test still passed. The crew found an input
where the two versions disagree, Tirion wrote this test, the crew proved under three time zones
that it passes on the real code and fails on the mutant, and committed it:

```js
test('graveyard: Regex at L12 accepts ISO string with trailing garbage', () => {
  expect(dayjs.duration('P1DX').toISOString()).toBe('P0D')
})
```

```
test(duration): kill Regex mutant at L12

accepts ISO string with trailing garbage

Mutant-Id: mutant:src/plugin/duration/index.js:12:30-12:195:Regex:455afd4d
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
3. **Hunter.** For each survivor, an Omega workflow, with a checkpoint after every step:
   - **witness**: a prober agent looks for an input where the real code and the mutant give
     different answers, and the crew runs both versions to check it;
   - **triage**: an agent decides whether the mutant can be caught at all, or is equivalent;
   - **write**: Tirion writes one test into the unit's graveyard file. If that fails, an Omega
     writer tries, then a stronger model;
   - **verify** (programs only): only the graveyard file changed, the test passes on the real code
     three times under three time zones, it follows the lint rules, and Stryker reports the mutant
     killed;
   - **review**: the other side reviews it. Tirion with its SonarQube checks reviews tests that
     Omega wrote, and an Omega reviewer reviews tests that Tirion wrote;
   - **commit** with a `Mutant-Id:` trailer.
4. **Morning.** The crew merges the workers' branches, rescores each unit, pushes the night branch
   to the fork and opens a draft PR there (never upstream). SonarQube checks the PR. The morning
   report lists every bug the tests now catch, what needs a human, and the scores before and after.

More detail: [docs/architecture.md](docs/architecture.md). Every rule: [SPEC.md](SPEC.md).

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
- **Nothing is taken on trust.** A test counts only when Stryker says it kills the mutant, and a
  kill counts only once the commit is on the base branch.
- **Everything is logged.** `runs/<night>/night-shift.log` for people, `events.jsonl` for
  programs, and a trace of every agent step in `trace.json` and in Future AGI.

## Pull the plug yourself

The crew is meant to be killed at any moment. To see it carry on, run a short night on one small unit:

1. Start it: `node src/cli.ts night --night plug-test --units relativeTime --ledger plug-test --until <an hour from now, HH:MM>`
2. Wait until `runs/plug-test/night-shift.log` shows `attempt 1 for relativeTime ...: writer ...`.
3. Kill it: close the terminal window, or `taskkill /F /PID <pid>` (`kill -9` on Linux or macOS).
4. Run the same command again.

The log then says what it found. These lines are from the first real night, which was killed with
`taskkill /F` at 12:01 (after the laptop had slept) and started again:

```
12:02 system   restart: 1 done, 85 queued, 2 leased (stale, held by pid 23040)
12:02 system   waiting for the stale lease to expire at 12:01
12:02 system   lease expired on mutate-unit devHelper: queued again
12:02 system   lease expired on customParseFormat Regex at L3: queued again
```

A job killed after its witness or verify step was checkpointed logs
`picked up again from step <n> of 9 (<step>) for <mutant>` and goes on from there.

Finished steps are not run again, and no test is committed twice: each commit carries a `Mutant-Id:`
trailer, and the crew checks for it before it commits. The whole log of that night is in
[runs/2026-12-23/night-shift.log](runs/2026-12-23/night-shift.log).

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
| `eval [--night <date>]` | Runs each graveyard test 10 times and writes `metrics.json` and `results.md`. |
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
is needed; the crew installs it with pip. No real mutmut run has been tried yet. On Windows,
Application Control can block one of its libraries (`libcst`); run Python targets on Linux or in WSL.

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
