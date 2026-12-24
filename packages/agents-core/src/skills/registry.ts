import { sharedRegistry } from '../utils/sharedRegistry';
import type { Catalog, Scope } from './catalog';
import type { Skill, Details } from './skill';

// A CommonJS agent can be prepared, checkpointed and resumed by an ESM runner or vice versa.
function createRegistry() {
  return {
    snapshots: new WeakMap<Skill, Details>(),
    scopes: new WeakMap<object, Scope>(),
    skillTools: new WeakSet<object>(),
    catalogs: new WeakMap<object, Catalog>(),
    workspaceSkillNames: new WeakMap<object, ReadonlySet<string>>(),
  };
}
export const { snapshots, scopes, skillTools, catalogs, workspaceSkillNames } =
  sharedRegistry('skills', createRegistry);
