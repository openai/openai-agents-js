import { randomUUID } from '@openai/agents-core/_shims';
import { SandboxSnapshotNotFoundError } from './errors';

export interface Snapshot {
  id: string;
  type: string;
  [key: string]: unknown;
}

export interface SnapshotSpec {
  type: string;
  [key: string]: unknown;
}

export type RemoteSnapshotSaveArgs = {
  id?: string;
  data: Uint8Array;
  metadata?: Record<string, unknown>;
};

export type RemoteSnapshotLoadArgs = {
  id: string;
};

export type RemoteSnapshotDeleteArgs = {
  id: string;
};

export interface RemoteSnapshotStore {
  save(args: RemoteSnapshotSaveArgs): Promise<{
    id: string;
    metadata?: Record<string, unknown>;
  }>;
  load(args: RemoteSnapshotLoadArgs): Promise<{
    data: Uint8Array;
    metadata?: Record<string, unknown>;
  }>;
  delete?(args: RemoteSnapshotDeleteArgs): Promise<void>;
  exists?(args: RemoteSnapshotLoadArgs): Promise<boolean>;
}

export interface RemoteSnapshot extends Snapshot {
  type: 'remote';
  metadata?: Record<string, unknown>;
}

export interface RemoteSnapshotSpec extends SnapshotSpec {
  type: 'remote';
  /**
   * Destination for successful saves. A fresh runner-managed run can save
   * recovery state under a separate ID on failure, cancellation or a pause
   * that must be saved before updating a Session. Resume from the returned
   * state. A nested agent tool with its own workspace saves under a separate
   * ID when the parent workspace uses the same store and ID.
   * Configure store retention or delete abandoned recovery archives
   * when no saved state still needs them.
   */
  id?: string;
  store: RemoteSnapshotStore;
  /**
   * Restore this ID when creating a UnixLocal or Docker sandbox. Defaults to false,
   * so a fresh workspace can overwrite an existing ID when saved.
   *
   * Requires an ID. The saved tree replaces durable manifest entries. Current
   * ephemeral entries and mounts are applied after restore. A missing snapshot
   * starts from the manifest when exists() returns false or, without exists(),
   * load() throws SandboxSnapshotNotFoundError. Other failures abort creation.
   *
   * Automatic restoration uses the SDK archive limits by default. Set
   * archiveLimits to null to disable them. Limits apply after store.load()
   * returns, so the store must bound the download itself.
   */
  restoreOnCreate?: boolean;
  metadata?: Record<string, unknown>;
}

export class NoopSnapshotSpec implements SnapshotSpec {
  readonly type = 'noop';
  readonly [key: string]: unknown;
}

export function isNoopSnapshotSpec(
  spec: SnapshotSpec | null | undefined,
): spec is NoopSnapshotSpec {
  return spec?.type === 'noop';
}

export class InMemoryRemoteSnapshotStore implements RemoteSnapshotStore {
  private readonly snapshots = new Map<
    string,
    { data: Uint8Array; metadata?: Record<string, unknown> }
  >();

  async save(args: RemoteSnapshotSaveArgs): Promise<{
    id: string;
    metadata?: Record<string, unknown>;
  }> {
    const id = args.id ?? randomUUID();
    const metadata = args.metadata ? { ...args.metadata } : undefined;
    this.snapshots.set(id, {
      data: new Uint8Array(args.data),
      ...(metadata ? { metadata } : {}),
    });
    return {
      id,
      ...(metadata ? { metadata } : {}),
    };
  }

  async load(args: RemoteSnapshotLoadArgs): Promise<{
    data: Uint8Array;
    metadata?: Record<string, unknown>;
  }> {
    const snapshot = this.snapshots.get(args.id);
    if (!snapshot) {
      throw new SandboxSnapshotNotFoundError(
        `Remote snapshot not found: ${args.id}`,
      );
    }
    return {
      data: new Uint8Array(snapshot.data),
      ...(snapshot.metadata ? { metadata: { ...snapshot.metadata } } : {}),
    };
  }

  async delete(args: RemoteSnapshotDeleteArgs): Promise<void> {
    this.snapshots.delete(args.id);
  }

  async exists(args: RemoteSnapshotLoadArgs): Promise<boolean> {
    return this.snapshots.has(args.id);
  }
}
