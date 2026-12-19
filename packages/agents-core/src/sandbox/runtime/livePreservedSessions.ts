import type { Agent, AgentOutputType } from '../../agent';
import logger, { logModelAndToolActionWarning } from '../../logger';
import type { RunState } from '../../runState';
import type { NextStep } from '../../runner/steps';
import type { SandboxClient } from '../client';
import type { SandboxSessionLike, SandboxSessionState } from '../session';
import { cleanupSandboxSession } from './sessionLifecycle';
import type {
  SerializedSandboxSessionEntry,
  SerializedSandboxState,
} from './sessionState';

export type LivePreservedOwnedSessionEntry = {
  agentKey: string;
  backendId: string;
  currentAgentName: string;
  session: SandboxSessionLike<SandboxSessionState>;
  reuseRejected?: boolean;
};

const livePreservedOwnedSessionsByRunState = new WeakMap<
  object,
  Set<LivePreservedOwnedSessionEntry>
>();

export function rememberLivePreservedOwnedSessions<TContext>(args: {
  state: RunState<TContext, Agent<TContext, AgentOutputType>>;
  serializedState: SerializedSandboxState;
  sessionsByAgentKey: ReadonlyMap<
    string,
    SandboxSessionLike<SandboxSessionState>
  >;
}): void {
  const rejectedEntries = livePreservedOwnedSessionEntries(args.state).filter(
    (entry) => entry.reuseRejected,
  );
  const rejectedSessions = new Set(
    rejectedEntries.map((entry) => entry.session),
  );
  const liveSessions = new Set<LivePreservedOwnedSessionEntry>(rejectedEntries);
  for (const [agentKey, entry] of Object.entries(
    args.serializedState.sessionsByAgent ?? {},
  )) {
    if (!entry.preservedOwnedSession) {
      continue;
    }
    const reuseRejected =
      entry.reuseLiveSession === false && entry.requiresFreshCreation === true;
    if (entry.reuseLiveSession === false && !reuseRejected) {
      continue;
    }
    const session = args.sessionsByAgentKey.get(agentKey);
    if (!session) {
      continue;
    }
    const existing = [...liveSessions].find(
      (liveEntry) =>
        liveEntry.agentKey === agentKey && liveEntry.session === session,
    );
    if (existing) {
      existing.reuseRejected ||= rejectedSessions.has(session);
      continue;
    }
    liveSessions.add({
      agentKey,
      backendId: entry.backendId,
      currentAgentName: entry.currentAgentName,
      session,
      ...(reuseRejected || rejectedSessions.has(session)
        ? { reuseRejected: true }
        : {}),
    });
  }

  if (liveSessions.size > 0) {
    livePreservedOwnedSessionsByRunState.set(args.state, liveSessions);
  } else {
    livePreservedOwnedSessionsByRunState.delete(args.state);
  }
}

export function forgetLivePreservedOwnedSessions<TContext>(
  state: RunState<TContext, Agent<TContext, AgentOutputType>>,
): void {
  const liveSessions = livePreservedOwnedSessionsByRunState.get(state);
  if (!liveSessions) {
    return;
  }
  for (const entry of liveSessions) {
    if (!entry.reuseRejected) {
      liveSessions.delete(entry);
    }
  }
  if (liveSessions.size === 0) {
    livePreservedOwnedSessionsByRunState.delete(state);
  }
}

export function warnSandboxCloseAfterCancellation(error: unknown): void {
  logModelAndToolActionWarning(
    logger,
    'Failed to close sandbox after cancellation:',
    error,
  );
}

// The parent checkpoint only stores JSON for an interrupted agent tool.
// Keep its live cleanup handles separate from the child's resume authority.
const interruptedChildSessions = new WeakMap<
  NextStep,
  Set<SandboxSessionLike<SandboxSessionState>>
>();

function collectInterruptedSessions<TContext>(
  state: RunState<TContext, Agent<TContext, AgentOutputType>>,
  sessions = new Set<SandboxSessionLike<SandboxSessionState>>(),
) {
  // Rejected handles already went through cleanup during preservation.
  for (const entry of livePreservedOwnedSessionEntries(state)) {
    if (!entry.reuseRejected) sessions.add(entry.session);
  }
  if (state._currentStep) {
    for (const session of interruptedChildSessions.get(state._currentStep) ??
      []) {
      sessions.add(session);
    }
  }
  return sessions;
}

export function rememberInterruptedChildSessions<TContext>(
  step: NextStep,
  child: RunState<TContext, Agent<TContext, AgentOutputType>>,
): void {
  const sessions = collectInterruptedSessions(
    child,
    interruptedChildSessions.get(step),
  );
  if (sessions.size) interruptedChildSessions.set(step, sessions);
}

