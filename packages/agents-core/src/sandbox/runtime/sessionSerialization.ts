import logger, { logModelAndToolActionWarning } from '../../logger';
import type { SandboxClient, SandboxClientOptions } from '../client';
import {
  assertDistinctSnapshotIds,
  parentSnapshotsKey,
  type ParentSnapshots,
  snapshotPublicationKey,
  type SnapshotPublication,
} from '../internal/snapshotPersistence';
import type { Manifest } from '../manifest';
import {
  assertSandboxSessionStateUsable,
  withExclusiveSandboxStateInspection,
} from '../mountSecurity';
import {
  SANDBOX_SESSION_STATE_VERSION,
  type SandboxSessionLike,
  type SandboxSessionState,
} from '../session';
import {
  clientPreparedManifestAuthoritiesMatch,
  provisionalLiveCheckpoints,
  getPreviousSerializedSessionsByAgent,
  toSessionStateEnvelope,
  type SerializedSandboxSessionEntry,
  type SerializedSandboxState,
} from './sessionState';
import { withExclusiveProvidedSessionManifestMutation } from './providedSessionManifest';

type SessionSerializationPlan = {
  currentAgentKey: string;
  currentAgentName: string;
  session: SandboxSessionLike<SandboxSessionState>;
  isOwnedSession: boolean;
  needsTrustedManifest: boolean;
  trustedManifest: Manifest | undefined;
  reuseLiveSession: boolean;
  skipSerialization: boolean;
};

// Decide once per handle while holding the same inspection lock as the write.
async function ownedSessionPersistence(
  client: SandboxClient,
  state: SandboxSessionState,
  retry: boolean,
): Promise<'save' | 'retain' | 'discard'> {
  const local =
    client.backendId === 'unix_local' || client.backendId === 'docker';
  if (
    retry &&
    (!client.resume ||
      client.serializedSessionStateRequiresFreshCreation ||
      client.preservedOwnedSessionReuseRejectionRequiresFreshCreation ||
      // Final cleanup deletes these paused resources and owned noop workspaces.
      client.backendId === 'daytona' ||
      client.backendId === 'e2b' ||
      client.backendId === 'blaxel' ||
      (local && state.workspaceRootOwned === true && state.snapshot === null))
  ) {
    return 'discard';
  }
  try {
    if (
      client.canPersistOwnedSessionState &&
      !(await client.canPersistOwnedSessionState(state))
    ) {
      return 'discard';
    }
  } catch (error) {
    if (!retry) throw error;
    // A failed lookup neither authorizes a write nor revokes a prior save.
    logModelAndToolActionWarning(
      logger,
      'Failed to check sandbox persistence during cleanup:',
      error,
    );
    return 'retain';
  }
  return 'save';
}

export async function canRetainCheckpointAfterClose(
  client: SandboxClient | undefined,
  session: SandboxSessionLike,
): Promise<boolean> {
  if (!client) return false;
  // Failed and unstarted handles cannot write. Unsafe manifest transitions
  // reject inspection before the provider policy runs.
  return await withExclusiveProvidedSessionManifestMutation(session.state, () =>
    withExclusiveSandboxStateInspection(
      session.state,
      async () =>
        (await ownedSessionPersistence(client, session.state, true)) !==
        'discard',
    ),
  ).catch(() => false);
}

