# Evaluate direct skills and plugins

The fixtures and scoring protocol follow [Python #7007](https://github.com/openai/openai-agents-python/pull/7007) at 13bff19. The model, tools, runner, history observation, workflow scoring and isolated task adapters use TypeScript. The Python 3.12 driver keeps the reference assignments, native controls and report formats. It needs no Python Agents SDK. Build the workspace from the repository root. Use Node 24 or another supported Node release with TypeScript stripping.

## Offline

Run `pnpm exec vitest run integration-tests/skills/eval.test.ts` from the repository root. Then change to `integration-tests/skills` for the driver commands below.

```sh
python3 -B -m unittest bench.test_panels
python3 -B -m bench.panel --panel standard --model offline --dry-run
python3 -B -m bench.skill_benchmark run --models offline --suite p0 --matrix --control --sdk-only --dry-run
```

The standard panel pairs full and compact on 29 selection and 15 service requests. Dev adds the alternative guidance. Transfer has 105 English and Japanese probes. Repeat reruns a fixed subset. Scale adds 39 distractors. The first read, later delivery by call ID and exact document, ordered service actions and final code are separate metrics. Selection stops on read_skill and does not imply delivery. A correct result from parallel calls can fail the procedure check. Multi-turn workflows require the document in the action request, including on replay, and a prior affirmative decision before a dependent quote. Expected labels stay in the scorer.

## Opt-in live comparisons

Each command below that runs a model incurs charges. Use a dedicated service account in an interactive shell with OPENAI_API_KEY_SOURCE set by trusted shell configuration. Select a model available to the project. Start with a dry run to count assignments. Use --limit 2 for a short panel check. A partial panel cannot produce a full report.

```sh
python3 -B -m bench.panel --model MODEL --panel standard > standard.log
python3 -B -m bench.skill_report standard.log --panel standard --model MODEL
python3 -B -m bench.skill_benchmark run --models MODEL --suite smoke --sdk-only --control
python3 -B -m bench.skill_benchmark history
python3 -B -m bench.skill_benchmark report RUN_DIRECTORY
```

The smoke suite has five requests. The all suite covers transfer. The p0, p0-extended and p0-holdout suites contain 63, 180 and 61 workflows. Each trial starts a new Node process. Model timing excludes Node startup. The default SDK arm uses full discovery. Add --matrix for compact and both guidance variants, --control for the same service without skills, and --jobs to bound concurrency. Review counts, errors, complete usage and paired differences in index.html. Prices are dated reference estimates. Supply --prices with a JSON map from model ID to input, cached input and output USD per million tokens. Supply --baseline for a compatible earlier run.

Omitting --sdk-only runs the installed Codex CLI on POSIX with a temporary home, read-only workspace, synthetic MCP lookup service and dedicated credentials. Review the local executable and install the Python mcp package in the driver environment before opting in. Use --codex-version to require an exact installed version or --reuse-codex RUN_DIRECTORY to reuse a compatible complete reference. A native file read is an observation. Compare actual actions and answers across clients. Keep reports and logs private.

With [Skill Reach 0.1.0](https://github.com/google/skill-reach/tree/aa9bd3cc847827bc29963320ce227c9ee7c23d72) installed, use `python3 -B -m bench.skill_reach --model MODEL --catalog full` or compact. Add --stress for the explicit routing prompt. The adapter records ordered attempts, success and delivery without stopping on a match.

## Isolated task adapters

Import runSkillsBench, runSkillUse and skillUseTrace from tasks.ts. Supply an execute callback bound to an isolated task workspace without host credentials or unrestricted network access. Provide a fresh workspace for each arm. For SkillsBench pass the original task.md, a model, skills and catalog set to null for the control or full or compact for treatment. Remove all skill files from the control workspace. In treatment expose only required resources alongside the SDK reader. Run the benchmark verifier separately in the isolated environment. For Skill-Use pass the generated prompt and one skill. Encode one JSON line for each event yielded by skillUseTrace. The trigger scorer counts attempts. Check step.delivered and verifier reward separately. Traces can contain tool input and output.
