import { skillHost } from '@openai/agents-core/_shims';
import { snapshots } from './registry';
import { UserError } from '../errors';
import { parseSkillFrontmatter } from './frontmatter';
import {
  attachment,
  decode,
  digest,
  type Files,
  fingerprint,
  skillTextBytes,
} from './files';
import {
  type ArchiveOptions,
  type GitOptions,
  type GitSource,
  type OpenAISkillOptions,
  openaiSkill,
  unzip,
} from './sources';
import { ScriptRuntime } from './runtime';

type DocumentOptions = {
  source?: string;
  manualOnly?: boolean;
  revision?: string;
};
export type SkillOptions = DocumentOptions & {
  allowResources?: boolean;
  allowScripts?: boolean;
  scriptRuntime?: ScriptRuntime;
};
type Snapshot = { files: Files; origin: string; revision?: string };
type Policy = Pick<
  SkillOptions,
  'allowResources' | 'allowScripts' | 'scriptRuntime'
> & { local?: 'skill' | 'plugin' };
export type Details = {
  files: Files;
  origin: string;
  policy: Policy;
  pin: string;
};
export function snapshot(skill: Skill) {
  return snapshots.get(skill)!;
}

export function includeFiles(options: SkillOptions) {
  return options.allowResources !== false || options.allowScripts === true;
}
export function fromSnapshot(
  { files, origin, revision }: Snapshot,
  options: SkillOptions,
  route?: Policy['local'],
) {
  const doc = Skill.fromMarkdown(decode(files.get('SKILL.md')), {
    ...options,
    revision: revision ?? options.revision,
  });
  const { allowResources, allowScripts, scriptRuntime } = options;
  if (scriptRuntime !== undefined && allowScripts !== true)
    throw new UserError('A skill runtime requires an explicit script grant.');
  const resources: Files = new Map();
  if (includeFiles(options))
    for (const [key, value] of files)
      if (attachment.test(key) && !key.endsWith('/')) resources.set(key, value);
  return register(doc, origin, resources, {
    allowResources,
    allowScripts,
    scriptRuntime,
    local: allowScripts === true ? route : undefined,
  });
}

function register(skill: Skill, origin: string, files: Files, policy: Policy) {
  const pin = fingerprint(
    skill.source,
    skill.name,
    skill.description,
    skill.revision,
    skill.sha256,
    origin,
    skill.manualOnly,
    [...files.keys()].sort().map((name) => [name, digest(files.get(name)!)]),
  );
  snapshots.set(skill, { files, origin, policy, pin });
  return skill;
}

export function copySkill(
  skill: Skill,
  source: string,
  allowed?: readonly string[],
) {
  const { origin, files, policy } = snapshot(skill);
  const copy = new Skill({ ...skill, source });
  return register(
    copy,
    source === skill.source ? origin : fingerprint(skill.source, origin),
    allowed
      ? new Map(
          [...files].filter(
            ([key]) => !key.startsWith('scripts/') || allowed.includes(key),
          ),
        )
      : files,
    policy,
  );
}

/** A snapshot of a reusable procedure. Loading a snapshot never executes its scripts. */
export class Skill {
  readonly name: string;
  readonly description: string;
  readonly markdown: string;
  readonly source: string;
  readonly manualOnly: boolean;
  readonly revision?: string;
  readonly sha256: string;
  constructor(
    options: DocumentOptions & {
      name: string;
      description: string;
      markdown: string;
    },
  ) {
    this.name = options.name;
    this.description = options.description;
    this.markdown = options.markdown;
    this.source = options.source ?? 'standalone';
    this.manualOnly = options.manualOnly ?? false;
    this.revision = options.revision;
    if (
      this.name?.length > 64 ||
      this.source.length > 64 ||
      this.description?.length > 1024
    )
      throw new UserError(
        'Skill metadata exceeds 64 characters for name or source, or 1024 for description.',
      );
    skillTextBytes(this.markdown);
    if (
      ![this.source, this.name].every(
        (n) => typeof n === 'string' && /^[\p{L}\p{N}_.-]+$/u.test(n),
      ) ||
      !this.description?.trim() ||
      !this.markdown?.trim() ||
      (this.revision !== undefined && !this.revision.trim())
    )
      throw new UserError(
        'Expected skill name, description and Markdown with a valid source.',
      );
    this.sha256 = digest(this.markdown);
    register(this, '', new Map(), {});
    Object.freeze(this);
  }
  get paths() {
    return [...snapshot(this).files.keys()].sort();
  }
  resourceBytes(path: string) {
    const bytes = snapshot(this).files.get(path);
    if (!bytes) throw new UserError('Resource unavailable.');
    return bytes.slice();
  }
  static fromMarkdown(markdown: string, options: DocumentOptions = {}) {
    // Bound the input before splitting it into frontmatter lines.
    skillTextBytes(markdown);
    const { name, description } = parseSkillFrontmatter(
      markdown.replace(/^(?:[ \t]*\r?\n)+/, ''),
    );
    return new Skill({ ...options, name, description, markdown });
  }
  static async fromFile(path: string, { ...options }: DocumentOptions = {}) {
    const host = await skillHost();
    const doc = Skill.fromMarkdown(decode(await host.readFile(path)), options);
    return register(
      doc,
      fingerprint('file', await host.realpath(path)),
      new Map(),
      {},
    );
  }
  /** Grant host execution only for trusted local packages reviewed by the application. */
  static async fromDirectory(path: string, { ...options }: SkillOptions = {}) {
    return fromSnapshot(
      await (await skillHost()).directory(path, includeFiles(options)),
      options,
      'skill',
    );
  }
  static async fromDirectories(
    path: string,
    { ...options }: SkillOptions = {},
  ) {
    const skills: Skill[] = [];
    const host = await skillHost();
    for await (const entry of host.directories(path, includeFiles(options)))
      skills.push(fromSnapshot(entry, options, 'skill'));
    return skills;
  }
  static async fromZip(
    input: string | Uint8Array,
    { ...options }: SkillOptions & ArchiveOptions = {},
  ) {
    return fromSnapshot(await unzip(input, 'SKILL.md', options), options);
  }
  static async fromGit(
    git: GitSource,
    { ...options }: SkillOptions & GitOptions,
  ) {
    return fromSnapshot(
      await git.load('SKILL.md', options, includeFiles(options)),
      options,
    );
  }
  static async fromOpenAI(
    id: string,
    { ...options }: SkillOptions & OpenAISkillOptions = {},
  ) {
    const pkg = await openaiSkill(id, options);
    const skill = fromSnapshot(pkg, options);
    if (
      skill.name !== pkg.meta.name ||
      skill.description !== pkg.meta.description
    )
      throw new UserError('Pinned skill content mismatch.');
    return skill;
  }
}