export async function discardInterruptedSessions<TContext>(
  state: RunState<TContext, Agent<TContext, AgentOutputType>>,
): Promise<void> {
  const sessions = collectInterruptedSessions(state);
  if (state._currentStep) interruptedChildSessions.delete(state._currentStep);
  forgetLivePreservedOwnedSessions(state);
  for (const session of sessions) {
    try {
      await cleanupSandboxSession(session);
    } catch (error) {
      warnSandboxCloseAfterCancellation(error);
    }
  }
}

export function hasRejectedLivePreservedOwnedSessions<TContext>(
  state: RunState<TContext, Agent<TContext, AgentOutputType>>,
): boolean {
  return livePreservedOwnedSessionEntries(state).some(
    (entry) => entry.reuseRejected,
  );
}

export function forgetLivePreservedOwnedSessionHandle<TContext>(args: {
  state: RunState<TContext, Agent<TContext, AgentOutputType>> | undefined;
  session: SandboxSessionLike<SandboxSessionState>;
}): void {
  if (!args.state) {
    return;
  }
  const liveSessions = livePreservedOwnedSessionsByRunState.get(args.state);
  if (!liveSessions) {
    return;
  }
  for (const entry of liveSessions) {
    if (entry.session === args.session) {
      liveSessions.delete(entry);
    }
  }
  if (liveSessions.size === 0) {
    livePreservedOwnedSessionsByRunState.delete(args.state);
  }
}

export function rememberRejectedLivePreservedOwnedSessionHandle<
  TContext,
>(args: {
  state: RunState<TContext, Agent<TContext, AgentOutputType>> | undefined;
  source: LivePreservedOwnedSessionEntry;
  session: SandboxSessionLike<SandboxSessionState>;
}): void {
  if (!args.state) {
    return;
  }
  const liveSessions =
    livePreservedOwnedSessionsByRunState.get(args.state) ?? new Set();
  const existing = [...liveSessions].find(
    (entry) => entry.session === args.session,
  );
  if (existing) {
    existing.reuseRejected = true;
  } else {
    liveSessions.add({
      agentKey: args.source.agentKey,
      backendId: args.source.backendId,
      currentAgentName: args.source.currentAgentName,
      session: args.session,
      reuseRejected: true,
    });
  }
  livePreservedOwnedSessionsByRunState.set(args.state, liveSessions);
}

export function rejectLivePreservedOwnedSessionHandle<TContext>(args: {
  state: RunState<TContext, Agent<TContext, AgentOutputType>> | undefined;
  session: SandboxSessionLike<SandboxSessionState>;
}): void {
  if (!args.state) {
    return;
  }
  const liveSessions = livePreservedOwnedSessionsByRunState.get(args.state);
  if (!liveSessions) {
    return;
  }
  for (const entry of liveSessions.values()) {
    if (entry.session === args.session) {
      entry.reuseRejected = true;
    }
  }
}

export function livePreservedOwnedSessionEntries<TContext>(
  state: RunState<TContext, Agent<TContext, AgentOutputType>>,
): LivePreservedOwnedSessionEntry[] {
  return [...(livePreservedOwnedSessionsByRunState.get(state)?.values() ?? [])];
}

export function preservedOwnedSessionAgentKeysWithoutLiveReuse(
  serializedState: SerializedSandboxState,
): Set<string> {
  return new Set(
    Object.entries(serializedState.sessionsByAgent ?? {})
      .filter(
        ([, entry]) =>
          entry.preservedOwnedSession && entry.reuseLiveSession === false,
      )
      .map(([agentKey]) => agentKey),
  );
}

export function livePreservedOwnedSession<TContext>(args: {
  runState: RunState<TContext, Agent<TContext, AgentOutputType>> | undefined;
  client: SandboxClient;
  agentKey: string;
  serializedEntry: SerializedSandboxSessionEntry | undefined;
}): LivePreservedOwnedSessionEntry | undefined {
  if (!args.serializedEntry?.preservedOwnedSession || !args.runState) {
    return undefined;
  }
  const liveSessions = livePreservedOwnedSessionsByRunState.get(args.runState);
  const matchingEntries = [...(liveSessions ?? [])].filter(
    (entry) =>
      entry.agentKey === args.agentKey &&
      entry.backendId === args.client.backendId,
  );
  const rejectedSessions = new Set(
    [...(liveSessions ?? [])]
      .filter((entry) => entry.reuseRejected)
      .map((entry) => entry.session),
  );
  const liveEntry =
    matchingEntries.find((entry) => rejectedSessions.has(entry.session)) ??
    matchingEntries[0];
  if (!liveEntry) {
    return undefined;
  }
  return rejectedSessions.has(liveEntry.session)
    ? { ...liveEntry, reuseRejected: true }
    : liveEntry;
}
