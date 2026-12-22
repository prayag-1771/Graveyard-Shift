# How Graveyard Shift fits together

This page covers the parts of the crew, how one night runs and what survives a crash. The full
rules are in [SPEC.md](../SPEC.md).

## The parts

```mermaid
flowchart LR
  subgraph Sonar
    SQ[SonarQube Cloud<br/>complexity, coverage,<br/>PR quality gate]
    T[Tirion<br/>built this repo;<br/>writes tests at night]
  end
  subgraph Omega["Omega (Future AGI)"]
    Q[(Work queue<br/>JSONL event log,<br/>leases, retries,<br/>dead letters)]
    W[Kill-mutant workflow<br/>checkpoint per step]
    A[Agents: triage,<br/>prober, reviewer,<br/>Omega writer]
    S[Subagent supervisor<br/>runs Tirion as a CLI]
  end
  ST[Stryker<br/>plants mutants,<br/>confirms kills]
  G[(Target repo fork<br/>night branch)]
  R[Morning report<br/>+ draft PR]

  SQ -- rank units --> Q
  Q -- mutate-unit --> ST
  ST -- survivors --> Q
  Q -- kill-mutant --> W
  W --> A
  W --> S --> T
  T -- graveyard test --> G
  W -- verify --> ST
  W -- commit --> G
  G -- push, PR --> SQ
  SQ -- gate --> R
  Q --> R
```

## One night

1. **Scout.** SonarQube ranks the target's files by cognitive complexity and how little of each is
   covered. The riskiest files go to the front of the queue.
2. **Mutator.** For each unit, Stryker plants every mutant it can and runs the unit's tests. A
   mutant that no test catches is a *survivor*. Each survivor becomes one `kill-mutant` job.
3. **Hunter.** For each survivor, an Omega workflow:
   - looks for a **witness**, an input where the original and the mutant give different answers;
   - asks **triage** whether the mutant can be caught at all;
   - has a **writer** (Tirion, or an Omega agent) add one test to the unit's graveyard file;
   - **verifies** it with programs, not opinions: only the graveyard file changed, the test passes
     on the real code under three time zones, and Stryker says the mutant is now killed;
   - has a **reviewer** check that the test is readable and asserts behaviour;
   - **commits** it with a `Mutant-Id` trailer.
4. **Morning.** The night branch is pushed to the fork. A draft PR is opened there, never upstream,
   and SonarQube analyzes it. The morning report lists every bug the tests now catch, what needs a
   human, and the mutation score before and after.

## What survives a crash

The crew is built to be killed at any moment: by a closed window, `taskkill /F`, or the power going.

| State | Where it lives | Why a kill does not lose it |
|---|---|---|
| Which jobs are done, queued or running | `runs/<night>/queue.jsonl` | Omega appends every change to this event log before acting. Reopening it rebuilds the queue. A job whose process died has a stale lease, and the lease expires and returns the job to the queue. |
| How far a job got | `runs/<night>/checkpoints/<hash>.json` | The workflow writes a checkpoint after every step. On restart it resumes from the next step, and finished steps do not run again. |
| Earlier failed attempts | `runs/<night>/attempts/<hash>.json` | The next attempt's writer sees why earlier ones failed. |
| Committed tests | the night branch in git | Before committing, the crew looks for a commit with the same `Mutant-Id` trailer, so a kill between the commit and the queue's record never makes a second commit. |
| A half-written test | — | The write step resets the graveyard file first, and verify reverts any other change, so nothing unverified is kept. |
| A source file patched for witness search | `runs/<night>/patch.json` | The crew never changes source files, so on start a leftover patch is restored from `HEAD`. |
| What earlier nights found | `state/<target>/ledger.jsonl` | Append-only, and a torn last line is skipped. Mutants already proven equivalent are not tried again. |

## Safety rules

- The crew only adds test files. It never edits product code or existing tests, and verify enforces
  this on every attempt.
- PRs go to the fork as drafts. Nothing is pushed to a base branch or upstream.
- Commands run without a shell, with argument arrays and a timeout that kills the whole process tree.
- Tirion runs in a sandbox rooted at the target, and sees only an allowlist of environment variables.
- Secrets come from `.env` or the environment. They are never written to files or logs.
