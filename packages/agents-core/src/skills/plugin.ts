import { skillHost } from '@openai/agents-core/_shims';
import { UserError } from '../errors';
import { MCPServerStreamableHttp, matchesPluginEndpoint } from '../mcp';
import { permission, resolveNames, type SkillPermission } from './config';
import {
  decode,
  type Files,
  fingerprint,
  MAX_PLUGIN_MANIFEST_BYTES,
} from './files';
import { copySkill, fromSnapshot, Skill } from './skill';
import { ScriptRuntime } from './runtime';
import {
  type ArchiveOptions,
  type GitOptions,
  type GitSource,
  unzip,
} from './sources';

export type PluginOptions = {
  alias?: string;
  servers?: Readonly<Record<string, MCPServerStreamableHttp>>;
  allowResources?: SkillPermission;
  allowScripts?: SkillPermission;
  scriptRuntime?: ScriptRuntime;
};
const MAX_MCP_SERVERS = 256;
const schema = 'https://agent-plugins.org/schemas/1.1.0/';
const metadata = [
  'version',
  'displayName',
  'description',
  'homepage',
  'repository',
  'license',
  'privacyPolicyUrl',
  'termsOfServiceUrl',
];
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function read(data?: Uint8Array): Record<string, unknown> {
  if (!data || data.byteLength > MAX_PLUGIN_MANIFEST_BYTES) return {};
  try {
    const result = JSON.parse(decode(data));
    if (object(result)) return result;
  } catch {
    /* Do not echo manifest data. */
  }
  return {};
}
function validName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= 64 &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name) &&
    !name.includes('..') &&
    !name.includes('--')
  );
}
function manifestName(files: Files, skipped: string[]) {
  const data = read(files.get('plugin.json'));
  const { name, author = {}, keywords = [], extensions = {} } = data;
  if (
    !validName(name) ||
    data.$schema !== schema + 'plugin.schema.json' ||
    metadata.some((k) => k in data && typeof data[k] !== 'string') ||
    !object(author) ||
    Object.entries(author).some(
      ([k, v]) =>
        !['name', 'email', 'url'].includes(k) || typeof v !== 'string',
    ) ||
    !Array.isArray(keywords) ||
    keywords.some((k) => typeof k !== 'string') ||
    !object(extensions) ||
    Object.entries(extensions).some(
      ([k, v]) => !/^[^.\s]+(?:\.[^.\s]+)+$/.test(k) || !object(v),
    )
  )
    throw new UserError('Expected a valid Agent Plugins 1.1.0 plugin.json.');
  for (const key of Object.keys(data))
    if (
      ![
        ...metadata,
        '$schema',
        'name',
        'author',
        'keywords',
        'extensions',
      ].includes(key)
    )
      skipped.push('Unknown plugin.json field: ' + key);
  if (Object.keys(extensions).length)
    skipped.push('Plugin extensions are unsupported.');
  if (files.has('hooks.json') || files.has('hooks.json/'))
    skipped.push('Plugin hooks are unsupported.');
  return name;
}

function bindClients(
  files: Files,
  clients: PluginOptions['servers'],
  skipped: string[],
) {
  const servers: MCPServerStreamableHttp[] = [];
  if (!files.has('mcp.json') && !files.has('mcp.json/')) return servers;
  const data = read(files.get('mcp.json'));
  if (
    data.$schema !== schema + 'mcp.schema.json' ||
    !object(data.mcpServers) ||
    Object.keys(data).length !== 2
  ) {
    skipped.push('Invalid mcp.json.');
    return servers;
  }
  // Count unsupported entries too, before binding clients or recording diagnostics.
  const keys = Object.keys(data.mcpServers);
  if (keys.length > MAX_MCP_SERVERS) {
    skipped.push('Invalid mcp.json.');
    return servers;
  }
  for (const key of keys) {
    const decl = data.mcpServers[key];
    const client = clients?.[key];
    if (
      object(decl) &&
      Object.keys(decl).length === 2 &&
      decl.type === 'streamable-http' &&
      typeof decl.url === 'string' &&
      client &&
      matchesPluginEndpoint(client, decl.url)
    )
      servers.push(client);
    else skipped.push('Unsupported or unbound MCP server: ' + key);
  }
  return servers;
}

function capture<T extends PluginOptions>(options: T) {
  const copy = { ...options };
  copy.allowResources = permission(copy.allowResources);
  copy.allowScripts = permission(copy.allowScripts);
  if (copy.servers) copy.servers = { ...copy.servers };
  return copy;
}

