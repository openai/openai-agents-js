import type { Agent } from './agent';
import type {
  FunctionTool,
  FunctionToolPreparedInput,
  Tool,
  ToolCallDetails,
} from './tool';
import { type ComputerLease as Lease, pendingComputerCleanup } from './tool';
import { type RunContext, withIndependentInspection } from './runContext';
import type { RunState } from './runState';
import type { RunConfig } from './run';
import type { ToolRunFunction } from './runner/types';

import {
  livePreservedOwnedSessionEntries,
  unclaimedChildSessions,
  rememberLivePreservedOwnedSessions,
  rememberRejectedLivePreservedOwnedSessionHandle,
  type LivePreservedOwnedSessionEntry,
} from './sandbox/runtime/livePreservedSessions';
import { getSerializedSandboxState } from './sandbox/runtime/sessionState';
import { cleanupSandboxSession } from './sandbox/runtime/sessionLifecycle';

type OwnedSession = LivePreservedOwnedSessionEntry['session'];
// The parent can release a paused child from a different context.
type Sessions = Map<OwnedSession, RunContext<any>>;
type Devices = Map<Lease, () => Promise<void>>;
type PendingSessions = {
  devices?: Devices;
  owned: (LivePreservedOwnedSessionEntry & {
    retrySnapshot?: string;
    receiver: RunContext<any>;
  })[];
  children?: Map<string, PendingSessions>;
};

// Keep live cleanup responsibility by call ID, independent of tool aliases.
// Serialized provider handles never grant authority to close a workspace.
export const pendingAgentToolSessions = new WeakMap<
  object,
  Map<string, PendingSessions>
>();

// A resumed child may pause again before its sibling fails. A rollback
// returns its surviving handles to the original invocation, even if the
// parent had already replaced the child in its pending map.
const rollbackSessions = new WeakMap<
  ChildState,
  {
    sync: (entries: LivePreservedOwnedSessionEntry[]) => void;
    resuming: boolean;
  }
>();

// An unused preflight cannot publish a new checkpoint. Keep resumed
// handles with the original invocation so a retry goes through the normal
// live-session policy, including manifest and client option validation.
export function prepareAgentToolSessions(
  parent: ChildState,
  callId: string,
  child: ChildState,
  client?: { backendId: string },
) {
  const pending =
    pendingAgentToolSessions.get(parent) ?? new Map<string, PendingSessions>();
  const prior: PendingSessions = pending.get(callId) ?? { owned: [] };
  pending.set(callId, prior);
  pendingAgentToolSessions.set(parent, pending);
  prior.children ??= new Map();
  pendingAgentToolSessions.set(child, prior.children);
  return bindRetrySessions(prior, child, client);
}

// Ordinary children can restore at invocation without an earlier sandbox
// preflight. Their handles still belong to the same rollback as their peers.
export function restoreAgentToolSessions(
  checkpoint: AgentToolCheckpoint,
  callId: string,
  child: ChildState,
  client?: { backendId: string },
) {
  const prior = (checkpoint.previous ??= { owned: [] });
  const originals =
    checkpoint.parent?.previous?.children ?? checkpoint.batch.originals;
  originals.set(callId, prior);
  prior.children ??= new Map();
  pendingAgentToolSessions.set(child, new Map(prior.children));
  const retry =
    rollbackSessions.get(child) ?? bindRetrySessions(prior, child, client);
  if (retry) unclaimedChildSessions.set(child, checkpoint.batch.unclaimed);
  checkpoint.retryPreparation = retry?.resuming;
}