export async function serializeSandboxRuntimeState(args: {
  client: SandboxClient | undefined;
  sandboxState: SerializedSandboxState | undefined;
  inactiveCheckpoints?: SerializedSandboxState['sessionsByAgent'];
  sessionsByAgentKey: ReadonlyMap<
    string,
    SandboxSessionLike<SandboxSessionState>
  >;
  sessionAgentNamesByKey: ReadonlyMap<string, string>;
  ownedSessionAgentKeys: ReadonlySet<string>;
  trustedManifestForAgentKey?: (agentKey: string) => Manifest | undefined;
  clientOptions?: SandboxClientOptions;
  includeOwnedSessions?: boolean;
  snapshotPublication?: SnapshotPublication;
  parentSnapshots?: ParentSnapshots;
  unstartedSessions?: WeakSet<SandboxSessionLike>;
  retryKeys?: ReadonlySet<string>;
  releasedKeys?: ReadonlySet<string>;
  preferredCurrentAgentKey?: string;
  retainedPreservedOwnedSessionAgentKeys?: ReadonlySet<string>;
}): Promise<SerializedSandboxState | undefined> {
  const {
    client,
    sandboxState,
    sessionsByAgentKey,
    sessionAgentNamesByKey,
    ownedSessionAgentKeys,
    trustedManifestForAgentKey,
    clientOptions,
    includeOwnedSessions,
    unstartedSessions,
    preferredCurrentAgentKey,
    retainedPreservedOwnedSessionAgentKeys,
  } = args;
  const serializeSessionState = client?.serializeSessionState;
  if (!client || !serializeSessionState) {
    return undefined;
  }

  const sessionsByAgent = getPreviousSerializedSessionsByAgent(
    sandboxState,
    client,
  );
  dropLegacySessionEntries(sessionsByAgent);
  if (!includeOwnedSessions) {
    dropPreservedOwnedSessionEntries(
      sessionsByAgent,
      retainedPreservedOwnedSessionAgentKeys,
      args.retryKeys,
      args.releasedKeys,
    );
  }
  const plansBySession = new Map<
    SandboxSessionLike<SandboxSessionState>,
    SessionSerializationPlan[]
  >();
  for (const [currentAgentKey, session] of sessionsByAgentKey) {
    const isOwnedSession = ownedSessionAgentKeys.has(currentAgentKey);
    const needsTrustedManifest =
      client.environmentPreparation === 'client' ||
      (isOwnedSession &&
        !!includeOwnedSessions &&
        client.canReusePreservedOwnedSession !== undefined);
    const plan: SessionSerializationPlan = {
      currentAgentKey,
      currentAgentName:
        sessionAgentNamesByKey.get(currentAgentKey) ?? currentAgentKey,
      session,
      isOwnedSession,
      needsTrustedManifest,
      trustedManifest: undefined,
      reuseLiveSession: true,
      skipSerialization: false,
    };
    const plans = plansBySession.get(plan.session) ?? [];
    plans.push(plan);
    plansBySession.set(plan.session, plans);
    if (!unstartedSessions?.has(session)) {
      delete sessionsByAgent[currentAgentKey];
    }
  }

  // A caller-provided session is one workspace, even when an inactive
  // handoff alias still references its previous checkpoint.
  if (ownedSessionAgentKeys.size > 0) {
    // A cold continuation may reopen only one alias of a shared workspace.
    // The untouched entries still need their source even when this save succeeds.
    if (args.snapshotPublication) {
      const retained = Object.values(sessionsByAgent).map(
        ({ sessionState }) => sessionState.snapshot,
      );
      args.snapshotPublication.isRetained = (snapshot) =>
        retained.some(
          (current) =>
            current?.type === snapshot.type &&
            (snapshot.type === 'local'
              ? current.path === snapshot.path
              : current.id === snapshot.id),
        );
    }
    assertDistinctSnapshotIds(
      client,
      plansBySession.keys(),
      sessionsByAgent,
      unstartedSessions,
      args.snapshotPublication?.isRetained,
    );
  }

  if (args.snapshotPublication?.disposition() === 'skip') return undefined;

  for (const plans of plansBySession.values()) {
    const session = plans[0]!.session;
    const unstarted = unstartedSessions?.has(session);
    if (unstarted && !includeOwnedSessions) {
      continue;
    }
    await withExclusiveProvidedSessionManifestMutation(
      session.state,
      async () =>
        await withExclusiveSandboxStateInspection(session.state, async () => {
          assertSandboxSessionStateUsable(session.state);
          const previous = args.inactiveCheckpoints;
          const persistence =
            !includeOwnedSessions && plans.some((plan) => plan.isOwnedSession)
              ? await ownedSessionPersistence(client, session.state, !!previous)
              : 'save';
          for (const plan of plans) {
            if (plan.isOwnedSession && persistence !== 'save') {
              plan.skipSerialization = true;
              const entry = previous?.[plan.currentAgentKey];
              if (persistence === 'retain' && entry) {
                provisionalLiveCheckpoints.add(entry.sessionState);
                sessionsByAgent[plan.currentAgentKey] =
                  detachedSessionCheckpoint(entry);
              }
              continue;
            }
            if (plan.needsTrustedManifest) {
              plan.trustedManifest = trustedManifestForAgentKey?.(
                plan.currentAgentKey,
              );
            }
            if (
              plan.isOwnedSession &&
              includeOwnedSessions &&
              client.canReusePreservedOwnedSession
            ) {
              plan.reuseLiveSession =
                await client.canReusePreservedOwnedSession(session.state, {
                  clientOptions,
                  trustedManifest: plan.trustedManifest,
                });
            }
          }

          const ownedPlans = plans.filter(
            (plan) =>
              plan.isOwnedSession &&
              includeOwnedSessions &&
              !plan.skipSerialization,
          );
          const firstTrustedManifest = ownedPlans[0]?.trustedManifest;
          const authorityDiffers =
            client.environmentPreparation === 'client' &&
            firstTrustedManifest !== undefined &&
            ownedPlans.some(
              (plan) =>
                plan.trustedManifest !== undefined &&
                !clientPreparedManifestAuthoritiesMatch(
                  session.state.manifest,
                  firstTrustedManifest,
                  plan.trustedManifest,
                ),
            );
          if (
            authorityDiffers ||
            ownedPlans.some((plan) => !plan.reuseLiveSession)
          ) {
            for (const plan of ownedPlans) {
              plan.reuseLiveSession = false;
            }
          }

          // Aliases share a workspace and its save options. Saving it again can
          // retire the archive already referenced by an earlier agent's envelope.
          let providerState: Record<string, unknown> | undefined;
          for (const plan of plans) {
            if (plan.skipSerialization) {
              continue;
            }
            const requiresFreshCreation =
              plan.isOwnedSession &&
              includeOwnedSessions &&
              !plan.reuseLiveSession &&
              client.preservedOwnedSessionReuseRejectionRequiresFreshCreation ===
                true;
            // Live reuse is independent of whether this workspace is ready to save.
            if (unstarted) {
              const previous = sessionsByAgent[plan.currentAgentKey];
              if (previous) {
                sessionsByAgent[plan.currentAgentKey] = {
                  ...previous,
                  reuseLiveSession: plan.reuseLiveSession ? undefined : false,
                  ...(requiresFreshCreation
                    ? { requiresFreshCreation: true }
                    : {}),
                };
              }
              continue;
            }
            providerState ??= await serializeSessionState.call(
              client,
              session.state,
              {
                ...(args.parentSnapshots
                  ? { [parentSnapshotsKey]: args.parentSnapshots }
                  : {}),
                ...(plan.isOwnedSession && args.snapshotPublication
                  ? {
                      [snapshotPublicationKey]: args.snapshotPublication,
                    }
                  : {}),
                preserveOwnedSession:
                  plan.isOwnedSession && !!includeOwnedSessions,
                reuseLiveSession: plan.reuseLiveSession,
                willCloseAfterSerialize:
                  plan.isOwnedSession &&
                  (!includeOwnedSessions || !plan.reuseLiveSession),
              },
            );
            // Start from previous entries so handoff agents that were not
            // touched this turn keep their sandbox sessions in the RunState.
            sessionsByAgent[plan.currentAgentKey] = {
              backendId: client.backendId,
              currentAgentKey: plan.currentAgentKey,
              currentAgentName: plan.currentAgentName,
              sessionState: toSessionStateEnvelope(
                client.backendId,
                session.state,
                providerState,
                {
                  environmentPreparation: client.environmentPreparation,
                  ...(client.environmentPreparation === 'client'
                    ? { trustedManifest: plan.trustedManifest }
                    : {}),
                },
              ),
              ...(plan.isOwnedSession && includeOwnedSessions
                ? {
                    preservedOwnedSession: true,
                    ...(plan.reuseLiveSession
                      ? {}
                      : { reuseLiveSession: false }),
                    ...(requiresFreshCreation
                      ? { requiresFreshCreation: true }
                      : {}),
                  }
                : {}),
            };
          }
        }),
    );
  }

  for (const agentKey of retainedPreservedOwnedSessionAgentKeys ?? []) {
    const entry = sessionsByAgent[agentKey];
    if (!entry) {
      continue;
    }
    entry.preservedOwnedSession = true;
    entry.reuseLiveSession = false;
  }

  normalizeSharedOwnedSessionFreshCreation({
    sessionsByAgent,
    sessionsByAgentKey,
    ownedSessionAgentKeys,
  });

  const currentAgentKey =
    preferredCurrentAgentKey && sessionsByAgent[preferredCurrentAgentKey]
      ? preferredCurrentAgentKey
      : Object.keys(sessionsByAgent)[0];
  if (!currentAgentKey) {
    return undefined;
  }

  const currentEntry = sessionsByAgent[currentAgentKey];
  if (!currentEntry) {
    return undefined;
  }
  return {
    backendId: currentEntry.backendId,
    currentAgentKey,
    currentAgentName: currentEntry.currentAgentName,
    sessionState: currentEntry.sessionState,
    sessionsByAgent,
  };
}

