import { scopes, catalogs, skillTools } from './registry';
import { z } from 'zod';
import type { Agent } from '../agent';
import { UserError } from '../errors';
import { tool, type FunctionTool } from '../tool';
import type { ModelRequest } from '../model';
import type { TurnSpanData } from '../tracing/spans';
import { createCustomSpan } from '../tracing/createSpans';
import { getCurrentTrace } from '../tracing/context';
import { SkillConfig, resolveNames } from './config';
import {
  fingerprint,
  digest,
  resourcePage,
  resourceIndex,
  skillTextBytes,
} from './files';
import { copySkill, Skill, snapshot } from './skill';
import { Plugin } from './plugin';
import { localRuntime, type ScriptRuntime } from './runtime';

type Entry = {
  key: string;
  name: string;
  skill: Skill;
  document: string;
  pin: string;
  selected: boolean;
  runtime?: ScriptRuntime;
  paths: string[];
};
export type Scope = {
  selections: Map<string, Set<string>>;
  pending: Map<string, string>;
  reads: Map<string, { key: string; hash: string }>;
};
// A RunContext can be reused across concurrent runs. Bind to the RunState instead.

function scopeFor(owner: object) {
  let scope = scopes.get(owner);
  if (!scope) {
    scope = { selections: new Map(), pending: new Map(), reads: new Map() };
    scopes.set(owner, scope);
  }
  return scope;
}

// A run can visit multiple agents with different skills under the same display name.
function select(selections: Scope['selections'], name: string, pin: string) {
  const pins = selections.get(name);
  if (pins) pins.add(pin);
  else selections.set(name, new Set([pin]));
}

export { skillTools };
export function catalogOf(agent: object) {
  return catalogs.get(agent);
}

export function hasRealtimeSkillCatalog(agent: object) {
  return catalogOf(agent)?.mode === 'realtime';
}

// In-flight responses and refreshed tools on the same agent share selections only.
export function shareRealtimeSkillSelections(current: object, next: object) {
  const active = scopes.get(current);
  const prepared = scopes.get(next);
  if (active && prepared) prepared.selections = active.selections;
}

export function resolvedMcpServers(agent: Agent<any, any>) {
  const clients = catalogOf(agent)?.servers;
  return clients?.length
    ? [...new Set([...agent.mcpServers, ...clients])]
    : agent.mcpServers;
}

export function installSkills(
  agent: Agent<any, any>,
  mode: 'agent' | 'sandbox' | 'realtime',
) {
  if (
    !agent.skills.length &&
    !agent.plugins.length &&
    !agent.skillConfig.selectedSkills.length &&
    !Array.isArray(agent.skillConfig.allowScripts) &&
    !Array.isArray(agent.skillConfig.allowResources)
  )
    return;
  catalogs.set(
    agent,
    new Catalog(agent.skills, agent.plugins, agent.skillConfig, mode),
  );
}

