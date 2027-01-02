import { UserError } from '@openai/agents-core';

// Reconnecting an older checkpoint can produce distinct states for the same
// backend. Concurrent mounts still use the provider's own arbitration.
type WorkspaceAccess = {
  operation: 'archive' | 'manifest';
  users: number;
  uncertain: boolean;
};

const active = new Map<string, WorkspaceAccess>();

export async function withWorkspaceAccess<T>(
  key: string | undefined,
  operation: WorkspaceAccess['operation'],
  run: () => Promise<T>,
): Promise<T> {
  if (!key) return run();
  const current = active.get(key);
  if (current?.uncertain) {
    throw new UserError(
      'Workspace command completion is uncertain. Use a fresh sandbox before changing mounts or using archives.',
    );
  }
  if (current && (current.operation === 'archive' || operation === 'archive')) {
    throw new UserError(
      'A manifest or workspace archive operation is in progress on this sandbox. Retry after it completes.',
    );
  }
  const entry = current ?? { operation, users: 0, uncertain: false };
  active.set(key, entry);
  entry.users++;
  try {
    return await run();
  } finally {
    if (--entry.users === 0 && !entry.uncertain) active.delete(key);
  }
}

// Only dispatches which can outlive a lost reply need this guard. Validation
// failures and commands with a confirmed nonzero exit remain retryable.
export async function trackWorkspaceRequest<T>(
  key: string | undefined,
  request: Promise<T>,
): Promise<T> {
  const entry = key && active.get(key);
  try {
    return await request;
  } catch (error) {
    if (entry) entry.uncertain = true;
    throw error;
  }
}

export function confirmedWorkspaceExit(
  exitCode: number | null | undefined,
): number {
  if (typeof exitCode !== 'number' || !Number.isInteger(exitCode)) {
    throw new UserError(
      'The provider did not confirm workspace command completion.',
    );
  }
  return exitCode;
}
