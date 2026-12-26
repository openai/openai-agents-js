import { minimatch } from 'minimatch';
import { UserError } from '../errors';
import { ScriptRuntime } from './runtime';

export type SkillPermission = boolean | readonly string[];
export type SkillConfigOptions = {
  catalog?: 'full' | 'compact';
  selectedSkills?: readonly string[];
  diagnostics?: boolean;
  allowResources?: SkillPermission;
  allowScripts?: SkillPermission;
  scriptRuntime?: ScriptRuntime;
};

function selectors(value: readonly string[]) {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || !item)
  )
    throw new UserError('Expected a list of skill names.');
  return Object.freeze([...value]);
}
export function permission(value?: SkillPermission) {
  return value === undefined || typeof value === 'boolean'
    ? value
    : selectors(value);
}

/** Settings for all procedures on an agent. A new configuration replaces all settings. */
export class SkillConfig {
  readonly catalog: 'full' | 'compact';
  readonly selectedSkills: readonly string[];
  readonly diagnostics: boolean;
  readonly allowResources?: SkillPermission;
  readonly allowScripts?: SkillPermission;
  readonly scriptRuntime?: ScriptRuntime;
  constructor(options: SkillConfigOptions = {}) {
    this.catalog = options.catalog ?? 'full';
    this.selectedSkills = selectors(options.selectedSkills ?? []);
    this.diagnostics = options.diagnostics ?? false;
    this.allowResources = permission(options.allowResources);
    this.allowScripts = permission(options.allowScripts);
    this.scriptRuntime = options.scriptRuntime;
    if (
      !['full', 'compact'].includes(this.catalog) ||
      typeof this.diagnostics !== 'boolean'
    )
      throw new UserError('Invalid skill discovery settings.');
    if (
      (this.allowScripts === true ||
        (Array.isArray(this.allowScripts) && this.allowScripts.length)) &&
      !this.scriptRuntime
    )
      throw new UserError('Agent-wide script grants require a scriptRuntime.');
    Object.freeze(this);
  }
  replace(changes: SkillConfigOptions) {
    return new SkillConfig({ ...this, ...changes });
  }
}

export function resolveNames(
  aliases: Map<string, string>,
  field: string,
  rule?: SkillPermission,
) {
  if (rule === undefined) return;
  const keys = new Set(aliases.values());
  if (typeof rule === 'boolean') return rule ? keys : new Set<string>();
  const result = new Set<string>();
  for (const [i, name] of selectors(rule).entries()) {
    if (field !== 'selectedSkills' && /[*?[]/.test(name)) {
      for (const key of keys)
        if (
          minimatch(key, name, {
            dot: true,
            nobrace: true,
            noext: true,
            nonegate: true,
            nocomment: true,
          })
        )
          result.add(key);
    } else {
      const key = aliases.get(name);
      if (!key)
        throw new UserError(
          field +
            '[' +
            i +
            '] is unknown or ambiguous. Use an exact skill name.',
        );
      result.add(key);
    }
  }
  return result;
}