function bindRetrySessions(
  prior: PendingSessions,
  child: ChildState,
  client?: { backendId: string },
) {
  const serializedState = getSerializedSandboxState(child);
  if (!serializedState || client?.backendId !== serializedState.backendId)
    return;
  const snapshot = JSON.stringify(serializedState);
  // Restore the handles for this checkpoint, even when the caller built a
  // new client. The manager validates them under the current client policy.
  const retry = prior.owned.filter((entry) => entry.retrySnapshot === snapshot);
  if (retry.length) {
    // Failed closes can leave multiple rejected handles for the same key.
    // Restore each one as cleanup-only before considering reusable handles.
    const reusable = new Map<string, OwnedSession>();
    for (const entry of retry) {
      if (entry.reuseRejected) {
        rememberRejectedLivePreservedOwnedSessionHandle({
          state: child,
          source: entry,
          session: entry.session,
        });
      } else {
        reusable.set(entry.agentKey, entry.session);
      }
    }
    rememberLivePreservedOwnedSessions({
      state: child,
      serializedState,
      sessionsByAgentKey: reusable,
    });
  }
  const sync = (entries = livePreservedOwnedSessionEntries(child)) => {
    const adopted = new Set(entries.map((entry) => entry.agentKey));
    prior.owned = [
      ...entries.map((entry) => ({
        ...entry,
        retrySnapshot: snapshot,
        receiver: child._context._applicationContext(),
      })),
      ...prior.owned.filter(
        (entry) =>
          entry.retrySnapshot !== snapshot && !adopted.has(entry.agentKey),
      ),
    ];
  };
  rollbackSessions.set(child, { sync, resuming: retry.length > 0 });
  return {
    resuming: retry.length > 0,
    sync,
    retain(sessions: ReadonlyMap<string, OwnedSession>) {
      // A later revalidation can fail partway through a handoff. Include
      // reusable entries the manager hasn't yet adopted. The registry
      // independently retains rejected handles until cleanup succeeds.
      const retained = new Map<string, OwnedSession>();
      for (const entry of livePreservedOwnedSessionEntries(child)) {
        if (!entry.reuseRejected) retained.set(entry.agentKey, entry.session);
      }
      for (const [key, session] of sessions) retained.set(key, session);
      rememberLivePreservedOwnedSessions({
        state: child,
        serializedState,
        sessionsByAgentKey: retained,
      });
      sync();
    },
  };
}

export function rememberAgentToolSessions(
  parent: ChildState,
  callId: string,
  child: ChildState,
  checkpoint?: AgentToolCheckpoint,
) {
  // The first live resume and a retry both restore this child from its
  // serialized checkpoint. Offer its original handles to the manager's
  // normal client and manifest checks in both cases.
  const retrySnapshot = JSON.stringify(getSerializedSandboxState(child));
  const owned: PendingSessions['owned'] = livePreservedOwnedSessionEntries(
    child,
  ).map((entry) => ({
    ...entry,
    retrySnapshot,
    receiver: child._context._applicationContext(),
  }));
  // A handoff can leave the child waiting on an ordinary agent without
  // ever reopening its sandbox. Retain the live handle across that pause.
  if (checkpoint?.previous) {
    owned.push(
      ...checkpoint.previous.owned.filter(
        (entry) =>
          checkpoint.batch.unclaimed.has(entry.session) &&
          !owned.some((current) => current.session === entry.session),
      ),
    );
  }
  const children = pendingAgentToolSessions.get(child);
  const devices: Devices = new Map();
  collectChildDevices(child, devices);
  // A new pause replaces the previous child tree. On commit release any
  // old devices the replacement did not retain. Rollback still owns them.
  if (checkpoint?.previous) {
    collectSessions(
      checkpoint.previous,
      undefined,
      (checkpoint.batch.finishedDevices ??= new Map()),
    );
  }
  if (!owned.length && !children?.size && !devices.size) return;
  const pending =
    pendingAgentToolSessions.get(parent) ?? new Map<string, PendingSessions>();
  pending.set(callId, { owned, children, devices });
  pendingAgentToolSessions.set(parent, pending);
}

export function collectChildDevices(state: ChildState, devices: Devices) {
  const lease = pendingComputerCleanup(
    state._context._applicationContext(),
    state._computerOwner,
  );
  if (lease) devices.set(lease, lease.release);
}

