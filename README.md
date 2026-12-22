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

> Work in progress. The design is in [SPEC.md](SPEC.md), and the build plan in [BUILD_PROMPTS.md](BUILD_PROMPTS.md).

## License

[MIT](LICENSE)
