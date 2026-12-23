# Graveyard Shift: night of trial2

Your tests got stronger overnight.

- Mutation score (units worked on): 87.0% -> 87.3%
- Mutants killed: 1
- Tests added: 1
- Pull request: https://github.com/prayag-1771/dayjs/pull/1 (ready for review)
- Quality gate: PASSED

| Unit | Score before | Score after |
| --- | --- | --- |
| duration | 87.0% | 87.3% |

## What I did

- Start: 2026-12-23 00:48
- End: 2026-12-23 02:15
- Hours worked: 1.4
- Restarts: 0
- Units mutated: 1; units rescored: 1
- Mutant jobs: 1 killed, 0 equivalent, 0 dead, 39 not finished
- All jobs: 3 done, 0 dead, 39 not finished
- Model spend: $0.00 of $5.00 (only models with a price are counted; Tirion's own usage is not)
- Writer tirion: 1 killed, $0.00
- Stopped part way: duration ConditionalExpression at L149 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration StringLiteral at L234 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration ConditionalExpression at L195 (next: step 3, triage)
- Stopped part way: duration ArithmeticOperator at L263 (next: step 3, triage)
- Stopped part way: duration ConditionalExpression at L160 (next: step 3, triage)
- Stopped part way: duration ConditionalExpression at L149 (next: step 3, triage)
- Stopped part way: duration ConditionalExpression at L149 (next: step 3, triage)
- Stopped part way: duration CallExpression at L66 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration ArithmeticOperator at L266 (next: step 3, triage)
- Stopped part way: duration StringLiteral at L268 (next: step 3, triage)
- Stopped part way: duration ArithmeticOperator at L265 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration Regex at L13 (next: step 3, triage)
- Stopped part way: duration ConditionalExpression at L64 (next: step 3, triage)
- Stopped part way: duration StringLiteral at L160 (next: step 3, triage)
- Stopped part way: duration LogicalOperator at L149 (next: step 3, triage)
- Stopped part way: duration EqualityOperator at L35 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration LogicalOperator at L149 (next: step 3, triage)
- Stopped part way: duration ArithmeticOperator at L264 (next: step 3, triage)
- Stopped part way: duration ArithmeticOperator at L268 (next: step 3, triage)
- Stopped part way: duration ArithmeticOperator at L262 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration Regex at L13 (next: step 3, triage)
- Stopped part way: duration StringLiteral at L195 (next: step 3, triage)
- Stopped part way: duration ArithmeticOperator at L215 (next: step 3, triage)
- Stopped part way: duration LogicalOperator at L149 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration ArithmeticOperator at L267 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration Regex at L12 (next: step 3, triage)
- Stopped part way: duration ConditionalExpression at L291 (next: step 3, triage)

## Bugs your tests now catch

duration

| Line | Mutator | Bug | Test |
| --- | --- | --- | --- |
| 12 | Regex | negative months are parsed from ISO string | graveyard: Regex at L12 negative months are parsed from ISO string |

## Needs you

Nothing.

## How to check

```
git checkout graveyard/night-trial2
npx jest test/plugin/duration.graveyard.test.js --coverage=false
```