function normalizeSharedOwnedSessionFreshCreation(args: {
  sessionsByAgent: Record<string, SerializedSandboxSessionEntry>;
  sessionsByAgentKey: ReadonlyMap<
    string,
    SandboxSessionLike<SandboxSessionState>
  >;
  ownedSessionAgentKeys: ReadonlySet<string>;
}): void {
  const agentKeysBySession = new Map<
    SandboxSessionLike<SandboxSessionState>,
    string[]
  >();
  for (const [agentKey, session] of args.sessionsByAgentKey) {
    if (
      !args.ownedSessionAgentKeys.has(agentKey) ||
      !args.sessionsByAgent[agentKey]?.preservedOwnedSession
    ) {
      continue;
    }
    const agentKeys = agentKeysBySession.get(session);
    if (agentKeys) {
      agentKeys.push(agentKey);
    } else {
      agentKeysBySession.set(session, [agentKey]);
    }
  }

  for (const agentKeys of agentKeysBySession.values()) {
    if (
      !agentKeys.some(
        (agentKey) =>
          args.sessionsByAgent[agentKey]?.requiresFreshCreation === true,
      )
    ) {
      continue;
    }
    for (const agentKey of agentKeys) {
      const entry = args.sessionsByAgent[agentKey];
      if (!entry) {
        continue;
      }
      entry.reuseLiveSession = false;
      entry.requiresFreshCreation = true;
    }
  }
}

