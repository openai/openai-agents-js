import type { MemoryCheckpointError } from '../runStateIdentity';

// A caller must be able to retry an ambiguous lookup on a separate
// context. Do not let a nested tool format that error as model output.
// A tool factory and its runner can come from different module formats.
// Avoid inspecting arbitrary thrown values. Even reading a marker
// from a formatter's error can invoke a hostile proxy trap.
const ambiguityKey = Symbol.for('@openai/agents-core/ambiguousApproval');
const shared = globalThis as typeof globalThis & {
  [ambiguityKey]?: WeakSet<MemoryCheckpointError>;
};
/** @internal */
export const ambiguousApprovals = (shared[ambiguityKey] ??=
  new WeakSet<MemoryCheckpointError>());

/** @internal */
export function isAmbiguousApprovalError(
  error: unknown,
): error is MemoryCheckpointError {
  return ambiguousApprovals.has(error as MemoryCheckpointError);
}