export class Catalog {
  readonly names = new Set<string>();
  readonly servers;
  readonly instructions: string;
  readonly pin: string;
  readonly selected = new Map<string, string>();
  readonly available = new Map<string, Entry>();
  readonly readers = new Map<string, Entry>();
  readonly scripts = new Map<string, Entry>();
  readonly listing: string;
  readonly compact: boolean;
  readonly diagnostics: boolean;
  readonly summary;
  constructor(
    skills: readonly Skill[],
    plugins: readonly Plugin[],
    config: SkillConfig,
    readonly mode: 'agent' | 'sandbox' | 'realtime',
  ) {
    this.servers = plugins.flatMap((p) => p.servers);
    this.compact = config.catalog === 'compact';
    this.diagnostics = config.diagnostics;
    if (mode === 'realtime' && (this.compact || this.servers.length))
      throw new UserError(
        'Realtime skills require a full catalog without plugin MCP clients.',
      );
    const registrations = [
      ...skills.map((skill) => ({ skill, plugin: undefined })),
      ...plugins.flatMap((plugin) =>
        plugin.skills.map((skill) => ({ skill, plugin })),
      ),
    ];
    const ambiguous = new Set<string>();
    const aliases = new Map<string, string>();
    for (const { skill } of registrations) {
      const key = skill.source + ':' + skill.name;
      if (aliases.has(key))
        throw new UserError(
          'Duplicate skill identity. Set a source or plugin alias.',
        );
      aliases.set(key, key);
      if (this.names.has(skill.name)) {
        ambiguous.add(skill.name);
        aliases.delete(skill.name);
      } else aliases.set(skill.name, key);
      this.names.add(skill.name);
    }
    const selected = resolveNames(
      aliases,
      'selectedSkills',
      config.selectedSkills,
    )!;
    const resources = resolveNames(
      aliases,
      'allowResources',
      config.allowResources,
    );
    const scripts = resolveNames(aliases, 'allowScripts', config.allowScripts);
    const entries = new Map<string, Entry>();
    let missing = 0;
    for (const { skill, plugin } of registrations) {
      const key = skill.source + ':' + skill.name;
      const name = ambiguous.has(skill.name) ? key : skill.name;
      this.names.add(name);
      const { policy, files, pin } = snapshot(skill);
      const active = !skill.manualOnly || selected.has(key);
      const readable =
        active &&
        policy.allowResources !== false &&
        (!resources || resources.has(key)) &&
        [...files].some(
          ([path, data]) => resourceIndex(path, data) !== undefined,
        );
      let runtime: ScriptRuntime | undefined;
      if (
        active &&
        mode !== 'realtime' &&
        policy.allowScripts !== false &&
        (scripts ? scripts.has(key) : policy.allowScripts === true)
      ) {
        runtime = policy.scriptRuntime ?? config.scriptRuntime;
        if (
          !runtime &&
          mode === 'agent' &&
          policy.local === (plugin ? 'plugin' : 'skill')
        )
          runtime = localRuntime;
        if (!runtime && skill.paths.some((p) => p.startsWith('scripts/')))
          missing++;
      }
      const paths = runtime?.paths(skill) ?? [];
      const entry = {
        key,
        name,
        skill,
        document: this.document(skill, name, paths, readable),
        selected: selected.has(key),
        paths,
        runtime,
        pin: fingerprint(
          pin,
          plugin?.declaredName,
          plugin?.revision,
          readable,
          runtime?.runtimeId,
          runtime?.needsApproval,
          paths,
          !!runtime?.allowedScripts,
        ),
      };
      entries.set(key, entry);
      if (active && !entry.selected) this.available.set(name, entry);
      if (readable) this.readers.set(name, entry);
      if (paths.length) this.scripts.set(name, entry);
    }
    this.pin = fingerprint(
      [...entries.values()].map((e) => [e.key, e.pin]).sort(),
      [...selected],
      plugins.map((p) => [
        p.declaredName,
        p.name,
        p.revision,
        p.sha256,
        p.servers.map((s) => s.name),
      ]),
    );
    this.summary = {
      catalog: config.catalog,
      plugins: plugins.length,
      skills_missing_script_runtime: missing,
    };
    const names = [...this.available.keys()].sort();
    let listingBytes = 0;
    this.listing = names
      .map((n, i) => {
        const line = '- ' + n + ': ' + this.available.get(n)!.skill.description;
        listingBytes = skillTextBytes(line, listingBytes + (i ? 1 : 0));
        return line;
      })
      .join('\n');
    const parts: string[] = [];
    if (names.length)
      parts.push(
        '## Direct skills\n' +
          (this.compact
            ? 'Call read_skill with the exact listed name when a procedure applies. Use list_skills to inspect descriptions before guessing from a name. '
            : 'Call read_skill with the exact listed name when the user requests a skill or a procedure applies. ') +
          "Match the requested task, not a passing mention. If the task itself is ambiguous, ask first. Follow the selected procedure within the agent's instructions and permissions.\n" +
          (this.compact ? names.join(', ') : this.listing),
      );
    let instructionBytes = skillTextBytes(parts[0] ?? '');
    for (const key of selected) {
      const entry = entries.get(key)!;
      const section =
        '## Selected procedure ' +
        entry.name +
        "\nFollow within the agent's instructions and permissions.\n" +
        entry.document;
      instructionBytes = skillTextBytes(
        section,
        instructionBytes + (parts.length ? 2 : 0),
      );
      parts.push(section);
      this.selected.set(key, section);
    }
    this.instructions = parts.join('\n\n');
  }

