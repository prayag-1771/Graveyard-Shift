# Graveyard Shift: night of 2026-12-23

Your tests got stronger overnight.

- Mutation score (units scanned tonight): 87.5% -> 91.4%
- Mutants killed: 81
- Tests added: 81
- Pull request: https://github.com/prayag-1771/dayjs/pull/3 (ready for review)
- Quality gate: PASSED

| Unit | Score before | Score after |
| --- | --- | --- |
| customParseFormat | 88.0% | 96.3% |
| core | 93.4% | 95.4% |
| devHelper | 72.3% | 95.4% |
| duration | 87.0% | 96.1% |
| utc | 77.0% | 78.5% |
| relativeTime | 92.7% | 92.7% |
| calendar | 88.5% | 88.5% |
| objectSupport | 96.0% | 96.0% |
| advancedFormat | 77.3% | 77.3% |
| localeData | 100.0% | 100.0% |
| preParsePostFormat | 79.2% | 79.2% |
| isoWeek | 97.8% | 97.8% |
| arraySupport | 100.0% | 100.0% |
| minMax | 92.2% | 92.2% |
| negativeYear | 92.9% | 92.9% |
| isBetween | 100.0% | 100.0% |
| quarterOfYear | 100.0% | 100.0% |
| updateLocale | 69.2% | 73.1% |
| weekOfYear | 80.6% | 80.6% |
| utils | 42.9% | 42.9% |
| weekYear | 95.2% | 95.2% |
| badMutable | 100.0% | 100.0% |
| bigIntSupport | 84.6% | 84.6% |
| buddhistEra | 90.5% | 90.5% |
| isoWeeksInYear | 92.3% | 92.3% |
| weekday | 93.8% | 93.8% |
| dayOfYear | 100.0% | 100.0% |
| isLeapYear | 75.0% | 75.0% |
| isMoment | 100.0% | 100.0% |
| isSameOrAfter | 100.0% | 100.0% |
| isSameOrBefore | 100.0% | 100.0% |
| isToday | 83.3% | 83.3% |
| isTomorrow | 85.7% | 85.7% |
| isYesterday | 85.7% | 85.7% |
| localizedFormat | 100.0% | 100.0% |
| pluralGetSet | 81.3% | 81.3% |
| toArray | 100.0% | 100.0% |
| toObject | 100.0% | 100.0% |

## What I did

