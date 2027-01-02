import { sharedRegistry } from '../../utils/sharedRegistry';
import type { SandboxClientOptions } from '../client';
import type { SandboxSessionState } from '../session';
import type { SnapshotSpec } from '../snapshot';

export type RunStateSessionTrustedConfig = {
  clientOptions?: SandboxClientOptions;
  snapshot?: SnapshotSpec;
};

// A runner and client loaded through different module formats must agree
// on the trusted overrides for the same restored state.
const runStateSessionTrust = sharedRegistry(
  'runStateSessionTrust',
  () => new WeakMap<object, RunStateSessionTrustedConfig>(),
);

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
