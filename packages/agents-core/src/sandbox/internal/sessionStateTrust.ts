import type { SandboxClientOptions } from '../client';
import type { SandboxSessionState } from '../session';
import type { SnapshotSpec } from '../snapshot';

export type RunStateSessionTrustedConfig = {
  clientOptions?: SandboxClientOptions;
  snapshot?: SnapshotSpec;
};

// Skip an unreachable save or fork when the caller can resume the failed state.
export type SnapshotDisposition = () => 'skip' | 'fork' | 'rotate';

// The runner and local provider can load separate ESM and CommonJS copies.
export const snapshotDispositionKey = Symbol.for(
  'openai.agents.sandbox.snapshotDisposition',
);

const runStateSessionTrust = new WeakMap<
  object,
  RunStateSessionTrustedConfig
>();

export function markRunStateSessionState<TState extends SandboxSessionState>(
  state: TState,
  trustedConfig: RunStateSessionTrustedConfig = {},
): TState {
  runStateSessionTrust.set(state, trustedConfig);
  return state;
}

export function isRunStateSessionState(state: SandboxSessionState): boolean {
  return runStateSessionTrust.has(state);
}

export function getRunStateSessionTrustedConfig(
  state: SandboxSessionState,
): RunStateSessionTrustedConfig | undefined {
  return runStateSessionTrust.get(state);
}