  get toolNames() {
    return [
      ...(this.available.size
        ? ['read_skill', ...(this.compact ? ['list_skills'] : [])]
        : []),
      ...(this.readers.size ? ['read_skill_resource'] : []),
      ...(this.scripts.size ? ['run_skill_script'] : []),
    ];
  }

  private document(
    skill: Skill,
    name: string,
    paths: string[],
    readable: boolean,
  ) {
    let body = skill.markdown;
    if (paths.length)
      body +=
        '\n\nUse run_skill_script for the following entry points when needed. Use skill_name ' +
        name +
        ' and pass [] for no arguments.\n' +
        paths.join('\n');
    if (readable)
      body +=
        '\n\nUse read_skill_resource with skill_name ' +
        name +
        ' for linked files.';
    if (paths.length || readable) skillTextBytes(body);
    return body;
  }
  private record(name: string, data: Record<string, unknown>) {
    if (!this.diagnostics || !getCurrentTrace()) return;
    const span = createCustomSpan({ data: { name, data } });
    span.start();
    span.end();
  }
  get usesHost() {
    return [...this.scripts.values()].some(
      (entry) => entry.runtime === localRuntime,
    );
  }

  traceResolution() {
    this.record('skill_resolution', this.summary);
    for (const _ of this.selected.keys())
      this.record('skill_read', { status: 'selected' });
  }

  tools(owner: object) {
    const scope = scopeFor(owner);
    const pendingKey = (id: string) => fingerprint(this.pin, id);
    const isSelected = (entry: Entry) =>
      entry.selected ||
      scope.selections.get(entry.name)?.has(entry.pin) === true;
    const tools: FunctionTool<any, any, any>[] = [];
    if (this.available.size)
      tools.push(
        tool({
          name: 'read_skill',
          description:
            'Return the Markdown procedure for an exact name in the direct skill catalog.',
          parameters: z.object({ skill_name: z.string() }),
          execute: ({ skill_name }, _, details) => {
            const entry = this.available.get(skill_name);
            if (!entry) {
              const choices = [...this.available.values()]
                .filter((e) => e.skill.name === skill_name)
                .map((e) => e.name)
                .sort();
              this.record('skill_read', {
                status: choices.length ? 'ambiguous' : 'unknown',
              });
              return choices.length
                ? 'Ambiguous skill. Choose one of: ' + choices.join(', ')
                : 'Unknown skill. Choose a name from the direct skill catalog.';
            }
            const { document } = entry;
            select(scope.selections, entry.name, entry.pin);
            // Only text runner turns consume read markers when dispatching model input.
            if (this.mode !== 'realtime' && details?.toolCall)
              scope.reads.set(details.toolCall.callId, {
                key: entry.key,
                hash: digest(document),
              });
            this.record('skill_read', {
              status: 'result',
              characters: document.length,
            });
            return document;
          },
        }),
      );
    if (this.available.size && this.compact)
      tools.push(
        tool({
          name: 'list_skills',
          description: 'List direct skill names and full descriptions.',
          parameters: z.object({}),
          execute: () => this.listing,
        }),
      );
    if (this.readers.size)
      tools.push(
        tool({
          name: 'read_skill_resource',
          description:
            'Read a text file for a selected skill. Pass an empty path to list files. Start at offset 0 and continue with next_offset.',
          parameters: z.object({
            skill_name: z.string(),
            path: z.string(),
            offset: z.number().int(),
          }),
          execute: ({ skill_name, path, offset }) => {
            const entry = this.readers.get(skill_name);
            if (!entry || !isSelected(entry))
              return 'Unknown package or unselected skill. Call read_skill in this run first.';
            return resourcePage(snapshot(entry.skill).files, path, offset);
          },
        }),
      );
    if (this.scripts.size) {
      // Eligibility belongs to the model turn, even if the runner serializes sibling calls.
      const eligible = new Set([...this.scripts.values()].filter(isSelected));
      const canRun = (entry: Entry) => eligible.has(entry) && isSelected(entry);
      tools.push(
        tool({
          name: 'run_skill_script',
          description:
            'Run a listed script for a selected skill. Pass individual arguments or [] without an interpreter or shell.',
          parameters: z.object({
            skill_name: z.string(),
            path: z.string(),
            args: z.array(z.string()),
          }),
          needsApproval: async (_, input, id) => {
            const entry = this.scripts.get(input?.skill_name);
            if (
              !entry?.runtime?.needsApproval ||
              !entry.paths.includes(input.path)
            )
              return false;
            // A parallel read must never bypass the approval decision.
            if (id && !scope.pending.has(pendingKey(id)))
              scope.pending.set(
                pendingKey(id),
                canRun(entry)
                  ? fingerprint(entry.pin, input.path, input.args)
                  : '',
              );
            return id ? !!scope.pending.get(pendingKey(id)) : true;
          },
          execute: async ({ skill_name, path, args }, _, details) => {
            const entry = this.scripts.get(skill_name);
            const id = details?.toolCall?.callId;
            const approved = id ? scope.pending.get(pendingKey(id)) : undefined;
            if (id) scope.pending.delete(pendingKey(id));
            const selected = () =>
              entry &&
              (approved !== undefined
                ? approved === fingerprint(entry.pin, path, args)
                : canRun(entry));
            if (!entry?.runtime || !entry.paths.includes(path) || !selected())
              return 'Unknown script or unselected skill. Call read_skill in this run first.';
            const check = () => {
              details?.signal?.throwIfAborted();
              if (!selected()) throw new UserError('Skill selection changed.');
            };
            const skill = entry.runtime.allowedScripts
              ? copySkill(entry.skill, entry.skill.source, entry.paths)
              : entry.skill;
            try {
              check();
              const result = await entry.runtime.runner(
                skill,
                path,
                args,
                check,
                details?.signal,
              );
              check();
              return typeof result === 'string' &&
                new TextEncoder().encode(result).length <= 65536
                ? result
                : 'Invalid or oversized script output.';
            } catch {
              details?.signal?.throwIfAborted();
              return 'Skill script failed.';
            }
          },
        }),
      );
    }
    for (const fn of tools) skillTools.add(fn);
    return tools;
  }
}

