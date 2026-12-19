// The binding belongs to a live invocation and never enters RunState snapshots.
const active = new WeakMap<object, AbortSignal>();

export function cooperativeSignal(context?: object) {
  return context && active.get(context);
}

export function bindCooperativeRun(context: object, signal: AbortSignal) {
  active.set(context, signal);
  active.set(signal, signal);
  return () => {
    active.delete(context);
    active.delete(signal);
  };
}

export function checkCancellation(context?: object) {
  cooperativeSignal(context)?.throwIfAborted();
}

export async function joinPreparation<T>(
  context: object | undefined,
  tasks: Promise<T>[],
) {
  try {
    return await Promise.all(tasks);
  } catch (error) {
    if (cooperativeSignal(context)) await Promise.allSettled(tasks);
    throw error;
  }
}
