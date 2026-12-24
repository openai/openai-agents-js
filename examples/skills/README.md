# Direct skills

Build the workspace with `pnpm build` after installing its dependencies. From the repository root, configure an API key and run the commands below. They send model requests and may incur charges. Use only trusted procedures and synthetic data. For offline exercises run `pnpm exec vitest run packages/agents-core/test/skills examples/skills/workflows.test.ts`.

| Command | What to check |
| --- | --- |
| `pnpm -C examples/skills start` | Compare a catalog read with the same policy selected in instructions. |
| `pnpm -C examples/skills start:local-skill` | Run the reviewed Node calculator on the host. A 2.1 kg parcel costs USD 6.70. |
| `pnpm -C examples/skills start:github-skill` | Read a pinned public repository using the anonymous GitHub API. Rate limits apply. |
| `pnpm -C examples/skills import-skill SKILL_ID [VERSION]` | Load a saved OpenAI skill. Omit the version for the default or request latest or a numeric version. |
| `pnpm -C examples/skills start:sandbox-bridge` | Compare default, shell-only and empty capabilities with a simulated workspace and a live model. |
| `pnpm -C examples/skills start:incident-updates` | Select one of two manual procedures for different audiences. |
| `pnpm -C examples/skills start:refund` | Summarize earlier messages, check the order, approve a simulated refund and inspect the ledger. |
| `pnpm -C examples/skills start:returns-audit` | Compare approval and rejection with the observer on and off. |
| `pnpm -C examples/skills start:badge-approval` | Restore a pending batch, then approve the reviewed template for four badges. Append `--reject` to decline. |

For an upload round trip, `pnpm -C examples/skills import-skill --create` creates a temporary skill and attempts deletion in a finally block. A network failure or process interruption can leave the upload in the project. Check the printed ID and clean up any remaining upload. Existing IDs are never deleted.

## Choose a source and a discovery mode

Use `Skill.fromMarkdown` or `await Skill.fromFile` for a single document starting with name and description in front matter. Directory imports snapshot SKILL.md plus files under assets, references and scripts. `fromDirectories` loads visible child packages. ZIP imports accept bytes or a local path, a 16 MiB limit, optional subpath and optional expectedSha256. Git adapters resolve refs to a commit before fetching content. Use a stable origin and the same revision on every worker when restoring approvals. The application owns caching, authentication and the lifetime of supplied clients. Use the [plugin examples](../plugins/README.md) for mixed catalogs.

For both skills and plugins, `GitSource.github` accepts up to 2 MiB of JSON per tree or blob response. This includes each directory lookup for a subpath and the Base64 encoding of each file. The recursive package tree can contain up to 1,024 entries, with up to 16 MiB of decoded files in total. Use a ZIP or a custom Git adapter for larger individual files within the package limit.

A directory import has one budget of 16 MiB and 1,024 entries. `Skill.fromDirectories` shares this budget across all visible child directories, including their `SKILL.md` files and enabled resource trees. Both files and directories count as entries. Exceeding either limit fails the whole import. Disable resources and scripts if you only need the documents.

Skill names and sources can each contain up to 64 UTF-16 code units and descriptions up to 1,024. The SDK limits each Markdown document, each complete `read_skill` result, the `list_skills` listing and the skill instructions added to a prompt to 64 KiB each, measured in UTF-8. Selected procedures and generated guidance for resources and scripts count toward these limits. An oversized standalone skill or catalog fails during loading or agent construction. Plugin imports report invalid child skills in `skipped`. Keep procedures short, move longer material to paged text resources and split large catalogs across agents. Application instructions and conversation history need their own context budget.

Full lists descriptions. Compact exposes names and adds list_skills to browse descriptions. Use the exact displayed name with read_skill. Set manualOnly to hide a document until selected by the application. A clone with a new skillConfig resets omitted options. Use agent.skillConfig.replace to preserve options. A text reader can page through eight paths or 4,096 characters at a time after selection. Start at offset zero with an empty path to list files. History alone cannot unlock a new run. Omitted files cannot be restored by an agent setting.

## Execution and observation

Scripts start disabled. A catalog read authorizes scripts on subsequent turns only. The host runner limits output to 64 KiB and execution to 30 seconds. On POSIX the runner terminates the script process group. On Windows the host runner requires Python 3 on PATH as `python` to manage a Windows job, including for Node scripts. A regular Agent can run Node or Python on the host after an explicit allowScripts grant on the local directory. This has the privileges of your account. Review all files and treat arguments as untrusted. Only enable `start:github-skill --helpers` after reviewing the pinned scripts and installing Deno 2. That example uses a local workspace and Deno permissions for reading the workspace and accessing the docs host. Use a separate isolated provider for untrusted execution.

Agent-wide execution grants, remote packages and SandboxAgent scripts require an explicit ScriptRuntime. A package runtime takes precedence. An explicit package denial wins. Disabling the reader still leaves staged files accessible to a script. A custom runner must recheck access and application policy immediately before effects. Rotate runtimeId when ownership, destination or privileges change. Store checkpoints securely with state.toString() and restore using the same graph, sources, files and policy. Use a transaction and an idempotency key for real effects.

`allowedScripts` limits both callable entry points and the files under `scripts/` that the SDK passes to a runner or stages in a sandbox. For example, `allowedScripts: ['scripts/quote.mjs']` keeps `assets/rates.json` and excludes both `scripts/helper.mjs` and `scripts/rates.json`. Put shared modules and data in `assets/` or `references/` and update imports accordingly. Omit the option only if the runner can receive the full snapshot and the model can invoke every supported script. An empty list disables all entry points. Resource reading has its own policy.

Realtime supports full discovery and text reads. Refreshing the active agent with `session.updateAgent(agent)` keeps the current selection. After switching to a different agent or reconnecting, use `read_skill` again for dynamically selected skills. Sandbox workspace skills must use distinct names. Use hooks to observe requests. Inspect turn.skills.instructions and turn.skills.read_skill for delivery after filtering. Setting diagnostics adds skill_resolution and skill_read spans, including a count of missing runtimes. With sensitive tracing off, delivered names are redacted. Tool arguments and results can include document content when sensitive tracing is on. A read that ends the run immediately can succeed without a later delivery.

A clone cannot discard a default runtime if the replacement would redirect a retained grant to the host. Keep the runtime with skillConfig.replace, deny scripts explicitly or review the local grant and construct a new agent. ScriptRuntime.sandbox requires a POSIX sandbox with /bin/sh and a client that returns structured exec results and provides session or client deletion. UnixLocal and Docker implement structured exec. Providers offering only formatted execCommand transcripts need a custom runner.

Create a SandboxAgent and its Runner from the same SDK module, including for handoffs. The runner rejects a sandbox target from another module before the target model runs.

When a child agent uses skills, create its Agent.asTool() and the parent Runner with the same SDK module. Checkpoints can retain the catalog of an unused child across CommonJS and ESM. Calling that child across module formats fails before dispatch because the parent cannot receive the child's approval requests.