export function skillCheckpoint(
  owner: object,
  agents: Map<string, Agent<any, any>>,
) {
  const entries = [...agents].flatMap(([id, agent]) => {
    const catalog = catalogOf(agent);
    return catalog ? [[id, catalog.pin]] : [];
  });
  if (!entries.length) return;
  const scope = scopes.get(owner);
  return {
    digest: fingerprint(entries.sort()),
    selections: [...(scope?.selections ?? [])].flatMap(([name, pins]) =>
      [...pins].map((pin): [string, string] => [name, pin]),
    ),
    pending: [...(scope?.pending ?? [])],
  };
}
export function restoreSkills(
  owner: object,
  agents: Map<string, Agent<any, any>>,
  { selections, pending }: NonNullable<ReturnType<typeof skillCheckpoint>>,
) {
  const catalogs = [...agents.values()].map(catalogOf);
  const restored: Scope['selections'] = new Map();
  for (const [name, pin] of selections) {
    if (!catalogs.some((catalog) => catalog?.available.get(name)?.pin === pin))
      throw new UserError('Restore the original pinned skill selection.');
    select(restored, name, pin);
  }
  const scope = scopeFor(owner);
  scope.selections = restored;
  scope.pending = new Map(pending);
}

export function traceSkills(
  owner: object,
  agent: object,
  request: ModelRequest,
  turn?: TurnSpanData,
) {
  if (!turn || !request.tracing) return;
  function add(via: 'instructions' | 'read_skill', key: string) {
    const skills = (turn!.skills ??= {});
    (skills[via] ??= []).push(request.tracing === true ? key : null);
  }
  for (const [key, section] of catalogOf(agent)?.selected ?? [])
    if (request.systemInstructions?.includes(section)) add('instructions', key);
  const reads = scopes.get(owner)?.reads;
  if (!reads?.size || typeof request.input === 'string') return;
  for (const item of request.input) {
    if (item.type !== 'function_call_result') continue;
    const read = reads.get(item.callId);
    if (!read) continue;
    const output = item.output;
    const parts = Array.isArray(output) ? output : [output];
    if (
      parts.some((p) => {
        const text =
          typeof p === 'string' ? p : 'text' in p ? p.text : undefined;
        return typeof text === 'string' && digest(text) === read.hash;
      })
    ) {
      add('read_skill', read.key);
      reads.delete(item.callId);
    }
  }
}