function dropLegacySessionEntries(
  sessionsByAgent: Record<string, SerializedSandboxSessionEntry>,
): void {
  for (const [agentKey, entry] of Object.entries(sessionsByAgent)) {
    // Version 5 is the released, credential-redacted runner-owned format.
    // Untouched agents must retain their remote session until they are resumed.
    if (
      entry.sessionState.version !== 5 &&
      entry.sessionState.version !== SANDBOX_SESSION_STATE_VERSION
    ) {
      delete sessionsByAgent[agentKey];
    }
  }
}

// Keep the last checkpoint without claiming ownership of a closed handle.
export function detachedSessionCheckpoint(
  entry: SerializedSandboxSessionEntry,
): SerializedSandboxSessionEntry {
  return {
    backendId: entry.backendId,
    currentAgentKey: entry.currentAgentKey,
    currentAgentName: entry.currentAgentName,
    sessionState: entry.sessionState,
  };
}

function dropPreservedOwnedSessionEntries(
  sessionsByAgent: Record<string, SerializedSandboxSessionEntry>,
  retainedAgentKeys: ReadonlySet<string> | undefined,
  retryKeys: ReadonlySet<string> | undefined,
  releasedKeys: ReadonlySet<string> | undefined,
): void {
  for (const [agentKey, entry] of Object.entries(sessionsByAgent)) {
    if (entry.preservedOwnedSession && !retainedAgentKeys?.has(agentKey)) {
      if (retryKeys?.has(agentKey) && !entry.requiresFreshCreation) {
        sessionsByAgent[agentKey] = detachedSessionCheckpoint(entry);
        continue;
      }
      // During a retryable turn, leave untouched serialized siblings intact.
      if (!releasedKeys || releasedKeys.has(agentKey)) {
        delete sessionsByAgent[agentKey];
      }
    }
  }
}