// A serialized identifier is only a lookup hint. Keep the actual device
// tree on the live parent receiver. Never search other tools' contexts
// for a disposer named in a pending child snapshot.
// A reviewer may round-trip a pending call without access to the original
// context. Forward its lookup hint only for that turn. Never install it as
// the live run's owner without a match on a participating receiver.
const forwardedComputerOwners = new WeakMap<
  ChildState,
  { owner: string; turn: string }
>();

type DeviceCheckpoint = {
  children: Map<string, PendingSessions>;
  forget: () => void;
};
const deviceCheckpoints = new WeakMap<
  RunContext<any>,
  Map<string, DeviceCheckpoint>
>();

function copyDevices(children: Map<string, PendingSessions> | undefined) {
  const copy = new Map<string, PendingSessions>();
  for (const [id, entry] of children ?? []) {
    const nested = copyDevices(entry.children);
    if (entry.devices?.size || nested.size) {
      copy.set(id, {
        owned: [],
        devices: new Map(entry.devices),
        children: nested,
      });
    }
  }
  return copy;
}

export function saveComputerCheckpoint(
  state: ChildState,
  signature: () => string,
) {
  const caller = state._context._applicationContext();
  const devices: Devices = new Map();
  collectChildDevices(state, devices);
  const children = copyDevices(pendingAgentToolSessions.get(state));
  for (const child of children.values())
    collectSessions(child, undefined, devices);
  const forwarded = forwardedComputerOwners.get(state);
  if (!devices.size) {
    return forwarded && forwarded.turn === signature()
      ? forwarded.owner
      : undefined;
  }
  // A configured child caller may be the only receiver supplied on
  // restore. Publish the same parent record on participating receivers.
  const callers = new Set([caller]);
  for (const lease of devices.keys()) callers.add(lease.caller);
  const owner = state._computerOwner;
  // A caller may serialize an older result for diagnostics after a
  // second interruption. Record the two turns independently.
  const key = JSON.stringify([owner, signature()]);
  deviceCheckpoints.get(caller)?.get(key)?.forget();
  const forget = () => {
    for (const receiver of callers)
      deviceCheckpoints.get(receiver)?.delete(key);
    for (const lease of devices.keys()) lease.onRelease.delete(forget);
  };
  const entry = { children, forget };
  for (const receiver of callers) {
    const index =
      deviceCheckpoints.get(receiver) ?? new Map<string, DeviceCheckpoint>();
    index.set(key, entry);
    deviceCheckpoints.set(receiver, index);
  }
  for (const lease of devices.keys()) lease.onRelease.add(forget);
  return owner;
}

export function restoreComputerCheckpoint(
  state: ChildState,
  caller: RunContext<any> | undefined,
  owner: string,
  signature: () => string,
  configured: () => Iterable<RunContext<any>>,
) {
  // A factory can rebuild every provider and wrapper. The live receiver,
  // invocation and saved turn identify the original cleanup responsibility.
  const turn = signature();
  const key = JSON.stringify([owner, turn]);
  const direct =
    caller && deviceCheckpoints.get(caller._applicationContext())?.get(key);
  let entry = direct;
  if (!entry) {
    for (const receiver of configured()) {
      entry = deviceCheckpoints.get(receiver._applicationContext())?.get(key);
      if (entry) break;
    }
  }
  if (direct) state._computerOwner = owner;
  else forwardedComputerOwners.set(state, { owner, turn });
  if (!entry) return;
  if (entry.children.size)
    pendingAgentToolSessions.set(state, copyDevices(entry.children));
}

function collectSessions(
  entry: PendingSessions,
  sessions?: Sessions,
  devices?: Devices,
) {
  if (devices)
    for (const [owner, cleanup] of entry.devices ?? [])
      devices.set(owner, cleanup);
  if (sessions)
    for (const owned of entry.owned)
      sessions.set(owned.session, owned.receiver);
  for (const child of entry.children?.values() ?? [])
    collectSessions(child, sessions, devices);
}

