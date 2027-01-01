import type { SandboxClient } from '../client';
import { SandboxConfigError } from '../errors';
import type { LocalSandboxSnapshotSpec } from '../sandboxes/types';
import type { SandboxSessionLike, SandboxSessionState } from '../session';
import type { SerializedSandboxSessionEntry } from '../runtime/sessionState';

// The runner and provider may use different module formats.
export const snapshotPublicationKey = Symbol.for(
  'openai.agents.sandbox.snapshotPublication',
);
export type SnapshotPublication = {
  afterCleanup?: () => Promise<void>;
  discardFork?: () => Promise<void>;
  disposition: (cleanupFailed?: boolean) => 'skip' | 'fork' | 'rotate';
};

// Preflight and persistence must resolve the same client default on resume.
// The provider and runner can come from different module formats.
export const snapshotSpecForSave = Symbol.for(
  'openai.agents.sandbox.snapshotSpecForSave',
);

export class SnapshotIdConflictError extends SandboxConfigError {
  constructor() {
    super(
      'Separate sandbox workspaces cannot share a remote snapshot ID. Omit the remote snapshot ID to let the store assign distinct IDs.',
    );
  }
}

export type SnapshotClient = SandboxClient & {
  [snapshotSpecForSave]?(
    state: SandboxSessionState,
  ): LocalSandboxSnapshotSpec | null;
};

export function assertDistinctSnapshotIds(
  client: SnapshotClient,
  sessions: Iterable<SandboxSessionLike>,
  retained: Record<string, SerializedSandboxSessionEntry>,
  unstarted?: WeakSet<SandboxSessionLike>,
): void {
  const resolve = client[snapshotSpecForSave];
  if (!resolve) return;

  // A checkpoint restores all agent entries through a single configured store.
  const ids = new Map<string, 'keep' | 'delete'>();
  for (const { sessionState } of Object.values(retained)) {
    if (sessionState.snapshot?.type === 'remote') {
      ids.set(sessionState.snapshot.id, 'keep');
    }
  }

  for (const session of sessions) {
    if (unstarted?.has(session)) continue;
    const spec = resolve.call(client, session.state);
    if (spec?.type !== 'remote') continue;
    const previous = session.state.snapshot;
    // Multiple workspaces may retire a common source, but replacing it must
    // never delete an archive another workspace still needs.
    if (
      previous?.type === 'remote' &&
      previous.id !== spec.id &&
      spec.store.delete
    ) {
      if (ids.get(previous.id) === 'keep') throw new SnapshotIdConflictError();
      ids.set(previous.id, 'delete');
    }
    if (spec.id !== undefined) {
      if (ids.has(spec.id)) throw new SnapshotIdConflictError();
      ids.set(spec.id, 'keep');
    }
  }
}
