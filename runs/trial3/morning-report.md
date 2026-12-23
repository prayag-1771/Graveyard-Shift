# Graveyard Shift: night of trial3

Your tests got stronger overnight.

- Mutation score (units scanned tonight): 88.5% -> 89.2%
- Mutants killed: 2
- Tests added: 2
- Pull request: https://github.com/prayag-1771/dayjs/pull/2 (ready for review)
- Quality gate: PASSED

| Unit | Score before | Score after |
| --- | --- | --- |
| duration | 87.0% | 88.0% |
| relativeTime | 92.7% | 92.7% |

## What I did

- Start: 2026-12-23 04:14
- End: 2026-12-23 04:42
- Hours worked: 0.5
- Restarts: 0
- Units mutated: 2; units rescored: 1
- Mutant jobs: 2 killed, 0 equivalent, 0 dead, 46 not finished
- All jobs: 5 done, 0 dead, 46 not finished
- Model spend: $0.00 of $5.00 (counted against the budget: models with a price, and Tirion's estimate beyond its subscription)
- Tirion (estimate, covered by subscription): $0.42
- Writer tirion: 1 killed, $0.37
- Writer omega:writer: 1 killed, $0.05
- Model google:gemini-3.5-flash-lite: 77 call(s)
- Model tirion: 3 call(s), used up its allowance at 04:27 until 07:00
- Model google:gemini-3.8-flash: 3 call(s)
- Model google:gemini-3.5-flash: 1 call(s), used up its daily quota at 04:27 until 13:30

## Bugs your tests now catch

duration

| Line | Mutator | Bug | Test |
| --- | --- | --- | --- |
| 12 | Regex | accepts ISO string with trailing garbage | graveyard: Regex at L12 accepts ISO string with trailing garbage |
| 13 | Regex | matches escaped strings with length greater than one | graveyard: Regex at L13 matches escaped strings with length greater than one |

## Needs you

Nothing.

## How to check

```
git checkout graveyard/night-trial3
npx jest test/plugin/duration.graveyard.test.js --coverage=false
```