// A finished call may not acquire every retained child workspace. Wait until
// the enclosing batch commits before releasing live handles. A later
// sibling can still fail and roll all pending calls back.
export function collectFinishedChildSessions(
  batch: AgentToolBatch,
  state: ChildState,
  callId: string,
) {
  const pending = pendingAgentToolSessions.get(state);
  const entry = pending?.get(callId);
  if (!entry) return;
  collectSessions(
    entry,
    (batch.finishedSessions ??= new Map()),
    (batch.finishedDevices ??= new Map()),
  );
  // A guardrail veto finishes the call without invoking the child. The
  // invocation ledger commits later, but this entry no longer retains a
  // device. The batch keeps the original map in case it rolls back.
  pending?.delete(callId);
}

// A retained workspace can also belong to a preflight runtime. Record
// which handles this batch closed so those runtimes release only the
// remaining ones, including any sessions they created during discovery.
export const releasedAgentToolSessions = new WeakMap<
  ChildState,
  WeakSet<OwnedSession>
>();

function releaseSessions(
  root: ChildState,
  sessions: Sessions,
  devices: Devices,
  terminal = false,
) {
  // A rollback can retain the original invocation.
  const current = pendingComputerCleanup(
    root._context._applicationContext(),
    root._computerOwner,
  );
  if (current) devices.delete(current);
  if (!terminal && devices.size) {
    const retained: Devices = new Map();
    for (const entry of pendingAgentToolSessions.get(root)?.values() ?? [])
      collectSessions(entry, undefined, retained);
    for (const owner of retained.keys()) devices.delete(owner);
  }
  if (sessions.size) {
    const released =
      releasedAgentToolSessions.get(root) ?? new WeakSet<OwnedSession>();
    for (const session of sessions.keys()) released.add(session);
    releasedAgentToolSessions.set(root, released);
  }
  return Promise.allSettled([
    ...Array.from(sessions, ([session, receiver]) =>
      withIndependentInspection(receiver, () => cleanupSandboxSession(session)),
    ),
    ...Array.from(devices.values(), (dispose) => dispose()),
  ]);
}

// A parent hook or sibling can fail after a new child pauses. There is
// no published interruption to resume it. Keep handles held by an older
// checkpoint, including children in a different branch of the batch.
export function releaseUnpublishedDevices(batch: AgentToolBatch) {
  const devices = batch.unpublishedDevices ?? new Map();
  for (const entry of batch.originals.values()) {
    const retained: Devices = new Map();
    collectSessions(entry, undefined, retained);
    for (const owner of retained.keys()) devices.delete(owner);
  }
  return Promise.allSettled(
    Array.from(devices.values(), (dispose) => dispose()),
  );
}

export function releaseUnclaimedChildSessions(batch: AgentToolBatch) {
  const sessions: Sessions = new Map();
  for (const [session, receiver] of batch.finishedSessions ?? []) {
    if (batch.unclaimed.has(session)) sessions.set(session, receiver);
  }
  return releaseSessions(
    batch.root,
    sessions,
    batch.finishedDevices ?? new Map(),
  );
}

export function startAgentToolBatch(state: ChildState): AgentToolBatch {
  const unclaimed: Sessions = new Map();
  const previous = pendingAgentToolSessions.get(state);
  for (const entry of previous?.values() ?? [])
    collectSessions(entry, unclaimed);
  // Publish pending child snapshots as a unit. Restore all aliases and
  // live owners when a later sibling prevents the batch from committing.
  const runs = new Map(state._pendingAgentToolRuns);
  const aliases = new Map(state._pendingAgentToolRunAliases);
  const sessions = new Map(previous);
  return {
    root: state,
    originals: sessions,
    discard: [],
    unclaimed,
    rollback() {
      state._pendingAgentToolRuns = runs;
      state._pendingAgentToolRunAliases = aliases;
      if (sessions.size) pendingAgentToolSessions.set(state, sessions);
      else pendingAgentToolSessions.delete(state);
    },
  };
}