function granted(rule: SkillPermission) {
  return typeof rule === 'boolean' ? rule : rule.length > 0;
}
function includeFiles(options: PluginOptions) {
  return (
    granted(options.allowResources ?? true) ||
    granted(options.allowScripts ?? false)
  );
}

/** A trusted bundle of procedures and application-owned MCP clients. */
export class Plugin {
  readonly name: string;
  readonly declaredName: string;
  readonly revision?: string;
  readonly sha256: string;
  readonly skills: readonly Skill[];
  readonly servers: readonly MCPServerStreamableHttp[];
  readonly skipped: readonly string[];
  constructor({
    name,
    declaredName = name,
    skills = [],
    servers = [],
    skipped = [],
    revision,
  }: {
    name: string;
    declaredName?: string;
    skills?: readonly Skill[];
    servers?: readonly MCPServerStreamableHttp[];
    skipped?: readonly string[];
    revision?: string;
  }) {
    if (
      !validName(name) ||
      !validName(declaredName) ||
      (revision !== undefined && !revision.trim())
    )
      throw new UserError('Invalid plugin name or revision.');
    this.name = name;
    this.declaredName = declaredName;
    this.revision = revision;
    this.skills = Object.freeze(
      skills.map((skill) =>
        skill.source === name ? skill : copySkill(skill, name),
      ),
    );
    this.servers = Object.freeze([...servers]);
    this.skipped = Object.freeze([...skipped]);
    this.sha256 = fingerprint(
      this.skills.map((s) => [s.name, s.description, s.sha256]).sort(),
    );
    Object.freeze(this);
  }

  private static load(
    {
      files,
      origin,
      revision,
    }: { files: Files; origin: string; revision?: string },
    options: PluginOptions,
    local = false,
  ) {
    const skipped: string[] = [];
    const declaredName = manifestName(files, skipped);
    const name = options.alias ?? declaredName;
    if (files.has('skills')) skipped.push('Invalid skills directory.');
    const folders = new Set(
      [...files.keys()]
        .filter((p) => p.startsWith('skills/') && p !== 'skills/')
        .map((p) => p.split('/')[1]),
    );
    const packages = new Map<string, Files>();
    for (const folder of [...folders].sort()) {
      const prefix = 'skills/' + folder + '/';
      const contents = new Map(
        [...files]
          .filter(([p]) => p.startsWith(prefix))
          .map(([p, d]) => [p.slice(prefix.length), d]),
      );
      try {
        const skill = Skill.fromMarkdown(decode(contents.get('SKILL.md')));
        if (
          skill.name !== folder ||
          !/^[\p{Ll}\p{Lo}\p{N}]+(?:-[\p{Ll}\p{Lo}\p{N}]+)*$/u.test(folder)
        )
          throw new Error();
        packages.set(folder, contents);
      } catch {
        skipped.push('Invalid skill: ' + folder);
      }
    }
    const names = new Map([...packages.keys()].map((key) => [key, key]));
    const resources = resolveNames(
      names,
      'allowResources',
      options.allowResources,
    );
    const scripts = resolveNames(names, 'allowScripts', options.allowScripts);
    if (options.scriptRuntime && !granted(options.allowScripts ?? false))
      throw new UserError('A runtime requires a script grant.');
    const skills = [...packages].map(([key, files]) =>
      fromSnapshot(
        { files, origin, revision },
        {
          source: name,
          allowResources: resources?.has(key),
          allowScripts: scripts?.has(key),
          scriptRuntime: scripts?.has(key) ? options.scriptRuntime : undefined,
        },
        local ? 'plugin' : undefined,
      ),
    );
    return new Plugin({
      name,
      declaredName,
      revision,
      skills,
      servers: bindClients(files, options.servers, skipped),
      skipped,
    });
  }
  static async fromDirectory(path: string, options: PluginOptions = {}) {
    options = capture(options);
    return Plugin.load(
      await (await skillHost()).pluginDirectory(path, includeFiles(options)),
      options,
      true,
    );
  }
  static async fromZip(
    input: string | Uint8Array,
    options: PluginOptions & ArchiveOptions = {},
  ) {
    options = capture(options);
    return Plugin.load(
      {
        ...(await unzip(input, 'plugin.json', options)),
        revision: options.revision,
      },
      options,
    );
  }
  static async fromGit(git: GitSource, options: PluginOptions & GitOptions) {
    options = capture(options);
    return Plugin.load(
      await git.load('plugin.json', options, includeFiles(options)),
      options,
    );
  }
}
