# Combine plugins and standalone skills

After installing dependencies and building the workspace, configure an API key. These examples send live model requests and may incur charges. Run from the repository root.

| Command | Expected observation |
| --- | --- |
| `pnpm -C examples/plugins start` | Read the returns procedure and its timing table. Card refunds normally take 3 to 5 business days. |
| `pnpm -C examples/plugins start:skills-and-plugins` | Choose shipping:status or returns:status by intent in a compact catalog. |
| `pnpm -C examples/plugins start:return-quote` | Supply the weight in a second turn and run the local example calculator for a USD 5.55 quote. Review that script before granting host execution. |
| `pnpm -C examples/plugins start:session-planner` | Consult the bundled program and select D1 and T2 without overlap. |
| `pnpm -C examples/plugins start:venue-handoff` | The Venue agent receives directions in its instructions after a handoff. Check exit 4 and lift B. |

Inspect [the returns manifest](assets/returns/plugin.json) and its skills directory. Plugin.fromDirectory, fromZip and fromGit expect the Agent Plugins 1.1.0 schema. Check plugin.skipped and the required skills before serving requests. A malformed root manifest fails import. Optional invalid skills, hooks, extensions and unbound servers are reported or skipped. Loading never launches manifest commands.

Pass a servers map keyed by the names in mcp.json to bind existing MCPServerStreamableHttp clients. Only exact HTTPS endpoint matches with a streamable-http declaration are supported. Configure authentication, connect, approve tools and close clients in the application. Keep endpoints stable. Use a plugin alias when loading two copies. Exact selectors support unique names and qualified keys. Permission patterns match qualified keys at agent level and child names at plugin level. Review [script grants and tracing](../skills/README.md) before enabling execution.