export function claimAgentToolSession(runner: object) {
  const checkpoint = agentToolCheckpoints.get(runner);
  const previous = checkpoint?.previous;
  if (!checkpoint) return undefined;
  return (agentKey: string, created?: OwnedSession) => {
    // A fresh workspace at the same agent key does not take ownership of
    // the one still held by an unanswered approval.
    if (created && !checkpoint.batch.unclaimed.has(created)) {
      (checkpoint.created ??= new Set()).add(created);
      return;
    }
    if (!previous) return;
    for (const entry of previous.owned) {
      if (entry.agentKey === agentKey)
        checkpoint.batch.unclaimed.delete(entry.session);
    }
  };
}

export async function discardAgentToolBatch(
  batch: AgentToolBatch,
  state: ChildState,
) {
  if (!batch.advanced) batch.rollback();
  const release = batch.advanced ? batch.unclaimed : new Map();
  const devices: Devices = new Map();
  if (batch.advanced) {
    for (const entry of batch.originals.values())
      collectSessions(entry, undefined, devices);
  }
  for (const discard of batch.discard) discard(release, devices);
  if (batch.advanced) failedAgentToolStates.add(state);
  // The last unclaimed child can itself report an approval conflict.
  // Its finalizer has already run, even when peers must be discarded.
  const released = releasedAgentToolSessions.get(state);
  if (released)
    for (const session of release.keys()) {
      if (released.has(session)) release.delete(session);
    }
  return releaseSessions(state, release, devices, batch.advanced);
}

export function discardLiveAgentToolSessions(
  state: ChildState,
  release: Sessions,
  retry?: AgentToolCheckpoint,
) {
  const keep: LivePreservedOwnedSessionEntry[] = [];
  for (const entry of livePreservedOwnedSessionEntries(state)) {
    if (!retry || retry.created?.has(entry.session))
      release.set(entry.session, state._context._applicationContext());
    else keep.push(entry);
  }
  if (retry) rollbackSessions.get(state)?.sync(keep);
}

// A child invoked by a parent must return a serializable interruption.
// A standalone caller can keep an interrupted run in memory instead.
export type AgentToolBatch = {
  root: ChildState;
  originals: Map<string, PendingSessions>;
  rollback: () => void;
  discard: Array<(release: Sessions, devices: Devices) => void>;
  unpublishedDevices?: Devices;
  finishedDevices?: Devices;
  unclaimed: Sessions;
  finishedSessions?: Sessions;
  failure?: { error: unknown };
  advanced?: boolean;
};
export type AgentToolCheckpoint = {
  suspendInspection?: () => () => void;
  agent: Agent<any, any>;
  parent?: AgentToolCheckpoint;
  resumedTurn?: number;
  deferredRestore?: boolean;
  retryPreparation?: boolean;
  previous?: PendingSessions;
  created?: Set<OwnedSession>;
  memoryRoot?: Agent<any, any>;
  batch: AgentToolBatch;
};
// An error can expose its RunState even when completed effects cannot be
// checkpointed. Do not let that live object publish a replayable snapshot.
// Key progress to this interruption. A later approval on the same
// state can still be retried if no action has started on that step.
export const advancedApprovalSteps = new WeakSet<object>();
export const failedAgentToolStates = new WeakSet<ChildState>();
export const agentToolCheckpoints = new WeakMap<object, AgentToolCheckpoint>();
export const checkpointKey = Symbol('agentToolCheckpoint');

export function getAgentToolCheckpoint(details: ToolCallDetails) {
  return (
    details as ToolCallDetails & { [checkpointKey]?: AgentToolCheckpoint }
  )[checkpointKey];
}