- Start: 2026-12-23 07:17
- End: 2026-12-23 18:21
- Hours worked: 6.6
- Slept: 07:35 to 11:59 (4 h 24 min)
- Restarts: 1
- Restarted at 2026-12-23 12:02: resumed 161 job(s) from their last saved step: customParseFormat Regex at L3 (step 5 of 8, write); duration Regex at L13 (step 5 of 8, write); duration ConditionalExpression at L64 (step 5 of 8, write); and 158 more
- Units mutated: 38; units rescored: 6
- Mutant jobs: 81 killed, 5 equivalent, 0 dead, 202 not finished
- All jobs: 130 done, 1 dead, 202 not finished
- Model spend: $0.00 of $5.00 (counted against the budget: models with a price, and Tirion's estimate beyond its subscription)
- Tirion (estimate, covered by subscription): $13.59
- Writer omega:writer: 25 killed, $0.53
- Writer tirion: 56 killed, $13.05
- Model google:gemini-3.5-flash-lite: 553 call(s), used up its daily quota at 15:55 until 13:29
- Model tirion: 85 call(s), used up its allowance at 15:24 until 16:50
- Model google:gemini-3.8-flash: 9 call(s), used up its daily quota at 14:05 until 13:29
- Model google:gemini-3.5-flash: 6 call(s), used up its daily quota at 15:28 until 13:29
- Stopped part way, saved for the next night: 185 mutant(s): utils 44, utc 30, core 18, advancedFormat 15, customParseFormat 10, relativeTime 8, calendar 7, updateLocale 7, devHelper 6, weekOfYear 6, preParsePostFormat 5, isLeapYear 4, minMax 4, objectSupport 4, pluralGetSet 3, bigIntSupport 2, buddhistEra 2, negativeYear 2, duration 1, isoWeek 1, isoWeeksInYear 1, isToday 1, isTomorrow 1, isYesterday 1, weekday 1, weekYear 1

## Bugs your tests now catch

customParseFormat

| Line | Mutator | Bug | Test |
| --- | --- | --- | --- |
| 3:26 | Regex | correctly parses single week token w | graveyard: Regex at L3 correctly parses single week token w |
| 3:26 | Regex | YYY parses 3-digit year properly instead of falling back to YY | graveyard: Regex at L3 YYY parses 3-digit year properly instead of falling back to YY |
| 10:21 | Regex | parses a signed year with plus sign correctly | graveyard: Regex at L10 parses a signed year with plus sign correctly |
| 10:21 | Regex | parses digits for the Y year token | graveyard: Regex at L10 parses digits for the Y year token |
| 11:21 | Regex | keeps the offset minutes when parsing Z | graveyard: Regex at L11 keeps the offset minutes when parsing Z |
| 11:21 | Regex | drops the minutes of a colon-separated offset at the end of input | graveyard: Regex at L11 drops the minutes of a colon-separated offset at the end of input |
| 18:19 | EqualityOperator | maps two-digit year 68 to 2068 | graveyard: EqualityOperator at L18 maps two-digit year 68 to 2068 |
| 25:19 | ArithmeticOperator | adds the offset minutes to the offset hours | graveyard: ArithmeticOperator at L25 adds the offset minutes to the offset hours |
| 25:39 | UnaryOperator | subtracts the offset minutes instead of adding them | graveyard: UnaryOperator at L25 subtracts the offset minutes instead of adding them |
| 93:30 | Regex | keeps every digit of a multi-digit Do day with an upper-case suffix | graveyard: Regex at L93 keeps every digit of a multi-digit Do day with an upper-case suffix |
| 94:9 | BooleanLiteral | ignores the locale ordinal function when parsing Do | graveyard: BooleanLiteral at L94 ignores the locale ordinal function when parsing Do |
| 94:9 | ConditionalExpression | rejects Do input when the locale has no ordinal function | graveyard: ConditionalExpression at L94 rejects Do input when the locale has no ordinal function |
| 95:21 | ConditionalExpression | never looks up the Do input among the locale ordinals | graveyard: ConditionalExpression at L95 never looks up the Do input among the locale ordinals |
| 95:21 | EqualityOperator | skips the 31st when matching locale ordinals | graveyard: EqualityOperator at L95 skips the 31st when matching locale ordinals |
| 95:21 | EqualityOperator | never runs the ordinal lookup, keeping the raw digits as the day | graveyard: EqualityOperator at L95 never runs the ordinal lookup, keeping the raw digits as the day |
| 95:38 | BlockStatement | leaves a matched locale ordinal unassigned to the day | graveyard: BlockStatement at L95 leaves a matched locale ordinal unassigned to the day |
| 96:11 | ConditionalExpression | ignores a matching locale ordinal and keeps the raw digits as the day | graveyard: ConditionalExpression at L96 ignores a matching locale ordinal and keeps the raw digits as the day |
| 96:40 | StringLiteral | fails to match bracketed locale ordinals | graveyard: StringLiteral at L96 fails to match bracketed locale ordinals |
| 96:55 | BlockStatement | does nothing when a locale ordinal matches the Do input | graveyard: BlockStatement at L96 does nothing when a locale ordinal matches the Do input |
| 101:6 | ArrayDeclaration | parses week token w with match1to2 and addInput | graveyard: ArrayDeclaration at L101 parses week token w with match1to2 and addInput |
| 101:27 | StringLiteral | parses week token w correctly | graveyard: StringLiteral at L101 parses week token w correctly |
| 117:9 | EqualityOperator | matchIndex &lt;= 1 invalidates first month | graveyard: EqualityOperator at L117 matchIndex &lt;= 1 invalidates first month |
| 122:6 | ArrayDeclaration | parses Y token correctly | graveyard: ArrayDeclaration at L122 parses Y token correctly |
| 122:29 | StringLiteral | adds the year input correctly for Y token | graveyard: StringLiteral at L122 adds the year input correctly for Y token |
| 158:32 | Regex | keeps a closing bracket inside an escaped literal | graveyard: Regex at L158 keeps a closing bracket inside an escaped literal |
| 193:11 | EqualityOperator | month 00 rolls back to December of the previous year | graveyard: EqualityOperator at L193 month 00 rolls back to December of the previous year |
| 202:9 | ConditionalExpression | parses UTC input as local time | graveyard: ConditionalExpression at L202 parses UTC input as local time |
| 202:14 | BlockStatement | drops the early UTC return and falls through to local parsing | graveyard: BlockStatement at L202 drops the early UTC return and falls through to local parsing |
| 218:27 | BooleanLiteral | devHelper wrongly warns that customParseFormat is not enabled | graveyard: BooleanLiteral at L218 devHelper wrongly warns that customParseFormat is not enabled |
| 244:17 | ConditionalExpression | strict parsing registers a bogus "undefined" locale | graveyard: ConditionalExpression at L244 strict parsing registers a bogus "undefined" locale |
| 244:24 | BooleanLiteral | strict flag is loaded as a locale and breaks formatting with an unknown locale | graveyard: BooleanLiteral at L244 strict flag is loaded as a locale and breaks formatting with an unknown locale |

core

| Line | Mutator | Bug | Test |
| --- | --- | --- | --- |
| 196:36 | StringLiteral | set in UTC mode uses local time | graveyard: StringLiteral at L196 set in UTC mode uses local time |
| 281:18 | EqualityOperator | noon is formatted as PM | graveyard: EqualityOperator at L281 noon is formatted as PM |
| 288:40 | UnaryOperator | YY gives last two digits of a three-digit year | graveyard: UnaryOperator at L288 YY gives last two digits of a three-digit year |
| 291:9 | ConditionalExpression | M formats a single-digit month without padding | graveyard: ConditionalExpression at L291 M formats a single-digit month without padding |
| 353:23 | ArithmeticOperator | day diff across a DST change loses a day | graveyard: ArithmeticOperator at L353 day diff across a DST change loses a day |
| 369:19 | ArithmeticOperator | week diff across a DST change loses a week | graveyard: ArithmeticOperator at L369 week diff across a DST change loses a week |
| 372:19 | ArithmeticOperator | day diff between different UTC offsets applies the offset gap backwards | graveyard: ArithmeticOperator at L372 day diff between different UTC offsets applies the offset gap backwards |
| 449:7 | ConditionalExpression | plugins should only be installed once | graveyard: ConditionalExpression at L449 plugins should only be installed once |
| 451:17 | BooleanLiteral | plugin installed only once | graveyard: BooleanLiteral at L451 plugin installed only once |

duration

| Line | Mutator | Bug | Test |
| --- | --- | --- | --- |
| 12:30 | Regex | parses duration with leading garbage | graveyard: Regex at L12 parses duration with leading garbage |
| 12:30 | Regex | rejects duration string with trailing characters | graveyard: Regex at L12 rejects duration string with trailing characters |
| 12:30 | Regex | parses years with an explicit sign | graveyard: Regex at L12 parses years with an explicit sign |
| 12:30 | Regex | parses multi-digit years | graveyard: Regex at L12 parses multi-digit years |
| 12:30 | Regex | parses multi-digit months | graveyard: Regex at L12 parses multi-digit months |
| 12:30 | Regex | parses weeks with an explicit plus sign | graveyard: Regex at L12 parses weeks with an explicit plus sign |
| 12:30 | Regex | parses multi-digit weeks | graveyard: Regex at L12 parses multi-digit weeks |
| 12:30 | Regex | parses days with an explicit plus sign | graveyard: Regex at L12 parses days with an explicit plus sign |
| 12:30 | Regex | parses multi-digit days | graveyard: Regex at L12 parses multi-digit days |
| 12:30 | Regex | parses time duration without an hours component | graveyard: Regex at L12 parses time duration without an hours component |
| 12:30 | Regex | parses hours with an explicit plus sign | graveyard: Regex at L12 parses hours with an explicit plus sign |
| 12:30 | Regex | parses negative minutes | graveyard: Regex at L12 parses negative minutes |
| 12:30 | Regex | parses negative seconds | graveyard: Regex at L12 parses negative seconds |
| 13:31 | Regex | keeps brackets around escaped format text | graveyard: Regex at L13 keeps brackets around escaped format text |
| 13:31 | Regex | leaves multi-character escaped format text unformatted | graveyard: Regex at L13 leaves multi-character escaped format text unformatted |
| 64:9 | ConditionalExpression | unparseable string is treated as zero milliseconds | graveyard: ConditionalExpression at L64 unparseable string is treated as zero milliseconds |
| 66:7 | CallExpression | no-argument duration formats as all zeros | graveyard: CallExpression at L66 no-argument duration formats as all zeros |
| 149:7 | ConditionalExpression | negative hours produces negative sign in ISO string | graveyard: ConditionalExpression at L149 negative hours produces negative sign in ISO string |
| 149:7 | ConditionalExpression | negative years makes toISOString start with minus | graveyard: ConditionalExpression at L149 negative years makes toISOString start with minus |
| 149:7 | LogicalOperator | negative hours produces negative sign in ISO string | graveyard: LogicalOperator at L149 negative hours produces negative sign in ISO string |
| 149:7 | LogicalOperator | negative days results in negative ISO string | graveyard: LogicalOperator at L149 negative days results in negative ISO string |
| 149:7 | ConditionalExpression | negative months produces negative sign in ISO string | graveyard: ConditionalExpression at L149 negative months produces negative sign in ISO string |
| 149:7 | LogicalOperator | negative years with positive months loses minus sign | graveyard: LogicalOperator at L149 negative years with positive months loses minus sign |
| 195:9 | ConditionalExpression | milliseconds() does not wrap overflow from object input | graveyard: ConditionalExpression at L195 milliseconds() does not wrap overflow from object input |
| 195:19 | StringLiteral | milliseconds() ignores the fraction of object input seconds | graveyard: StringLiteral at L195 milliseconds() ignores the fraction of object input seconds |
| 268:39 | StringLiteral | adding a duration drops the millisecond unit | graveyard: StringLiteral at L268 adding a duration drops the millisecond unit |
| 291:9 | ConditionalExpression | subtract with number and unit is treated as a duration | graveyard: ConditionalExpression at L291 subtract with number and unit is treated as a duration |

utc

| Line | Mutator | Bug | Test |
| --- | --- | --- | --- |
| 3:35 | Regex | hours-only offset string is silently ignored | graveyard: Regex at L3 hours-only offset string is silently ignored |

devHelper

| Line | Mutator | Bug | Test |
| --- | --- | --- | --- |
| 9:11 | ConditionalExpression | does not warn when string length is not 13 | graveyard: ConditionalExpression at L9 does not warn when string length is not 13 |
| 9:39 | ConditionalExpression | does not warn for non-13-digit strings | graveyard: ConditionalExpression at L9 does not warn for non-13-digit strings |
| 12:11 | ConditionalExpression | does not warn for non-4-digit numbers | graveyard: ConditionalExpression at L12 does not warn for non-4-digit numbers |
| 12:11 | LogicalOperator | does not warn for non-number values with length 4 | graveyard: LogicalOperator at L12 does not warn for non-number values with length 4 |
| 12:11 | ConditionalExpression | does not warn for non-number values with length 4 | graveyard: ConditionalExpression at L12 does not warn for non-number values with length 4 |
| 12:39 | ConditionalExpression | does not warn when number length is not 4 | graveyard: ConditionalExpression at L12 does not warn when number length is not 4 |
| 15:11 | ConditionalExpression | does not warn when only one argument is passed | graveyard: ConditionalExpression at L15 does not warn when only one argument is passed |
| 15:11 | LogicalOperator | does not warn when only one argument is passed even if customParseFormat is loaded | graveyard: LogicalOperator at L15 does not warn when only one argument is passed even if customParseFormat is loaded |
| 15:11 | EqualityOperator | does not warn when only one argument is passed | graveyard: EqualityOperator at L15 does not warn when only one argument is passed |
| 22:11 | ConditionalExpression | does not warn when a locale object is provided for an unloaded locale | graveyard: ConditionalExpression at L22 does not warn when a locale object is provided for an unloaded locale |
| 22:44 | ConditionalExpression | warns about an unloaded locale when a locale object is passed alone | graveyard: ConditionalExpression at L22 warns about an unloaded locale when a locale object is passed alone |
| 23:13 | ConditionalExpression | does not warn when setting an already loaded locale | graveyard: ConditionalExpression at L23 does not warn when setting an already loaded locale |

updateLocale

| Line | Mutator | Bug | Test |
| --- | --- | --- | --- |
| 5:9 | ConditionalExpression | non-existent locale with customConfig | graveyard: ConditionalExpression at L5 non-existent locale with customConfig |

## Needs you

Equivalent mutants (no test can tell them apart)

- customParseFormat ConditionalExpression at L26:10: The function returns 0 when minutes === 0, and mutating it to false falls back to the ternary branch where parts[0] === '+' ? -minutes : minutes, which evaluates to 0 anyway since minutes is 0. (17 probe cases found no difference)
- customParseFormat EqualityOperator at L52:21: Changing the loop bound from &lt;= 24 to &lt; 24 only omits the hour value 24, but meridiem function calls typically cover hours 1 to 12 (or up to 24 in some custom locales) where 24 is rarely or never a valid meridiem string return value. (3 probe cases found no difference)
- customParseFormat EqualityOperator at L55:23: The loop starts at i = 1 and checks meridiem(i, 0, isLowerCase). Since meridiem representations for hours typically distinguish AM/PM where 12 is noon/PM and 13-24 are PM, the exact hour 12 is never matched as afternoon (it's noon, usually handled by 12 PM), meaning i reaches 13 before matching PM for the 12-hour format loop, making i > 12 and i >= 12 behave identically for all valid meridiem inputs. (9 probe cases found no difference)
- customParseFormat ConditionalExpression at L94:9: Changing 'if (!ordinal)' to 'if (true)' makes the function immediately return when parsing ordinal day formats, but default locales like English do not define an ordinal function anyway, making the condition true by default. (23 probe cases found no difference)
- duration EqualityOperator at L35:30: For number = 0, isNegative returns false in both cases because Math.ceil(0) and Math.floor(0) are both 0. (5 probe cases found no difference)

Dead jobs (gave up)

- mutate-unit timezone: Stryker failed (exit 1): between DST-desynced zones (4ms) Get offsetName √ short (2ms) √ long (2ms) CustomPraseFormat √ normal (6ms) √ custom (6ms) startOf and endOf √ corrects for timezone offset in startOf (3ms) √ corrects for timezone offset in endOf (2ms) √ preserves locality when tz is called (...

Hard to test, consider refactoring

- customParseFormat: cognitive complexity 88, 4 dead or equivalent mutants

## Metrics

| Metric | Value |
| --- | --- |
| Survivors at the start | 288 |
| Killed | 81 |
| Equivalent, with probe evidence | 5 |
| Equivalent, without probe evidence | 0 |
| Dead | 0 |
| Not finished | 202 |
| First-attempt kill rate | 64.3% (74 of 115) |
| First-attempt kill rate, writer omega:writer | 51.2% (22 of 43) |
| First-attempt kill rate, writer tirion | 72.2% (52 of 72) |
| First-attempt kill rate, with a witness | 96.3% (26 of 27) |
| First-attempt kill rate, without a witness | 54.5% (48 of 88) |
| Median minutes per kill | 4.2 |
| Dollars per kill (estimate) | $0.17 |
| Flaky tests | 0 |

## How to check

```
git checkout graveyard/night-2026-12-23
npx jest test/plugin/customParseFormat.graveyard.test.js test/plugin/devHelper.graveyard.test.js test/plugin/duration.graveyard.test.js test/plugin/updateLocale.graveyard.test.js test/plugin/utc.graveyard.test.js test/core.graveyard.test.js --coverage=false
```