// Internal registry that links Agent.asTool() function tools back to their source
// Agent instances so RunState reconstruction can traverse nested agent-tools
// without storing hidden metadata on the tool object itself.
const agentToolSourceRegistry = new WeakMap<
  FunctionTool<any, any, any>,
  Agent<any, any>
>();

type ChildState = RunState<any, any>;
type AgentToolHandoffConfig = {
  buildsInput: boolean;
  childConfig: (parent: Partial<RunConfig>) => Partial<RunConfig>;
  checksHandoffs: () => boolean;
  contextMatches: (parent: RunContext<any>, child: ChildState) => boolean;
  configuredCaller: () => RunContext<any> | undefined;
  resolveCaller: (
    parent: RunContext<any>,
    input: unknown,
  ) => RunContext<any> | undefined;
  restore: (
    serialized: string,
    context: RunContext<any>,
    input: unknown,
    memoryRoot?: Agent<any, any>,
    prepareLocalInput?: boolean,
  ) => Promise<ChildState>;
};

// toolNamespace clones the tool but retains its invocation closure.
const agentToolHandoffConfig = new WeakMap<
  FunctionTool<any, any, any>['invoke'],
  AgentToolHandoffConfig & { sourceAgent: Agent<any, any> }
>();

// The caller and agent tool may load separate ESM and CJS copies. Share
// only the source used for route checks, never private state or callbacks.
const sourceKey = Symbol.for('openai.agents.core.agentToolSource');

export function getAgentToolInvocationSource(
  tool: Tool<any>,
): Agent<any, any> | undefined {
  if (tool.type !== 'function' || typeof tool.invoke !== 'function') return;
  return (
    agentToolHandoffConfig.get(tool.invoke)?.sourceAgent ??
    Object.getOwnPropertyDescriptor(tool.invoke, sourceKey)?.value
  );
}

export function registerAgentToolSourceAgent(
  tool: FunctionTool<any, any, any>,
  agent: Agent<any, any>,
  config: AgentToolHandoffConfig,
): void {
  Object.defineProperty(tool.invoke, sourceKey, { value: agent });
  agentToolSourceRegistry.set(tool, agent);
  agentToolHandoffConfig.set(tool.invoke, { ...config, sourceAgent: agent });
}

// Only the bound invocation can consume the state whose enabled tools we checked.
export const declinedChildResumes = new WeakSet<object>();
// Discovery needs the parent's input. Keep the pending call protected
// even though its child state cannot yet be constructed.
export const deferredAgentToolResumes = new WeakMap<
  ToolRunFunction<any>,
  string
>();
export const preparedAgentToolResumes = new WeakMap<
  ToolRunFunction<any>,
  {
    serialized: string;
    state: ChildState;
    input?: FunctionToolPreparedInput;
  }
>();

// Defer the enabled lookup until the parent has populated this invocation's context.
export const awaitingParentInput = new WeakSet<object>();
// These children acquire their workspace after invocation-specific input is built.
export const deferredChildWorkspaces = new WeakSet<ChildState>();
// Recheck a prepared workspace after builders, discovery and session callbacks.
export const preparedWorkspaceChecks = new WeakMap<ChildState, () => void>();

export const preparedAgentToolState = Symbol('preparedAgentToolState');

export function getPreparedAgentToolState(details: ToolCallDetails) {
  return (
    details as ToolCallDetails & { [preparedAgentToolState]?: ChildState }
  )[preparedAgentToolState];
}

export function getAgentToolSourceAgent(
  tool: Tool<any>,
): Agent<any, any> | undefined {
  if (tool.type !== 'function') {
    return undefined;
  }
  return agentToolSourceRegistry.get(tool);
}

export function getAgentToolHandoffConfig(tool: Tool<any>) {
  return tool.type === 'function'
    ? agentToolHandoffConfig.get(tool.invoke)
    : undefined;
}
