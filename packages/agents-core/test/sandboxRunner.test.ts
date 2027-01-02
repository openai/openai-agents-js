import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  expectTypeOf,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { z } from 'zod';
import { Agent, type AgentOutputType } from '../src/agent';
import { handoff } from '../src/handoff';
import type { MCPServer } from '../src/mcp';
import {
  MaxTurnsExceededError,
  ModelTimeoutError,
  OutputGuardrailTripwireTriggered,
  SystemError,
  UserError,
} from '../src/errors';
import logger from '../src/logger';
import type {
  ApplyPatchOperation,
  ApplyPatchResult,
  Editor,
} from '../src/editor';
import {
  type Model,
  type ModelRequest,
  type ModelResponse,
} from '../src/model';
import { RunContext } from '../src/runContext';
import {
  run,
  computerTool,
  MemorySession,
  RunInputQueue,
  RunInputItem,
  RunItemStreamEvent,
  RunState,
  Runner,
  setDefaultModelProvider,
  setTraceProcessors,
  setTracingDisabled,
  setTracingContextStorage,
  createAgentSpan,
  getCurrentSpan,
  setCurrentSpan,
  ToolGuardrailFunctionOutputFactory,
  withTrace,
  tool,
  user,
  type Span,
  type Trace,
  type TracingProcessor,
  type AgentInputItem,
  type CallModelInputFilterArgs,
} from '../src';
import {
  SandboxProviderError,
  SandboxSnapshotNotRestorableError,
} from '../src/sandbox/errors';
import { SandboxRuntimeManager } from '../src/sandbox/runtime';
import * as workspaceArchive from '../src/sandbox/sandboxes/shared/workspaceArchive';
import * as sandboxAgentKeys from '../src/sandbox/runtime/agentKeys';
import {
  captureLiveMountCredentialAuthority,
  liveMountCredentialAuthorityMatches,
  markSandboxSessionStateUnsafe,
  NON_RESUMABLE_MOUNT_AUTHORITY_KEY,
  recordLiveMountCredentialAuthority,
  serializeManifestRecord,
  mergeManifestDelta,
  withExclusiveSandboxManifestMutation,
  withExclusiveSandboxStateInspection,
} from '../src/sandbox/internal';
import {
  finalizeSandboxRuntime,
  prepareSandboxInterruptedTurnResume,
} from '../src/runner/sandbox';
import { serializeSandboxRuntimeState } from '../src/sandbox/runtime/sessionSerialization';
import { applyManifestToProvidedSession } from '../src/sandbox/runtime/providedSessionManifest';
import {
  deserializeSandboxSessionStateEntry,
  toSessionStateEnvelope,
  type SerializedSandboxSessionEntry,
} from '../src/sandbox/runtime/sessionState';
import {
  cleanupSandboxSession,
  registerSandboxPreStopHook,
  runSandboxSessionPreStopHooks,
} from '../src/sandbox/runtime/sessionLifecycle';
import {
  addSandboxEventSink,
  Capability,
  compaction,
  Entry,
  EnvValueReference,
  file,
  filesystem,
  InMemoryRemoteSnapshotStore,
  isEnvValueReference,
  Manifest,
  memory,
  type MemoryStore,
  SANDBOX_SESSION_STATE_VERSION,
  StaticCompactionPolicy,
  registerEnvValueReference,
  shell,
  skills,
  SandboxAgent,
  dockerVolumeMountStrategy,
  inContainerMountStrategy,
  normalizeSandboxClientCreateArgs,
  s3Mount,
} from '../src/sandbox';
import {
  DockerSandboxClient,
  type DockerSandboxSessionState,
} from '../src/sandbox/sandboxes/docker';
import { snapshotSpecForResume } from '../src/sandbox/internal/snapshotPersistence';
import { UnixLocalSandboxClient } from '../src/sandbox/local';
import * as sandboxProcess from '../src/sandbox/sandboxes/shared/runProcess';
import type { Tool } from '../src/tool';
import { shellTool } from '../src/tool';
import type {
  SandboxClient,
  SandboxClientCreateArgs,
  SandboxClientOptions,
  SandboxRunConfig,
  SandboxPreservedSessionReuseOptions,
  SandboxClientResumeOptions,
  SandboxSessionResumeValidationInput,
  SandboxSessionLike,
  SandboxSessionSerializationOptions,
  SandboxSessionState,
} from '../src/sandbox';
import { Usage } from '../src/usage';
import * as protocol from '../src/types/protocol';
import {
  ScriptedModelProvider,
  FakeComputer,
  FakeShell,
  fakeModelMessage,
} from './stubs';
import { AsyncLocalStorage as BrowserAsyncLocalStorage } from '../src/shims/shims-browser';
import {
  ScriptedModel,
  functionCall,
  modelError,
  modelResponder,
  modelResponse,
  modelStreamResponder,
  scriptedSandboxSession,
} from '../src/testing';

class StubEditor implements Editor {
  async createFile(
    _operation: Extract<ApplyPatchOperation, { type: 'create_file' }>,
  ): Promise<ApplyPatchResult> {
    return {};
  }

  async updateFile(
    _operation: Extract<ApplyPatchOperation, { type: 'update_file' }>,
  ): Promise<ApplyPatchResult> {
    return {};
  }

  async deleteFile(
    _operation: Extract<ApplyPatchOperation, { type: 'delete_file' }>,
  ): Promise<ApplyPatchResult> {
    return {};
  }
}

class RecordingModel extends ScriptedModel {
  get requests(): readonly Readonly<ModelRequest>[] {
    return this.calls.map((call) => call.request);
  }
}

class RecordingStreamingModel extends ScriptedModel {
  constructor(responses: ModelResponse[]) {
    super(
      responses.map((response) =>
        modelStreamResponder((call) => [
          {
            type: 'response_done',
            response: {
              id: `stream-${call.index}`,
              usage: {
                requests: 1,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
              },
              output: response.output,
            },
          } as protocol.StreamEvent,
        ]),
      ),
    );
  }

  get requests(): readonly Readonly<ModelRequest>[] {
    return this.calls.map((call) => call.request);
  }
}

class OpenAIChatCompletionsModel extends RecordingModel {}

class RecordingTracingProcessor implements TracingProcessor {
  public readonly tracesStarted: Trace[] = [];
  public readonly tracesEnded: Trace[] = [];
  public readonly spansEnded: Span<any>[] = [];

  async onTraceStart(trace: Trace): Promise<void> {
    this.tracesStarted.push(trace);
  }

  async onTraceEnd(trace: Trace): Promise<void> {
    this.tracesEnded.push(trace);
  }

  async onSpanStart(_span: Span<any>): Promise<void> {
    // no-op
  }

  async onSpanEnd(span: Span<any>): Promise<void> {
    this.spansEnded.push(span);
  }

  async shutdown(): Promise<void> {
    // no-op
  }

  async forceFlush(): Promise<void> {
    // no-op
  }
}

class ShellToolCapability extends Capability {
  readonly type = 'shell_tool';

  override tools() {
    return [
      shellTool({
        name: 'shell',
        shell: new FakeShell(),
      }),
    ];
  }
}

class ManifestFileCapability extends Capability {
  readonly type = 'manifest_file';

  override processManifest(manifest: Manifest): Manifest {
    manifest.entries['generated.txt'] = {
      type: 'file',
      content: 'generated\n',
    };
    return manifest;
  }
}

class SamplingRecorderCapability extends Capability {
  readonly type = 'sampling_recorder';
  readonly calls: Record<string, unknown>[];

  constructor(calls: Record<string, unknown>[] = []) {
    super();
    this.calls = calls;
  }

  override clone(): this {
    return new SamplingRecorderCapability(this.calls) as this;
  }

  override samplingParams(
    samplingParams: Record<string, unknown>,
  ): Record<string, unknown> {
    this.calls.push(samplingParams);
    return {};
  }
}

class CloningContextCapability extends Capability {
  readonly type = 'cloning_context';

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    return structuredClone(context);
  }
}

class CloningPrefixContextCapability extends Capability {
  readonly type = 'cloning_prefix_context';
  readonly seenContexts?: AgentInputItem[][];

  constructor(seenContexts?: AgentInputItem[][]) {
    super();
    this.seenContexts = seenContexts;
  }

  override clone(): this {
    return new CloningPrefixContextCapability(this.seenContexts) as this;
  }

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    this.seenContexts?.push(structuredClone(context));
    return structuredClone(context.slice(0, 1));
  }
}

class CloningSubsetContextCapability extends Capability {
  readonly type = 'cloning_subset_context';

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    const cloned = structuredClone(context);
    if (!cloned.some((item) => item.type === 'function_call_result')) {
      return cloned;
    }
    return cloned.filter(
      (item) =>
        item.type !== 'message' ||
        item.role !== 'user' ||
        !JSON.stringify(item.content).includes('first input'),
    );
  }
}

class RedactingCloningContextCapability extends Capability {
  readonly type = 'redacting_cloning_context';

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    return structuredClone(context).map((item) =>
      item.type === 'message' && item.role === 'user'
        ? user('redacted current input')
        : item,
    );
  }
}

class RewritingCurrentCloningContextCapability extends Capability {
  readonly type = 'rewriting_current_cloning_context';

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    const cloned = structuredClone(context);
    return [cloned[1]!, user('redacted current input')];
  }
}

class ReplacingHistoryCloningContextCapability extends Capability {
  readonly type = 'replacing_history_cloning_context';

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    const cloned = structuredClone(context);
    return [user('injected sandbox context'), cloned[1]];
  }
}

class PrependingCloningContextCapability extends Capability {
  readonly type = 'prepending_cloning_context';

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    return [user('injected sandbox context'), ...structuredClone(context)];
  }
}

class PrependingEqualCloningContextCapability extends Capability {
  readonly type = 'prepending_equal_cloning_context';

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    return [structuredClone(context[0]), ...structuredClone(context)];
  }
}

class ReplacingCurrentContextCapability extends Capability {
  readonly type = 'replacing_current_context';

  override processContext(context: AgentInputItem[]): AgentInputItem[] {
    context[1] = context[0];
    return context;
  }
}

class ReservedFunctionNameCapability extends Capability {
  readonly type = 'reserved_function_name';

  override tools(): Tool<any>[] {
    return [
      {
        type: 'function',
        name: 'shell',
        description: 'compatibility shell wrapper',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
        strict: true,
        invoke: async () => 'ok',
        needsApproval: async () => false,
        isEnabled: async () => true,
      } as Tool<any>,
    ];
  }
}

type FakeSandboxSessionState = SandboxSessionState & {
  sessionId: string;
  resourcePolicy?: string;
};

function createManifestApplyingSpy(state: FakeSandboxSessionState) {
  return vi.fn(async (manifest: Manifest) => {
    await withExclusiveSandboxManifestMutation(state, async () => {
      state.manifest = mergeManifestDelta(state.manifest, manifest);
    });
  });
}

class FakeSandboxClient implements SandboxClient<
  SandboxClientOptions,
  FakeSandboxSessionState
> {
  readonly backendId: string = 'fake-sandbox';
  readonly environmentPreparation?: 'client';
  readonly createCalls: Array<{
    manifest: Manifest;
    options?: SandboxClientOptions;
    snapshot?: SandboxClientCreateArgs['snapshot'];
    concurrencyLimits?: SandboxClientCreateArgs['concurrencyLimits'];
    archiveLimits?: SandboxClientCreateArgs['archiveLimits'];
  }> = [];
  readonly rawCreateCalls: Array<
    SandboxClientCreateArgs<SandboxClientOptions> | Manifest | undefined
  > = [];
  readonly resumeCalls: Array<{
    state: FakeSandboxSessionState;
    archiveLimits?: SandboxClientCreateArgs['archiveLimits'];
    clientOptions?: SandboxClientOptions;
  }> = [];
  readonly rawResumeOptions: Array<
    SandboxClientResumeOptions<SandboxClientOptions>
  > = [];
  readonly serializedStates: Array<FakeSandboxSessionState> = [];
  readonly serializedOptions: SandboxSessionSerializationOptions[] = [];
  readonly closeCalls: string[] = [];
  readonly shutdownCalls: Array<{
    sessionId: string;
    reason?: string;
    preserveOwnedSessions?: boolean;
  }> = [];
  readonly startCalls: Array<{ sessionId: string; reason?: string }> = [];
  readonly createdSessions: Array<SandboxSessionLike<FakeSandboxSessionState>> =
    [];
  readonly resumedSessions: Array<SandboxSessionLike<FakeSandboxSessionState>> =
    [];
  readonly lifecycleCalls: Array<{
    hook: string;
    sessionId: string;
    reason?: string;
  }> = [];
  readonly execCommandCalls: unknown[] = [];
  private nextSessionId = 1;

  async create(
    args?: SandboxClientCreateArgs<SandboxClientOptions> | Manifest,
    manifestOptions?: SandboxClientOptions,
  ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
    this.rawCreateCalls.push(args);
    const { manifest, options, snapshot, concurrencyLimits, archiveLimits } =
      normalizeSandboxClientCreateArgs(args, manifestOptions, {
        environmentPreparation: this.environmentPreparation,
      });
    this.createCalls.push({
      manifest,
      options,
      snapshot,
      concurrencyLimits,
      archiveLimits,
    });
    const session = this.makeSession({
      manifest,
      sessionId: `session-${this.nextSessionId++}`,
    });
    this.createdSessions.push(session);
    return session;
  }

  async resume(
    state: FakeSandboxSessionState,
    options: SandboxClientResumeOptions<SandboxClientOptions> = {},
  ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
    this.rawResumeOptions.push(options);
    this.resumeCalls.push({
      state,
      archiveLimits: options.archiveLimits,
      clientOptions: options.clientOptions,
    });
    const session = this.makeSession(state);
    this.resumedSessions.push(session);
    return session;
  }

  makeSession(
    state: FakeSandboxSessionState,
  ): SandboxSessionLike<FakeSandboxSessionState> {
    return {
      state,
      createEditor: () => new StubEditor(),
      execCommand: async (args) => {
        this.execCommandCalls.push(args);
        return 'ok';
      },
      materializeEntry: async ({ path, entry }) => {
        state.manifest = new Manifest({
          root: state.manifest.root,
          entries: {
            ...state.manifest.entries,
            [path]: structuredClone(entry as Entry),
          },
        });
      },
      applyManifest: async (manifest) => {
        state.manifest = mergeManifestDelta(state.manifest, manifest);
      },
      ...this.lifecycleHandlers(state),
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
    };
  }

  async serializeSessionState(
    state: FakeSandboxSessionState,
    options: SandboxSessionSerializationOptions = {},
  ): Promise<Record<string, unknown>> {
    this.serializedStates.push(state);
    this.serializedOptions.push(options);
    return {
      root: state.manifest.root,
      sessionId: state.sessionId,
    };
  }

  async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<FakeSandboxSessionState> {
    return {
      manifest: new Manifest(state.manifest as any),
      sessionId: String(state.sessionId),
    };
  }

  protected lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      close: async () => {
        this.closeCalls.push(state.sessionId);
      },
    };
  }
}

function createSandboxBarrier(participantCount: number) {
  let remaining = participantCount;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    remaining -= 1;
    if (remaining === 0) {
      release();
    }
    await ready;
  };
}

class CoordinatedTracingSandboxClient extends FakeSandboxClient {
  constructor(
    private readonly waitForCreatePeers: () => Promise<void>,
    private readonly waitForClosePeers: () => Promise<void>,
  ) {
    super();
  }

  override async create(
    args?: SandboxClientCreateArgs<SandboxClientOptions> | Manifest,
    manifestOptions?: SandboxClientOptions,
  ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
    await this.waitForCreatePeers();
    return await super.create(args, manifestOptions);
  }

  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      close: async () => {
        await this.waitForClosePeers();
        this.closeCalls.push(state.sessionId);
      },
    };
  }
}

class NonPersistentFakeSandboxClient extends FakeSandboxClient {
  override async resume(
    state: FakeSandboxSessionState,
  ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
    if (this.closeCalls.includes(state.sessionId)) {
      throw new Error(`Cannot resume closed session ${state.sessionId}`);
    }
    return await super.resume(state);
  }

  canPersistOwnedSessionState(): boolean {
    return false;
  }
}

class RecoverableCloseFakeSandboxClient extends FakeSandboxClient {
  readonly closeAttempts: string[] = [];
  shouldFailClose = true;

  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      close: async () => {
        this.closeAttempts.push(state.sessionId);
        if (this.shouldFailClose) {
          throw new Error(`Failed to close ${state.sessionId}`);
        }
        this.closeCalls.push(state.sessionId);
      },
    };
  }
}

class SelectiveCloseFailureFakeSandboxClient extends FakeSandboxClient {
  readonly closeAttempts: string[] = [];

  constructor(private readonly failingSessionIds: Set<string>) {
    super();
  }

  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      close: async () => {
        this.closeAttempts.push(state.sessionId);
        if (this.failingSessionIds.has(state.sessionId)) {
          throw new Error(`Failed to close ${state.sessionId}`);
        }
        this.closeCalls.push(state.sessionId);
      },
    };
  }
}

class DelayedSelectiveCloseFailureFakeSandboxClient extends FakeSandboxClient {
  readonly closeAttempts: string[] = [];
  readonly failingSessionIds = new Set(['session-1']);
  private releaseDelayedSession!: () => void;
  private readonly delayedSession = new Promise<void>((resolve) => {
    this.releaseDelayedSession = resolve;
  });

  releaseSuccessfulClose(): void {
    this.releaseDelayedSession();
  }

  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      close: async () => {
        this.closeAttempts.push(state.sessionId);
        if (this.failingSessionIds.has(state.sessionId)) {
          throw new Error(`Failed to close ${state.sessionId}`);
        }
        if (state.sessionId === 'session-2') {
          await this.delayedSession;
        }
        this.closeCalls.push(state.sessionId);
      },
    };
  }
}

class DefaultSnapshotFakeSandboxClient extends FakeSandboxClient {
  readonly supportsDefaultOptions = true;
}

class SerializedResumeFakeSandboxClient extends FakeSandboxClient {
  canReusePreservedOwnedSession(): boolean {
    return false;
  }
}

class OptionFreshCreatingSerializedResumeFakeSandboxClient extends SerializedResumeFakeSandboxClient {
  readonly freshCreationChecks: Array<
    SandboxClientResumeOptions<SandboxClientOptions>
  > = [];

  serializedSessionStateRequiresFreshCreationForOptions(
    state: FakeSandboxSessionState,
    options: SandboxClientResumeOptions<SandboxClientOptions> = {},
  ): boolean {
    this.freshCreationChecks.push(options);
    if (options.clientOptions?.resourcePolicy === 'invalid') {
      throw new UserError('Invalid current resource policy.');
    }
    return (
      state.resourcePolicy !== 'selected' &&
      options.clientOptions?.resourcePolicy === 'new'
    );
  }

  override async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<FakeSandboxSessionState> {
    return {
      ...(await super.deserializeSessionState(state)),
      resourcePolicy:
        typeof state.resourcePolicy === 'string'
          ? state.resourcePolicy
          : undefined,
    };
  }
}

class RevalidatingLiveProcessFakeSandboxClient extends FakeSandboxClient {
  readonly reuseChecks: Manifest[] = [];
  readonly reuseEnvironments: Array<Record<string, string> | undefined> = [];
  readonly reuseClientOptions: Array<SandboxClientOptions | undefined> = [];
  readonly reuseManifestEntryRevalidations: boolean[] = [];

  constructor(private readonly reuseResults: boolean[] = [true, true]) {
    super();
  }

  canReusePreservedOwnedSession(
    state: FakeSandboxSessionState,
    options: {
      clientOptions?: SandboxClientOptions;
      revalidateManifestEntries?: boolean;
    } = {},
  ): boolean {
    this.reuseChecks.push(state.manifest);
    this.reuseEnvironments.push(
      state.environment ? { ...state.environment } : undefined,
    );
    this.reuseClientOptions.push(options.clientOptions);
    this.reuseManifestEntryRevalidations.push(
      options.revalidateManifestEntries === true,
    );
    return this.reuseResults[this.reuseChecks.length - 1] ?? false;
  }

  override makeSession(
    state: FakeSandboxSessionState,
  ): SandboxSessionLike<FakeSandboxSessionState> {
    const session = super.makeSession(state);
    const activeProcessIds = new Set<number>();
    const close = session.close?.bind(session);
    return {
      ...session,
      exec: async () => {
        activeProcessIds.add(1);
        return {
          output: '',
          stdout: '',
          stderr: '',
          wallTimeSeconds: 0,
          sessionId: 1,
        };
      },
      writeStdin: async ({ sessionId }) => {
        if (!activeProcessIds.has(sessionId)) {
          throw new Error(`Unknown process session ${sessionId}`);
        }
        return 'continued';
      },
      close: async () => {
        activeProcessIds.clear();
        await close?.();
      },
    };
  }
}

class RebindingLiveStateFakeSandboxClient extends RevalidatingLiveProcessFakeSandboxClient {
  readonly rebindClientOptions: Array<SandboxClientOptions | undefined> = [];

  rebindPreservedOwnedSessionState(
    state: FakeSandboxSessionState,
    options: { clientOptions?: SandboxClientOptions } = {},
  ): void {
    this.rebindClientOptions.push(options.clientOptions);
    state.resourcePolicy = String(
      options.clientOptions?.resourcePolicy ?? 'default',
    );
  }
}

class FreshCreatingLiveStateFakeSandboxClient extends FakeSandboxClient {
  readonly preservedOwnedSessionReuseRejectionRequiresFreshCreation = true;
  readonly closeAttempts: string[] = [];
  readonly failingSessionIds = new Set<string>();

  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      close: async () => {
        this.closeAttempts.push(state.sessionId);
        if (this.failingSessionIds.has(state.sessionId)) {
          throw new Error(`Failed to close ${state.sessionId}`);
        }
        this.closeCalls.push(state.sessionId);
      },
    };
  }

  canReusePreservedOwnedSession(
    state: FakeSandboxSessionState,
    options: {
      clientOptions?: SandboxClientOptions;
      revalidateManifestEntries?: boolean;
    } = {},
  ): boolean {
    const resourcePolicy = String(
      options.clientOptions?.resourcePolicy ?? 'default',
    );
    return state.resourcePolicy === resourcePolicy;
  }

  serializedSessionStateRequiresFreshCreationForOptions(
    state: FakeSandboxSessionState,
    options: SandboxClientResumeOptions<SandboxClientOptions> = {},
  ): boolean {
    if (options.clientOptions?.resourcePolicy === 'invalid') {
      throw new UserError('Invalid current resource policy.');
    }
    return (
      state.resourcePolicy !==
      String(options.clientOptions?.resourcePolicy ?? 'default')
    );
  }
}

class ManifestSelectiveFreshCreatingFakeSandboxClient extends FreshCreatingLiveStateFakeSandboxClient {
  override canReusePreservedOwnedSession(
    _state: FakeSandboxSessionState,
    options: SandboxPreservedSessionReuseOptions = {},
  ): boolean {
    return options.trustedManifest?.root === '/accepted';
  }
}

class DockerRevalidatingLiveProcessFakeSandboxClient extends RevalidatingLiveProcessFakeSandboxClient {
  override readonly backendId = 'docker';
}

class DockerRejectingManifestEntriesFakeSandboxClient extends DockerRevalidatingLiveProcessFakeSandboxClient {
  override canReusePreservedOwnedSession(
    state: FakeSandboxSessionState,
    options: {
      clientOptions?: SandboxClientOptions;
      revalidateManifestEntries?: boolean;
    } = {},
  ): boolean {
    const reusable = super.canReusePreservedOwnedSession(state, options);
    if (options.revalidateManifestEntries) {
      throw new UserError(
        'Docker sandbox resume cannot apply changes to non-mount manifest entries. Start a fresh sandbox session instead.',
      );
    }
    return reusable;
  }
}

class RetryableResumeFakeSandboxClient extends RevalidatingLiveProcessFakeSandboxClient {
  private resumeFailuresRemaining = 1;

  override async resume(
    state: FakeSandboxSessionState,
    options: { archiveLimits?: SandboxClientCreateArgs['archiveLimits'] } = {},
  ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
    if (this.resumeFailuresRemaining > 0) {
      this.resumeFailuresRemaining -= 1;
      throw new Error('resume failed');
    }
    return await super.resume(state, options);
  }
}

class DockerRetryableResumeFakeSandboxClient extends RetryableResumeFakeSandboxClient {
  override readonly backendId = 'docker';
}

class FailingLiveCleanupFakeSandboxClient extends RevalidatingLiveProcessFakeSandboxClient {
  private cleanupFailuresRemaining = 1;

  override makeSession(
    state: FakeSandboxSessionState,
  ): SandboxSessionLike<FakeSandboxSessionState> {
    const session = super.makeSession(state);
    const close = session.close!.bind(session);
    return {
      ...session,
      close: async () => {
        await close();
        if (this.cleanupFailuresRemaining > 0) {
          this.cleanupFailuresRemaining -= 1;
          throw new Error('live cleanup failed');
        }
      },
    };
  }
}

class FailingBeforeLiveCleanupFakeSandboxClient extends RevalidatingLiveProcessFakeSandboxClient {
  constructor(private cleanupFailuresRemaining = 1) {
    super();
  }

  override makeSession(
    state: FakeSandboxSessionState,
  ): SandboxSessionLike<FakeSandboxSessionState> {
    const session = super.makeSession(state);
    const close = session.close!.bind(session);
    return {
      ...session,
      close: async () => {
        if (this.cleanupFailuresRemaining > 0) {
          this.cleanupFailuresRemaining -= 1;
          throw new Error('live cleanup failed before termination');
        }
        await close();
      },
    };
  }
}

class DockerFailingLiveCleanupFakeSandboxClient extends FailingLiveCleanupFakeSandboxClient {
  override readonly backendId = 'docker';
}

class DockerFailingEachHandleCleanupFakeSandboxClient extends RevalidatingLiveProcessFakeSandboxClient {
  override readonly backendId = 'docker';
  readonly closeAttempts: string[] = [];
  private nextHandleId = 1;

  override makeSession(
    state: FakeSandboxSessionState,
  ): SandboxSessionLike<FakeSandboxSessionState> {
    const session = super.makeSession(state);
    const close = session.close!.bind(session);
    const handleId = `handle-${this.nextHandleId++}`;
    let failNextClose = true;
    return {
      ...session,
      close: async () => {
        this.closeAttempts.push(handleId);
        if (failNextClose) {
          failNextClose = false;
          throw new Error(`cleanup failed for ${handleId}`);
        }
        await close();
      },
    };
  }
}

class DockerAsymmetricHandleCleanupFakeSandboxClient extends RevalidatingLiveProcessFakeSandboxClient {
  override readonly backendId = 'docker';
  readonly closeAttempts: string[] = [];
  private nextHandleId = 1;

  override makeSession(
    state: FakeSandboxSessionState,
  ): SandboxSessionLike<FakeSandboxSessionState> {
    const session = super.makeSession(state);
    const close = session.close!.bind(session);
    const handleId = `handle-${this.nextHandleId++}`;
    let closeAttempt = 0;
    return {
      ...session,
      close: async () => {
        closeAttempt += 1;
        this.closeAttempts.push(handleId);
        const failuresBeforeSuccess =
          handleId === 'handle-1' ? 1 : handleId === 'handle-2' ? 2 : 0;
        if (closeAttempt <= failuresBeforeSuccess) {
          throw new Error(`cleanup failed for ${handleId}`);
        }
        await close();
      },
    };
  }
}

class ManifestSerializingFakeSandboxClient extends FakeSandboxClient {
  override async serializeSessionState(
    state: FakeSandboxSessionState,
    options: SandboxSessionSerializationOptions = {},
  ): Promise<Record<string, unknown>> {
    return {
      ...(await super.serializeSessionState(state, options)),
      manifest: state.manifest,
    };
  }
}

class BrandedClientPreparedFakeSandboxState implements SandboxSessionState {
  [key: string]: unknown;

  readonly providerBrand = Symbol('client-prepared-provider-state');

  constructor(
    readonly sessionId: string,
    public manifest: Manifest,
  ) {}
}

class ClientEnvironmentPreparingFakeSandboxClient extends ManifestSerializingFakeSandboxClient {
  override readonly environmentPreparation = 'client' as const;
  readonly resumeOptions: Array<
    SandboxClientResumeOptions<SandboxClientOptions>
  > = [];
  readonly deserializeInputs: Record<string, unknown>[] = [];
  readonly deserializedStates: BrandedClientPreparedFakeSandboxState[] = [];

  override async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<FakeSandboxSessionState> {
    this.deserializeInputs.push(state);
    const deserialized = await super.deserializeSessionState(state);
    const branded = new BrandedClientPreparedFakeSandboxState(
      deserialized.sessionId,
      deserialized.manifest,
    );
    this.deserializedStates.push(branded);
    return branded;
  }

  override async resume(
    state: FakeSandboxSessionState,
    options: SandboxClientResumeOptions<SandboxClientOptions> = {},
  ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
    this.resumeOptions.push(options);
    return await super.resume(state, options);
  }
}

class ReusingClientEnvironmentPreparingFakeSandboxClient extends ClientEnvironmentPreparingFakeSandboxClient {
  readonly reuseStates: FakeSandboxSessionState[] = [];
  readonly reuseOptions: SandboxPreservedSessionReuseOptions[] = [];

  canReusePreservedOwnedSession(
    state: FakeSandboxSessionState,
    options: SandboxPreservedSessionReuseOptions = {},
  ): boolean {
    this.reuseStates.push(state);
    this.reuseOptions.push(options);
    return true;
  }
}

class DurableOnCloseClientEnvironmentPreparingFakeSandboxClient extends ReusingClientEnvironmentPreparingFakeSandboxClient {
  override async serializeSessionState(
    state: FakeSandboxSessionState,
    options: SandboxSessionSerializationOptions = {},
  ): Promise<Record<string, unknown>> {
    const serialized = await super.serializeSessionState(state, options);
    if (!options.willCloseAfterSerialize) {
      delete serialized.sessionId;
    }
    return serialized;
  }

  override async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<FakeSandboxSessionState> {
    if (typeof state.sessionId !== 'string') {
      throw new Error('durable session snapshot was not captured');
    }
    return await super.deserializeSessionState(state);
  }
}

class RedactedHostPathSerializedResumeFakeSandboxClient extends SerializedResumeFakeSandboxClient {
  override async serializeSessionState(
    state: FakeSandboxSessionState,
    options: SandboxSessionSerializationOptions = {},
  ): Promise<Record<string, unknown>> {
    return {
      ...(await super.serializeSessionState(state, options)),
      __openaiAgentsRedactedHostPathGrantPaths: state.manifest.extraPathGrants
        .filter(({ hostPath }) => hostPath !== undefined)
        .map(({ path }) => path),
    };
  }

  override async deserializeSessionState(
    state: Record<string, unknown>,
  ): Promise<FakeSandboxSessionState> {
    return {
      ...(await super.deserializeSessionState(state)),
      __openaiAgentsRedactedHostPathGrantPaths:
        state.__openaiAgentsRedactedHostPathGrantPaths,
    };
  }
}

class ClosedHandleSerializedResumeFakeSandboxClient extends SerializedResumeFakeSandboxClient {
  override makeSession(
    state: FakeSandboxSessionState,
  ): SandboxSessionLike<FakeSandboxSessionState> {
    const session = super.makeSession(state);
    let closed = false;
    const close = session.close?.bind(session);
    const execCommand = session.execCommand?.bind(session);
    return {
      ...session,
      execCommand: async (args) => {
        if (closed) {
          throw new Error(`Cannot execute against closed ${state.sessionId}`);
        }
        return await execCommand!(args);
      },
      close: async () => {
        closed = true;
        await close?.();
      },
    };
  }
}

class CwdAwareClosedHandleSerializedResumeFakeSandboxClient extends ClosedHandleSerializedResumeFakeSandboxClient {
  override makeSession(
    state: FakeSandboxSessionState,
  ): SandboxSessionLike<FakeSandboxSessionState> {
    const session = super.makeSession(state);
    return {
      ...session,
      directoryExists: async () => true,
    };
  }
}

class ShutdownOnlyFakeSandboxClient extends FakeSandboxClient {
  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      shutdown: async (options) => {
        this.shutdownCalls.push({
          sessionId: state.sessionId,
          reason: options?.reason,
          ...(options?.preserveOwnedSessions === true
            ? { preserveOwnedSessions: true }
            : {}),
        });
      },
    };
  }
}

class SerializedShutdownOnlyFakeSandboxClient extends ShutdownOnlyFakeSandboxClient {
  canReusePreservedOwnedSession(): boolean {
    return false;
  }
}

class StartableFakeSandboxClient extends FakeSandboxClient {
  private readonly startedSessionIds = new Set<string>();

  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      ...super.lifecycleHandlers(state),
      running: async () => this.startedSessionIds.has(state.sessionId),
      start: async (options) => {
        this.startCalls.push({
          sessionId: state.sessionId,
          reason: options?.reason,
        });
        this.startedSessionIds.add(state.sessionId);
      },
    };
  }
}

class StartOnlyFakeSandboxClient extends FakeSandboxClient {
  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      ...super.lifecycleHandlers(state),
      start: async (options) => {
        this.startCalls.push({
          sessionId: state.sessionId,
          reason: options?.reason,
        });
      },
    };
  }
}

class StandardLifecycleFakeSandboxClient extends FakeSandboxClient {
  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    const record = (hook: string, reason?: string) => {
      this.lifecycleCalls.push({
        hook,
        sessionId: state.sessionId,
        reason,
      });
    };
    return {
      preStop: async (options) => {
        record('preStop', options?.reason);
      },
      stop: async (options) => {
        record('stop', options?.reason);
      },
      shutdown: async (options) => {
        record('shutdown', options?.reason);
      },
      delete: async (options) => {
        record('delete', options?.reason);
      },
    };
  }
}

class FailingStopLifecycleFakeSandboxClient extends StandardLifecycleFakeSandboxClient {
  protected override lifecycleHandlers(
    state: FakeSandboxSessionState,
  ): Partial<SandboxSessionLike<FakeSandboxSessionState>> {
    return {
      ...super.lifecycleHandlers(state),
      stop: async (options) => {
        this.lifecycleCalls.push({
          hook: 'stop',
          sessionId: state.sessionId,
          reason: options?.reason,
        });
        throw new Error('stop failed');
      },
    };
  }
}

function fakeSandboxSessionStateEnvelope(
  providerState: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): any {
  return {
    version: SANDBOX_SESSION_STATE_VERSION,
    backendId: 'fake-sandbox',
    manifest: {
      version: 1,
      root: '/workspace',
      entries: {},
      environment: {},
    },
    workspaceReady: true,
    providerState,
    ...overrides,
  };
}

describe('sandbox runner integration', () => {
  it('preserves the boolean live-session reuse hook contract', () => {
    expectTypeOf<
      ReturnType<NonNullable<SandboxClient['canReusePreservedOwnedSession']>>
    >().toEqualTypeOf<boolean | Promise<boolean>>();
  });

  it('delegates fresh manifest environment preparation to an opted-in client', async () => {
    let resolveCalls = 0;
    const secret = {
      value: '',
      ephemeral: true,
      resolve: async () => {
        resolveCalls += 1;
        throw new Error('the runner must not resolve this reference');
      },
    };
    const manifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
      environment: {
        AWS_ACCESS_KEY_ID: 'static-access-key',
        AWS_SECRET_ACCESS_KEY: secret,
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('remote');
    const client = new ClientEnvironmentPreparingFakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: manifest,
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });

    await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });

    expect(resolveCalls).toBe(0);
    expect(client.createCalls).toHaveLength(1);
    expect(
      client.createCalls[0]!.manifest.environment.AWS_SECRET_ACCESS_KEY,
    ).toMatchObject({ ephemeral: true });
    await manager.cleanup(state);
  });

  it('binds current SDK authority after client-prepared creation with an implicit manifest', async () => {
    class ProviderPolicyClient extends ClientEnvironmentPreparingFakeSandboxClient {
      override async create(
        args?: SandboxClientCreateArgs<SandboxClientOptions> | Manifest,
        manifestOptions?: SandboxClientOptions,
      ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
        const session = await super.create(args, manifestOptions);
        session.state.manifest = new Manifest({
          root: '/provider-runtime',
          entries: {
            'provider.txt': file({ content: 'provider\n' }),
          },
          environment: { STALE: 'provider' },
          extraPathGrants: [
            {
              path: '/provider-only',
              hostPath: '/private/provider-only',
            },
          ],
          remoteMountCommandAllowlist: ['provider-helper'],
        });
        return session;
      }
    }

    const client = new ProviderPolicyClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });

    await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });

    const activeManifest = client.createdSessions[0]!.state.manifest;
    expect(activeManifest.root).toBe('/provider-runtime');
    expect(activeManifest.entries).toHaveProperty('provider.txt');
    expect(activeManifest.environment).toEqual({});
    expect(activeManifest.extraPathGrants).toEqual([]);
    expect(activeManifest.remoteMountCommandAllowlist).toEqual(
      new Manifest().remoteMountCommandAllowlist,
    );
    await manager.cleanup(state);
  });

  it('rejects deferred values retained by a mountless provided live session', async () => {
    let resolveCalls = 0;
    const manifest = new Manifest({
      environment: {
        TOKEN: {
          value: '',
          ephemeral: true,
          resolve: async () => {
            resolveCalls += 1;
            return 'secret';
          },
        },
      },
    });
    const client = new ClientEnvironmentPreparingFakeSandboxClient();
    const session = client.makeSession({
      manifest,
      sessionId: 'provided-session',
    });
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client, session, manifest: new Manifest() },
      runState: state,
    });

    await expect(
      manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] }),
    ).rejects.toThrow(/already-running provided session/u);
    expect(resolveCalls).toBe(0);
    await manager.cleanup(state);
  });

  it('preserves client-owned environment preparation across serialized resume', async () => {
    let resolveCalls = 0;
    class ClientSecretReference extends EnvValueReference {
      static readonly type = 'test.client_prepared_resume_secret';

      constructor(readonly key: string) {
        super();
      }

      override serialize(): Record<string, unknown> {
        return { key: this.key };
      }

      override async resolve(): Promise<string> {
        resolveCalls += 1;
        throw new Error('the runner must not resolve this reference');
      }
    }

    const unregister = registerEnvValueReference(
      ClientSecretReference,
      (payload) => new ClientSecretReference(String(payload.key)),
    );
    try {
      const persistedManifest = new Manifest({
        environment: {
          TOKEN: new ClientSecretReference('persisted-token'),
        },
      });
      const currentManifest = new Manifest({
        environment: {
          TOKEN: new ClientSecretReference('current-token'),
        },
      });
      class NormalizingClient extends ClientEnvironmentPreparingFakeSandboxClient {
        override async create(
          args?: SandboxClientCreateArgs<SandboxClientOptions> | Manifest,
          manifestOptions?: SandboxClientOptions,
        ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
          const session = await super.create(args, manifestOptions);
          session.state.manifest = new Manifest({
            root: '/provider-workspace',
            environment: session.state.manifest.environment,
          });
          return session;
        }

        resolveTrustedManifestForResume(manifest: Manifest): Manifest {
          return new Manifest({
            root: '/provider-workspace',
            environment: manifest.environment,
          });
        }
      }
      const client = new NormalizingClient();
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: persistedManifest,
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const firstManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: state,
      });
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });
      await firstManager.cleanup(state, { preserveOwnedSessions: true });

      expect(state._sandbox?.sessionState).toMatchObject({
        version: SANDBOX_SESSION_STATE_VERSION,
        environmentPreparation: 'client',
      });
      expect(state.toString()).not.toContain('the runner must not resolve');

      const restoredState = await RunState.fromString(
        sandboxAgent,
        state.toString(),
      );
      const secondManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client, manifest: currentManifest },
        runState: restoredState,
      });
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });

      expect(resolveCalls).toBe(0);
      expect(client.resumeCalls).toHaveLength(1);
      expect(client.deserializeInputs).toHaveLength(1);
      expect(
        (
          client.deserializeInputs[0]!.manifest as {
            environment: Record<string, unknown>;
          }
        ).environment.TOKEN,
      ).toMatchObject({ key: 'current-token' });
      expect(client.resumeCalls[0]!.state).toBe(client.deserializedStates[0]);
      expect(client.resumeCalls[0]!.state).toBeInstanceOf(
        BrandedClientPreparedFakeSandboxState,
      );
      expect(client.resumeCalls[0]!.state.manifest.root).toBe(
        '/provider-workspace',
      );
      expect(client.resumeOptions[0]!.trustedManifest!.root).toBe(
        '/provider-workspace',
      );
      const trustedToken =
        client.resumeOptions[0]!.trustedManifest!.environment.TOKEN;
      expect(trustedToken).toBeInstanceOf(ClientSecretReference);
      expect((trustedToken as ClientSecretReference).key).toBe('current-token');
      await secondManager.cleanup(restoredState);
    } finally {
      unregister();
    }
  });

  it.each([
    {
      label: 'becomes static',
      currentManifest: new Manifest({ environment: { TOKEN: 'static' } }),
    },
    { label: 'is removed', currentManifest: new Manifest() },
  ])(
    'resumes an original serialized reference when trusted configuration $label',
    async ({ currentManifest }) => {
      class SerializedSecretReference extends EnvValueReference {
        static readonly type =
          'test.client_prepared_serialized_transition_secret';

        constructor() {
          super();
        }

        override serialize(): Record<string, unknown> {
          return {};
        }

        override async resolve(): Promise<string> {
          throw new Error('the runner must not resolve this reference');
        }
      }

      const unregister = registerEnvValueReference(
        SerializedSecretReference,
        () => new SerializedSecretReference(),
      );
      try {
        const client = new ClientEnvironmentPreparingFakeSandboxClient();
        const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
          name: 'SandboxWorker',
          model: new RecordingModel([]),
          defaultManifest: new Manifest({
            environment: { TOKEN: new SerializedSecretReference() },
          }),
        });
        const state = new RunState<
          unknown,
          SandboxAgent<unknown, AgentOutputType>
        >(new RunContext(), 'Hello', sandboxAgent, 1);
        const firstManager = new SandboxRuntimeManager({
          startingAgent: sandboxAgent,
          sandboxConfig: { client },
          runState: state,
        });
        await firstManager.prepareAgent({
          currentAgent: sandboxAgent,
          turnInput: [],
        });
        await firstManager.cleanup(state, { preserveOwnedSessions: true });

        const serialized = state.toString();
        expect(serialized).toContain(SerializedSecretReference.type);
        const restoredState = await RunState.fromString(
          sandboxAgent,
          serialized,
        );
        const secondManager = new SandboxRuntimeManager({
          startingAgent: sandboxAgent,
          sandboxConfig: { client, manifest: currentManifest },
          runState: restoredState,
        });
        await secondManager.prepareAgent({
          currentAgent: sandboxAgent,
          turnInput: [],
        });

        expect(client.resumeCalls).toHaveLength(1);
        expect(client.resumeOptions[0]!.trustedManifest).toStrictEqual(
          currentManifest,
        );
        await secondManager.cleanup(restoredState);
      } finally {
        unregister();
      }
    },
  );

  it.each(['fake', 'docker'])(
    'binds direct %s state environment to current configuration',
    async (backendId) => {
      class RestoringClient extends FakeSandboxClient {
        override readonly backendId = backendId;
      }
      const client = new RestoringClient();
      const deserialize = vi
        .spyOn(client, 'deserializeSessionState')
        .mockRejectedValue(
          new Error('This provider requires its opaque serialized format.'),
        );
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: new Manifest({ environment: { TOKEN: 'current' } }),
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const manager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: {
          client,
          sessionState: {
            sessionId: 'persisted',
            manifest: new Manifest({
              environment: { TOKEN: 'stale' },
            }),
            environment: {
              TOKEN: 'attacker',
              EXTRA: 'injected',
              REMOVED: 'stale',
            },
          },
        },
        runState: state,
      });
      await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });
      expect(client.resumeCalls[0]!.state.environment).toEqual({
        TOKEN: 'current',
      });
      expect(deserialize).not.toHaveBeenCalled();
      expect(
        client.resumeCalls[0]!.state.manifest.environment.TOKEN.value,
      ).toBe('current');
      await manager.cleanup(state);
    },
  );

  it('loads RunState reference metadata without invoking its registered parser', async () => {
    class RestoredReference extends EnvValueReference {
      static readonly type = 'test.runstate_inert_reference';
      constructor(readonly key: string) {
        super();
      }
      serialize(): Record<string, unknown> {
        return { key: this.key };
      }
      async resolve(): Promise<string> {
        return `synthetic:${this.key}`;
      }
    }
    const parse = vi.fn(
      (payload: Record<string, unknown>) =>
        new RestoredReference(String(payload.key)),
    );
    const unregister = registerEnvValueReference(RestoredReference, parse);
    try {
      const client = new FakeSandboxClient();
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: new Manifest({
          environment: { TOKEN: new RestoredReference('trusted') },
        }),
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const first = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: state,
      });
      await first.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });
      await first.cleanup(state, { preserveOwnedSessions: true });
      const raw = JSON.parse(state.toString());
      // Replace lookup metadata in every persisted copy, preserving the envelope.
      const serialized = JSON.stringify(raw)
        .split('"key":"trusted"')
        .join('"key":"attacker"');
      parse.mockClear();
      const restored = await RunState.fromString(sandboxAgent, serialized);
      expect(parse).not.toHaveBeenCalled();
      const second = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: restored,
      });
      await second.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });
      expect(
        parse.mock.calls.every(([payload]) => payload.key === 'trusted'),
      ).toBe(true);
      const manifest = client.resumeCalls[0]!.state.manifest;
      expect(await manifest.environment.TOKEN.resolve()).toBe(
        'synthetic:trusted',
      );
      await second.cleanup(restored);
    } finally {
      unregister();
    }
  });

  it('lets a client-prepared Docker explicit resume remove a stale environment reference', async () => {
    class DockerClientEnvironmentPreparingFakeSandboxClient extends ClientEnvironmentPreparingFakeSandboxClient {
      override readonly backendId = 'docker';
    }

    class ExplicitSecretReference extends EnvValueReference {
      static readonly type = 'test.client_prepared_docker_explicit_secret';

      constructor() {
        super();
      }

      override serialize(): Record<string, unknown> {
        return {};
      }

      override async resolve(): Promise<string> {
        throw new Error('the runner must not resolve this reference');
      }
    }

    const unregister = registerEnvValueReference(
      ExplicitSecretReference,
      () => new ExplicitSecretReference(),
    );
    try {
      const client = new DockerClientEnvironmentPreparingFakeSandboxClient();
      const currentManifest = new Manifest();
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: currentManifest,
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const manager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: {
          client,
          sessionState: {
            manifest: new Manifest({
              environment: { TOKEN: new ExplicitSecretReference() },
            }),
            sessionId: 'persisted',
          },
        },
        runState: state,
      });

      await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });

      expect(client.resumeCalls).toHaveLength(1);
      expect(client.resumeOptions[0]!.trustedManifest).toStrictEqual(
        currentManifest,
      );
      expect(client.resumeCalls[0]!.state.manifest.environment).toEqual({});
      await manager.cleanup(state);
    } finally {
      unregister();
    }
  });

  it('uses the normalized trusted manifest when retrying rejected live reuse', async () => {
    class NormalizingRetryClient extends ClientEnvironmentPreparingFakeSandboxClient {
      private reuseResults = [true, false];
      private resumeFailuresRemaining = 1;
      readonly policyManifestValues: unknown[] = [];

      resolveTrustedManifestForResume(manifest: Manifest): Manifest {
        return new Manifest({
          root: manifest.root,
          environment: { MODE: 'normalized' },
        });
      }

      canReusePreservedOwnedSession(): boolean {
        return this.reuseResults.shift() ?? false;
      }

      serializedSessionStateRequiresFreshCreationForOptions(
        _state: FakeSandboxSessionState,
        options: SandboxClientResumeOptions<SandboxClientOptions> = {},
      ): boolean {
        this.policyManifestValues.push(
          options.trustedManifest?.environment.MODE,
        );
        return false;
      }

      override async resume(
        state: FakeSandboxSessionState,
        options: SandboxClientResumeOptions<SandboxClientOptions> = {},
      ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
        if (this.resumeFailuresRemaining > 0) {
          this.resumeFailuresRemaining -= 1;
          throw new Error('resume failed');
        }
        return await super.resume(state, options);
      }
    }

    const client = new NormalizingRetryClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { MODE: 'raw' } }),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'resume failed',
    );
    await expect(secondManager.adoptPreservedOwnedSessions()).resolves.toBe(
      true,
    );

    expect(client.policyManifestValues.length).toBeGreaterThanOrEqual(2);
    expect(
      client.policyManifestValues.every(
        (value) =>
          (value as { value?: unknown } | undefined)?.value === 'normalized',
      ),
    ).toBe(true);
    await secondManager.cleanup(state);
  });

  it('passes explicit provider state through unchanged with a separate trusted manifest', async () => {
    const secret = {
      value: '',
      ephemeral: true,
      resolve: async () => {
        throw new Error('the runner must not resolve this reference');
      },
    };

    class BrandedProviderState implements SandboxSessionState {
      [key: string]: unknown;

      readonly providerBrand = Symbol('provider-brand');

      constructor(
        readonly sessionId: string,
        public manifest: Manifest,
      ) {}
    }

    const providerTrustedManifest = new Manifest({
      root: '/provider-workspace',
      environment: { TOKEN: secret },
    });
    class NormalizingClient extends ClientEnvironmentPreparingFakeSandboxClient {
      readonly validationOptions: Array<
        SandboxClientResumeOptions<SandboxClientOptions>
      > = [];
      resolveCalls = 0;

      resolveTrustedManifestForResume(): Manifest {
        this.resolveCalls += 1;
        return providerTrustedManifest;
      }

      validateSessionStateForResume(
        _input: SandboxSessionResumeValidationInput<FakeSandboxSessionState>,
        options: SandboxClientResumeOptions<SandboxClientOptions> = {},
      ): void {
        this.validationOptions.push(options);
      }
    }

    const client = new NormalizingClient();
    const trustedManifest = new Manifest({
      environment: { TOKEN: secret },
    });
    const explicitState = new BrandedProviderState(
      'explicit-session',
      new Manifest({ root: '/provider-workspace' }),
    );
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: trustedManifest,
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    state._sandbox = {
      backendId: client.backendId,
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        sessionId: 'stale-run-state-session',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: client.backendId,
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: fakeSandboxSessionStateEnvelope({
            sessionId: 'stale-run-state-session',
          }),
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        sessionState: explicitState,
      },
      runState: state,
    });

    await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });

    expect(client.resumeCalls[0]!.state).toBe(explicitState);
    expect(client.resumeCalls[0]!.state).toBeInstanceOf(BrandedProviderState);
    expect(client.resumeCalls[0]!.state.manifest).toStrictEqual(
      providerTrustedManifest,
    );
    expect(client.resolveCalls).toBe(1);
    expect(client.validationOptions[0]!.trustedManifest).toBe(
      providerTrustedManifest,
    );
    expect(client.resumeOptions[0]!.trustedManifest).toBe(
      providerTrustedManifest,
    );
    expect(
      client.resumeOptions[0]!.trustedManifest!.environment.TOKEN,
    ).toMatchObject({ ephemeral: true });
    await manager.cleanup(state);
  });

  it('preserves provider-owned manifest structure while binding current client-prepared environment authority', async () => {
    class ProviderNormalizingClient extends ClientEnvironmentPreparingFakeSandboxClient {
      override async resume(
        state: FakeSandboxSessionState,
        options: SandboxClientResumeOptions<SandboxClientOptions> = {},
      ): Promise<SandboxSessionLike<FakeSandboxSessionState>> {
        const session = await super.resume(state, options);
        session.state.manifest = new Manifest({
          root: '/provider-runtime',
          entries: {
            'provider.txt': file({ content: 'provider\n' }),
          },
          environment: { TOKEN: 'provider-stale' },
        });
        return session;
      }
    }

    const client = new ProviderNormalizingClient();
    const currentManifest = new Manifest({
      root: '/trusted-input',
      entries: {
        'requested.txt': file({ content: 'requested\n' }),
      },
      environment: { TOKEN: 'current' },
    });
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: currentManifest,
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        sessionState: {
          sessionId: 'persisted',
          manifest: new Manifest({
            root: '/trusted-input',
            environment: { TOKEN: 'persisted' },
          }),
        },
      },
      runState: state,
    });

    await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });

    const activeManifest = client.resumedSessions[0]!.state.manifest;
    expect(activeManifest.root).toBe('/provider-runtime');
    expect(activeManifest.entries).toHaveProperty('provider.txt');
    expect(activeManifest.entries).not.toHaveProperty('requested.txt');
    expect(activeManifest.environment.TOKEN?.value).toBe('current');

    await manager.cleanup(state);

    expect(state._sandbox?.sessionState.manifest).toMatchObject({
      root: '/provider-runtime',
      entries: { 'provider.txt': { type: 'file' } },
      environment: { TOKEN: { value: 'current' } },
    });
    expect(state._sandbox?.sessionState.manifest.entries).not.toHaveProperty(
      'requested.txt',
    );
  });

  it('rejects serialized environment preparation ownership mismatches', async () => {
    const providerState = {
      manifest: new Manifest(),
      sessionId: 'persisted',
    };
    const clientPreparedClient =
      new ClientEnvironmentPreparingFakeSandboxClient();
    const defaultClient = new FakeSandboxClient();
    const clientPreparedEntry: SerializedSandboxSessionEntry = {
      backendId: clientPreparedClient.backendId,
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: toSessionStateEnvelope(
        clientPreparedClient.backendId,
        providerState,
        { sessionId: providerState.sessionId },
        { environmentPreparation: 'client' },
      ),
    };
    const defaultEntry: SerializedSandboxSessionEntry = {
      ...clientPreparedEntry,
      sessionState: toSessionStateEnvelope(
        defaultClient.backendId,
        providerState,
        { sessionId: providerState.sessionId },
      ),
    };

    await expect(
      deserializeSandboxSessionStateEntry(
        defaultClient,
        clientPreparedEntry,
        new Manifest(),
      ),
    ).rejects.toThrow(/environment preparation does not match/u);
    await expect(
      deserializeSandboxSessionStateEntry(
        clientPreparedClient,
        defaultEntry,
        new Manifest(),
      ),
    ).rejects.toThrow(/environment preparation does not match/u);
  });

  it('does not expose trusted manifests to default-client validation hooks', async () => {
    class ValidatingDefaultClient extends FakeSandboxClient {
      readonly validationOptions: Array<
        SandboxClientResumeOptions<SandboxClientOptions>
      > = [];

      validateSessionStateForResume(
        _input: SandboxSessionResumeValidationInput<FakeSandboxSessionState>,
        options: SandboxClientResumeOptions<SandboxClientOptions> = {},
      ): void {
        this.validationOptions.push(options);
      }
    }

    const client = new ValidatingDefaultClient();
    const providerState: FakeSandboxSessionState = {
      manifest: new Manifest(),
      sessionId: 'persisted',
    };
    const entry: SerializedSandboxSessionEntry = {
      backendId: client.backendId,
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: toSessionStateEnvelope(client.backendId, providerState, {
        sessionId: providerState.sessionId,
      }),
    };

    await deserializeSandboxSessionStateEntry(
      client,
      entry,
      new Manifest({ environment: { TOKEN: 'trusted' } }),
    );

    expect(client.validationOptions).toHaveLength(1);
    expect(client.validationOptions[0]).not.toHaveProperty('trustedManifest');
  });

  it('does not normalize manifests during ordinary default-client serialization', async () => {
    class NonNormalizingDefaultClient extends FakeSandboxClient {
      resolveCalls = 0;

      resolveTrustedManifestForResume(): Manifest {
        this.resolveCalls += 1;
        throw new Error('resume normalization must not run during cleanup');
      }
    }

    const client = new NonNormalizingDefaultClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });

    await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });
    await manager.cleanup(state);

    expect(client.resolveCalls).toBe(0);
  });

  it('does not normalize manifests after default-client persistence is declined', async () => {
    class NonPersistingDefaultClient extends FakeSandboxClient {
      resolveCalls = 0;

      canPersistOwnedSessionState(): boolean {
        return false;
      }

      resolveTrustedManifestForResume(): Manifest {
        this.resolveCalls += 1;
        throw new Error('resume normalization must not run during cleanup');
      }
    }

    const client = new NonPersistingDefaultClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });

    await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });
    await manager.cleanup(state);

    expect(client.resolveCalls).toBe(0);
  });

  it('rejects orphaned client-prepared adoption without a trusted manifest', async () => {
    const client = new ClientEnvironmentPreparingFakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const orphanedState: FakeSandboxSessionState = {
      manifest: new Manifest({ environment: { TOKEN: 'stale' } }),
      sessionId: 'orphaned-session',
    };
    const orphanedEntry: SerializedSandboxSessionEntry = {
      backendId: client.backendId,
      currentAgentKey: 'OtherWorker',
      currentAgentName: 'OtherWorker',
      preservedOwnedSession: true,
      sessionState: toSessionStateEnvelope(
        client.backendId,
        orphanedState,
        { sessionId: orphanedState.sessionId },
        { environmentPreparation: 'client' },
      ),
    };
    state._sandbox = {
      backendId: client.backendId,
      currentAgentKey: 'OtherWorker',
      currentAgentName: 'OtherWorker',
      sessionState: orphanedEntry.sessionState,
      sessionsByAgent: { OtherWorker: orphanedEntry },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });

    await expect(manager.adoptPreservedOwnedSessions()).rejects.toThrow(
      /requires a current trusted manifest/u,
    );
    expect(client.deserializeInputs).toHaveLength(0);
    expect(client.resumeCalls).toHaveLength(0);
  });

  it.each([
    { label: 'remains deferred', currentManifest: undefined },
    {
      label: 'becomes static',
      currentManifest: new Manifest({ environment: { TOKEN: 'static' } }),
    },
    { label: 'is removed', currentManifest: new Manifest() },
  ])(
    'resumes instead of reusing when a hookless live deferred environment value $label',
    async ({ currentManifest }) => {
      let resolveCalls = 0;
      const secret = {
        value: '',
        ephemeral: true,
        resolve: async () => {
          resolveCalls += 1;
          return 'secret';
        },
      };

      const client = new ClientEnvironmentPreparingFakeSandboxClient();
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: new Manifest({
          environment: { TOKEN: secret },
        }),
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const firstManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: state,
      });
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });
      await firstManager.cleanup(state, { preserveOwnedSessions: true });

      const secondManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: {
          client,
          ...(currentManifest ? { manifest: currentManifest } : {}),
        },
        runState: state,
      });
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });

      expect(client.createdSessions).toHaveLength(1);
      expect(client.resumeCalls).toHaveLength(1);
      expect(client.closeCalls).toContain('session-1');
      expect(resolveCalls).toBe(0);
      await secondManager.cleanup(state);
    },
  );

  it.each([
    {
      label: 'is unchanged',
      initialEnvironment: { TOKEN: 'old' },
      currentEnvironment: { TOKEN: 'old' },
      expectedResumeCalls: 0,
    },
    {
      label: 'rotates a static value',
      initialEnvironment: { TOKEN: 'old' },
      currentEnvironment: { TOKEN: 'new' },
      expectedResumeCalls: 1,
    },
    {
      label: 'removes a static value',
      initialEnvironment: { TOKEN: 'old' },
      currentEnvironment: {} as Record<string, string>,
      expectedResumeCalls: 1,
    },
    {
      label: 'adds a static value',
      initialEnvironment: {} as Record<string, string>,
      currentEnvironment: { TOKEN: 'new' },
      expectedResumeCalls: 1,
    },
  ])(
    'keeps hookless client-prepared live environment ownership when configuration $label',
    async ({ initialEnvironment, currentEnvironment, expectedResumeCalls }) => {
      const client = new ClientEnvironmentPreparingFakeSandboxClient();
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: new Manifest({ environment: initialEnvironment }),
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const firstManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: state,
      });
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });
      const originalLiveState = client.createdSessions[0]!.state;
      await firstManager.cleanup(state, { preserveOwnedSessions: true });

      const currentManifest = new Manifest({
        environment: currentEnvironment,
      });
      const secondManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client, manifest: currentManifest },
        runState: state,
      });
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });

      expect(client.createdSessions).toHaveLength(1);
      expect(client.resumeCalls).toHaveLength(expectedResumeCalls);
      expect(originalLiveState.environment).toBeUndefined();
      const activeState =
        expectedResumeCalls === 0
          ? originalLiveState
          : client.resumedSessions[0]!.state;
      expect(activeState.environment).toBeUndefined();
      expect(
        Object.fromEntries(
          Object.entries(activeState.manifest.environment).map(
            ([key, value]) => [key, value.value],
          ),
        ),
      ).toEqual(currentEnvironment);
      await secondManager.cleanup(state);
    },
  );

  it.each([
    {
      label: 'path grants change',
      initialManifest: new Manifest(),
      currentManifest: new Manifest({
        extraPathGrants: [{ path: '/tmp/new-data', readOnly: true }],
      }),
    },
    {
      label: 'remote mount command allowlist changes',
      initialManifest: new Manifest({
        remoteMountCommandAllowlist: ['old-helper'],
      }),
      currentManifest: new Manifest({
        remoteMountCommandAllowlist: ['new-helper'],
      }),
    },
  ])(
    'resumes instead of hookless live reuse when client-prepared $label',
    async ({ initialManifest, currentManifest }) => {
      const client = new ClientEnvironmentPreparingFakeSandboxClient();
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: initialManifest,
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const firstManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: state,
      });
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });
      const originalSession = client.createdSessions[0]!;
      await firstManager.cleanup(state, { preserveOwnedSessions: true });

      const secondManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client, manifest: currentManifest },
        runState: state,
      });
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });

      expect(client.createdSessions).toHaveLength(1);
      expect(client.resumeCalls).toHaveLength(1);
      expect(client.resumedSessions[0]).not.toBe(originalSession);
      expect(client.closeCalls).toContain(originalSession.state.sessionId);
      await secondManager.cleanup(state);
    },
  );

  it('resumes every alias after a shared client-prepared live session is replaced', async () => {
    const client = new ClientEnvironmentPreparingFakeSandboxClient();
    const firstAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { TOKEN: 'shared' } }),
    });
    const secondAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { TOKEN: 'changed' } }),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      firstAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent,
      turnInput: [],
    });
    const sharedLiveSession = client.createdSessions[0]!;
    const firstManagerInternals = firstManager as unknown as {
      agentsByKey: Map<string, Agent<unknown, any>>;
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
      sessionAgentNamesByKey: Map<string, string>;
      ownedSessionAgentKeys: Set<string>;
    };
    firstManagerInternals.agentsByKey.set(secondAgent.name, secondAgent);
    firstManagerInternals.sessionsByAgentKey.set(
      secondAgent.name,
      sharedLiveSession,
    );
    firstManagerInternals.sessionAgentNamesByKey.set(
      secondAgent.name,
      secondAgent.name,
    );
    firstManagerInternals.ownedSessionAgentKeys.add(secondAgent.name);
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();

    const secondManagerInternals = secondManager as unknown as {
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
    };
    expect(secondManagerInternals.sessionsByAgentKey.get(firstAgent.name)).toBe(
      client.resumedSessions[0],
    );
    expect(
      secondManagerInternals.sessionsByAgentKey.get(secondAgent.name),
    ).toBe(client.resumedSessions[1]);
    expect(client.resumeCalls).toHaveLength(2);
    expect(client.closeCalls).toEqual([sharedLiveSession.state.sessionId]);
    await secondManager.cleanup(state);
  });

  it('splits shared client-prepared aliases with different trusted authority', async () => {
    const client =
      new DurableOnCloseClientEnvironmentPreparingFakeSandboxClient();
    const firstAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { TOKEN: 'first' } }),
    });
    const secondAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { TOKEN: 'second' } }),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      firstAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent,
      turnInput: [],
    });
    const sharedLiveSession = client.createdSessions[0]!;
    const firstManagerInternals = firstManager as unknown as {
      agentsByKey: Map<string, Agent<unknown, any>>;
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
      sessionAgentNamesByKey: Map<string, string>;
      ownedSessionAgentKeys: Set<string>;
    };
    firstManagerInternals.agentsByKey.set(secondAgent.name, secondAgent);
    firstManagerInternals.sessionsByAgentKey.set(
      secondAgent.name,
      sharedLiveSession,
    );
    firstManagerInternals.sessionAgentNamesByKey.set(
      secondAgent.name,
      secondAgent.name,
    );
    firstManagerInternals.ownedSessionAgentKeys.add(secondAgent.name);
    await firstManager.cleanup(state, { preserveOwnedSessions: true });
    expect(client.serializedOptions).toEqual([
      {
        preserveOwnedSession: true,
        reuseLiveSession: false,
        willCloseAfterSerialize: true,
      },
    ]);
    expect(client.closeCalls).toEqual([sharedLiveSession.state.sessionId]);

    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();

    const secondManagerInternals = secondManager as unknown as {
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
    };
    expect(secondManagerInternals.sessionsByAgentKey.get(firstAgent.name)).toBe(
      client.resumedSessions[0],
    );
    expect(
      secondManagerInternals.sessionsByAgentKey.get(secondAgent.name),
    ).toBe(client.resumedSessions[1]);
    expect(
      client.resumedSessions[0]!.state.manifest.environment.TOKEN?.value,
    ).toBe('first');
    expect(
      client.resumedSessions[1]!.state.manifest.environment.TOKEN?.value,
    ).toBe('second');
    expect(client.resumeCalls).toHaveLength(2);
    await secondManager.cleanup(state);
  });

  it('splits shared client-prepared aliases with different environment resolvers', async () => {
    const client = new ReusingClientEnvironmentPreparingFakeSandboxClient();
    const firstResolver = async () => 'first';
    const secondResolver = async () => 'second';
    const firstAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        environment: { TOKEN: firstResolver },
      }),
    });
    const secondAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        environment: { TOKEN: secondResolver },
      }),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      firstAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent,
      turnInput: [],
    });
    const sharedLiveSession = client.createdSessions[0]!;
    const firstManagerInternals = firstManager as unknown as {
      agentsByKey: Map<string, Agent<unknown, any>>;
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
      sessionAgentNamesByKey: Map<string, string>;
      ownedSessionAgentKeys: Set<string>;
    };
    firstManagerInternals.agentsByKey.set(secondAgent.name, secondAgent);
    firstManagerInternals.sessionsByAgentKey.set(
      secondAgent.name,
      sharedLiveSession,
    );
    firstManagerInternals.sessionAgentNamesByKey.set(
      secondAgent.name,
      secondAgent.name,
    );
    firstManagerInternals.ownedSessionAgentKeys.add(secondAgent.name);

    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    expect(client.serializedOptions).toEqual([
      {
        preserveOwnedSession: true,
        reuseLiveSession: false,
        willCloseAfterSerialize: true,
      },
    ]);
    expect(client.closeCalls).toEqual([sharedLiveSession.state.sessionId]);

    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();

    const secondManagerInternals = secondManager as unknown as {
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
    };
    const firstSession = secondManagerInternals.sessionsByAgentKey.get(
      firstAgent.name,
    );
    const secondSession = secondManagerInternals.sessionsByAgentKey.get(
      secondAgent.name,
    );
    expect(firstSession).toBe(client.resumedSessions[0]);
    expect(secondSession).toBe(client.resumedSessions[1]);
    expect(firstSession).not.toBe(secondSession);
    expect(firstSession!.state.manifest.environment.TOKEN?.resolver).toBe(
      firstResolver,
    );
    expect(secondSession!.state.manifest.environment.TOKEN?.resolver).toBe(
      secondResolver,
    );
    await secondManager.cleanup(state);
  });

  it('detaches every alias before rejected shared-session cleanup can fail', async () => {
    class TerminatingThenFailingClient extends ClientEnvironmentPreparingFakeSandboxClient {
      readonly closeAttempts: string[] = [];
      private cleanupFailuresRemaining = 1;

      override makeSession(
        sessionState: FakeSandboxSessionState,
      ): SandboxSessionLike<FakeSandboxSessionState> {
        const session = super.makeSession(sessionState);
        const close = session.close!.bind(session);
        return {
          ...session,
          close: async () => {
            this.closeAttempts.push(sessionState.sessionId);
            await close();
            if (this.cleanupFailuresRemaining > 0) {
              this.cleanupFailuresRemaining -= 1;
              throw new Error('cleanup failed after termination');
            }
          },
        };
      }
    }

    const client = new TerminatingThenFailingClient();
    const firstAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { TOKEN: 'shared' } }),
    });
    const secondAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { TOKEN: 'shared' } }),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      firstAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent,
      turnInput: [],
    });
    const sharedLiveSession = client.createdSessions[0]!;
    const firstManagerInternals = firstManager as unknown as {
      agentsByKey: Map<string, Agent<unknown, any>>;
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
      sessionAgentNamesByKey: Map<string, string>;
      ownedSessionAgentKeys: Set<string>;
    };
    firstManagerInternals.agentsByKey.set(secondAgent.name, secondAgent);
    firstManagerInternals.sessionsByAgentKey.set(
      secondAgent.name,
      sharedLiveSession,
    );
    firstManagerInternals.sessionAgentNamesByKey.set(
      secondAgent.name,
      secondAgent.name,
    );
    firstManagerInternals.ownedSessionAgentKeys.add(secondAgent.name);
    await firstManager.cleanup(state, { preserveOwnedSessions: true });
    firstManagerInternals.agentsByKey.set(
      secondAgent.name,
      new SandboxAgent<unknown, AgentOutputType>({
        name: secondAgent.name,
        model: new RecordingModel([]),
        defaultManifest: new Manifest({ environment: { TOKEN: 'changed' } }),
      }),
    );

    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'cleanup failed after termination',
    );

    const secondManagerInternals = secondManager as unknown as {
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
    };
    expect(secondManagerInternals.sessionsByAgentKey.size).toBe(0);
    expect(client.closeAttempts).toEqual([sharedLiveSession.state.sessionId]);

    await secondManager.prepareAgent({
      currentAgent: firstAgent,
      turnInput: [],
    });

    expect(secondManagerInternals.sessionsByAgentKey.get(firstAgent.name)).toBe(
      client.resumedSessions[0],
    );
    expect(
      secondManagerInternals.sessionsByAgentKey.get(firstAgent.name),
    ).not.toBe(sharedLiveSession);
    expect(client.resumeCalls).toHaveLength(1);
    expect(client.closeAttempts).toEqual([
      sharedLiveSession.state.sessionId,
      sharedLiveSession.state.sessionId,
    ]);
    await secondManager.cleanup(state);
  });

  it('creates fresh when hookless client-prepared live environment rejection requires it', async () => {
    class FreshCreatingClientEnvironmentPreparingFakeSandboxClient extends ClientEnvironmentPreparingFakeSandboxClient {
      readonly preservedOwnedSessionReuseRejectionRequiresFreshCreation = true;
    }

    const client =
      new FreshCreatingClientEnvironmentPreparingFakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { TOKEN: 'old' } }),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });
    const originalSessionId = client.createdSessions[0]!.state.sessionId;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        manifest: new Manifest({ environment: { TOKEN: 'new' } }),
      },
      runState: state,
    });
    await secondManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });

    expect(client.createdSessions).toHaveLength(2);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.closeCalls).toContain(originalSessionId);
    expect(client.createdSessions[1]!.state.environment).toBeUndefined();
    expect(
      client.createdSessions[1]!.state.manifest.environment.TOKEN?.value,
    ).toBe('new');
    await secondManager.cleanup(state);
  });

  it('creates fresh for a hookless deferred live environment when rejection requires it', async () => {
    let resolveCalls = 0;
    class DeferredFreshCreationReference extends EnvValueReference {
      static readonly type = 'test.client_prepared_deferred_fresh_creation';

      constructor() {
        super();
      }

      override serialize(): Record<string, unknown> {
        return {};
      }

      override async resolve(): Promise<string> {
        resolveCalls += 1;
        return 'secret';
      }
    }

    class FreshCreatingClientEnvironmentPreparingFakeSandboxClient extends ClientEnvironmentPreparingFakeSandboxClient {
      readonly preservedOwnedSessionReuseRejectionRequiresFreshCreation = true;
    }

    const unregister = registerEnvValueReference(
      DeferredFreshCreationReference,
      () => new DeferredFreshCreationReference(),
    );
    try {
      const client =
        new FreshCreatingClientEnvironmentPreparingFakeSandboxClient();
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: new Manifest({
          environment: { TOKEN: new DeferredFreshCreationReference() },
        }),
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const firstManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: state,
      });
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });
      const originalSessionId = client.createdSessions[0]!.state.sessionId;
      await firstManager.cleanup(state, { preserveOwnedSessions: true });

      const secondManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: state,
      });
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });

      expect(client.createdSessions).toHaveLength(2);
      expect(client.resumeCalls).toHaveLength(0);
      expect(client.closeCalls).toContain(originalSessionId);
      expect(resolveCalls).toBe(0);
      await secondManager.cleanup(state);
    } finally {
      unregister();
    }
  });

  it('lets a client-prepared Docker live reuse remove a stale environment reference', async () => {
    class DockerReusingClientEnvironmentPreparingFakeSandboxClient extends ReusingClientEnvironmentPreparingFakeSandboxClient {
      override readonly backendId = 'docker';
    }

    class LiveDockerSecretReference extends EnvValueReference {
      static readonly type = 'test.client_prepared_docker_live_secret';

      constructor() {
        super();
      }

      override serialize(): Record<string, unknown> {
        return {};
      }

      override async resolve(): Promise<string> {
        throw new Error('the runner must not resolve this reference');
      }
    }

    const unregister = registerEnvValueReference(
      LiveDockerSecretReference,
      () => new LiveDockerSecretReference(),
    );
    try {
      const client =
        new DockerReusingClientEnvironmentPreparingFakeSandboxClient();
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: new Manifest({
          environment: { TOKEN: new LiveDockerSecretReference() },
        }),
      });
      const state = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const firstManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client },
        runState: state,
      });
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });
      await firstManager.cleanup(state, { preserveOwnedSessions: true });

      const currentManifest = new Manifest();
      const secondManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: { client, manifest: currentManifest },
        runState: state,
      });
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });

      expect(client.createdSessions).toHaveLength(1);
      expect(client.resumeCalls).toHaveLength(0);
      expect(client.reuseOptions.at(-1)?.trustedManifest).toStrictEqual(
        currentManifest,
      );
      expect(client.createdSessions[0]!.state.manifest.environment).toEqual({});
      await secondManager.cleanup(state);
    } finally {
      unregister();
    }
  });

  it('lets the client revalidate the original provider state for live reuse', async () => {
    let resolveCalls = 0;
    const secret = {
      value: '',
      ephemeral: true,
      resolve: async () => {
        resolveCalls += 1;
        return 'secret';
      },
    };

    const trustedManifest = new Manifest({
      environment: { TOKEN: secret },
    });
    const client = new ReusingClientEnvironmentPreparingFakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: trustedManifest,
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });
    const originalState = client.createdSessions[0]!.state;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await secondManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });

    expect(resolveCalls).toBe(0);
    expect(client.createdSessions).toHaveLength(1);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.reuseStates).toHaveLength(2);
    expect(
      client.reuseStates.every((reuseState) => reuseState === originalState),
    ).toBe(true);
    expect(
      client.reuseOptions.every(
        (options) =>
          options.trustedManifest?.environment.TOKEN.ephemeral === true,
      ),
    ).toBe(true);
    await secondManager.cleanup(state);
  });

  it.each([
    {
      label: 'becomes static',
      currentManifest: new Manifest({ environment: { TOKEN: 'static' } }),
      expectedEnvironment: { TOKEN: { value: 'static' } },
    },
    {
      label: 'is removed',
      currentManifest: new Manifest(),
      expectedEnvironment: {},
    },
  ])(
    'serializes the current trusted manifest after a live reference $label',
    async ({ currentManifest, expectedEnvironment }) => {
      class LiveSecretReference extends EnvValueReference {
        static readonly type = 'test.client_prepared_live_transition_secret';

        constructor() {
          super();
        }

        override serialize(): Record<string, unknown> {
          return {};
        }

        override async resolve(): Promise<string> {
          throw new Error('the runner must not resolve this reference');
        }
      }

      const unregister = registerEnvValueReference(
        LiveSecretReference,
        () => new LiveSecretReference(),
      );
      try {
        const client = new ReusingClientEnvironmentPreparingFakeSandboxClient();
        const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
          name: 'SandboxWorker',
          model: new RecordingModel([]),
          defaultManifest: new Manifest({
            environment: { TOKEN: new LiveSecretReference() },
          }),
        });
        const state = new RunState<
          unknown,
          SandboxAgent<unknown, AgentOutputType>
        >(new RunContext(), 'Hello', sandboxAgent, 1);
        const firstManager = new SandboxRuntimeManager({
          startingAgent: sandboxAgent,
          sandboxConfig: { client },
          runState: state,
        });
        await firstManager.prepareAgent({
          currentAgent: sandboxAgent,
          turnInput: [],
        });
        await firstManager.cleanup(state, { preserveOwnedSessions: true });

        const secondManager = new SandboxRuntimeManager({
          startingAgent: sandboxAgent,
          sandboxConfig: { client, manifest: currentManifest },
          runState: state,
        });
        await secondManager.prepareAgent({
          currentAgent: sandboxAgent,
          turnInput: [],
        });
        expect(client.createdSessions[0]!.state.manifest).toStrictEqual(
          currentManifest,
        );
        await secondManager.cleanup(state, { preserveOwnedSessions: true });

        expect(state._sandbox!.sessionState.manifest.environment ?? {}).toEqual(
          expectedEnvironment,
        );

        const restoredState = await RunState.fromString(
          sandboxAgent,
          state.toString(),
        );
        const thirdManager = new SandboxRuntimeManager({
          startingAgent: sandboxAgent,
          sandboxConfig: { client, manifest: currentManifest },
          runState: restoredState,
        });
        await thirdManager.prepareAgent({
          currentAgent: sandboxAgent,
          turnInput: [],
        });

        expect(client.resumeCalls).toHaveLength(1);
        await thirdManager.cleanup(restoredState);
      } finally {
        unregister();
      }
    },
  );

  it.each([
    { label: 'local non-streaming', stream: false, serverManaged: false },
    { label: 'server-managed streaming', stream: true, serverManaged: true },
  ])(
    'preserves staged input through cloned sandbox context for $label',
    async ({ stream, serverManaged }) => {
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'ClonedPendingInputAgent',
        model,
        capabilities: [new CloningContextCapability()],
      });
      const state = new RunState(new RunContext(), 'initial', agent, 3);
      state._currentTurn = 1;
      state._initialInputGuardrailsCompleted = true;
      state._currentStep = { type: 'next_step_run_again' };
      state.addInput('staged sandbox input');
      const session = serverManaged ? undefined : new MemorySession();
      const conversationId = serverManaged
        ? 'sandbox-pending-conversation'
        : undefined;
      state.setConversationContext(conversationId);
      const options = {
        sandbox: { client: new FakeSandboxClient() },
        ...(session ? { session } : {}),
        ...(conversationId ? { conversationId } : {}),
      };

      if (stream) {
        const result = await run(agent, state, { ...options, stream: true });
        await result.completed;
        expect(result.finalOutput).toBe('done');
      } else {
        const result = await run(agent, state, options);
        expect(result.finalOutput).toBe('done');
      }

      expect(state.pendingInput).toEqual([]);
      expect(
        state._generatedItems.filter((item) => item instanceof RunInputItem),
      ).toHaveLength(1);
      expect(
        JSON.stringify(model.requests[0]?.input).match(/staged sandbox input/g),
      ).toHaveLength(1);
      if (session) {
        expect(
          JSON.stringify(await session.getItems()).match(
            /staged sandbox input/g,
          ),
        ).toHaveLength(1);
      }
    },
  );

  it.each([false, true])(
    'persists reordered equal-content session input when a sandbox capability clones context (stream=%s)',
    async (stream) => {
      const client = new FakeSandboxClient();
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'CloningContextPersistenceAgent',
        model,
        capabilities: [new CloningContextCapability()],
      });
      const session = new MemorySession({
        initialItems: [user('same input')],
      });
      const options = {
        session,
        sandbox: { client },
        sessionInputCallback: (
          history: AgentInputItem[],
          newItems: AgentInputItem[],
        ) => newItems.concat(history),
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => ({
          ...modelData,
          input: modelData.input.map((item, index) => {
            if (item.type !== 'message' || item.role !== 'user') {
              return item;
            }
            return user(index === 0 ? 'current-filtered' : 'history-filtered');
          }),
        }),
      };

      if (stream) {
        const result = await run(agent, [user('same input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('same input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = await session.getItems();
      expect(
        persisted.filter(
          (item) =>
            item.type === 'message' &&
            item.role === 'user' &&
            Array.isArray(item.content) &&
            item.content.some(
              (content) =>
                content.type === 'input_text' &&
                content.text === 'current-filtered',
            ),
        ),
      ).toHaveLength(1);
      expect(
        persisted.filter(
          (item) =>
            item.type === 'message' &&
            item.role === 'user' &&
            Array.isArray(item.content) &&
            item.content.some(
              (content) =>
                content.type === 'input_text' &&
                content.text === 'history-filtered',
            ),
        ),
      ).toHaveLength(0);
      expect(
        persisted.filter(
          (item) =>
            item.type === 'message' &&
            item.role === 'assistant' &&
            Array.isArray(item.content) &&
            item.content.some(
              (content) =>
                content.type === 'output_text' && content.text === 'done',
            ),
        ),
      ).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'persists current equal-content input when cloned sandbox context removes a suffix (stream=%s)',
    async (stream) => {
      const client = new FakeSandboxClient();
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'CloningPrefixPersistenceAgent',
        model,
        capabilities: [new CloningPrefixContextCapability()],
      });
      const session = new MemorySession({
        initialItems: [user('same input')],
      });
      const options = {
        session,
        sandbox: { client },
        sessionInputCallback: (
          history: AgentInputItem[],
          newItems: AgentInputItem[],
        ) => newItems.concat(history),
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => ({
          ...modelData,
          input: modelData.input.map((item) =>
            item.type === 'message' && item.role === 'user'
              ? user('current-filtered')
              : item,
          ),
        }),
      };

      if (stream) {
        const result = await run(agent, [user('same input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('same input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = JSON.stringify(await session.getItems());
      expect(persisted).toContain('current-filtered');
    },
  );

  it.each([false, true])(
    'does not persist equal-content history as current when cloned sandbox context keeps a prefix (stream=%s)',
    async (stream) => {
      const client = new FakeSandboxClient();
      const seenContexts: AgentInputItem[][] = [];
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'CloningHistoryPrefixPersistenceAgent',
        model,
        capabilities: [new CloningPrefixContextCapability(seenContexts)],
      });
      const session = new MemorySession({
        initialItems: [user('same input')],
      });
      const options = {
        session,
        sandbox: { client },
        sessionInputCallback: (
          history: AgentInputItem[],
          newItems: AgentInputItem[],
        ) => history.concat(newItems),
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => ({
          ...modelData,
          input: modelData.input.map((item) =>
            item.type === 'message' && item.role === 'user'
              ? user('history-filtered')
              : item,
          ),
        }),
      };

      if (stream) {
        const result = await run(agent, [user('same input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('same input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = JSON.stringify(await session.getItems());
      expect(persisted).not.toContain('history-filtered');
      expect(persisted.match(/same input/g)).toHaveLength(1);
      expect(seenContexts).toHaveLength(1);
      expect(JSON.stringify(seenContexts)).not.toContain(
        '__openai_agents_internal_context_provenance_',
      );
    },
  );

  it.each([false, true])(
    'processes live input through sandbox capabilities before delivery (stream=%s)',
    async (stream) => {
      const inputQueue = new RunInputQueue();
      inputQueue.addInput('private follow-up');
      const session = new MemorySession();
      const model = new ScriptedModel([
        [fakeModelMessage('one')],
        [fakeModelMessage('two')],
      ]);
      const agent = new SandboxAgent({
        name: 'Editor',
        model,
        capabilities: [new CloningPrefixContextCapability()],
      });
      const opts = {
        session,
        inputQueue,
        sandbox: { client: new FakeSandboxClient() },
      };
      const result = stream
        ? await run(agent, 'task', { ...opts, stream: true })
        : await run(agent, 'task', opts);
      if ('completed' in result) await result.completed;
      expect(model.calls[1].request.input).toMatchObject([{ content: 'task' }]);
      expect(result.state.pendingInput).toMatchObject([
        { content: 'private follow-up' },
      ]);
      expect(await session.getItems()).toMatchObject([
        { role: 'user' },
        { role: 'assistant' },
        { role: 'assistant' },
      ]);
    },
  );

  it.each([false, true])(
    'persists current input rewritten by a cloned sandbox context (stream=%s)',
    async (stream) => {
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'RedactingCloningContextPersistenceAgent',
        model,
        capabilities: [new RedactingCloningContextCapability()],
      });
      const session = new MemorySession();
      const options = {
        session,
        sandbox: { client: new FakeSandboxClient() },
      };

      if (stream) {
        const result = await run(agent, [user('sensitive current input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('sensitive current input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = JSON.stringify(await session.getItems());
      expect(persisted).toContain('redacted current input');
      expect(persisted).not.toContain('sensitive current input');
    },
  );

  it.each([false, true])(
    'rejects a rewritten current input when cloned history surrounds it (stream=%s)',
    async (stream) => {
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'RewritingCurrentCloningContextPersistenceAgent',
        model,
        capabilities: [new RewritingCurrentCloningContextCapability()],
      });
      const session = new MemorySession({
        initialItems: [user('same input')],
      });
      const options = {
        session,
        sandbox: { client: new FakeSandboxClient() },
        sessionInputCallback: (
          history: AgentInputItem[],
          newItems: AgentInputItem[],
        ) => newItems.concat(history),
      };
      const expectedError =
        'Capability.processContext() cannot replace Session-owned input without preserving its identity. Use callModelInputFilter for persistence-aware input replacement.';

      if (stream) {
        const result = await run(agent, [user('same input')], {
          ...options,
          stream: true,
        });
        await expect(result.completed).rejects.toThrowError(expectedError);
      } else {
        await expect(
          run(agent, [user('same input')], {
            ...options,
            stream: false,
          }),
        ).rejects.toThrowError(expectedError);
      }

      expect(model.requests).toHaveLength(0);
      expect(await session.getItems()).toEqual([user('same input')]);
    },
  );

  it.each([false, true])(
    'rejects an ambiguous current clone when sandbox context replaces equal history (stream=%s)',
    async (stream) => {
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'ReplacingHistoryCloningContextPersistenceAgent',
        model,
        capabilities: [new ReplacingHistoryCloningContextCapability()],
      });
      const session = new MemorySession({
        initialItems: [user('same input')],
      });
      const options = {
        session,
        sandbox: { client: new FakeSandboxClient() },
      };
      const expectedError =
        'Capability.processContext() cannot replace Session-owned input without preserving its identity. Use callModelInputFilter for persistence-aware input replacement.';

      if (stream) {
        const result = await run(agent, [user('same input')], {
          ...options,
          stream: true,
        });
        await expect(result.completed).rejects.toThrowError(expectedError);
      } else {
        await expect(
          run(agent, [user('same input')], {
            ...options,
            stream: false,
          }),
        ).rejects.toThrowError(expectedError);
      }

      expect(model.requests).toHaveLength(0);
      expect(await session.getItems()).toEqual([user('same input')]);
    },
  );

  it.each([false, true])(
    'persists current input when injected sandbox context shifts equal-content clones (stream=%s)',
    async (stream) => {
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'PrependingCloningContextPersistenceAgent',
        model,
        capabilities: [new PrependingCloningContextCapability()],
      });
      const session = new MemorySession({
        initialItems: [user('same input')],
      });
      const options = {
        session,
        sandbox: { client: new FakeSandboxClient() },
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => ({
          ...modelData,
          input: modelData.input.map((item, index) => {
            if (item.type !== 'message' || item.role !== 'user') {
              return item;
            }
            return user(
              index === 0
                ? 'injected-filtered'
                : index === 1
                  ? 'history-filtered'
                  : 'current-filtered',
            );
          }),
        }),
      };

      if (stream) {
        const result = await run(agent, [user('same input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('same input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = JSON.stringify(await session.getItems());
      expect(persisted).toContain('current-filtered');
      expect(persisted).not.toContain('history-filtered');
      expect(persisted).not.toContain('injected-filtered');
    },
  );

  it.each([false, true])(
    'does not guess current ownership for a surplus equal-content sandbox clone (stream=%s)',
    async (stream) => {
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'PrependingEqualCloningContextPersistenceAgent',
        model,
        capabilities: [new PrependingEqualCloningContextCapability()],
      });
      const session = new MemorySession({
        initialItems: [user('same input')],
      });
      const options = {
        session,
        sandbox: { client: new FakeSandboxClient() },
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => ({
          ...modelData,
          input: modelData.input.map((item, index) => {
            if (item.type !== 'message' || item.role !== 'user') {
              return item;
            }
            return user(
              index === 0
                ? 'injected-filtered'
                : index === 1
                  ? 'history-filtered'
                  : 'current-filtered',
            );
          }),
        }),
      };

      if (stream) {
        const result = await run(agent, [user('same input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('same input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = JSON.stringify(await session.getItems());
      expect(persisted.match(/same input/g)).toHaveLength(1);
      expect(persisted).not.toContain('injected-filtered');
      expect(persisted).not.toContain('history-filtered');
      expect(persisted).not.toContain('current-filtered');
    },
  );

  it.each([false, true])(
    'does not persist a repeated history reference that replaces current input (stream=%s)',
    async (stream) => {
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'ReplacingCurrentContextPersistenceAgent',
        model,
        capabilities: [new ReplacingCurrentContextCapability()],
      });
      const session = new MemorySession({
        initialItems: [user('same input')],
      });
      const options = {
        session,
        sandbox: { client: new FakeSandboxClient() },
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => ({
          ...modelData,
          input: modelData.input.map((item, index) =>
            item.type === 'message' && item.role === 'user'
              ? user(index === 0 ? 'history-filtered' : 'current-filtered')
              : item,
          ),
        }),
      };

      if (stream) {
        const result = await run(agent, [user('same input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('same input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = JSON.stringify(await session.getItems());
      expect(persisted.match(/same input/g)).toHaveLength(1);
      expect(persisted).not.toContain('history-filtered');
      expect(persisted).not.toContain('current-filtered');
    },
  );

  it.each([false, true])(
    'persists session input introduced on a later cloned sandbox turn (stream=%s)',
    async (stream) => {
      const client = new FakeSandboxClient();
      const continueTool = tool({
        name: 'continue_after_filter',
        description: 'Continues after the first filtered model call.',
        parameters: z.object({}),
        execute: async () => 'continued',
      });
      const responses: ModelResponse[] = [
        {
          output: [
            {
              type: 'function_call',
              callId: 'call_continue_after_filter',
              name: continueTool.name,
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        },
        {
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        },
      ];
      const model = stream
        ? new RecordingStreamingModel(responses)
        : new RecordingModel(Array.from(responses, modelResponse));
      const agent = new SandboxAgent({
        name: 'LaterClonedContextPersistenceAgent',
        model,
        tools: [continueTool],
        capabilities: [new CloningContextCapability()],
      });
      const session = new MemorySession();
      let filterCall = 0;
      const options = {
        session,
        sandbox: { client },
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => {
          filterCall += 1;
          if (filterCall === 1) {
            return {
              ...modelData,
              input: modelData.input.filter(
                (item) => item.type !== 'message' || item.role !== 'user',
              ),
            };
          }
          return {
            ...modelData,
            input: modelData.input.map((item) =>
              item.type === 'message' && item.role === 'user'
                ? user('current-filtered')
                : item,
            ),
          };
        },
      };

      if (stream) {
        const result = await run(agent, [user('current input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('current input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = await session.getItems();
      expect(
        persisted.filter(
          (item) =>
            item.type === 'message' &&
            item.role === 'user' &&
            Array.isArray(item.content) &&
            item.content.some(
              (content) =>
                content.type === 'input_text' &&
                content.text === 'current-filtered',
            ),
        ),
      ).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'preserves session ownership when a later cloned sandbox turn retains a subset (stream=%s)',
    async (stream) => {
      const client = new FakeSandboxClient();
      const continueTool = tool({
        name: 'continue_after_subset',
        description: 'Continues after the sandbox context is reduced.',
        parameters: z.object({}),
        execute: async () => 'continued',
      });
      const responses: ModelResponse[] = [
        {
          output: [
            {
              type: 'function_call',
              callId: 'call_continue_after_subset',
              name: continueTool.name,
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        },
        {
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        },
      ];
      const model = stream
        ? new RecordingStreamingModel(responses)
        : new RecordingModel(Array.from(responses, modelResponse));
      const agent = new SandboxAgent({
        name: 'SubsetClonedContextPersistenceAgent',
        model,
        tools: [continueTool],
        capabilities: [new CloningSubsetContextCapability()],
      });
      const session = new MemorySession();
      let filterCall = 0;
      const options = {
        session,
        sandbox: { client },
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => {
          filterCall += 1;
          return {
            ...modelData,
            input: modelData.input.map((item) => {
              if (item.type !== 'message' || item.role !== 'user') {
                return item;
              }
              const isFirst = JSON.stringify(item.content).includes(
                'first input',
              );
              return user(
                isFirst
                  ? 'first-filtered'
                  : filterCall === 1
                    ? 'second-filtered'
                    : 'second-refiltered',
              );
            }),
          };
        },
      };

      if (stream) {
        const result = await run(
          agent,
          [user('first input'), user('second input')],
          { ...options, stream: true },
        );
        await result.completed;
      } else {
        await run(agent, [user('first input'), user('second input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = await session.getItems();
      const persistedText = JSON.stringify(persisted);
      expect(persistedText).toContain('first-filtered');
      expect(persistedText).toContain('second-refiltered');
      expect(persistedText).not.toContain('second-filtered');
    },
  );

  it.each([false, true])(
    'replaces repeated filter injections across model calls (stream=%s)',
    async (stream) => {
      const continueTool = tool({
        name: 'continue_after_injection',
        description: 'Continues after the first injected model call.',
        parameters: z.object({}),
        execute: async () => 'continued',
      });
      const responses: ModelResponse[] = [
        {
          output: [
            {
              type: 'function_call',
              callId: 'call_continue_after_injection',
              name: continueTool.name,
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        },
        {
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        },
      ];
      const model = stream
        ? new RecordingStreamingModel(responses)
        : new RecordingModel(Array.from(responses, modelResponse));
      const agent = new Agent({
        name: 'RepeatedFilterInjectionAgent',
        model,
        tools: [continueTool],
      });
      const session = new MemorySession();
      const options = {
        session,
        callModelInputFilter: ({ modelData }: CallModelInputFilterArgs) => ({
          ...modelData,
          input: [
            user('repeated guidance'),
            user('repeated guidance'),
            ...modelData.input,
          ],
        }),
      };

      if (stream) {
        const result = await run(agent, [user('current input')], {
          ...options,
          stream: true,
        });
        await result.completed;
      } else {
        await run(agent, [user('current input')], {
          ...options,
          stream: false,
        });
      }

      const persisted = JSON.stringify(await session.getItems());
      expect(persisted.match(/repeated guidance/g)).toHaveLength(2);
    },
  );

  it.each([false, true])(
    'persists current session input after sandbox compaction (stream=%s)',
    async (stream) => {
      const client = new FakeSandboxClient();
      const response = {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      };
      const model = stream
        ? new RecordingStreamingModel([response])
        : new RecordingModel([modelResponse(response)]);
      const agent = new SandboxAgent({
        name: 'CompactionPersistenceAgent',
        model,
        capabilities: [compaction()],
      });
      const current = user('current input');
      const session = new MemorySession({
        initialItems: [
          user('old history'),
          {
            type: 'compaction',
            encrypted_content: 'compacted history',
          },
        ],
      });
      if (stream) {
        const result = await run(agent, [current], {
          stream: true,
          session,
          sandbox: { client },
        });
        await result.completed;
      } else {
        await run(agent, [current], {
          stream: false,
          session,
          sandbox: { client },
        });
      }

      const persisted = await session.getItems();
      expect(
        persisted.filter(
          (item) =>
            item.type === 'message' &&
            item.role === 'user' &&
            Array.isArray(item.content) &&
            item.content.some(
              (content) =>
                content.type === 'input_text' &&
                content.text === 'current input',
            ),
        ),
      ).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'replaces current session input when a later sandbox turn compacts it away (stream=%s)',
    async (stream) => {
      const client = new FakeSandboxClient();
      const continueTool = tool({
        name: 'continue_after_compaction',
        description: 'Continues after a compaction item.',
        parameters: z.object({}),
        execute: async () => 'continued',
      });
      const responses: ModelResponse[] = [
        {
          output: [
            {
              type: 'compaction',
              encrypted_content: 'later compacted history',
            },
            {
              type: 'function_call',
              callId: 'call_after_compaction',
              name: continueTool.name,
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        },
        {
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        },
      ];
      const model = stream
        ? new RecordingStreamingModel(responses)
        : new RecordingModel(Array.from(responses, modelResponse));
      const agent = new SandboxAgent({
        name: 'LaterCompactionPersistenceAgent',
        model,
        tools: [continueTool],
        capabilities: [compaction()],
      });
      const session = new MemorySession();
      const current = user('current input');

      if (stream) {
        const result = await run(agent, [current], {
          stream: true,
          session,
          sandbox: { client },
        });
        await result.completed;
      } else {
        await run(agent, [current], {
          stream: false,
          session,
          sandbox: { client },
        });
      }

      const persisted = await session.getItems();
      expect(persisted[0]).toMatchObject({
        type: 'compaction',
        encrypted_content: 'later compacted history',
      });
      expect(
        persisted.filter(
          (item) =>
            item.type === 'message' &&
            item.role === 'user' &&
            Array.isArray(item.content) &&
            item.content.some(
              (content) =>
                content.type === 'input_text' &&
                content.text === 'current input',
            ),
        ),
      ).toHaveLength(0);
    },
  );

  beforeAll(() => {
    setTracingDisabled(true);
    setDefaultModelProvider(new ScriptedModelProvider());
  });

  afterEach(() => {
    setTraceProcessors([]);
    setTracingDisabled(true);
    setTracingContextStorage(undefined);
  });

  it.each([false, true])(
    'skips sandbox identity indexing across a plain approval and resume (stream=%s)',
    async (stream) => {
      const approvalTool = tool({
        name: 'confirm',
        description: 'Confirm the request.',
        parameters: z.object({}).strict(),
        needsApproval: true,
        execute: async () => 'approved',
      });
      const agent = new Agent({
        name: 'Router',
        model: new ScriptedModel([
          [functionCall(approvalTool.name, {}, { callId: 'confirm-1' })],
        ]),
        tools: [approvalTool],
        toolUseBehavior: 'stop_on_first_tool',
        handoffs: [new SandboxAgent({ name: 'UnusedWorker' })],
      });
      const allocate = vi.spyOn(sandboxAgentKeys, 'allocateAgentKeys');
      const index = vi.spyOn(sandboxAgentKeys, 'indexAgentsByKey');
      try {
        const pending = stream
          ? await run(agent, 'Hello', { stream: true })
          : await run(agent, 'Hello');
        if ('completed' in pending) await pending.completed;
        expect(pending.interruptions).toHaveLength(1);
        pending.state.approve(pending.interruptions[0]!);

        const result = stream
          ? await run(agent, pending.state, { stream: true })
          : await run(agent, pending.state);
        if ('completed' in result) await result.completed;
        expect(result.finalOutput).toBe('approved');
        expect(result.lastAgent).toBe(agent);
        expect(result.state._sandbox).toBeUndefined();
        expect(allocate).not.toHaveBeenCalled();
        expect(index).not.toHaveBeenCalled();
      } finally {
        allocate.mockRestore();
        index.mockRestore();
      }
    },
  );

  it('requires RunConfig.sandbox when execution reaches a SandboxAgent', async () => {
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: sandboxModel,
    });
    const handoffToSandbox = handoff(sandboxAgent);
    const rootModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'handoff-1',
            type: 'function_call',
            name: handoffToSandbox.toolName,
            callId: 'handoff-1',
            status: 'completed',
            arguments: '{}',
          },
        ],
        usage: new Usage(),
      }),
    ]);
    const rootAgent = new Agent({
      name: 'RootAgent',
      model: rootModel,
      handoffs: [handoffToSandbox],
    });

    await expect(run(rootAgent, 'Hello')).rejects.toThrow(
      new UserError('SandboxAgent execution requires `RunConfig.sandbox`.'),
    );
  });

  it('hands off to a same-name sandbox agent with its own key and sandbox instructions', async () => {
    const client = new FakeSandboxClient();
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const handoffToSandbox = handoff(sandboxAgent);
    const rootModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'handoff-1',
            type: 'function_call',
            name: handoffToSandbox.toolName,
            callId: 'handoff-1',
            status: 'completed',
            arguments: '{}',
          },
        ],
        usage: new Usage(),
      }),
    ]);
    const rootAgent = new Agent({
      name: sandboxAgent.name,
      model: rootModel,
      handoffs: [handoffToSandbox],
    });

    const result = await run(rootAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(result.finalOutput).toBe('sandbox done');
    expect(result.lastAgent).toBe(sandboxAgent);
    expect(result.state._sandbox?.currentAgentKey).toBe('SandboxWorker_2');
    expect(result.state._sandbox?.sessionsByAgent).toHaveProperty(
      'SandboxWorker_2',
    );
    expect(client.createCalls).toHaveLength(1);
    expect(rootModel.requests[0]?.systemInstructions).toBe('');
    expect(sandboxModel.requests[0]?.systemInstructions).toContain(
      '# Filesystem',
    );
  });

  it('does not pass an implicit default manifest when creating sessions', async () => {
    const client = new FakeSandboxClient();
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
    });

    const result = await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(result.finalOutput).toBe('sandbox done');
    expect(client.rawCreateCalls[0]).not.toHaveProperty('manifest');
    expect(client.createCalls[0]?.manifest.root).toBe('/workspace');
  });

  it('accepts manifest instances and init objects in per-run sandbox config', async () => {
    const client = new FakeSandboxClient();
    const manifestInstance = new Manifest({
      entries: {
        'instance.txt': {
          type: 'file',
          content: 'instance',
        },
      },
    });
    const manifestInit = {
      entries: {
        'init.txt': {
          type: 'file' as const,
          content: 'init',
        },
      },
    };

    for (const [name, manifest] of [
      ['instance', manifestInstance],
      ['init', manifestInit],
    ] as const) {
      const sandboxAgent = new SandboxAgent({
        name: `SandboxWorker-${name}`,
        model: new RecordingModel([
          modelResponse({
            output: [fakeModelMessage(`${name} sandbox done`)],
            usage: new Usage(),
          }),
        ]),
      });

      const result = await run(sandboxAgent, 'Hello', {
        sandbox: {
          client,
          manifest,
        },
      });

      expect(result.finalOutput).toBe(`${name} sandbox done`);
    }

    (manifestInstance.entries['instance.txt'] as { content: string }).content =
      'mutated-instance';
    (manifestInit.entries['init.txt'] as { content: string }).content =
      'mutated-init';

    expect(client.createCalls).toHaveLength(2);
    expect(
      (
        client.createCalls[0]?.manifest.entries['instance.txt'] as {
          content: string;
        }
      ).content,
    ).toBe('instance');
    expect(
      (
        client.createCalls[1]?.manifest.entries['init.txt'] as {
          content: string;
        }
      ).content,
    ).toBe('init');
  });

  it('snapshots manifest instances and init objects in sandbox client create args', () => {
    const manifestInstance = new Manifest({
      entries: {
        'instance.txt': {
          type: 'file',
          content: 'instance',
        },
      },
    });
    const manifestInit = {
      entries: {
        'init.txt': {
          type: 'file' as const,
          content: 'init',
        },
      },
    };

    const normalizedInstance = normalizeSandboxClientCreateArgs({
      manifest: manifestInstance,
    });
    const normalizedInit = normalizeSandboxClientCreateArgs({
      manifest: manifestInit,
    });
    (manifestInstance.entries['instance.txt'] as { content: string }).content =
      'mutated-instance';
    (manifestInit.entries['init.txt'] as { content: string }).content =
      'mutated-init';

    expect(normalizedInstance.manifest).not.toBe(manifestInstance);
    expect(normalizedInit.manifest).toBeInstanceOf(Manifest);
    expect(
      (
        normalizedInstance.manifest.entries['instance.txt'] as {
          content: string;
        }
      ).content,
    ).toBe('instance');
    expect(
      (normalizedInit.manifest.entries['init.txt'] as { content: string })
        .content,
    ).toBe('init');
  });

  it('preserves direct-client validation for deferred empty mount credentials', () => {
    const manifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'example',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
      environment: {
        AWS_ACCESS_KEY_ID: async () => '',
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('remote');

    expect(() => normalizeSandboxClientCreateArgs(manifest)).not.toThrow();
  });

  it('keeps create validation bound to a manifest snapshot across awaits', async () => {
    const manifest = new Manifest({
      entries: {
        'trusted.txt': { type: 'file', content: 'trusted' },
      },
    });
    let continueCreate!: () => void;
    const createMayContinue = new Promise<void>((resolve) => {
      continueCreate = resolve;
    });
    const create = async () => {
      const normalized = normalizeSandboxClientCreateArgs(manifest);
      await createMayContinue;
      return normalized.manifest.entries['trusted.txt'];
    };

    const pending = create();
    (manifest.entries['trusted.txt'] as { content: string }).content =
      'attacker mutation';
    continueCreate();

    await expect(pending).resolves.toMatchObject({ content: 'trusted' });
  });

  it('trims context before a model-produced compaction marker on the next turn', async () => {
    const client = new FakeSandboxClient();
    const lookup = tool({
      name: 'lookup',
      description: 'Look something up.',
      parameters: z.object({}),
      execute: async () => 'tool result',
    });
    const model = new RecordingModel([
      modelResponse({
        output: [
          {
            type: 'compaction',
            encrypted_content: 'compacted-up-to-here',
          } as protocol.CompactionItem,
          {
            type: 'function_call',
            id: 'fc_lookup',
            callId: 'call_lookup',
            name: 'lookup',
            status: 'completed',
            arguments: '{}',
          } as protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model,
      tools: [lookup],
      capabilities: [compaction({ policy: new StaticCompactionPolicy(123) })],
    });

    const runner = new Runner({ sandbox: { client } });
    const result = await runner.run(sandboxAgent, [user('old-user')]);

    expect(result.finalOutput).toBe('sandbox done');
    expect(model.requests[0].input).toEqual([user('old-user')]);
    const secondInput = model.requests[1].input as protocol.ModelItem[];
    expect(secondInput[0]).toMatchObject({ type: 'compaction' });
    expect(secondInput.some((item) => item.type === 'message')).toBe(false);
    expect(model.requests[1].modelSettings.providerData).toMatchObject({
      context_management: [{ type: 'compaction', compact_threshold: 123 }],
    });
  });

  it('passes object RunConfig model overrides into sandbox capability sampling', async () => {
    const client = new FakeSandboxClient();
    const samplingRecorder = new SamplingRecorderCapability();
    const runConfigModel = Object.assign(
      new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      { model: 'gpt-5-mini' },
    ) satisfies Model;
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      capabilities: [samplingRecorder],
    });
    const runner = new Runner({
      model: runConfigModel,
      sandbox: {
        client,
      },
    });

    const result = await runner.run(sandboxAgent, 'Hello');

    expect(result.finalOutput).toBe('sandbox done');
    expect(samplingRecorder.calls[0]).toMatchObject({
      model: 'gpt-5-mini',
      modelInstance: runConfigModel,
    });
  });

  it('passes string RunConfig model names into sandbox capability sampling', async () => {
    const client = new FakeSandboxClient();
    const samplingRecorder = new SamplingRecorderCapability();
    const runConfigModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      capabilities: [samplingRecorder],
    });
    const runner = new Runner({
      model: 'gpt-4o',
      modelProvider: {
        getModel: async (modelName?: string) => {
          expect(modelName).toBe('gpt-4o');
          return runConfigModel;
        },
      },
      sandbox: {
        client,
      },
    });

    const result = await runner.run(sandboxAgent, 'Hello');

    expect(result.finalOutput).toBe('sandbox done');
    expect(samplingRecorder.calls[0]).toMatchObject({
      model: 'gpt-4o',
      modelInstance: runConfigModel,
    });
  });

  it('resolves string RunConfig models before adding default sandbox tools', async () => {
    const client = new FakeSandboxClient();
    const chatModel = new OpenAIChatCompletionsModel([
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const runner = new Runner({
      model: 'chat-model',
      modelProvider: {
        getModel: async (modelName?: string) => {
          expect(modelName).toBe('chat-model');
          return chatModel;
        },
      },
      sandbox: {
        client,
      },
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
    });

    const result = await runner.run(sandboxAgent, 'Hello');
    const toolsByName = new Map(
      chatModel.requests[0]?.tools.map((tool) => [tool.name, tool.type]),
    );

    expect(result.finalOutput).toBe('sandbox done');
    expect(toolsByName.get('exec_command')).toBe('function');
    expect(toolsByName.get('view_image')).toBe('function');
    expect(toolsByName.get('apply_patch')).toBe('function');
  });

  it('preserves resolved model instances for string sandbox agent models', async () => {
    const client = new FakeSandboxClient();
    const responsesModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const runner = new Runner({
      modelProvider: {
        getModel: async (modelName?: string) => {
          expect(modelName).toBe('gpt-5.4-mini');
          return responsesModel;
        },
      },
      sandbox: {
        client,
      },
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: 'gpt-5.4-mini',
    });

    const result = await runner.run(sandboxAgent, 'Hello');
    const toolNames = responsesModel.requests[0]?.tools.map(
      (tool) => tool.name,
    );

    expect(result.finalOutput).toBe('sandbox done');
    expect(toolNames).toContain('view_image');
    expect(toolNames).toContain('apply_patch');
  });

  it('uses the sandbox agent model before runner defaults for capability sampling', async () => {
    const client = new FakeSandboxClient();
    const samplingRecorder = new SamplingRecorderCapability();
    const runConfigModel = Object.assign(new RecordingModel([]), {
      model: 'runner-model',
    }) satisfies Model;
    const agentModel = Object.assign(
      new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      { model: 'agent-model' },
    ) satisfies Model;
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: agentModel,
      capabilities: [samplingRecorder],
    });
    const runner = new Runner({
      model: runConfigModel,
      sandbox: {
        client,
      },
    });

    const result = await runner.run(sandboxAgent, 'Hello');

    expect(result.finalOutput).toBe('sandbox done');
    expect(samplingRecorder.calls[0]).toMatchObject({
      model: 'agent-model',
      modelInstance: agentModel,
    });
    expect((runConfigModel as RecordingModel).requests).toHaveLength(0);
  });

  it('processes capability manifests before creating sandbox sessions', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      capabilities: [
        filesystem(),
        shell(),
        skills({
          skills: [
            {
              name: 'reviewer',
              description: 'reviews workspaces',
              content: 'Use this skill.',
            },
          ],
        }),
      ],
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(client.createCalls).toHaveLength(1);
    expect(client.createCalls[0]?.manifest.entries).toHaveProperty(
      '.agents/reviewer',
    );
  });

  it('propagates per-run sandbox config into sandbox agents used as tools', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('nested sandbox done')],
          usage: new Usage(),
        }),
      ]),
      capabilities: [],
    });
    const outerAgent = new Agent({
      name: 'OuterAgent',
      model: new RecordingModel([
        modelResponse({
          output: [
            {
              id: 'call-1',
              type: 'function_call',
              name: 'sandbox_worker',
              callId: 'call-1',
              status: 'completed',
              arguments: '{"input":"run nested sandbox"}',
            } as any,
          ],
          usage: new Usage(),
        }),
        modelResponse({
          output: [fakeModelMessage('outer done')],
          usage: new Usage(),
        }),
      ]),
      tools: [
        sandboxAgent.asTool({
          toolName: 'sandbox_worker',
          toolDescription: 'Run the sandbox worker.',
        }),
      ],
    });

    const result = await new Runner().run(outerAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(result.finalOutput).toBe('outer done');
    expect(client.createCalls).toHaveLength(1);
  });

  it('applies agent manifests to provided live sessions', async () => {
    const liveSessionState: FakeSandboxSessionState = {
      manifest: new Manifest({
        root: '/workspace',
      }),
      sessionId: 'live-session',
    };
    const client = new FakeSandboxClient();
    const liveSession = client.makeSession(liveSessionState);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      defaultManifest: new Manifest({
        entries: {
          'seed.txt': {
            type: 'file',
            content: 'seed\n',
          },
        },
      }),
      capabilities: [
        filesystem(),
        shell(),
        skills({
          skills: [
            {
              name: 'reviewer',
              description: 'reviews workspaces',
              content: 'Use this skill.',
            },
          ],
        }),
      ],
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
        session: liveSession,
      },
    });

    expect(liveSessionState.manifest.entries).toHaveProperty('seed.txt');
    expect(liveSessionState.manifest.entries).toHaveProperty(
      '.agents/reviewer',
    );
    expect(client.closeCalls).toEqual([]);
  });

  it('rebuilds prepared sandbox agents when the session manifest changes', async () => {
    const client = new FakeSandboxClient();
    const liveSession = client.makeSession({
      manifest: new Manifest({
        root: '/workspace',
        entries: {
          'seed.txt': {
            type: 'file',
            content: 'seed\n',
          },
        },
      }),
      sessionId: 'live-session',
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      capabilities: [],
    });
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        session: liveSession,
      },
    });

    const { first, firstPrompt } = await withTrace(
      'manifest cache first prepare',
      async () => {
        const prepared = await manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        });
        return {
          first: prepared,
          firstPrompt: await prepared.executionAgent.getSystemPrompt(
            new RunContext(),
          ),
        };
      },
    );

    liveSession.state.manifest = new Manifest({
      root: '/workspace',
      entries: {
        ...liveSession.state.manifest.entries,
        'loaded.txt': {
          type: 'file',
          content: 'loaded\n',
        },
      },
    });

    const { second, secondPrompt } = await withTrace(
      'manifest cache second prepare',
      async () => {
        const prepared = await manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        });
        return {
          second: prepared,
          secondPrompt: await prepared.executionAgent.getSystemPrompt(
            new RunContext(),
          ),
        };
      },
    );

    expect(first.executionAgent).not.toBe(second.executionAgent);
    expect(firstPrompt).toContain('seed.txt');
    expect(firstPrompt).not.toContain('loaded.txt');
    expect(secondPrompt).toContain('loaded.txt');
  });

  it('preserves provided session manifest metadata when applying entries', async () => {
    const liveSessionState: FakeSandboxSessionState = {
      manifest: new Manifest({
        root: '/workspace',
        users: [{ name: 'sandbox-user' }],
        groups: [{ name: 'sandbox-group', users: [{ name: 'sandbox-user' }] }],
        extraPathGrants: [{ path: '/tmp/data', readOnly: true }],
        remoteMountCommandAllowlist: ['cat'],
      }),
      sessionId: 'live-session',
    };
    const client = new FakeSandboxClient();
    const liveSession = client.makeSession(liveSessionState);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      defaultManifest: new Manifest({
        entries: {
          'seed.txt': {
            type: 'file',
            content: 'seed\n',
          },
        },
      }),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
        session: liveSession,
      },
    });

    expect(liveSessionState.manifest.entries).toHaveProperty('seed.txt');
    expect(liveSessionState.manifest.users).toEqual([{ name: 'sandbox-user' }]);
    expect(liveSessionState.manifest.groups).toEqual([
      { name: 'sandbox-group', users: [{ name: 'sandbox-user' }] },
    ]);
    expect(liveSessionState.manifest.extraPathGrants).toEqual([
      { path: '/tmp/data', readOnly: true },
    ]);
    expect(liveSessionState.manifest.remoteMountCommandAllowlist).toEqual([
      'cat',
    ]);
  });

  it('passes run-level snapshot and resource settings through sandbox client options', async () => {
    const client = new FakeSandboxClient();
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      defaultManifest: new Manifest({ root: '/workspace' }),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
        snapshot: {
          type: 'local',
        },
        concurrencyLimits: {
          manifestEntries: 2,
          localDirFiles: 3,
        },
        archiveLimits: {
          maxInputBytes: 4,
          maxExtractedBytes: 5,
          maxMembers: 6,
        },
      },
    });

    expect(client.createCalls).toHaveLength(1);
    expect(client.createCalls[0]?.snapshot).toEqual({
      type: 'local',
    });
    expect(client.createCalls[0]?.concurrencyLimits).toMatchObject({
      manifestEntries: 2,
      localDirFiles: 3,
    });
    expect(client.createCalls[0]?.archiveLimits).toMatchObject({
      maxInputBytes: 4,
      maxExtractedBytes: 5,
      maxMembers: 6,
    });
  });

  async function sandboxSnapshotRoot() {
    const root = await mkdtemp(join(tmpdir(), 'sandbox-snapshot-'));
    vi.stubEnv('OPENAI_AGENTS_SANDBOX_SNAPSHOT_DIR', join(root, 'local'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    return root;
  }

  function snapshotClientFor(backend: 'UnixLocal' | 'Docker') {
    if (backend === 'Docker') {
      // Stub container commands while keeping workspace and snapshot I/O real.
      const dockerProcess = vi
        .spyOn(sandboxProcess, 'runSandboxProcess')
        .mockImplementation(async (_command, args) => ({
          status: 0,
          signal: null,
          stdout: args[0] === 'run' ? 'container-123\n' : '',
          stderr: '',
          timedOut: false,
        }));
      onTestFinished(() => {
        dockerProcess.mockRestore();
      });
    }
    return backend === 'Docker' ? DockerSandboxClient : UnixLocalSandboxClient;
  }

  it.each(['UnixLocal', 'Docker'] as const)(
    'resumes a %s approval from the client snapshot store without the original workspace',
    async (backend) => {
      const Client = snapshotClientFor(backend);
      const root = await sandboxSnapshotRoot();
      const store = new InMemoryRemoteSnapshotStore();
      const load = vi.spyOn(store, 'load');
      const sandbox = (workspaceBaseDir: string) => ({
        client: new Client({
          workspaceBaseDir,
          snapshot: { type: 'remote', store },
        }),
        // Applications may forward an optional job setting even when it is absent.
        options: backend === 'Docker' ? { snapshot: undefined } : undefined,
      });
      const agent = new SandboxAgent({
        name: 'Worker',
        model: new ScriptedModel([
          [functionCall('confirm', {}, { callId: 'approval' })],
        ]),
        tools: [
          tool({
            name: 'confirm',
            description: 'Confirm the report.',
            parameters: z.object({}),
            needsApproval: true,
            execute: async () => 'confirmed',
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });

      const processor = new RecordingTracingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const runner = new Runner({ traceIncludeSensitiveData: false });
      const first = await mkdtemp(join(root, 'first-'));
      const paused = await runner.run(agent, 'Confirm', {
        sandbox: sandbox(first),
      });
      const saved = paused.state.toString();
      expect(existsSync(join(root, 'local'))).toBe(false);
      await rm(first, { recursive: true });
      async function resume() {
        const state = await RunState.fromString(agent, saved);
        state.approve(state.getInterruptions()[0]!);
        return runner.run(agent, state, { sandbox: sandbox(root) });
      }

      const failure = new Error('private-lookup-marker');
      load.mockRejectedValueOnce(failure);
      await expect(resume()).rejects.toBe(failure);
      const span = processor.spansEnded.find(
        (s) =>
          s.spanData.type === 'custom' &&
          s.spanData.name === 'sandbox.resume_session',
      );
      expect(span?.error?.message).toBe('Sandbox operation failed.');
      expect(JSON.stringify([span?.spanData, span?.error])).not.toContain(
        failure.message,
      );

      expect((await resume()).finalOutput).toBe('confirmed');
      expect(load).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['UnixLocal', 'Docker'] as const)(
    'rejects a shared remote snapshot ID before saving either %s handoff workspace',
    async (backend) => {
      const Client = snapshotClientFor(backend);
      const root = await sandboxSnapshotRoot();
      const store = new InMemoryRemoteSnapshotStore();
      const save = vi.spyOn(store, 'save');
      const client = new Client({
        workspaceBaseDir: root,
        snapshot: { type: 'remote', store, id: 'project' },
      });
      const { agent } = approvalHandoff('stop_on_first_tool');
      const session = new MemorySession();
      await expect(
        run(agent, 'Hello', { session, sandbox: { client } }),
      ).rejects.toThrow(/omit the remote snapshot ID/i);
      expect(save).not.toHaveBeenCalled();
      expect(await session.getItems()).toEqual([]);
    },
  );

  function approvalReader(name: string, content: string) {
    return new SandboxAgent({
      name,
      defaultManifest: new Manifest({ entries: { note: file({ content }) } }),
      capabilities: [
        shell({
          configureTools: (tools) =>
            tools.map((t) =>
              t.type === 'function' && t.name === 'exec_command'
                ? { ...t, needsApproval: async () => true }
                : t,
            ),
        }),
      ],
      model: new ScriptedModel([
        [
          functionCall(
            'exec_command',
            { cmd: 'cat note' },
            { callId: `read-${name.toLowerCase()}` },
          ),
        ],
      ]),
      toolUseBehavior: 'stop_on_first_tool',
    });
  }

  it.each([
    { stream: false, partial: true, separateStores: false },
    { stream: true, partial: false, separateStores: false },
    { stream: false, partial: false, separateStores: true },
    { stream: false, partial: false, separateStores: false, rebind: 'parent' },
    { stream: false, partial: false, separateStores: false, rebind: 'nested' },
    { stream: false, partial: false, separateStores: true, rebind: 'nested' },
    { stream: false, partial: false, separateStores: false, rebind: 'live' },
    { stream: false, partial: false, separateStores: true, rebind: 'parent' },
    { stream: false, partial: true, separateStores: true, rebind: 'parent' },
  ])(
    'checks pending snapshot owners through an agent wrapper (stream=$stream, partial=$partial, separateStores=$separateStores, rebind=$rebind)',
    async ({ stream, partial, separateStores, rebind }) => {
      // Simulate the saved remote reference without opening a real workspace.
      const store = new InMemoryRemoteSnapshotStore();
      const other = new InMemoryRemoteSnapshotStore();
      class SnapshotClient extends SerializedResumeFakeSandboxClient {
        [snapshotSpecForResume](spec: unknown) {
          return spec;
        }

        override makeSession(state: FakeSandboxSessionState) {
          state.snapshot = { type: 'remote', id: 'saved' };
          return super.makeSession(state);
        }
      }
      const client = new SnapshotClient();
      const sandbox = (target = store, id = 'next') => ({
        client,
        snapshot: { type: 'remote' as const, store: target, id },
      });
      const started = vi.fn();
      const replacementOutput = vi.fn(() => 'rebound');
      let switched = false;
      const replacement = {
        client: new FakeSandboxClient(),
        sessionState: scriptedSandboxSession().state,
      };
      const parent = (target: InMemoryRemoteSnapshotStore) => {
        const reader = (name: string) => {
          const agent = approvalReader(name, name);
          agent.on('agent_tool_start', started);
          return agent;
        };
        const call = (name: string) =>
          functionCall(name, { input: 'Read' }, { callId: name });
        const beta = reader('beta');
        const nested = rebind === 'nested' || rebind === 'live';
        const wrapperConfig = {
          name: 'Wrapper',
          tools: nested
            ? [target, separateStores ? other : store].map(
                (destination, index) =>
                  beta.asTool({
                    toolName: 'beta',
                    toolDescription: 'Read.',
                    runOptions: { sandbox: sandbox(destination) },
                    customOutputExtractor:
                      index === 1 ? replacementOutput : undefined,
                    isEnabled: ({ runContext }) => {
                      if (rebind === 'live') return switched === (index === 1);
                      // The later registration can win even when the original stays enabled.
                      if (index === 0 && !separateStores) return true;
                      const useSecond =
                        switched &&
                        runContext.isToolApproved({
                          toolName: 'exec_command',
                          callId: 'read-beta',
                          agent: beta,
                        }) === true;
                      return useSecond === (index === 1);
                    },
                  }),
              )
            : [beta.asTool({ toolName: 'beta', toolDescription: 'Read.' })],
          model: new ScriptedModel([[call('beta')]]),
          toolUseBehavior: 'stop_on_first_tool' as const,
        };
        const wrapper =
          rebind === 'nested'
            ? new SandboxAgent({ ...wrapperConfig, capabilities: [] })
            : new Agent(wrapperConfig);
        const tools = [
          reader('alpha').asTool({
            toolName: 'alpha',
            toolDescription: 'Read.',
            runOptions:
              rebind === 'parent' ? { sandbox: sandbox() } : undefined,
          }),
          ...(rebind === 'parent'
            ? [target, separateStores ? other : store]
            : [target]
          ).map((destination, index) =>
            wrapper.asTool({
              toolName: 'wrap',
              toolDescription: 'Delegate.',
              customOutputExtractor:
                index === 1 ? replacementOutput : undefined,
              runConfig: {
                sandbox: nested
                  ? sandbox(new InMemoryRemoteSnapshotStore())
                  : sandbox(destination, 'beta-next'),
              },
              isEnabled: () => switched === (index === 1) || nested,
            }),
          ),
        ];
        const config = {
          name: 'Parent',
          tools,
          model: new ScriptedModel([[call('alpha'), call('wrap')]]),
          toolUseBehavior: 'stop_on_first_tool' as const,
        };
        return rebind === 'parent'
          ? new SandboxAgent({ ...config, capabilities: [] })
          : new Agent(config);
      };
      const initial = parent(other);
      const firstSandbox =
        rebind === 'parent' && partial
          ? {
              client: replacement.client,
              session: await replacement.client.create(),
            }
          : sandbox();
      const paused = await run(initial, 'Go', { sandbox: firstSandbox });
      expect(paused.interruptions).toHaveLength(2);
      const agent = rebind ? initial : parent(separateStores ? other : store);
      const state =
        rebind === 'parent' || rebind === 'live'
          ? paused.state
          : await RunState.fromString<undefined, typeof agent>(
              agent,
              paused.state.toString(),
            );
      const resumed = rebind === 'parent' ? replacement : sandbox();
      switched = !!rebind && !partial;
      const approvals = state
        .getInterruptions()
        .filter((item) => !partial || item.agent.name === 'alpha');
      expect(approvals).toHaveLength(partial ? 1 : 2);
      for (const item of approvals) state.approve(item);
      started.mockClear();
      const finish = async () => {
        const options = {
          sandbox: resumed,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        };
        const result = stream
          ? await run(agent, state, { ...options, stream: true })
          : await run(agent, state, options);
        if ('completed' in result) await result.completed;
      };
      if (separateStores) {
        if (partial) {
          // The first approval keeps the live parent tools. Only the second
          // approval rebuilds them against the replacement session.
          const next = await run(agent, state, { sandbox: firstSandbox });
          expect(next.interruptions).toHaveLength(1);
          expect(client.execCommandCalls).toHaveLength(1);
          switched = true;
          state.approve(next.interruptions[0]!);
        }
        await finish();
        expect(client.execCommandCalls).toHaveLength(2);
        if (rebind) expect(replacementOutput).toHaveBeenCalledOnce();
        return;
      }
      const conflict = /same remote snapshot/;
      await expect(finish()).rejects.toThrow(conflict);
      await expect(finish()).rejects.toThrow(conflict);
      expect(started).not.toHaveBeenCalled();
      expect(client.resumeCalls).toHaveLength(0);
      expect(client.execCommandCalls).toHaveLength(0);
      if (rebind) {
        switched = false;
        await finish();
        expect(client.execCommandCalls).toHaveLength(2);
      }
    },
  );

  it.each([
    { stream: false, partial: true, separateStores: false },
    { stream: true, partial: false, separateStores: false },
    { stream: false, partial: false, separateStores: true },
  ])(
    'checks sibling snapshot sources before approval resume (stream=$stream, partial=$partial, separateStores=$separateStores)',
    async ({ stream, partial, separateStores }) => {
      const root = await sandboxSnapshotRoot();
      const first = await mkdtemp(join(root, 'first-'));
      const store = new InMemoryRemoteSnapshotStore();
      const other = new InMemoryRemoteSnapshotStore();
      const sandbox = (workspaceBaseDir: string, target = store) => ({
        client: new UnixLocalSandboxClient({ workspaceBaseDir }),
        snapshot: { type: 'remote' as const, store: target, id: 'project' },
      });
      const names = ['alpha', 'beta'];
      const started = vi.fn();
      const parent = (beta?: SandboxRunConfig) =>
        new Agent({
          name: 'Parent',
          tools: names.map((name) => {
            const child = approvalReader(name, name + '-note');
            child.on('agent_tool_start', started);
            return child.asTool({
              toolName: name,
              toolDescription: 'Read the note.',
              onStream: stream ? () => {} : undefined,
              runOptions:
                name === 'beta' && beta ? { sandbox: beta } : undefined,
            });
          }),
          model: new ScriptedModel([
            // A repeated call ID still represents just one pending owner.
            (separateStores ? ['alpha', 'alpha', 'beta'] : names).map((name) =>
              functionCall(name, { input: 'Read' }, { callId: name }),
            ),
          ]),
          toolUseBehavior: 'stop_on_first_tool',
        });
      // Separate stores reproduce the two identical saved IDs from v0.25.0.
      const pause = await run(parent(sandbox(first, other)), 'Go', {
        sandbox: sandbox(first),
      });
      expect(pause.interruptions).toHaveLength(2);
      const saved = pause.state.toString();
      await rm(first, { recursive: true });
      const agent = parent(separateStores ? sandbox(root, other) : undefined);
      const state = await RunState.fromString(agent, saved);
      for (const item of state.getInterruptions()) {
        if (
          !partial ||
          (item.rawItem.type === 'function_call' &&
            item.rawItem.callId === 'read-beta')
        )
          state.approve(item);
      }
      const resumed = sandbox(root);
      const resume = vi.spyOn(resumed.client, 'resume');
      const archive = await store.load({ id: 'project' });
      const load = vi.spyOn(store, 'load');
      const save = vi.spyOn(store, 'save');
      const remove = vi.spyOn(store, 'delete');
      const finish = async (session?: SandboxRunConfig['session']) => {
        const options = {
          sandbox: { ...resumed, session },
          toolExecution: partial
            ? { maxFunctionToolConcurrency: 1 }
            : undefined,
        };
        const result = stream
          ? await run(agent, state, { ...options, stream: true })
          : await run(agent, state, options);
        if ('completed' in result) await result.completed;
        return result.newItems
          .filter((item) => item.type === 'tool_call_output_item')
          .map((item) => item.output);
      };
      if (separateStores) {
        expect(await finish()).toEqual([
          expect.stringContaining('alpha-note'),
          expect.stringContaining('beta-note'),
        ]);
        return;
      }
      const conflict =
        /same remote snapshot.*Start a new run with distinct snapshots/;
      await expect(finish()).rejects.toThrow(conflict);
      // A failed attempt must not consume either pending owner.
      if (partial) {
        await expect(finish()).rejects.toThrow(conflict);
        // Preserved SDK sessions are adopted before a provided session.
        const session = await resumed.client.create();
        try {
          await expect(finish(session)).rejects.toThrow(conflict);
        } finally {
          await session.close();
        }
      }
      expect(resume).not.toHaveBeenCalled();
      expect(started).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(await store.load({ id: 'project' })).toEqual(archive);
    },
  );

  it.each([
    { stream: false, partial: false },
    { stream: true, partial: false },
    { stream: false, partial: true },
  ])(
    'isolates sibling sandbox approval checkpoints (stream=$stream, partial=$partial)',
    async ({ stream, partial }) => {
      const root = await sandboxSnapshotRoot();
      const first = await mkdtemp(join(root, 'first-'));
      const store = new InMemoryRemoteSnapshotStore();
      const sandbox = (workspaceBaseDir: string, snapshots = store) => ({
        client: new UnixLocalSandboxClient({
          workspaceBaseDir,
          snapshot: { type: 'remote', store: snapshots, id: 'project' },
        }),
      });
      const names = ['alpha', 'beta'];
      // The wrapper owns the same name on a different store. Its descendant
      // still competes with alpha for the original store's named archive.
      const wrapperStore = new InMemoryRemoteSnapshotStore();
      const reader = (name: string) => {
        const child = approvalReader(name, name + '-note');
        if (!partial || name !== 'beta') return child;
        return new SandboxAgent({
          name: 'Wrapper',
          tools: [
            child.asTool({
              toolName: 'inner',
              toolDescription: 'Read beta.',
              runConfig: { sandbox: sandbox(first) },
            }),
          ],
          model: new ScriptedModel([
            [functionCall('inner', { input: 'Read' }, { callId: 'inner' })],
          ]),
          toolUseBehavior: 'stop_on_first_tool',
        });
      };
      const parent = new Agent({
        name: 'Parent',
        tools: names.map((name) =>
          reader(name).asTool({
            runConfig:
              partial && name === 'beta'
                ? { sandbox: sandbox(first, wrapperStore) }
                : undefined,
            toolName: name,
            toolDescription: 'Read the note.',
            onStream: stream ? () => {} : undefined,
          }),
        ),
        model: new ScriptedModel([
          names.map((name) =>
            functionCall(name, { input: 'Read' }, { callId: name }),
          ),
          [fakeModelMessage('done')],
        ]),
      });
      const pause = stream
        ? await run(parent, 'Go', { sandbox: sandbox(first), stream: true })
        : await run(parent, 'Go', {
            sandbox: sandbox(first),
            toolExecution: partial
              ? { maxFunctionToolConcurrency: 1 }
              : undefined,
          });
      if ('completed' in pause) await pause.completed;
      expect(pause.interruptions).toHaveLength(2);
      const saved = pause.state.toString();
      await rm(first, { recursive: true });
      if (partial) await mkdir(first);
      let state = await RunState.fromString(parent, saved);
      if (partial) {
        // Alpha saved first. Resume beta before alpha can reopen its archive.
        const named = await store.load({ id: 'project' });
        const load = store.load.bind(store);
        const save = store.save.bind(store);
        let release!: () => void;
        const betaSaved = new Promise<void>((resolve) => {
          release = resolve;
        });
        vi.spyOn(store, 'load').mockImplementation(async (args) => {
          if (args.id === 'project') await betaSaved;
          return load(args);
        });
        vi.spyOn(store, 'save').mockImplementationOnce(async (args) => {
          const result = await save(args);
          release();
          return result;
        });
        state.approve(
          state
            .getInterruptions()
            .find(
              (item) =>
                item.rawItem.type === 'function_call' &&
                item.rawItem.callId === 'read-beta',
            )!,
        );
        const next = await run(parent, state, { sandbox: sandbox(root) });
        expect(next.interruptions).toHaveLength(1);
        expect((await store.load({ id: 'project' })).data).toEqual(named.data);
        state = await RunState.fromString(parent, next.state.toString());
      }
      for (const item of state.getInterruptions()) state.approve(item);
      const result = stream
        ? await run(parent, state, { sandbox: sandbox(root), stream: true })
        : await run(parent, state, { sandbox: sandbox(root) });
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      const outputs = result.newItems.filter(
        (item) => item.type === 'tool_call_output_item',
      );
      expect(
        Object.fromEntries(
          outputs.map((item) => [item.rawItem.callId, item.output]),
        ),
      ).toEqual({
        alpha: expect.stringContaining('alpha-note'),
        beta: expect.stringContaining('beta-note'),
      });
    },
  );

  it.each([false, true])(
    'keeps a sibling checkpoint isolated after a timed-out named save finishes (deferred=%s)',
    async (deferred) => {
      const root = await sandboxSnapshotRoot();
      const store = new InMemoryRemoteSnapshotStore();
      const sandbox = {
        client: new UnixLocalSandboxClient({
          workspaceBaseDir: root,
          snapshot: { type: 'remote', store, id: 'project' },
        }),
      };
      let enabled = true;
      const slow = approvalReader('slow', 'slow-note').asTool({
        isEnabled: () => enabled,
        toolName: 'slow',
        toolDescription: 'Read slowly.',
      });
      slow.timeoutMs = 60_000;
      slow.timeoutBehavior = 'error_as_result';
      slow.timeoutErrorFunction = () => 'Timed out';
      const reader = approvalReader('reader', 'reader-note');
      reader.model = new ScriptedModel([
        [functionCall('exec_command', { cmd: 'cat note' }, { callId: 'one' })],
        [functionCall('exec_command', { cmd: 'cat note' }, { callId: 'two' })],
      ]);
      reader.toolUseBehavior = 'run_llm_again';
      const parent = new Agent({
        name: 'Parent',
        tools: [
          slow,
          reader.asTool({
            toolName: 'reader',
            toolDescription: 'Read notes.',
            needsApproval: deferred,
          }),
        ],
        model: new ScriptedModel([
          ['slow', 'reader'].map((name) =>
            functionCall(name, { input: 'Read' }, { callId: name }),
          ),
          [fakeModelMessage('done')],
        ]),
      });
      const save = store.save.bind(store);
      let release!: () => void;
      const delay = new Promise<void>((resolve) => {
        release = resolve;
      });
      let late: ReturnType<typeof save> | undefined;
      vi.spyOn(store, 'save').mockImplementationOnce((args) => {
        late = delay.then(() => save(args));
        vi.advanceTimersByTime(60_000);
        return late;
      });
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
        shouldAdvanceTime: true,
      });
      try {
        const pause = await run(parent, 'Go', {
          sandbox,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        });
        vi.useRealTimers();
        // A completed call may have only a history placeholder on resume.
        if (deferred) enabled = false;
        expect(late).toBeDefined();
        expect(pause.interruptions).toHaveLength(1);
        const state = await RunState.fromString(parent, pause.state.toString());
        state.approve(state.getInterruptions()[0]!);
        const next = await run(parent, state, { sandbox });
        expect(next.interruptions).toHaveLength(1);
        const saved = next.state.toString();
        release();
        await late;
        // Force the second approval to read the persisted bytes.
        await rm(root, { recursive: true });
        await mkdir(root);
        const resumed = await RunState.fromString(parent, saved);
        resumed.approve(resumed.getInterruptions()[0]!);
        reader.toolUseBehavior = 'stop_on_first_tool';
        const result = await run(parent, resumed, { sandbox });
        expect(
          result.newItems.find(
            (item) =>
              item.type === 'tool_call_output_item' &&
              item.rawItem.callId === 'reader',
          )?.rawItem,
        ).toMatchObject({
          output: { text: expect.stringContaining('reader-note') },
        });
      } finally {
        vi.useRealTimers();
        release();
        await late;
      }
    },
  );

  function nestedApproval(
    stream: boolean,
    childNote = 'child-note',
    childSandbox?: SandboxRunConfig,
  ) {
    const manifest = (content: string) =>
      new Manifest({ entries: { note: file({ content }) } });
    const read = (callId: string) =>
      functionCall('exec_command', { cmd: 'cat note' }, { callId });
    const child = approvalReader('Child', childNote);
    return new SandboxAgent({
      name: 'Parent',
      defaultManifest: manifest('parent-note'),
      capabilities: [shell()],
      tools: [
        child.asTool({
          toolName: 'consult',
          toolDescription: 'Read the child note.',
          runConfig: childSandbox && { sandbox: childSandbox },
          onStream: stream ? () => {} : undefined,
        }),
      ],
      model: new ScriptedModel([
        [functionCall('consult', { input: 'Read' }, { callId: 'consult' })],
        [read('read-parent')],
        [fakeModelMessage('done')],
      ]),
    });
  }

  it('blocks a late child resume after its parent rotates the saved snapshot', async () => {
    const root = await sandboxSnapshotRoot();
    const first = await mkdtemp(join(root, 'first-'));
    const archive = new InMemoryRemoteSnapshotStore();
    // The original archive remains readable in a store without delete.
    const store = {
      load: archive.load.bind(archive),
      save: archive.save.bind(archive),
    };
    const client = (workspaceBaseDir: string, id?: string) =>
      new UnixLocalSandboxClient({
        workspaceBaseDir,
        snapshot: { type: 'remote', store, id },
      });
    const pause = await run(
      nestedApproval(false, 'child-note', {
        client: new UnixLocalSandboxClient({
          workspaceBaseDir: first,
          snapshot: {
            type: 'remote',
            store: new InMemoryRemoteSnapshotStore(),
            id: 'project',
          },
        }),
      }),
      'Go',
      { sandbox: { client: client(first, 'project') } },
    );
    const saved = pause.state.toString();
    await rm(first, { recursive: true });

    const child = client(root, 'project');
    const parent = nestedApproval(false, 'child-note', { client: child });
    parent.toolUseBehavior = 'stop_on_first_tool';
    const consult = parent.tools.find((t) => t.name === 'consult');
    if (consult?.type !== 'function') throw new Error('Missing child tool.');
    consult.timeoutMs = 60_000;
    consult.timeoutBehavior = 'error_as_result';
    consult.timeoutErrorFunction = () => 'Timed out';
    const invocation = vi.spyOn(Runner.prototype, 'run');
    onTestFinished(() => {
      invocation.mockRestore();
    });
    const state = await RunState.fromString(parent, saved);
    state.approve(state.getInterruptions()[0]!);
    const resume = vi.spyOn(child, 'resume');
    const save = vi.spyOn(store, 'save');
    const deserialize = child.deserializeSessionState.bind(child);
    let release!: () => void;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(child, 'deserializeSessionState').mockImplementationOnce(
      async (value) => {
        vi.advanceTimersByTime(60_000);
        await delay;
        return deserialize(value);
      },
    );
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
      shouldAdvanceTime: true,
    });
    try {
      const result = await run(parent, state, {
        sandbox: { client: client(root), snapshot: { type: 'remote', store } },
      });
      expect(result.finalOutput).toBe('Timed out');
      expect(save).toHaveBeenCalledOnce();
      expect((await save.mock.results[0]!.value).id).not.toBe('project');
    } finally {
      vi.useRealTimers();
      release();
    }
    // Wait for the timed-out child runner before checking provider calls.
    const nested = invocation.mock.calls.findIndex(
      ([agent]) => agent.name === 'Child',
    );
    await expect(invocation.mock.results[nested]!.value).rejects.toThrow(
      /same remote snapshot/,
    );
    expect(resume).not.toHaveBeenCalled();
  });

  it.each([
    { stream: false, sameStore: true, unnamed: true },
    { stream: true, sameStore: true },
    { stream: true, sameStore: true, unnamed: true, outer: true },
    {
      stream: false,
      sameStore: true,
      unnamed: true,
      outer: true,
      failShutdown: true,
    },
    { stream: true, sameStore: true, unnamed: true, failShutdown: true },
    { stream: false, sameStore: false },
  ])(
    'checks saved nested snapshot sources before approval resume (stream=$stream, sameStore=$sameStore, outer=$outer, failShutdown=$failShutdown)',
    async ({ stream, sameStore, unnamed, outer, failShutdown }) => {
      const root = await sandboxSnapshotRoot();
      const first = await mkdtemp(join(root, 'first-'));
      const parentStore = new InMemoryRemoteSnapshotStore();
      const childStore = new InMemoryRemoteSnapshotStore();
      const id = 'project';
      const remote = (
        store: InMemoryRemoteSnapshotStore,
        name: string | undefined,
      ) => ({ type: 'remote' as const, store, id: name });
      // Docker inspection rejects live reuse, so even a paused parent must close.
      const ParentClient = snapshotClientFor(
        failShutdown ? 'Docker' : 'UnixLocal',
      );
      const initialSandbox = (store: InMemoryRemoteSnapshotStore) => ({
        client: new ParentClient({
          workspaceBaseDir: first,
          snapshot: remote(store, id),
        }),
      });
      const entry = (parent: ReturnType<typeof nestedApproval>) =>
        outer
          ? new Agent({
              name: 'Outer',
              tools: [
                parent.asTool({
                  toolName: 'call_parent',
                  toolDescription: 'Ask the parent.',
                  onStream: stream ? () => {} : undefined,
                }),
              ],
              model: new ScriptedModel([
                [
                  functionCall(
                    'call_parent',
                    { input: 'Read' },
                    { callId: 'outer' },
                  ),
                ],
              ]),
              toolUseBehavior: 'stop_on_first_tool',
            })
          : parent;
      // Separate stores let the SDK emit the same saved IDs as v0.25.0.
      const initial = nestedApproval(
        stream,
        'child-note',
        initialSandbox(childStore),
      );
      const pause = await run(entry(initial), 'Go', {
        sandbox: initialSandbox(parentStore),
      });
      const saved = pause.state.toString();
      const archive = await parentStore.load({ id });
      expect((await childStore.load({ id })).data).not.toEqual(archive.data);
      await rm(first, { recursive: true });

      // In the old shared store only the parent's archive survived.
      // Load the client separately, as when a CommonJS client is passed to
      // an ESM runner. The run override must select the actual store.
      vi.resetModules();
      const { UnixLocalSandboxClient: Client } =
        await import('../src/sandbox/local');
      const defaults = new InMemoryRemoteSnapshotStore();
      const ResumedClient = failShutdown ? ParentClient : Client;
      const clientOptions = {
        workspaceBaseDir: root,
        snapshot: remote(defaults, id),
      };
      const child = {
        client: new ResumedClient(clientOptions),
        snapshot: remote(sameStore ? parentStore : childStore, id),
      };
      const resume = vi.spyOn(child.client, 'resume');
      const parent = nestedApproval(stream, 'child-note', child);
      parent.toolUseBehavior = 'stop_on_first_tool';
      const agent = entry(parent);
      const state = await RunState.fromString(agent, saved);
      const save = vi.spyOn(parentStore, 'save');
      state.approve(state.getInterruptions()[0]!);
      const resumed: SandboxRunConfig = {
        client: new ResumedClient(clientOptions),
        snapshot: remote(parentStore, unnamed ? undefined : id),
      };
      if (failShutdown) failDockerRemoval();
      const options = { sandbox: resumed };
      const finish = async () => {
        const result = stream
          ? await run(agent, state, { ...options, stream: true })
          : await run(agent, state, options);
        if ('completed' in result) await result.completed;
        return result.finalOutput;
      };
      if (sameStore) {
        const message =
          'Cannot resume separate sandbox workspaces from the same remote snapshot.';
        if (failShutdown) {
          const error = await finish().catch((reason: unknown) => reason);
          expect(error).toBeInstanceOf(AggregateError);
          const failure = error as AggregateError;
          expect(failure.cause).toMatchObject({
            message: expect.stringContaining(message),
          });
          expect(failure.errors[0]).toBe(failure.cause);
          expect(failure.errors[1]).toMatchObject({
            message: expect.stringMatching(/daemon unavailable/),
          });
        } else {
          await expect(finish()).rejects.toThrow(message);
        }
        expect(resume).not.toHaveBeenCalled();
        expect(await parentStore.load({ id })).toEqual(archive);
        if (outer) {
          // No caller can retrieve the intermediate runner's recovery state.
          expect(save).not.toHaveBeenCalled();
          expect(await readdir(root)).toEqual([]);
        }
      } else {
        expect(await finish()).toContain('child-note');
      }
    },
  );

  it.each([
    { stream: false, id: undefined },
    { stream: true, id: undefined },
    { stream: false, id: 'project' },
    { stream: true, id: 'project' },
    { stream: false, id: 'project', provided: 'client' },
    { stream: false, id: 'project', provided: 'local' },
    { stream: false, id: 'project', provided: 'manual' },
  ])(
    'restores each nested sandbox approval workspace (stream=$stream, id=$id, provided=$provided)',
    async ({ stream, id, provided }) => {
      const root = await sandboxSnapshotRoot();
      const first = await mkdtemp(join(root, 'first-'));
      const store = new InMemoryRemoteSnapshotStore();
      const save = vi.spyOn(store, 'save');
      const sandbox = (workspaceBaseDir: string) => ({
        client: new UnixLocalSandboxClient({
          workspaceBaseDir,
          snapshot: { type: 'remote', store, id },
        }),
      });
      const initial = sandbox(first);
      const session = provided ? await initial.client.create() : undefined;
      const parent = provided
        ? nestedApproval(stream, 'child-note', initial)
        : nestedApproval(stream);
      const options = {
        sandbox: provided === 'manual' ? { session } : { ...initial, session },
      };
      const pause = stream
        ? await run(parent, 'Go', { ...options, stream: true })
        : await run(parent, 'Go', options);
      if ('completed' in pause) await pause.completed;
      expect(pause.interruptions).toHaveLength(1);
      const saved = pause.state.toString();
      const manual =
        provided === 'manual'
          ? await initial.client.serializeSessionState(session!.state)
          : undefined;
      await session?.close();
      await rm(first, { recursive: true });
      // The explicitly configured child client still uses this base directory.
      if (provided) await mkdir(first);
      const state = await RunState.fromString(parent, saved);
      state.approve(state.getInterruptions()[0]!);
      const { client } = sandbox(root);
      const resumed: SandboxRunConfig = { client };
      if (manual)
        resumed.sessionState = await client.deserializeSessionState(manual);
      if (provided === 'local') resumed.snapshot = { type: 'local' };
      const result = stream
        ? await run(parent, state, { sandbox: resumed, stream: true })
        : await run(parent, state, { sandbox: resumed });
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      const outputs = result.newItems
        .filter((item) => item.type === 'tool_call_output_item')
        .map((item) => item.output);
      expect(outputs).toEqual([
        expect.stringContaining('child-note'),
        expect.stringContaining('parent-note'),
      ]);
      // Only the parent can replace the named archive at pause and completion.
      const childId = id ? expect.not.stringMatching(id) : undefined;
      expect(save.mock.calls.map(([args]) => args.id)).toEqual([
        childId,
        id,
        childId,
        id,
      ]);
    },
  );

  it.each([false, true])(
    'protects a provided parent session on nested sandbox resume (shared=%s)',
    async (shared) => {
      const { client, snapshot } = await seededSnapshot();
      const save = vi.spyOn(snapshot.store, 'save');
      const session = await client.create();
      try {
        const parent = shared
          ? nestedApproval(false, 'parent-note')
          : nestedApproval(false, 'child-note', { client });
        // The approved tool can finish the parent without another model turn.
        parent.toolUseBehavior = 'stop_on_first_tool';
        const sandbox = { client, session };
        const pause = await run(parent, 'Go', { sandbox });
        expect(pause.interruptions).toHaveLength(1);
        pause.state.approve(pause.interruptions[0]!);
        const result = await run(parent, pause.state, { sandbox });
        expect(result.finalOutput).toContain(
          shared ? 'parent-note' : 'child-note',
        );
        if (shared) {
          expect(save).toHaveBeenCalled();
          expect(
            save.mock.calls.every(([args]) => args.id === snapshot.id),
          ).toBe(true);
        }
      } finally {
        await session.close();
      }
      const restored = await client.create({
        snapshot: { ...snapshot, restoreOnCreate: true },
      });
      try {
        expect(
          new TextDecoder().decode(await restored.readFile({ path: 'note' })),
        ).toBe('parent-note');
      } finally {
        await restored.close();
      }
    },
  );

  it('rejects a shared remote snapshot ID when resuming local handoff workspaces', async () => {
    const root = await sandboxSnapshotRoot();
    const { agent } = approvalHandoff('run_llm_again', true);
    const paused = await run(agent, 'Hello', {
      sandbox: {
        client: new UnixLocalSandboxClient({ workspaceBaseDir: root }),
      },
    });
    const state = await RunState.fromString(agent, paused.state.toString());
    state.approve(state.getInterruptions()[0]!);
    const store = new InMemoryRemoteSnapshotStore();
    const save = vi.spyOn(store, 'save');
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: root,
      snapshot: { type: 'remote', store, id: 'project' },
    });
    await expect(run(agent, state, { sandbox: { client } })).rejects.toThrow(
      /omit the remote snapshot ID/i,
    );
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    { storage: 'remote', renew: false, stream: false },
    { storage: 'remote', renew: false, stream: true },
    { storage: 'local', renew: true, stream: false },
    { storage: 'remote', renew: true, stream: false },
  ])(
    'resumes a shared owned handoff session after a Session-backed approval ($storage, renew=$renew, stream=$stream)',
    async ({ storage, renew, stream }) => {
      class SharedClient extends UnixLocalSandboxClient {
        private shared?: ReturnType<UnixLocalSandboxClient['create']>;

        override create(...args: Parameters<UnixLocalSandboxClient['create']>) {
          return (this.shared ??= super.create(...args));
        }
      }

      const root = await sandboxSnapshotRoot();
      const first = await mkdtemp(join(root, 'first-'));
      const store = new InMemoryRemoteSnapshotStore();
      const snapshot =
        storage === 'local'
          ? undefined
          : { type: 'remote' as const, store, id: 'project' };
      const client = new SharedClient({ workspaceBaseDir: first, snapshot });
      const session = new MemorySession();
      const { agent, worker } = approvalHandoff('run_llm_again', true);
      const reasoning = {
        experimental: { persistent: { deadline: '24h' as const } },
      };
      if (renew) {
        worker.model = new ScriptedModel([
          {
            output: [fakeModelMessage('Paused')],
            usage: new Usage(),
            checkpointReason: 'reasoning_deadline_exceeded',
          },
          [functionCall('confirm', {}, { callId: 'approval' })],
          [functionCall(handoff(agent).toolName, {}, { callId: 'return' })],
        ]);
      }
      const runner = new Runner(renew ? { modelSettings: { reasoning } } : {});
      const initial = { session, sandbox: { client } };
      const paused = stream
        ? await runner.run(agent, 'Hello', { ...initial, stream: true })
        : await runner.run(agent, 'Hello', initial);
      if ('completed' in paused) await paused.completed;
      const saved = paused.state.toString();
      const { Router, Worker } = JSON.parse(saved).sandbox.sessionsByAgent;
      if (snapshot) expect(await store.exists(snapshot)).toBe(false);
      const archive = Router.sessionState.snapshot;
      expect(Worker.sessionState.snapshot.id).toBe(archive.id);
      const exists = () =>
        snapshot ? store.exists(archive) : existsSync(archive.path);
      expect(await exists()).toBe(true);
      await rm(first, { recursive: true });
      let state = await RunState.fromString(agent, saved);
      // Cold restore creates separate workspaces, so let the store allocate their next IDs.
      const options = {
        session,
        sandbox: {
          client: new UnixLocalSandboxClient({
            workspaceBaseDir: root,
            snapshot,
          }),
          snapshot: snapshot && { type: 'remote' as const, store },
        },
      };
      if (renew) {
        expect(paused.checkpointReason).toBe('reasoning_deadline_exceeded');
        state.addInput([{ type: 'configuration_update', reasoning }]);
        // Only Worker reopens before the approval. Router still needs the original archive.
        const next = await runner.run(agent, state, options);
        expect(await exists()).toBe(true);
        state = await RunState.fromString(agent, next.state.toString());
      }
      state.approve(state.getInterruptions()[0]!);
      const resumed = await runner.run(agent, state, options);
      expect(resumed.finalOutput).toBe('returned');
      expect(await exists()).toBe(false);
    },
  );

  it('keeps a named snapshot for one provided session across a handoff approval', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: await sandboxSnapshotRoot(),
      snapshot: { type: 'remote', store, id: 'project' },
    });
    const session = await client.create();
    try {
      const { agent } = approvalHandoff('run_llm_again');
      const sandbox = { client, session };
      const paused = await run(agent, 'Hello', { sandbox });
      paused.state.approve(paused.interruptions[0]!);
      const resumed = await run(agent, paused.state, { sandbox });
      expect(resumed.finalOutput).toBe('approved');
      expect(session.state.snapshot?.id).toBe('project');
    } finally {
      await session.close();
    }
  });

  it('preserves an output guardrail failure when handoff snapshot IDs conflict', async () => {
    const root = await sandboxSnapshotRoot();
    const store = new InMemoryRemoteSnapshotStore();
    const save = vi.spyOn(store, 'save');
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: root,
      snapshot: { type: 'remote', store, id: 'project' },
    });
    const { agent, worker } = approvalHandoff('run_llm_again');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    worker.model = new ScriptedModel([[fakeModelMessage('blocked')]]);
    worker.outputGuardrails = [
      {
        name: 'block',
        execute: async () => ({
          tripwireTriggered: true,
          outputInfo: undefined,
        }),
      },
    ];
    await expect(
      run(agent, 'Hello', { sandbox: { client } }),
    ).rejects.toBeInstanceOf(OutputGuardrailTripwireTriggered);
    expect(save).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'Sandbox save failed after an earlier run error.',
    );
  });

  it('allows handoff workspaces restored from one source to save with new IDs', async () => {
    const store = new InMemoryRemoteSnapshotStore();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: await sandboxSnapshotRoot(),
      snapshot: { type: 'remote', store },
    });
    const source = await client.create({
      manifest: new Manifest({
        entries: { seed: file({ content: 'original' }) },
      }),
    });
    const saved = await client
      .serializeSessionState(source.state)
      .finally(() => source.close());
    const sessionState = await client.deserializeSessionState(saved);
    const { agent } = approvalHandoff('stop_on_first_tool');
    const paused = await run(agent, 'Hello', {
      sandbox: { client, sessionState },
    });
    const { Router, Worker } = JSON.parse(paused.state.toString()).sandbox
      .sessionsByAgent;
    const ids = [
      Router.sessionState.snapshot.id,
      Worker.sessionState.snapshot.id,
    ];
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) {
      const restored = await client.create({
        snapshot: { type: 'remote', store, id, restoreOnCreate: true },
      });
      try {
        expect(await restored.pathExists('seed')).toBe(true);
      } finally {
        await restored.close();
      }
    }
  });

  async function seededSnapshot(restoreOnCreate?: boolean) {
    const store = new InMemoryRemoteSnapshotStore();
    const snapshot = {
      type: 'remote' as const,
      store,
      id: 'project',
      restoreOnCreate,
    };
    const workspaceBaseDir = await sandboxSnapshotRoot();
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir,
      snapshot,
    });
    // Seed a portable archive in memory. The run still captures and restores real workspaces.
    const files = [
      { path: 'note', data: Buffer.from('original').toString('base64') },
    ];
    await store.save({
      id: snapshot.id,
      data: new TextEncoder().encode(
        JSON.stringify({ version: 1, directories: [], files }),
      ),
    });
    const original = await store.load(snapshot);
    return { client, snapshot, original, workspaceBaseDir };
  }

  function approvalRouter(worker: SandboxAgent) {
    const transfer = handoff(worker);
    return new Agent({
      name: 'Router',
      handoffs: [transfer],
      tools: [
        tool({
          name: 'confirm',
          description: 'Confirm the request.',
          parameters: z.object({}),
          needsApproval: true,
          execute: async () => 'ok',
        }),
      ],
      model: new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'approval' })],
        [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
      ]),
    });
  }

  describe.each(['UnixLocal', 'Docker'] as const)('%s handoff', (backend) => {
    it.each([
      ['failure', false],
      ['failure', true],
      ['cancel', false],
      ['cancel', true],
      ['success', false],
      ['success', true],
    ] as const)(
      'saves the first sandbox after approval on %s (stream=%s)',
      async (outcome, stream) => {
        const { client, snapshot, original, workspaceBaseDir } =
          await seededSnapshot();
        const Client = snapshotClientFor(backend);
        const controller = new AbortController();
        const failure = new Error('Model failed');
        const stop = () => {
          if (outcome === 'cancel') {
            controller.abort();
            throw controller.signal.reason;
          }
          throw failure;
        };
        const worker = new SandboxAgent({
          name: 'Worker',
          defaultManifest: new Manifest({
            entries: { note: file({ content: 'edited' }) },
          }),
          model: new ScriptedModel([
            outcome === 'success'
              ? [fakeModelMessage('done')]
              : stream
                ? modelStreamResponder(stop)
                : modelResponder(stop),
          ]),
        });
        const agent = approvalRouter(worker);
        const paused = await run(agent, 'Go');
        const state = await RunState.fromString(agent, paused.state.toString());
        state.approve(state.getInterruptions()[0]!);
        const options = {
          sandbox: { client: new Client({ workspaceBaseDir, snapshot }) },
          signal: controller.signal,
        };
        if (stream) {
          const result = await run(agent, state, { ...options, stream: true });
          if (outcome === 'failure') {
            await expect(result.completed).rejects.toBe(failure);
          } else {
            await result.completed;
            expect(result.cancelled).toBe(outcome === 'cancel');
          }
        } else if (outcome === 'success') {
          expect((await run(agent, state, options)).finalOutput).toBe('done');
        } else if (outcome === 'cancel') {
          await expect(run(agent, state, options)).rejects.toMatchObject({
            name: 'AbortError',
          });
        } else {
          await expect(run(agent, state, options)).rejects.toBe(failure);
        }

        async function readNote(id: string) {
          const restored = await client.create({
            snapshot: { ...snapshot, id, restoreOnCreate: true },
          });
          try {
            return new TextDecoder().decode(
              await restored.readFile({ path: 'note' }),
            );
          } finally {
            await restored.close();
          }
        }

        const { id } = JSON.parse(state.toString()).sandbox.sessionState
          .snapshot;
        if (outcome === 'success') {
          expect(id).toBe(snapshot.id);
        } else {
          expect(await snapshot.store.load(snapshot)).toEqual(original);
          expect(await readNote(snapshot.id)).toBe('original');
          expect(id).not.toBe(snapshot.id);
        }
        expect(await readNote(id)).toBe('edited');
      },
    );
  });

  it.each(['failure', 'cancel'])(
    'skips an unreachable recovery archive after an internal stream %s',
    async (outcome) => {
      const { client, snapshot, original } = await seededSnapshot();
      const save = vi.spyOn(snapshot.store, 'save');
      const controller = new AbortController();
      const stop = vi.fn(() => {
        if (outcome === 'cancel') {
          controller.abort();
          throw controller.signal.reason;
        }
        throw new Error('Worker failed');
      });
      const router = approvalRouter(
        new SandboxAgent({
          name: 'Worker',
          model: new ScriptedModel([modelStreamResponder(stop)]),
        }),
      );
      const agent = new Agent({
        name: 'Parent',
        tools: [
          router.asTool({
            toolName: 'delegate',
            toolDescription: 'Delegate the request.',
            onStream: () => {},
            runOptions: { sandbox: { client }, signal: controller.signal },
          }),
        ],
        model: new ScriptedModel([
          [functionCall('delegate', { input: 'Go' }, { callId: 'delegate' })],
          [fakeModelMessage('done')],
        ]),
      });
      const paused = await run(agent, 'Go');
      paused.state.approve(paused.interruptions[0]!);
      await run(agent, paused.state);
      expect(stop).toHaveBeenCalledOnce();
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      expect(save).not.toHaveBeenCalled();
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      ['local', 'allocated', 'project'].map((storage) => ({ stream, storage })),
    ),
  )(
    'retries the same deadline checkpoint after a model failure ($storage, stream=$stream)',
    async ({ stream, storage }) => {
      const store = new InMemoryRemoteSnapshotStore();
      const sandbox = {
        client: new UnixLocalSandboxClient({
          workspaceBaseDir: await sandboxSnapshotRoot(),
          snapshot:
            storage === 'local'
              ? undefined
              : {
                  type: 'remote',
                  store,
                  id: storage === 'project' ? 'project' : undefined,
                },
        }),
      };
      const reasoning = {
        experimental: { persistent: { deadline: '24h' as const } },
      };
      const failure = new Error('Model failed');
      const model = new ScriptedModel([
        [
          functionCall(
            'exec_command',
            { cmd: 'printf original > note' },
            { callId: 'write' },
          ),
        ],
        {
          output: [fakeModelMessage('Paused')],
          usage: new Usage({ requests: 1 }),
          checkpointReason: 'reasoning_deadline_exceeded',
        },
        [
          functionCall(
            'exec_command',
            { cmd: 'printf partial > note' },
            { callId: 'edit' },
          ),
        ],
        { type: 'error', error: failure },
        [functionCall('exec_command', { cmd: 'cat note' }, { callId: 'read' })],
        [fakeModelMessage('Done')],
      ]);
      const agent = new SandboxAgent({
        name: 'Worker',
        model,
        modelSettings: { reasoning },
        capabilities: [shell()],
      });
      const attempt = async (saved?: string) => {
        const input = saved ? await RunState.fromString(agent, saved) : 'Start';
        if (typeof input !== 'string')
          input.addInput([{ type: 'configuration_update', reasoning }]);
        const result = stream
          ? await run(agent, input, { sandbox, stream: true })
          : await run(agent, input, { sandbox });
        if ('completed' in result) await result.completed;
        return result;
      };
      const paused = await attempt();
      expect(paused.checkpointReason).toBe('reasoning_deadline_exceeded');
      const saved = paused.state.toString();
      const snapshot = JSON.parse(saved).sandbox.sessionState.snapshot;
      const exists = async () =>
        storage === 'local'
          ? existsSync(snapshot.path)
          : store.exists(snapshot);
      await expect(attempt(saved)).rejects.toBe(failure);
      expect(await exists()).toBe(true);
      const retry = await attempt(saved);
      expect(retry.finalOutput).toBe('Done');
      expect(model.calls.at(-1)!.request.input.at(-1)).toMatchObject({
        callId: 'read',
        output: { text: expect.stringContaining('original') },
      });
      expect(await exists()).toBe(storage === 'project');
    },
  );

  it.for(['remote', 'read-only local'])(
    'returns a resumable second checkpoint after Session persistence (%s archive)',
    async (storage, { skip }) => {
      const readOnly = storage === 'read-only local';
      if (
        readOnly &&
        (process.platform === 'win32' || process.getuid?.() === 0)
      )
        skip();
      const store = new InMemoryRemoteSnapshotStore();
      const options = {
        session: new MemorySession(),
        sandbox: {
          manifest: new Manifest({
            entries: { note: file({ content: 'original' }) },
          }),
          client: new UnixLocalSandboxClient({
            workspaceBaseDir: await sandboxSnapshotRoot(),
            snapshot: readOnly ? undefined : { type: 'remote', store },
          }),
        },
      };
      const reasoning = {
        experimental: { persistent: { deadline: '24h' as const } },
      };
      const agent = new SandboxAgent({
        name: 'Worker',
        modelSettings: { reasoning },
        model: new ScriptedModel([
          {
            output: [fakeModelMessage('Paused')],
            usage: new Usage(),
            checkpointReason: 'reasoning_deadline_exceeded',
          },
          {
            output: [fakeModelMessage('More')],
            usage: new Usage(),
            checkpointReason: 'yield',
          },
          [fakeModelMessage('Done')],
        ]),
      });
      const first = (await run(agent, 'Go', options)).state.toString();
      const state = await RunState.fromString(agent, first);
      state.addInput([{ type: 'configuration_update', reasoning }]);
      const prior = JSON.parse(first).sandbox.sessionState.snapshot;
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      onTestFinished(() => {
        warn.mockRestore();
      });
      if (readOnly) await chmod(prior.path, 0o500);
      const next = await run(agent, state, options).finally(async () => {
        if (readOnly && existsSync(prior.path)) await chmod(prior.path, 0o700);
      });
      expect(next.checkpointReason).toBe('yield');
      if (readOnly) {
        expect(warn).toHaveBeenCalledWith(
          'Failed to remove a superseded sandbox snapshot.',
        );
      } else {
        expect(await store.exists(prior)).toBe(false);
      }
      const resumed = await RunState.fromString(agent, next.state.toString());
      expect((await run(agent, resumed, options)).finalOutput).toBe('Done');
    },
  );

  it.each([false, true])(
    'protects a named snapshot on fresh model failure (stream=%s)',
    async (stream) => {
      const { client, snapshot, original } = await seededSnapshot();
      const save = vi.spyOn(snapshot.store, 'save');
      const failure = new Error('Model failed');
      const agent = new SandboxAgent({
        name: 'Worker',
        model: new ScriptedModel([{ type: 'error', error: failure }]),
      });
      const sandbox = { client };
      if (stream) {
        const result = await run(agent, 'Hello', { sandbox, stream: true });
        await expect(result.completed).rejects.toBe(failure);
      } else {
        await expect(run(agent, 'Hello', { sandbox })).rejects.toBe(failure);
        expect(save).not.toHaveBeenCalled();
      }
      expect(await snapshot.store.load(snapshot)).toEqual(original);
    },
  );

  it.each([false, true])(
    'protects a named snapshot and recovers fresh edits after a timeout (stream=%s)',
    async (stream) => {
      const { client, snapshot, original } = await seededSnapshot(true);
      const failure = new ModelTimeoutError({ timeoutMs: 1000 });
      const agent = new SandboxAgent({
        name: 'Worker',
        capabilities: [shell()],
        model: new ScriptedModel([
          [
            functionCall(
              'exec_command',
              { cmd: 'printf edited >> note' },
              { callId: 'edit' },
            ),
          ],
          { type: 'error', error: failure },
        ]),
      });
      const sandbox = { client };
      if (stream) {
        const result = await run(agent, 'Edit', { sandbox, stream: true });
        await expect(result.completed).rejects.toBe(failure);
      } else {
        await expect(run(agent, 'Edit', { sandbox })).rejects.toBe(failure);
      }
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      const id = JSON.parse(failure.state!.toString()).sandbox.sessionState
        .snapshot.id;
      expect(id).not.toBe(snapshot.id);
      const recovery = await client.create({ snapshot: { ...snapshot, id } });
      try {
        expect(
          new TextDecoder().decode(await recovery.readFile({ path: 'note' })),
        ).toBe('originaledited');
      } finally {
        await recovery.close();
      }
    },
  );

  it.each([false, true])(
    'preserves both archives when a named snapshot retry times out (stream=%s)',
    async (stream) => {
      const { client, snapshot, original } = await seededSnapshot();
      const first = new ModelTimeoutError({ timeoutMs: 1000 });
      const second = new ModelTimeoutError({ timeoutMs: 1000 });
      const agent = new SandboxAgent({
        name: 'Worker',
        capabilities: [shell()],
        model: new ScriptedModel([
          { type: 'error', error: first },
          [
            functionCall(
              'exec_command',
              { cmd: 'printf retry >> note' },
              { callId: 'edit' },
            ),
          ],
          { type: 'error', error: second },
          [fakeModelMessage('done')],
        ]),
      });
      const attempt = async (saved?: string) => {
        const input = saved ? await RunState.fromString(agent, saved) : 'Edit';
        const sandbox = { client };
        const result = stream
          ? await run(agent, input, { sandbox, stream: true })
          : await run(agent, input, { sandbox });
        if ('completed' in result) await result.completed;
        return result.finalOutput;
      };
      await expect(attempt()).rejects.toBe(first);
      const incoming = first.state!.toString();
      const checkpoint = JSON.parse(incoming).sandbox.sessionState.snapshot;
      expect(checkpoint.id).not.toBe(snapshot.id);
      const archive = await snapshot.store.load(checkpoint);

      await expect(attempt(incoming)).rejects.toBe(second);
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      expect(await snapshot.store.load(checkpoint)).toEqual(archive);
      const recovery = second.state!.toString();
      const next = JSON.parse(recovery).sandbox.sessionState.snapshot;
      expect([snapshot.id, checkpoint.id]).not.toContain(next.id);

      expect(await attempt(recovery)).toBe('done');
      expect(await snapshot.store.exists(next)).toBe(false);
      const published = await client.create({
        snapshot: { ...snapshot, restoreOnCreate: true },
      });
      try {
        expect(
          new TextDecoder().decode(await published.readFile({ path: 'note' })),
        ).toBe('retry');
      } finally {
        await published.close();
      }
    },
  );

  it.each([false, true])(
    'protects a named snapshot on fresh cancellation (stream=%s)',
    async (stream) => {
      const { client, snapshot, original } = await seededSnapshot();
      const controller = new AbortController();
      const stop = () => {
        controller.abort();
        throw controller.signal.reason;
      };
      const agent = new SandboxAgent({
        name: 'Worker',
        model: new ScriptedModel([
          stream ? modelStreamResponder(stop) : modelResponder(stop),
        ]),
      });
      const options = { sandbox: { client }, signal: controller.signal };
      if (stream) {
        const result = await run(agent, 'Hello', { ...options, stream: true });
        await result.completed;
        expect(result.cancelled).toBe(true);
        expect(result.state._sandbox?.sessionState.snapshot?.id).toBeDefined();
      } else {
        await expect(run(agent, 'Hello', options)).rejects.toMatchObject({
          name: 'AbortError',
        });
      }
      expect(await snapshot.store.load(snapshot)).toEqual(original);
    },
  );

  it.each([false, true])(
    'protects a named snapshot on cancellation during archive capture (stream=%s)',
    async (stream) => {
      const { client, snapshot, original, workspaceBaseDir } =
        await seededSnapshot();
      const controller = new AbortController();
      // Cancel after the model completes, while the provider is preparing the save.
      const capture = workspaceArchive.createWorkspaceArchive;
      const spy = vi
        .spyOn(workspaceArchive, 'createWorkspaceArchive')
        .mockImplementationOnce(async (...args) => {
          const archive = await capture(...args);
          controller.abort();
          return archive;
        });
      onTestFinished(() => {
        spy.mockRestore();
      });
      const agent = new SandboxAgent({
        name: 'Worker',
        model: new ScriptedModel([[fakeModelMessage('done')]]),
      });
      const options = { sandbox: { client }, signal: controller.signal };
      const save = vi.spyOn(snapshot.store, 'save');
      if (stream) {
        const result = await run(agent, 'Go', { ...options, stream: true });
        await result.completed;
        expect(result.cancelled).toBe(true);
        expect(save).toHaveBeenCalledOnce();
      } else {
        await expect(
          run(agent, 'Go', { ...options, cooperativeCancellation: true }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(save).not.toHaveBeenCalled();
      }
      expect(await readdir(workspaceBaseDir)).toEqual([]);
      expect(await snapshot.store.load(snapshot)).toEqual(original);
    },
  );

  it.each([false, true])(
    'keeps an approval out of the Session if the fresh snapshot save fails (stream=%s)',
    async (stream) => {
      const { client, snapshot, original, workspaceBaseDir } =
        await seededSnapshot();
      const session = new MemorySession();
      const failure = new Error('Archive save failed');
      vi.spyOn(snapshot.store, 'save').mockRejectedValueOnce(failure);
      const { agent } = sandboxConfirmation(
        new ScriptedModel([
          [functionCall('confirm', {}, { callId: 'approval' })],
        ]),
      );
      const options = { session, sandbox: { client } };
      if (stream) {
        const result = await run(agent, 'Go', { ...options, stream: true });
        await expect(result.completed).rejects.toBe(failure);
      } else {
        await expect(run(agent, 'Go', options)).rejects.toBe(failure);
      }
      expect(await session.getItems()).toEqual([]);
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      expect(await readdir(workspaceBaseDir)).toEqual([]);
    },
  );

  it.each([
    'capture',
    'unverifiable-append',
    'cancel',
    'cancel-docker',
    'cancel-save',
    'cancel-notification',
    'cancel-read',
  ] as const)(
    'releases a fresh approval that cannot be returned (%s)',
    async (phase) => {
      const { snapshot, original, workspaceBaseDir } = await seededSnapshot();
      // The Docker stub rejects live reuse, requiring a snapshot for a surviving pause.
      const Client = snapshotClientFor(
        phase === 'cancel-docker' ? 'Docker' : 'UnixLocal',
      );
      const client = new Client({ workspaceBaseDir, snapshot });
      const save = vi.spyOn(snapshot.store, 'save');
      const session = new MemorySession();
      const controller = new AbortController();
      const failure = new Error('Approval write failed');
      if (
        phase === 'cancel-notification' ||
        phase === 'cancel-read' ||
        phase === 'unverifiable-append'
      ) {
        const removeSink = addSandboxEventSink(async (event) => {
          if (event.name !== 'sandbox.cleanup' || event.phase !== 'end') return;
          await Promise.resolve();
          if (phase === 'cancel-notification') {
            controller.abort(failure);
          } else if (phase === 'unverifiable-append') {
            vi.spyOn(session, 'getItems').mockRejectedValueOnce(
              new Error('No baseline'),
            );
            vi.spyOn(session, 'addItems').mockRejectedValueOnce(failure);
          } else {
            const read = session.getItems.bind(session);
            vi.spyOn(session, 'getItems').mockImplementationOnce(
              async (limit) => {
                const items = await read(limit);
                controller.abort(failure);
                return items;
              },
            );
          }
        });
        onTestFinished(removeSink);
      } else if (phase === 'cancel-save') {
        const store = InMemoryRemoteSnapshotStore.prototype.save.bind(
          snapshot.store,
        );
        save.mockImplementationOnce(async (args) => {
          const saved = await store(args);
          controller.abort(failure);
          return saved;
        });
      } else {
        // Suspend at the last filesystem step before the Session and archive writes.
        const capture = workspaceArchive.createWorkspaceArchive;
        const spy = vi
          .spyOn(workspaceArchive, 'createWorkspaceArchive')
          .mockImplementationOnce(async (...args) => {
            if (phase === 'capture') throw failure;
            const archive = await capture(...args);
            controller.abort(failure);
            return archive;
          });
        onTestFinished(() => {
          spy.mockRestore();
        });
      }
      const { agent } = sandboxConfirmation(
        new ScriptedModel([
          [functionCall('confirm', {}, { callId: 'approval' })],
        ]),
      );
      const dispose = vi.fn(async () => {});
      agent.tools.push(
        computerTool({
          computer: { create: async () => new FakeComputer(), dispose },
        }),
      );
      await expect(
        run(agent, 'Go', {
          session,
          sandbox: { client },
          signal: controller.signal,
          cooperativeCancellation: true,
        }),
      ).rejects.toBe(failure);
      if (
        phase === 'cancel-read' ||
        phase === 'unverifiable-append' ||
        phase === 'cancel-save' ||
        phase === 'cancel-notification'
      ) {
        expect(save).toHaveBeenCalledOnce();
        const id = save.mock.calls[0]![0].id!;
        expect(id).not.toBe(snapshot.id);
        expect(await snapshot.store.exists({ id })).toBe(false);
      } else {
        expect(save).not.toHaveBeenCalled();
      }
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      expect(await session.getItems()).toEqual([]);
      expect(await readdir(workspaceBaseDir)).toEqual([]);
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it('keeps input when a guardrail defers a streamed sandbox approval', async () => {
    const { client } = await seededSnapshot();
    const session = new MemorySession();
    const { agent } = sandboxConfirmation(
      new ScriptedModel([
        [
          functionCall('confirm', {}, { callId: 'approval' }),
          {
            type: 'hosted_tool_call',
            name: 'file_search_call',
            status: 'completed',
            providerData: { type: 'file_search_call', queries: ['Go'] },
          },
        ],
      ]),
    );
    agent.toolUseBehavior = 'stop_on_first_tool';
    agent.outputGuardrails = [
      {
        name: 'check output',
        execute: async () => ({
          outputInfo: undefined,
          tripwireTriggered: false,
        }),
      },
    ];
    const options = { session, sandbox: { client } };
    const pause = await run(agent, 'Go', { ...options, stream: true });
    await pause.completed;
    const input = { type: 'message', role: 'user', content: 'Go' };
    expect(await session.getItems()).toEqual([input]);
    pause.state.approve(pause.interruptions[0]!);
    await run(agent, pause.state, options);
    expect(
      (await session.getItems()).filter(
        (item) => item.type === 'message' && item.role === 'user',
      ),
    ).toEqual([input]);
  });

  function failDockerRemoval() {
    // Reject only container removal. Inspection still rejects live reuse.
    const docker = vi.mocked(sandboxProcess.runSandboxProcess);
    const command = docker.getMockImplementation()!;
    docker.mockImplementation(async (...args) => {
      const result = await command(...args);
      if (args[1][0] !== 'rm') return result;
      docker.mockImplementation(command);
      return { ...result, status: 1, stderr: 'daemon unavailable' };
    });
  }

  it('keeps the input archive if shutdown fails after saving a replacement', async () => {
    const Client = snapshotClientFor('Docker');
    const store = new InMemoryRemoteSnapshotStore();
    const sandbox = {
      client: new Client({
        workspaceBaseDir: await sandboxSnapshotRoot(),
        snapshot: { type: 'remote', store },
      }),
    };
    const { agent } = sandboxConfirmation(
      new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'confirm' })],
        [fakeModelMessage('Done')],
      ]),
    );
    const paused = await run(agent, 'Go', { sandbox });
    paused.state.approve(paused.interruptions[0]!);
    const saved = paused.state.toString();
    const snapshot = JSON.parse(saved).sandbox.sessionState.snapshot;
    const archive = await store.load(snapshot);
    const state = await RunState.fromString(agent, saved);
    const save = vi.spyOn(store, 'save');
    failDockerRemoval();
    await expect(run(agent, state, { sandbox })).rejects.toThrow(
      /daemon unavailable/,
    );
    expect(save).toHaveBeenCalledOnce();
    expect(await store.load(snapshot)).toEqual(archive);
  });

  async function expectRunAndShutdownFailures(
    completion: Promise<unknown>,
    failure: Error,
  ) {
    const error = await completion.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AggregateError);
    const aggregate = error as AggregateError;
    expect(aggregate.cause).toBe(failure);
    expect(aggregate.errors[0]).toBe(failure);
    expect(aggregate.errors[1]).toMatchObject({
      message: expect.stringMatching(/daemon unavailable/),
    });
  }

  it.each([false, true])(
    'reports both model failure and mandatory Docker shutdown failure (stream=%s)',
    async (stream) => {
      const { snapshot, original, workspaceBaseDir } = await seededSnapshot();
      const Client = snapshotClientFor('Docker');
      const client = new Client({ workspaceBaseDir, snapshot });
      const failure = new Error('Model failed');
      const agent = new SandboxAgent({
        name: 'Worker',
        model: new ScriptedModel([{ type: 'error', error: failure }]),
      });
      failDockerRemoval();
      const sandbox = { client };
      const completion = stream
        ? (await run(agent, 'Go', { sandbox, stream: true })).completed
        : run(agent, 'Go', { sandbox });
      await expectRunAndShutdownFailures(completion, failure);
      expect(await snapshot.store.load(snapshot)).toEqual(original);
    },
  );

  it('keeps a queued follow-up owned by the timeout state after failed shutdown', async () => {
    const { snapshot, workspaceBaseDir } = await seededSnapshot();
    const Client = snapshotClientFor('Docker');
    const client = new Client({ workspaceBaseDir, snapshot });
    const inputQueue = new RunInputQueue();
    inputQueue.addInput('Follow up');
    const failure = new ModelTimeoutError({ timeoutMs: 1000 });
    const model = new ScriptedModel([
      [fakeModelMessage('First answer')],
      { type: 'error', error: failure },
      [fakeModelMessage('Done')],
    ]);
    const agent: Agent = new SandboxAgent({ name: 'Worker', model });
    failDockerRemoval();
    const options = { sandbox: { client }, inputQueue };
    await expectRunAndShutdownFailures(run(agent, 'Go', options), failure);
    expect(failure.state!.pendingInput).toMatchObject([
      { content: 'Follow up' },
    ]);
    expect(inputQueue.pendingInput).toEqual([]);
    const result = await run(agent, failure.state!, options);
    expect(result.finalOutput).toBe('Done');
    expect(model.calls[2]!.request.input).toMatchObject([
      { content: 'Go' },
      { role: 'assistant' },
      { content: 'Follow up' },
    ]);
  });

  it('reports failed shutdown after a streamed input write and recovery save fail', async () => {
    const { snapshot, original, workspaceBaseDir } = await seededSnapshot();
    const Client = snapshotClientFor('Docker');
    const client = new Client({ workspaceBaseDir, snapshot });
    const controller = new AbortController();
    const failure = new Error('Session write failed');
    const session = new MemorySession();
    vi.spyOn(session, 'addItems').mockRejectedValueOnce(failure);
    const agent = new SandboxAgent({
      name: 'Worker',
      model: new ScriptedModel([
        modelStreamResponder(() => {
          controller.abort();
          throw controller.signal.reason;
        }),
      ]),
    });
    const save = vi
      .spyOn(snapshot.store, 'save')
      .mockRejectedValueOnce(new Error('Save failed'));
    failDockerRemoval();
    const result = await run(agent, 'Go', {
      sandbox: { client },
      stream: true,
      session,
      signal: controller.signal,
    });
    await expectRunAndShutdownFailures(result.completed, failure);
    expect(save).toHaveBeenCalledOnce();
    expect(await snapshot.store.load(snapshot)).toEqual(original);
  });

  it('reports a failed Docker shutdown even if the recovery save also fails', async () => {
    const { snapshot, original, workspaceBaseDir } = await seededSnapshot();
    const Client = snapshotClientFor('Docker');
    const client = new Client({ workspaceBaseDir, snapshot });
    const failure = new ModelTimeoutError({ timeoutMs: 1000 });
    const agent = new SandboxAgent({
      name: 'Worker',
      model: new ScriptedModel([
        [functionCall('work', {}, { callId: 'work' })],
        { type: 'error', error: failure },
      ]),
      tools: [
        tool({
          name: 'work',
          description: 'Do work',
          parameters: z.object({}),
          execute: async () => 'done',
        }),
      ],
    });
    const save = vi
      .spyOn(snapshot.store, 'save')
      .mockRejectedValueOnce(new Error('Save failed'));
    failDockerRemoval();
    const result = await run(agent, 'Go', {
      sandbox: { client },
      stream: true,
    });
    await expectRunAndShutdownFailures(result.completed, failure);
    expect(save).toHaveBeenCalledOnce();
    expect(await snapshot.store.load(snapshot)).toEqual(original);
  });

  it('does not publish an approval when mandatory Docker shutdown fails', async () => {
    const { snapshot, original, workspaceBaseDir } = await seededSnapshot();
    const Client = snapshotClientFor('Docker');
    const client = new Client({ workspaceBaseDir, snapshot });
    const save = vi.spyOn(snapshot.store, 'save');
    const session = new MemorySession();
    const { agent } = sandboxConfirmation(
      new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'approval' })],
      ]),
    );
    const dispose = vi.fn(async () => {});
    agent.tools.push(
      computerTool({
        computer: { create: async () => new FakeComputer(), dispose },
      }),
    );
    failDockerRemoval();
    await expect(
      run(agent, 'Go', { session, sandbox: { client } }),
    ).rejects.toThrow(/daemon unavailable/);
    expect(await session.getItems()).toEqual([]);
    expect(await snapshot.store.load(snapshot)).toEqual(original);
    expect(save).toHaveBeenCalledOnce();
    expect(
      await snapshot.store.exists({ id: save.mock.calls[0]![0].id! }),
    ).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'retains a failed streamed approval only if the Session can reconcile it (recoverable=%s)',
    async (recoverable) => {
      const { client, snapshot, original, workspaceBaseDir } =
        await seededSnapshot();
      const save = vi.spyOn(snapshot.store, 'save');
      const session = new MemorySession();
      const failure = new Error('Append failed');
      vi.spyOn(session, 'addItems').mockRejectedValueOnce(failure);
      const { agent } = sandboxConfirmation(
        new ScriptedModel([
          modelResponder(() => {
            if (!recoverable)
              vi.spyOn(session, 'getItems').mockRejectedValue(
                new Error('History unavailable'),
              );
            return {
              usage: new Usage(),
              output: [functionCall('confirm', {}, { callId: 'approval' })],
            };
          }),
          [fakeModelMessage('done')],
        ]),
      );
      const options = { session, sandbox: { client } };
      const pause = await run(agent, 'Go', { ...options, stream: true });
      await expect(pause.completed).rejects.toBe(failure);
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      // An unconfirmed append must be reconciled with the original live state.
      const id = save.mock.calls[0]![0].id!;
      if (!recoverable) {
        expect(await snapshot.store.exists({ id })).toBe(false);
        expect(await readdir(workspaceBaseDir)).toEqual([]);
        await expect(run(agent, pause.state, options)).rejects.toThrow(
          'Cannot verify Session history',
        );
        return;
      }
      expect(await snapshot.store.exists({ id })).toBe(true);
      pause.state.approve(pause.interruptions[0]!);
      expect((await run(agent, pause.state, options)).finalOutput).toBe('done');
      expect(await snapshot.store.exists({ id })).toBe(false);
    },
  );

  it.each([true, false])(
    'reconciles a rejected fresh approval with the original Session (committed=%s)',
    async (committed) => {
      const { client, snapshot, original } = await seededSnapshot(true);
      const session = new MemorySession();
      const failure = new Error('Lost approval acknowledgement');
      const append = session.addItems.bind(session);
      vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
        if (committed) await append(items);
        throw failure;
      });
      const { agent, execute } = sandboxConfirmation(
        new ScriptedModel([
          [functionCall('confirm', {}, { callId: 'approval' })],
          [fakeModelMessage('done')],
        ]),
      );
      const save = vi.spyOn(snapshot.store, 'save');
      const options = { session, sandbox: { client } };
      const error = await run(agent, 'Go', options).catch(
        (error: unknown) => error,
      );
      expect(await session.getItems()).toHaveLength(committed ? 2 : 0);
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      expect(error).toBeInstanceOf(SystemError);
      const failureWithState = error as SystemError;
      expect(failureWithState.cause).toBe(failure);
      const state = failureWithState.state as RunState<unknown, typeof agent>;
      expect(() => state.toString()).toThrow(/original RunState/);
      const id = save.mock.calls[0]![0].id!;
      expect(id).not.toBe(snapshot.id);
      expect(await snapshot.store.exists({ id })).toBe(true);
      state.approve(state.getInterruptions()[0]!);
      await expect(
        run(agent, state, { ...options, session: new MemorySession() }),
      ).rejects.toThrow(/same local Session/);
      expect(execute).not.toHaveBeenCalled();
      expect((await run(agent, state, options)).finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledOnce();
      expect((await session.getItems()).map((item) => item.type)).toEqual([
        'message',
        'function_call',
        'function_call_result',
        'message',
      ]);
      expect(await snapshot.store.exists({ id })).toBe(false);
    },
  );

  it('stops approval recovery when a peer saves during the Session read', async () => {
    const { client, snapshot, original } = await seededSnapshot();
    const session = new MemorySession();
    // Start the peer before the approval is pending, then hold its response.
    const started = createSandboxBarrier(2);
    const publish = createSandboxBarrier(2);
    const peer = new Agent({
      name: 'Peer',
      model: new ScriptedModel([
        modelResponder(async () => {
          await started();
          await publish();
          return {
            output: [fakeModelMessage('Peer reply')],
            usage: new Usage(),
          };
        }),
      ]),
    });
    const publisher = run(peer, 'Peer input', { session });
    await started();
    const { agent, execute } = sandboxConfirmation(
      new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'approval' })],
        [fakeModelMessage('done')],
      ]),
    );
    vi.spyOn(session, 'addItems').mockRejectedValueOnce(
      new Error('Append failed'),
    );
    const options = { session, sandbox: { client } };
    const error = await run(agent, 'Go', options).catch(
      (error: unknown) => error,
    );
    const state = (error as SystemError).state as RunState<
      unknown,
      typeof agent
    >;
    state.approve(state.getInterruptions()[0]!);
    const read = session.getItems.bind(session);
    vi.spyOn(session, 'getItems').mockImplementationOnce(async (limit) => {
      const stale = await read(limit);
      await publish();
      await publisher;
      return stale;
    });
    await expect(run(agent, state, options)).rejects.toThrow(
      /Session history changed/,
    );
    await expect(run(agent, state, options)).rejects.toThrow(
      /Session history changed/,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(await session.getItems()).toMatchObject([
      { content: 'Peer input' },
      { role: 'assistant', content: [{ text: 'Peer reply' }] },
    ]);
    expect(await snapshot.store.load(snapshot)).toEqual(original);
  });

  it.each(['append', 'compaction'] as const)(
    'recovers a fresh approval after Session commit when cancelled during %s',
    async (phase) => {
      const { client, snapshot, original } = await seededSnapshot(true);
      const session = new MemorySession();
      const controller = new AbortController();
      const reason = new Error('Cancelled after append');
      if (phase === 'append') {
        const append = session.addItems.bind(session);
        vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
          await append(items);
          controller.abort(reason);
        });
      } else {
        // The append and compaction both resolve before the final cancellation check.
        Object.assign(session, {
          runCompaction: async () => controller.abort(reason),
        });
      }
      const { agent, execute } = sandboxConfirmation(
        new ScriptedModel([
          [functionCall('confirm', {}, { callId: 'approval' })],
          [fakeModelMessage('done')],
        ]),
      );
      const options = {
        session,
        sandbox: { client },
        cooperativeCancellation: true,
      };
      const error = await run(agent, 'Go', {
        ...options,
        signal: controller.signal,
      }).catch((error: unknown) => error);
      expect(await session.getItems()).toMatchObject([
        { content: 'Go' },
        { type: 'function_call', callId: 'approval' },
      ]);
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      expect(error).toBeInstanceOf(SystemError);
      const failure = error as SystemError;
      expect(failure.cause).toBe(reason);
      const serialized = failure.state!.toString();
      const id = JSON.parse(serialized).sandbox.sessionState.snapshot.id;
      expect(id).not.toBe(snapshot.id);
      expect(await snapshot.store.exists({ id })).toBe(true);
      const restored = await RunState.fromString(agent, serialized);
      restored.approve(restored.getInterruptions()[0]!);
      expect((await run(agent, restored, options)).finalOutput).toBe('done');
      expect(execute).toHaveBeenCalledOnce();
      expect((await session.getItems()).map((item) => item.type)).toEqual([
        'message',
        'function_call',
        'function_call_result',
        'message',
      ]);
      expect(await snapshot.store.exists({ id })).toBe(false);
    },
  );

  it.each([false, true])(
    'persists a fresh named approval once and resumes it (stream=%s)',
    async (stream) => {
      const { client, snapshot, original } = await seededSnapshot();
      const session = new MemorySession();
      const append = vi.spyOn(session, 'addItems');
      const { agent } = sandboxConfirmation(
        new ScriptedModel([
          [functionCall('confirm', {}, { callId: 'approval' })],
          [fakeModelMessage('done')],
        ]),
      );
      const options = { session, sandbox: { client } };
      const pause = stream
        ? await run(agent, 'Go', { ...options, stream: true })
        : await run(agent, 'Go', options);
      if ('completed' in pause) await pause.completed;
      expect(append).toHaveBeenCalledOnce();
      expect(await snapshot.store.load(snapshot)).toEqual(original);
      const id = JSON.parse(pause.state.toString()).sandbox.sessionState
        .snapshot.id;
      expect(id).not.toBe(snapshot.id);
      expect(await snapshot.store.exists({ id })).toBe(true);
      const restored = await RunState.fromString(agent, pause.state.toString());
      restored.approve(restored.getInterruptions()[0]!);
      expect((await run(agent, restored, options)).finalOutput).toBe('done');
      expect(await snapshot.store.load(snapshot)).not.toEqual(original);
      expect(await snapshot.store.exists({ id })).toBe(false);
    },
  );

  it('replaces a named client snapshot without loading it on a fresh run', async () => {
    const root = await sandboxSnapshotRoot();
    const store = new InMemoryRemoteSnapshotStore();
    const load = vi.spyOn(store, 'load');
    const snapshot = { type: 'remote' as const, store, id: 'project' };
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: root,
      snapshot,
    });
    const runner = new Runner({ tracingDisabled: true });
    const agent = new SandboxAgent({
      name: 'Worker',
      model: new ScriptedModel([
        [fakeModelMessage('done')],
        [fakeModelMessage('done')],
      ]),
    });

    for (const name of ['old.txt', 'new.txt']) {
      const manifest = new Manifest({
        entries: { [name]: file({ content: name }) },
      });
      await runner.run(agent, 'Hello', { sandbox: { client, manifest } });
      expect(await store.exists({ id: snapshot.id })).toBe(true);
    }
    expect(load).not.toHaveBeenCalled();

    const restored = await client.create({
      snapshot: { ...snapshot, restoreOnCreate: true },
    });
    try {
      expect(await restored.pathExists('old.txt')).toBe(false);
      expect(await restored.pathExists('new.txt')).toBe(true);
    } finally {
      await restored.close();
    }
  });

  it('honors per-run snapshot options over the UnixLocal client default', async () => {
    const root = await sandboxSnapshotRoot();
    const store = new InMemoryRemoteSnapshotStore();
    const save = vi.spyOn(store, 'save');
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: root,
      snapshot: { type: 'remote', store },
    });
    const agent = new SandboxAgent({
      name: 'Worker',
      model: new ScriptedModel([[fakeModelMessage('done')]]),
    });
    await run(agent, 'Hello', {
      sandbox: { client, options: { snapshot: { type: 'noop' } } },
    });
    expect(save).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'local'))).toBe(false);
  });

  it('injects a default local snapshot only for clients that opt in', async () => {
    const defaultSnapshotClient = new DefaultSnapshotFakeSandboxClient();
    const plainClient = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
        modelResponse({
          output: [fakeModelMessage('sandbox done again')],
          usage: new Usage(),
        }),
      ]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client: defaultSnapshotClient,
      },
    });
    await run(sandboxAgent, 'Hello again', {
      sandbox: {
        client: plainClient,
      },
    });

    expect(defaultSnapshotClient.createCalls[0]?.snapshot).toEqual({
      type: 'local',
    });
    expect(plainClient.createCalls[0]?.snapshot).toBeUndefined();
  });

  it('does not replace an explicit snapshot for default snapshot clients', async () => {
    const client = new DefaultSnapshotFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
        snapshot: {
          type: 'noop',
        },
      },
    });

    expect(client.createCalls[0]?.snapshot).toEqual({
      type: 'noop',
    });
  });

  it('injects runAs users into created session manifests', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      defaultManifest: new Manifest({ root: '/workspace' }),
      runAs: { name: ' sandbox-user ' },
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(client.createCalls).toHaveLength(1);
    expect(client.createCalls[0]?.manifest.users).toEqual([
      { name: 'sandbox-user' },
    ]);
  });

  it('preserves exact mount credential opt-ins while injecting runAs users', async () => {
    const client = new FakeSandboxClient();
    const manifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'current-access-key',
          secretAccessKey: 'current-secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      defaultManifest: manifest,
      runAs: 'sandbox-user',
    });

    await run(sandboxAgent, 'Hello', { sandbox: { client } });

    expect(client.createCalls).toHaveLength(1);
    expect(client.createCalls[0]?.manifest.users).toEqual([
      { name: 'sandbox-user' },
    ]);
  });

  it.each([
    {
      label: 'explicit credentials',
      manifest: new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
      }),
      error: /model-controlled sandbox/u,
    },
    {
      label: 'ambient credentials',
      manifest: new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
        environment: {
          AWS_ACCESS_KEY_ID: 'ambient-access-key',
          AWS_SECRET_ACCESS_KEY: 'ambient-secret-key',
        },
      }),
      error: /model-controlled sandbox/u,
    },
    {
      label: 'credential-file environment',
      manifest: new Manifest({
        entries: {
          'gcp.json': file({ content: 'GCP_FILE_SECRET_SENTINEL' }),
          remote: {
            type: 'gcs_mount' as const,
            bucket: 'private',
            mountStrategy: inContainerMountStrategy(),
          },
        },
        environment: {
          GOOGLE_APPLICATION_CREDENTIALS: async () => '/workspace/gcp.json',
        },
      }).withInContainerMountCredentialExposureAcknowledged('remote'),
      error: /serialized manifest entry/u,
    },
  ])(
    'rejects $label before invoking a custom sandbox client',
    async ({ manifest, error }) => {
      const create = vi.fn();
      const client: SandboxClient = {
        backendId: 'custom-sandbox',
        create,
      };
      const sandboxAgent = new SandboxAgent({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: manifest,
      });

      await expect(
        run(sandboxAgent, 'Hello', { sandbox: { client } }),
      ).rejects.toThrow(error);
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('rejects explicit non-resumable state before resolving trusted secrets', async () => {
    let resolveCalls = 0;

    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        environment: {
          TOKEN: {
            value: '',
            resolve: async () => {
              resolveCalls += 1;
              return 'TRUSTED_SECRET_SENTINEL';
            },
            ephemeral: true,
          },
        },
      }),
    });
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        sessionState: {
          manifest: new Manifest(),
          sessionId: 'persisted',
          [NON_RESUMABLE_MOUNT_AUTHORITY_KEY]: true,
        },
      },
      runState,
    });

    await expect(
      manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] }),
    ).rejects.toThrow(/non-resumable mount authority/u);
    expect(resolveCalls).toBe(0);
    expect(client.resumeCalls).toHaveLength(0);
  });

  it('validates explicit Docker network policy before resolving trusted environment', async () => {
    let resolveCalls = 0;
    const client = new DockerSandboxClient({ networkMode: 'none' });
    const resume = vi
      .spyOn(client, 'resume')
      .mockRejectedValue(new Error('resume should not be called'));
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        environment: {
          TOKEN: {
            value: '',
            resolve: async () => {
              resolveCalls += 1;
              return 'TRUSTED_SECRET_SENTINEL';
            },
            ephemeral: true,
          },
        },
      }),
    });
    const sessionState: DockerSandboxSessionState = {
      manifest: new Manifest(),
      workspaceRootPath: '/tmp/docker-sandbox',
      workspaceRootOwned: false,
      environment: {},
      snapshotSpec: null,
      snapshot: null,
      containerId: 'container-1',
      image: 'python:3.14-slim',
      configuredExposedPorts: [8080],
    };
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client, sessionState },
      runState,
    });

    await expect(
      manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] }),
    ).rejects.toThrow(
      'DockerSandboxClient exposedPorts cannot be used when networkMode is "none".',
    );
    expect(resolveCalls).toBe(0);
    expect(resume).not.toHaveBeenCalled();
  });

  it('validates RunState Docker network policy before resolving trusted environment', async () => {
    let resolveCalls = 0;
    const client = new DockerSandboxClient({ networkMode: 'none' });
    const resume = vi
      .spyOn(client, 'resume')
      .mockRejectedValue(new Error('resume should not be called'));
    const trustedManifest = new Manifest({
      environment: {
        TOKEN: {
          value: '',
          resolve: async () => {
            resolveCalls += 1;
            return 'TRUSTED_SECRET_SENTINEL';
          },
          ephemeral: true,
        },
      },
    });
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: trustedManifest,
    });
    const sessionState: DockerSandboxSessionState = {
      manifest: new Manifest(),
      workspaceRootPath: '/tmp/docker-sandbox',
      workspaceRootOwned: false,
      environment: {},
      snapshotSpec: null,
      snapshot: null,
      containerId: 'container-1',
      image: 'python:3.14-slim',
      configuredExposedPorts: [],
    };
    const envelope = toSessionStateEnvelope(client.backendId, sessionState, {
      workspaceRootPath: sessionState.workspaceRootPath,
      workspaceRootOwned: sessionState.workspaceRootOwned,
      environment: {},
      snapshotSpec: null,
      snapshot: null,
      image: sessionState.image,
      containerId: sessionState.containerId,
      configuredExposedPorts: [],
      dockerVolumeNames: [],
    });
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    runState._sandbox = {
      backendId: client.backendId,
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: envelope,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: client.backendId,
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: envelope,
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client, options: { exposedPorts: [8080] } },
      runState,
    });

    await expect(
      manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] }),
    ).rejects.toThrow(
      'DockerSandboxClient exposedPorts cannot be used when networkMode is "none".',
    );
    expect(resolveCalls).toBe(0);
    expect(resume).not.toHaveBeenCalled();
  });

  it('serializes sandbox session state and resumes it on the next run', async () => {
    const client = new ManifestSerializingFakeSandboxClient();
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('turn one')],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('turn two')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      defaultManifest: new Manifest({
        root: '/workspace',
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: process.cwd(),
            readOnly: true,
          },
        ],
      }),
    });
    const runner = new Runner();

    const firstResult = await runner.run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(firstResult.finalOutput).toBe('turn one');
    expect(firstResult.state._sandbox).toMatchObject({
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: {
        version: SANDBOX_SESSION_STATE_VERSION,
        backendId: 'fake-sandbox',
        workspaceReady: true,
        providerState: {
          sessionId: 'session-1',
          __openaiAgentsRedactedHostPathGrantPaths: ['/mnt/shared-data'],
        },
      },
      sessionsByAgent: {
        SandboxWorker: {
          currentAgentName: 'SandboxWorker',
          sessionState: {
            providerState: {
              sessionId: 'session-1',
              __openaiAgentsRedactedHostPathGrantPaths: ['/mnt/shared-data'],
            },
          },
        },
      },
    });
    expect(client.createCalls).toHaveLength(1);
    expect(firstResult.state.toString()).not.toContain('hostPath');
    expect(client.serializedOptions).toEqual([
      {
        preserveOwnedSession: false,
        reuseLiveSession: true,
        willCloseAfterSerialize: true,
      },
    ]);

    const serializedEntry = firstResult.state._sandbox?.sessionsByAgent
      .SandboxWorker as SerializedSandboxSessionEntry;
    const markerlessEntry = structuredClone(serializedEntry);
    delete markerlessEntry.sessionState.providerState
      .__openaiAgentsRedactedHostPathGrantPaths;
    await expect(
      deserializeSandboxSessionStateEntry(
        client,
        markerlessEntry,
        new Manifest({ root: '/workspace' }),
      ),
    ).rejects.toThrow(
      'Sandbox session state contains path grants that are not present in the current trusted manifest: /mnt/shared-data.',
    );

    const resumedState = await RunState.fromString(
      sandboxAgent,
      firstResult.state.toString(),
    );
    resumedState._currentStep = undefined;
    const secondResult = await runner.run(sandboxAgent, resumedState, {
      sandbox: {
        client,
        archiveLimits: {
          maxInputBytes: 10,
          maxExtractedBytes: 20,
          maxMembers: 30,
        },
      },
    });

    expect(secondResult.finalOutput).toBe('turn two');
    expect(client.createCalls).toHaveLength(1);
    expect(client.resumeCalls).toMatchObject([
      {
        state: {
          manifest: {
            extraPathGrants: [
              {
                path: '/mnt/shared-data',
                hostPath: process.cwd(),
                readOnly: true,
              },
            ],
          },
        },
        archiveLimits: {
          maxInputBytes: 10,
          maxExtractedBytes: 20,
          maxMembers: 30,
        },
      },
    ]);
  });

  it.each([false, true])(
    'restores trusted path grants before client-owned resume (failure: %s)',
    async (fails) => {
      const trusted = new Manifest({
        extraPathGrants: [
          { path: '/mnt/shared-data', hostPath: process.cwd(), readOnly: true },
        ],
      });
      const persisted = new BrandedClientPreparedFakeSandboxState(
        'explicit-session',
        new Manifest({
          extraPathGrants: [
            {
              path: '/mnt/shared-data',
              hostPath: '/untrusted',
              readOnly: false,
            },
          ],
        }),
      );
      const original = persisted.manifest;
      class InspectingClient extends ClientEnvironmentPreparingFakeSandboxClient {
        override async resume(
          state: FakeSandboxSessionState,
          options: SandboxClientResumeOptions<SandboxClientOptions> = {},
        ) {
          expect(state).toBe(persisted);
          expect(state).toBeInstanceOf(BrandedClientPreparedFakeSandboxState);
          expect(state.manifest.extraPathGrants).toEqual(
            trusted.extraPathGrants,
          );
          if (fails) throw new Error('synthetic resume failure');
          return await super.resume(state, options);
        }
      }
      const client = new InspectingClient();
      const agent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: trusted,
      });
      const state = new RunState(new RunContext(), 'Hello', agent, 1);
      const manager = new SandboxRuntimeManager({
        startingAgent: agent,
        sandboxConfig: { client, sessionState: persisted },
        runState: state,
      });
      if (fails) {
        await expect(
          manager.prepareAgent({ currentAgent: agent, turnInput: [] }),
        ).rejects.toThrow('synthetic resume failure');
        expect(persisted.manifest).toBe(original);
      } else {
        await manager.prepareAgent({ currentAgent: agent, turnInput: [] });
      }
      await manager.cleanup(state);
    },
  );

  it.each([false, true])(
    'keeps resume authority binding outside active inspections (distinct state: %s)',
    async (distinctState) => {
      const trusted = new Manifest({
        remoteMountCommandAllowlist: ['trusted-command'],
      });
      const input = new BrandedClientPreparedFakeSandboxState(
        'input',
        new Manifest(),
      );
      const returned = distinctState
        ? new BrandedClientPreparedFakeSandboxState('returned', new Manifest())
        : input;
      let resumeStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        resumeStarted = resolve;
      });
      let releaseResume!: () => void;
      const resumeGate = new Promise<void>((resolve) => {
        releaseResume = resolve;
      });
      class PausingClient extends ClientEnvironmentPreparingFakeSandboxClient {
        override async resume() {
          resumeStarted();
          await resumeGate;
          return this.makeSession(returned);
        }
      }
      const client = new PausingClient();
      const agent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: trusted,
      });
      const state = new RunState(new RunContext(), 'Hello', agent, 1);
      const manager = new SandboxRuntimeManager({
        startingAgent: agent,
        sandboxConfig: { client, sessionState: input },
        runState: state,
      });
      const preparing = manager.prepareAgent({
        currentAgent: agent,
        turnInput: [],
      });
      await started;
      let inspectionStarted!: () => void;
      const inspecting = new Promise<void>((resolve) => {
        inspectionStarted = resolve;
      });
      let releaseInspection!: () => void;
      const inspectionGate = new Promise<void>((resolve) => {
        releaseInspection = resolve;
      });
      let observedManifest!: Manifest;
      const inspection = withExclusiveSandboxStateInspection(
        returned,
        async () => {
          observedManifest = returned.manifest;
          inspectionStarted();
          await inspectionGate;
        },
      );
      releaseResume();
      await inspecting;
      try {
        // Drain the provider and tracing continuations while inspection stays held.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(returned.manifest).toBe(observedManifest);
        if (!distinctState) {
          expect(observedManifest.remoteMountCommandAllowlist).toEqual([
            'trusted-command',
          ]);
        }
      } finally {
        releaseInspection();
        await inspection;
        await preparing;
        await manager.cleanup(state);
      }
      expect(returned.manifest.remoteMountCommandAllowlist).toEqual([
        'trusted-command',
      ]);
    },
  );

  it('rebinds explicit session state path grants without consuming their redaction metadata', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: process.cwd(),
            readOnly: true,
          },
        ],
      }),
    });
    const sessionState: FakeSandboxSessionState = {
      manifest: new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            readOnly: true,
          },
        ],
      }),
      sessionId: 'persisted',
      __openaiAgentsRedactedHostPathGrantPaths: ['/mnt/shared-data'],
    };
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        sessionState,
      },
      runState,
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });

    expect(client.resumeCalls).toMatchObject([
      {
        state: {
          manifest: {
            extraPathGrants: [
              {
                path: '/mnt/shared-data',
                hostPath: process.cwd(),
                readOnly: true,
              },
            ],
          },
        },
      },
    ]);
    expect(
      client.resumeCalls[0]?.state.__openaiAgentsRedactedHostPathGrantPaths,
    ).toBeUndefined();
    expect(sessionState.manifest.extraPathGrants).toEqual([
      {
        path: '/mnt/shared-data',
        readOnly: true,
      },
    ]);
    expect(sessionState.__openaiAgentsRedactedHostPathGrantPaths).toEqual([
      '/mnt/shared-data',
    ]);

    await manager.cleanup(runState);
  });

  it('rejects redacted explicit session state with unknowable live mount authority', async () => {
    const client = new FakeSandboxClient();
    const trustedManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'trusted-access-key',
          secretAccessKey: 'trusted-secret-key',
          mountStrategy: { type: 'modal_cloud_bucket' },
        }),
      },
    });
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: trustedManifest,
    });
    const sessionState: FakeSandboxSessionState = {
      manifest: new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            mountStrategy: { type: 'modal_cloud_bucket' },
          }),
        },
      }),
      sessionId: 'persisted',
      __openaiAgentsRedactedMountCredentialPaths: ['remote'],
    };
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        sessionState,
      },
      runState,
    });

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      }),
    ).rejects.toThrow(/does not match the current trusted manifest/u);
    expect(client.resumeCalls).toHaveLength(0);
  });

  it('rejects invalid explicit state before replacing a preserved live session', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client, manifest: new Manifest() },
      runState,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });
    await firstManager.cleanup(runState, { preserveOwnedSessions: true });

    const trustedManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'trusted-access-key',
          secretAccessKey: 'trusted-secret-key',
          mountStrategy: { type: 'modal_cloud_bucket' },
        }),
      },
    });
    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        manifest: trustedManifest,
        sessionState: {
          manifest: new Manifest({
            entries: {
              remote: s3Mount({
                bucket: 'private',
                accessKeyId: 'stale-access-key',
                secretAccessKey: 'stale-secret-key',
                mountStrategy: { type: 'modal_cloud_bucket' },
              }),
            },
          }),
          sessionId: 'persisted',
        },
      },
      runState,
    });

    await expect(
      secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      }),
    ).rejects.toThrow(/does not match the current trusted manifest/u);
    expect(client.createdSessions).toHaveLength(1);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.closeCalls).toHaveLength(0);
  });

  it('keeps failed explicit-state replacements rejected until every handle closes', async () => {
    class RetryableExplicitReplacementClient extends ClientEnvironmentPreparingFakeSandboxClient {
      override readonly backendId = 'docker';
      readonly closeAttempts: string[] = [];
      private nextHandleId = 1;

      override makeSession(
        state: FakeSandboxSessionState,
      ): SandboxSessionLike<FakeSandboxSessionState> {
        const session = super.makeSession(state);
        const close = session.close!.bind(session);
        const handleId = `handle-${this.nextHandleId++}`;
        let closeAttempt = 0;
        return {
          ...session,
          close: async () => {
            closeAttempt += 1;
            this.closeAttempts.push(handleId);
            const failuresBeforeSuccess =
              handleId === 'handle-1' ? 1 : handleId === 'handle-2' ? 2 : 0;
            if (closeAttempt <= failuresBeforeSuccess) {
              throw new Error(`cleanup failed for ${handleId}`);
            }
            await close();
          },
        };
      }
    }

    const client = new RetryableExplicitReplacementClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ environment: { TOKEN: 'current' } }),
    });
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client },
      runState,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });
    await firstManager.cleanup(runState, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        sessionState: {
          manifest: new Manifest({ environment: { TOKEN: 'persisted' } }),
          sessionId: 'explicit-session',
        },
      },
      runState,
    });
    await expect(
      secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      }),
    ).rejects.toThrow(
      'Failed to close the rejected live sandbox session and its replacement.',
    );
    await expect(
      secondManager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      }),
    ).rejects.toThrow('cleanup failed for handle-2');

    const secondManagerInternals = secondManager as unknown as {
      sessionsByAgentKey: Map<
        string,
        SandboxSessionLike<FakeSandboxSessionState>
      >;
    };
    expect(secondManagerInternals.sessionsByAgentKey.size).toBe(0);
    expect(client.resumeCalls).toHaveLength(2);

    await secondManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });

    expect(
      secondManagerInternals.sessionsByAgentKey.get(sandboxAgent.name),
    ).toBe(client.resumedSessions[2]);
    expect(client.resumeCalls).toHaveLength(3);
    expect(client.closeAttempts).toEqual([
      'handle-1',
      'handle-2',
      'handle-1',
      'handle-2',
      'handle-3',
      'handle-2',
    ]);
    await secondManager.cleanup(runState);
  });

  it.each([
    ['removed', undefined, undefined],
    ['rotated', 'current-access-key', 'current-secret-key'],
  ])(
    'rejects explicit session state when live mount authority is %s',
    async (_change, accessKeyId, secretAccessKey) => {
      const client = new FakeSandboxClient();
      const trustedManifest = new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            ...(accessKeyId ? { accessKeyId } : {}),
            ...(secretAccessKey ? { secretAccessKey } : {}),
            mountStrategy: { type: 'modal_cloud_bucket' },
          }),
        },
      });
      const staleManifest = new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            accessKeyId: 'stale-access-key',
            secretAccessKey: 'stale-secret-key',
            mountStrategy: { type: 'modal_cloud_bucket' },
          }),
        },
      });
      const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: trustedManifest,
      });
      const runState = new RunState<
        unknown,
        SandboxAgent<unknown, AgentOutputType>
      >(new RunContext(), 'Hello', sandboxAgent, 1);
      const manager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent,
        sandboxConfig: {
          client,
          sessionState: {
            manifest: staleManifest,
            sessionId: 'persisted',
          },
        },
        runState,
      });

      await expect(
        manager.prepareAgent({
          currentAgent: sandboxAgent,
          turnInput: [],
        }),
      ).rejects.toThrow(/does not match the current trusted manifest/u);
      expect(client.resumeCalls).toHaveLength(0);
    },
  );

  it('refreshes trusted environment for explicit Docker session state', async () => {
    const client = new FakeSandboxClient();
    Object.defineProperty(client, 'backendId', { value: 'docker' });
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        environment: {
          SECRET_ENV: {
            value: '',
            resolve: () => 'refreshed-secret',
            ephemeral: true,
          },
        },
      }),
    });
    const sessionState: FakeSandboxSessionState = {
      manifest: new Manifest(),
      sessionId: 'persisted',
      environment: {
        PROVIDER_ENV: 'provider-value',
      },
    };
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        sessionState,
      },
      runState,
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });

    expect(client.resumeCalls[0]?.state.environment).toEqual({
      SECRET_ENV: 'refreshed-secret',
    });
    expect(
      client.resumeCalls[0]?.state.manifest.environment.SECRET_ENV,
    ).toEqual(
      expect.objectContaining({
        ephemeral: true,
      }),
    );
    expect(sessionState.environment).toEqual({
      PROVIDER_ENV: 'provider-value',
    });

    await manager.cleanup(runState);
  });

  it('rejects explicit Docker session state when trusted environment removes a key', async () => {
    const client = new FakeSandboxClient();
    Object.defineProperty(client, 'backendId', { value: 'docker' });
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const sessionState: FakeSandboxSessionState = {
      manifest: new Manifest({
        environment: {
          REVOKED_ENV: 'credential',
        },
      }),
      sessionId: 'persisted',
      environment: {
        REVOKED_ENV: 'credential',
      },
    };
    const runState = new RunState<
      unknown,
      SandboxAgent<unknown, AgentOutputType>
    >(new RunContext(), 'Hello', sandboxAgent, 1);
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
        sessionState,
        manifest: new Manifest(),
      },
      runState,
    });

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      }),
    ).rejects.toThrow(
      'Docker sandbox session state cannot be resumed because the current trusted manifest removes an environment variable.',
    );
    expect(client.resumeCalls).toHaveLength(0);
  });

  it('sanitizes manifest data in serialized sandbox state envelopes', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      defaultManifest: new Manifest({
        entries: {
          'keep.txt': {
            type: 'file',
            content: 'keep\n',
          },
          'tmp.txt': {
            type: 'file',
            content: 'tmp\n',
            ephemeral: true,
          },
          dir: {
            type: 'dir',
            children: {
              'nested.tmp': {
                type: 'file',
                content: 'nested\n',
                ephemeral: true,
              },
            },
          },
          mounted: {
            type: 's3_mount',
            bucket: 'bucket',
          },
        },
        environment: {
          KEEP_ENV: 'keep',
          SECRET_ENV: {
            value: 'secret',
            ephemeral: true,
          },
        },
      }),
    });

    const result = await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });
    const manifest = result.state._sandbox?.sessionState.manifest as {
      entries: Record<string, any>;
      environment: Record<string, unknown>;
    };

    expect(manifest.entries).toHaveProperty('keep.txt');
    expect(manifest.entries).toHaveProperty('dir');
    expect(manifest.entries).toHaveProperty('mounted');
    expect(manifest.entries.mounted).toMatchObject({
      type: 's3_mount',
      bucket: 'bucket',
      ephemeral: true,
    });
    expect(manifest.entries).not.toHaveProperty('tmp.txt');
    expect(manifest.entries.dir.children).not.toHaveProperty('nested.tmp');
    expect(manifest.environment).toEqual({
      KEEP_ENV: {
        value: 'keep',
      },
    });
    expect(result.state.toString()).not.toContain('secret');
    expect(result.state.toString()).not.toContain('tmp\\n');
    expect(result.state.toString()).not.toContain('nested\\n');
  });

  it('does not serialize runtime environment overrides in sandbox state envelopes', async () => {
    class RuntimeEnvironmentFakeSandboxClient extends FakeSandboxClient {
      override async serializeSessionState(
        state: FakeSandboxSessionState,
      ): Promise<Record<string, unknown>> {
        state.environment = {
          KEEP_ENV: 'runtime-keep',
          RUNTIME_ENV: 'runtime-only',
          SECRET_ENV: 'runtime-secret',
        };
        return await super.serializeSessionState(state);
      }
    }

    const client = new RuntimeEnvironmentFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      defaultManifest: new Manifest({
        environment: {
          KEEP_ENV: 'manifest-default',
          SECRET_ENV: {
            value: 'secret-default',
            ephemeral: true,
          },
        },
      }),
    });

    const result = await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });
    const manifest = result.state._sandbox?.sessionState.manifest as {
      environment: Record<string, unknown>;
    };

    expect(manifest.environment).toEqual({
      KEEP_ENV: {
        value: 'manifest-default',
      },
    });
    expect(result.state.toString()).not.toContain('runtime-keep');
    expect(result.state.toString()).not.toContain('runtime-only');
    expect(result.state.toString()).not.toContain('runtime-secret');
    expect(result.state.toString()).not.toContain('secret-default');
  });

  it('restores interrupted processed responses with sandbox-injected tools', async () => {
    const client = new FakeSandboxClient();
    let approvedToolCalls = 0;
    const needsApprovalTool = tool({
      name: 'needs_approval',
      description: 'Needs approval.',
      parameters: z.object({}),
      needsApproval: true,
      execute: async () => {
        approvedToolCalls += 1;
        return 'approved';
      },
    });
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [
          {
            type: 'function_call',
            id: 'fc_exec',
            callId: 'call_exec',
            name: 'exec_command',
            status: 'completed',
            arguments: '{"cmd":"echo hi"}',
          } satisfies protocol.FunctionCallItem,
          {
            type: 'function_call',
            id: 'fc_approval',
            callId: 'call_approval',
            name: 'needs_approval',
            status: 'completed',
            arguments: '{}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      tools: [needsApprovalTool],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const runner = new Runner();

    const firstResult = await runner.run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(firstResult.interruptions).toHaveLength(1);
    expect(client.execCommandCalls).toHaveLength(1);

    const resumedState = await RunState.fromString(
      sandboxAgent,
      firstResult.state.toString(),
    );
    const [approval] = resumedState.getInterruptions();
    expect(approval?.toolName).toBe('needs_approval');
    resumedState.approve(approval!);

    const secondResult = await runner.run(sandboxAgent, resumedState, {
      sandbox: {
        client,
      },
    });

    expect(secondResult.finalOutput).toBe('done');
    expect(client.execCommandCalls).toHaveLength(1);
    expect(approvedToolCalls).toBe(1);
  });

  it('rejects serialized sandbox state when the client cannot resume', async () => {
    const client = new FakeSandboxClient();
    Object.defineProperty(client, 'resume', {
      value: undefined,
    });
    const sandboxModel = new RecordingModel([]);
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: sandboxModel,
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        root: '/workspace',
        sessionId: 'persisted',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'persisted',
          }),
        },
      },
    };

    await expect(
      new Runner().run(sandboxAgent, state, {
        sandbox: {
          client,
        },
      }),
    ).rejects.toThrow(
      'Sandbox client must implement resume() to restore sandbox session state.',
    );
    expect(client.createCalls).toHaveLength(0);
  });

  it('rejects unsupported serialized sandbox session state versions', async () => {
    const client = new FakeSandboxClient();
    const sandboxModel = new RecordingModel([]);
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: sandboxModel,
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const sessionState = fakeSandboxSessionStateEnvelope(
      {
        root: '/workspace',
        sessionId: 'persisted',
      },
      { version: 999 },
    ) as any;
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState,
        },
      },
    };

    await expect(
      new Runner().run(sandboxAgent, state, {
        sandbox: {
          client,
        },
      }),
    ).rejects.toThrow(
      `Sandbox session state version 999 is not supported. Please use version ${SANDBOX_SESSION_STATE_VERSION}.`,
    );
    expect(client.createCalls).toHaveLength(0);
    expect(client.resumeCalls).toHaveLength(0);
  });

  it('passes SDK envelope fields to provider-owned sandbox session deserializers', async () => {
    const client = new FakeSandboxClient();
    const deserializedStates: Record<string, unknown>[] = [];
    client.deserializeSessionState = async (state) => {
      deserializedStates.push(state);
      return {
        manifest: new Manifest(state.manifest as any),
        sessionId: String(state.sessionId),
        snapshot: state.snapshot as FakeSandboxSessionState['snapshot'],
        snapshotFingerprint:
          state.snapshotFingerprint as FakeSandboxSessionState['snapshotFingerprint'],
        snapshotFingerprintVersion:
          state.snapshotFingerprintVersion as FakeSandboxSessionState['snapshotFingerprintVersion'],
        sessionIdentity: 'forged-deserializer-identity',
        workspaceReady: state.workspaceReady as boolean,
        exposedPorts:
          state.exposedPorts as FakeSandboxSessionState['exposedPorts'],
      };
    };

    const state = await deserializeSandboxSessionStateEntry(
      client,
      {
        backendId: 'fake-sandbox',
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: fakeSandboxSessionStateEnvelope(
          {
            sessionId: 'persisted',
            sessionIdentity: 'forged-provider-identity',
          },
          {
            manifest: {
              version: 1,
              root: '/workspace',
              entries: {
                'README.md': { type: 'file', content: 'hello\n' },
              },
              environment: {},
              extraPathGrants: [
                {
                  path: '/mnt/shared-data',
                  hostPath: '/private/tmp/untrusted-data',
                  readOnly: false,
                },
              ],
            },
            snapshot: { provider: 'snapshot' },
            snapshotFingerprint: 'fingerprint',
            snapshotFingerprintVersion: '2',
            workspaceReady: false,
            exposedPorts: {
              '3000': { host: '127.0.0.1', port: 3000 },
            },
          },
        ),
      },
      new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: '/private/tmp/trusted-data',
            readOnly: true,
          },
        ],
      }),
    );

    expect(deserializedStates[0]).toMatchObject({
      sessionId: 'persisted',
      manifest: {
        root: '/workspace',
        entries: {
          'README.md': { type: 'file', content: 'hello\n' },
        },
      },
      snapshot: { provider: 'snapshot' },
      snapshotFingerprint: 'fingerprint',
      snapshotFingerprintVersion: '2',
      workspaceReady: false,
      exposedPorts: {
        '3000': { host: '127.0.0.1', port: 3000 },
      },
    });
    expect(deserializedStates[0]?.sessionIdentity).toBe(
      'forged-provider-identity',
    );
    expect(state?.workspaceReady).toBe(false);
    expect(
      (
        state as
          (SandboxSessionState & { sessionIdentity?: string }) | undefined
      )?.sessionIdentity,
    ).toBe('forged-deserializer-identity');
    expect(state?.exposedPorts).toEqual({
      '3000': { host: '127.0.0.1', port: 3000 },
    });
    expect(state?.manifest.extraPathGrants).toEqual([
      {
        path: '/mnt/shared-data',
        hostPath: '/private/tmp/trusted-data',
        readOnly: true,
      },
    ]);
  });

  it('normalizes the current trusted manifest before mount credential rebind', async () => {
    const client = new FakeSandboxClient();
    (client as SandboxClient).resolveTrustedManifestForResume = () =>
      new Manifest({
        root: '/provider/workspace',
        entries: {
          remote: s3Mount({
            bucket: 'private',
            accessKeyId: 'trusted-access-key',
            secretAccessKey: 'trusted-secret-key',
            mountPath: '/provider/workspace/data',
            mountStrategy: { type: 'modal_cloud_bucket' },
          }),
        },
      });
    const trustedManifest = new Manifest({
      root: '/workspace',
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'trusted-access-key',
          secretAccessKey: 'trusted-secret-key',
          mountPath: '/workspace/data',
          mountStrategy: { type: 'modal_cloud_bucket' },
        }),
      },
    });

    const state = await deserializeSandboxSessionStateEntry(
      client,
      {
        backendId: 'fake-sandbox',
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: fakeSandboxSessionStateEnvelope(
          {
            sessionId: 'persisted',
            __openaiAgentsRedactedMountCredentialPaths: ['remote'],
          },
          {
            manifest: {
              version: 1,
              root: '/provider/workspace',
              entries: {
                remote: s3Mount({
                  bucket: 'private',
                  mountPath: '/provider/workspace/data',
                  mountStrategy: { type: 'modal_cloud_bucket' },
                }),
              },
              environment: {},
            },
          },
        ),
      },
      trustedManifest,
    );

    expect(state?.manifest.root).toBe('/provider/workspace');
    expect(state?.manifest.entries.remote).toMatchObject({
      accessKeyId: 'trusted-access-key',
      secretAccessKey: 'trusted-secret-key',
      mountPath: '/provider/workspace/data',
    });
  });

  it('binds persisted environment references to the current trusted manifest before deserialization', async () => {
    class TestSecretReference extends EnvValueReference {
      static readonly type = 'test.runner_secret_ref';

      constructor(
        readonly key: string,
        private readonly resolveKey: (key: string) => string,
      ) {
        super();
      }

      override serialize(): Record<string, unknown> {
        return { key: this.key };
      }

      override async resolve(): Promise<string> {
        return this.resolveKey(this.key);
      }
    }

    const resolvedKeys: string[] = [];
    const resolveKey = (key: string) => {
      resolvedKeys.push(key);
      return `secret:${key}`;
    };
    const unregister = registerEnvValueReference(
      TestSecretReference,
      (payload) => new TestSecretReference(String(payload.key), resolveKey),
    );
    try {
      const client = new FakeSandboxClient();
      client.deserializeSessionState = async (providerState) => {
        const manifest = new Manifest(providerState.manifest as any);
        return {
          manifest,
          environment: await manifest.resolveEnvironment(),
          sessionId: String(providerState.sessionId),
        };
      };
      const trustedManifest = new Manifest({
        environment: {
          TOKEN: new TestSecretReference('trusted-key', resolveKey),
        },
      });

      const state = await deserializeSandboxSessionStateEntry(
        client,
        {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: fakeSandboxSessionStateEnvelope(
            { sessionId: 'persisted' },
            {
              manifest: {
                version: 1,
                root: '/workspace',
                entries: {},
                environment: {
                  TOKEN: {
                    type: TestSecretReference.type,
                    key: 'tampered-key',
                  },
                },
              },
            },
          ),
        },
        trustedManifest,
      );

      expect(resolvedKeys).toEqual(['trusted-key']);
      expect(state?.environment).toEqual({ TOKEN: 'secret:trusted-key' });
      expect(isEnvValueReference(state!.manifest.environment.TOKEN)).toBe(true);
    } finally {
      unregister();
    }
  });

  it('rejects persisted mount topology before resolving trusted environment references', async () => {
    let resolveCalls = 0;
    class ObservableSecretReference extends EnvValueReference {
      static readonly type = 'test.topology_order_secret_ref';

      constructor() {
        super();
      }

      override serialize(): Record<string, unknown> {
        return {};
      }

      override async resolve(): Promise<string> {
        resolveCalls += 1;
        return 'TRUSTED_SECRET_SENTINEL';
      }
    }

    const client = new FakeSandboxClient();
    client.deserializeSessionState = vi.fn(async (providerState) => {
      const manifest = new Manifest(providerState.manifest as any);
      await manifest.resolveEnvironment();
      return {
        manifest,
        sessionId: String(providerState.sessionId),
      };
    });
    const trustedManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'current',
          mountStrategy: { type: 'modal_cloud_bucket' },
        }),
      },
      environment: {
        TOKEN: new ObservableSecretReference(),
      },
    });

    await expect(
      deserializeSandboxSessionStateEntry(
        client,
        {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: fakeSandboxSessionStateEnvelope(
            { sessionId: 'persisted' },
            {
              manifest: serializeManifestRecord(
                new Manifest({
                  entries: {
                    remote: s3Mount({
                      bucket: 'stale',
                      mountStrategy: { type: 'modal_cloud_bucket' },
                    }),
                  },
                }),
              ),
            },
          ),
        },
        trustedManifest,
      ),
    ).rejects.toThrow(/configuration does not match/u);
    expect(resolveCalls).toBe(0);
    expect(client.deserializeSessionState).not.toHaveBeenCalled();
  });

  it('rejects non-resumable state before trusted resolution or provider deserialization', async () => {
    let resolveCalls = 0;
    class ObservableSecretReference extends EnvValueReference {
      static readonly type = 'test.non_resumable_order_secret_ref';

      constructor() {
        super();
      }

      override serialize(): Record<string, unknown> {
        return {};
      }

      override async resolve(): Promise<string> {
        resolveCalls += 1;
        return 'TRUSTED_SECRET_SENTINEL';
      }
    }

    const client = new FakeSandboxClient();
    client.deserializeSessionState = vi.fn(async () => ({
      manifest: new Manifest(),
      sessionId: 'persisted',
    }));
    const trustedManifest = new Manifest({
      environment: { TOKEN: new ObservableSecretReference() },
    });

    await expect(
      deserializeSandboxSessionStateEntry(
        client,
        {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: fakeSandboxSessionStateEnvelope({
            sessionId: 'persisted',
            [NON_RESUMABLE_MOUNT_AUTHORITY_KEY]: true,
          }),
        },
        trustedManifest,
      ),
    ).rejects.toThrow(/non-resumable mount authority/u);
    expect(resolveCalls).toBe(0);
    expect(client.deserializeSessionState).not.toHaveBeenCalled();
  });

  it.each([2, 3, SANDBOX_SESSION_STATE_VERSION])(
    'rejects persisted in-container mount credentials before provider deserialization for session state v%s',
    async (version) => {
      const client = new FakeSandboxClient();
      const observedProviderStates: Record<string, unknown>[] = [];
      client.deserializeSessionState = async (providerState) => {
        observedProviderStates.push(structuredClone(providerState));
        const manifest = new Manifest(providerState.manifest as any);
        return {
          manifest,
          environment: {
            ...((providerState.environment as Record<string, string>) ?? {}),
            ...(await manifest.resolveEnvironment()),
          },
          sessionId: String(providerState.sessionId),
        };
      };
      const trustedManifest = new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
        environment: {
          AWS_ACCESS_KEY_ID: 'TRUSTED_ENV_AK',
          AWS_SECRET_ACCESS_KEY: 'TRUSTED_ENV_SK',
        },
      }).withInContainerMountCredentialExposureAcknowledged('remote');

      await expect(
        deserializeSandboxSessionStateEntry(
          client,
          {
            backendId: 'fake-sandbox',
            currentAgentKey: 'SandboxWorker',
            currentAgentName: 'SandboxWorker',
            sessionState: fakeSandboxSessionStateEnvelope(
              {
                sessionId: 'persisted',
                environment: {
                  AWS_ACCESS_KEY_ID: 'STALE_ENV_AK',
                  AWS_SECRET_ACCESS_KEY: 'STALE_ENV_SK',
                },
              },
              {
                version,
                manifest: serializeManifestRecord(trustedManifest),
              },
            ),
          },
          trustedManifest,
        ),
      ).rejects.toThrow(/cannot be resumed safely/u);

      expect(observedProviderStates).toEqual([]);
    },
  );

  it('rejects persisted environment references without a current trusted manifest', async () => {
    const client = new FakeSandboxClient();
    const deserializeSessionState = vi.spyOn(client, 'deserializeSessionState');

    await expect(
      deserializeSandboxSessionStateEntry(client, {
        backendId: 'fake-sandbox',
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: fakeSandboxSessionStateEnvelope(
          { sessionId: 'persisted' },
          {
            manifest: {
              version: 1,
              root: '/workspace',
              entries: {},
              environment: {
                TOKEN: {
                  type: 'test.runner_secret_ref',
                  key: 'persisted-key',
                },
              },
            },
          },
        ),
      }),
    ).rejects.toThrow(
      'RunState sandbox session state with environment value references requires a current trusted manifest for the sandbox agent.',
    );
    expect(deserializeSessionState).not.toHaveBeenCalled();
  });

  it('redacts Docker session identity without changing other provider state', async () => {
    const client = new FakeSandboxClient();
    client.serializeSessionState = async () => ({
      sessionId: 'persisted',
      sessionIdentity: 'forged-provider-identity',
    });
    const session = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'persisted',
      sessionIdentity: 'live-session-identity',
    });
    const customProviderEnvelope = toSessionStateEnvelope(
      client.backendId,
      session.state,
      await client.serializeSessionState(session.state),
    );
    expect(customProviderEnvelope.providerState.sessionIdentity).toBe(
      'forged-provider-identity',
    );
    Object.defineProperty(client, 'backendId', { value: 'docker' });

    const result = await serializeSandboxRuntimeState({
      client,
      sandboxState: undefined,
      sessionsByAgentKey: new Map([['SandboxWorker', session]]),
      sessionAgentNamesByKey: new Map([['SandboxWorker', 'SandboxWorker']]),
      ownedSessionAgentKeys: new Set(),
      preferredCurrentAgentKey: 'SandboxWorker',
    });

    expect(result?.sessionState).not.toHaveProperty('sessionIdentity');
    expect(result?.sessionState.providerState).not.toHaveProperty(
      'sessionIdentity',
    );
  });

  it('serializes after a pending privileged manifest transition', async () => {
    const client = new FakeSandboxClient();
    const session = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'live-session',
    });
    const serializeSessionState = vi.spyOn(client, 'serializeSessionState');
    let releaseTransition!: () => void;
    const transitionGate = new Promise<void>((resolve) => {
      releaseTransition = resolve;
    });
    const transition = withExclusiveSandboxManifestMutation(
      session.state,
      async () => await transitionGate,
    );

    const serializing = serializeSandboxRuntimeState({
      client,
      sandboxState: undefined,
      sessionsByAgentKey: new Map([['SandboxWorker', session]]),
      sessionAgentNamesByKey: new Map([['SandboxWorker', 'SandboxWorker']]),
      ownedSessionAgentKeys: new Set(),
    });
    expect(serializeSessionState).not.toHaveBeenCalled();

    releaseTransition();
    await transition;
    await serializing;
    expect(serializeSessionState).toHaveBeenCalledOnce();
  });

  it('keeps reuse approval and serialization in one state inspection', async () => {
    const client = new FakeSandboxClient();
    const session = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'live-session',
    });
    let signalReuseCheck!: () => void;
    const reuseCheckStarted = new Promise<void>((resolve) => {
      signalReuseCheck = resolve;
    });
    let releaseReuseCheck!: () => void;
    const reuseCheckGate = new Promise<void>((resolve) => {
      releaseReuseCheck = resolve;
    });
    Object.defineProperty(client, 'canReusePreservedOwnedSession', {
      value: async () => {
        signalReuseCheck();
        await reuseCheckGate;
        return true;
      },
    });
    let mutationStarted = false;
    const mutationStateAtSerialization: boolean[] = [];
    const serializedPolicies: Array<string | undefined> = [];
    Object.defineProperty(client, 'serializeSessionState', {
      value: async (state: FakeSandboxSessionState) => {
        mutationStateAtSerialization.push(mutationStarted);
        serializedPolicies.push(state.resourcePolicy);
        return { sessionId: state.sessionId };
      },
    });

    const serializing = serializeSandboxRuntimeState({
      client,
      sandboxState: undefined,
      sessionsByAgentKey: new Map([['SandboxWorker', session]]),
      sessionAgentNamesByKey: new Map([['SandboxWorker', 'SandboxWorker']]),
      ownedSessionAgentKeys: new Set(['SandboxWorker']),
      includeOwnedSessions: true,
    });
    await reuseCheckStarted;
    const mutating = withExclusiveSandboxManifestMutation(
      session.state,
      async () => {
        mutationStarted = true;
        session.state.resourcePolicy = 'mutated';
      },
    );
    releaseReuseCheck();

    await serializing;
    expect(mutationStateAtSerialization).toEqual([false]);
    expect(serializedPolicies).toEqual([undefined]);
    await mutating;
    expect(mutationStarted).toBe(true);
  });

  it('holds manifest mutations across awaited persistence checks', async () => {
    const client = new FakeSandboxClient();
    const session = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'live-session',
    });
    let signalPersistenceCheck!: () => void;
    const persistenceCheckStarted = new Promise<void>((resolve) => {
      signalPersistenceCheck = resolve;
    });
    let releasePersistenceCheck!: () => void;
    const persistenceCheckGate = new Promise<void>((resolve) => {
      releasePersistenceCheck = resolve;
    });
    Object.defineProperty(client, 'canPersistOwnedSessionState', {
      value: async () => {
        signalPersistenceCheck();
        await persistenceCheckGate;
        return false;
      },
    });

    const serializing = serializeSandboxRuntimeState({
      client,
      sandboxState: undefined,
      sessionsByAgentKey: new Map([['SandboxWorker', session]]),
      sessionAgentNamesByKey: new Map([['SandboxWorker', 'SandboxWorker']]),
      ownedSessionAgentKeys: new Set(['SandboxWorker']),
      includeOwnedSessions: false,
    });
    await persistenceCheckStarted;

    let mutationStarted = false;
    const mutating = withExclusiveSandboxManifestMutation(
      session.state,
      async () => {
        mutationStarted = true;
      },
    );
    await Promise.resolve();
    expect(mutationStarted).toBe(false);

    releasePersistenceCheck();
    await expect(serializing).resolves.toBeUndefined();
    await mutating;
    expect(mutationStarted).toBe(true);
  });

  it('serializes provided sessions only after manifest application commits', async () => {
    const client = new FakeSandboxClient();
    const session = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'provided-session',
    });
    let signalApplyStarted!: () => void;
    const applyStarted = new Promise<void>((resolve) => {
      signalApplyStarted = resolve;
    });
    let releaseApply!: () => void;
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    session.applyManifest = async () => {
      signalApplyStarted();
      await applyGate;
    };
    const serializeSessionState = vi.spyOn(client, 'serializeSessionState');
    const targetManifest = new Manifest({
      entries: {
        'committed.txt': file({ content: 'committed' }),
      },
    });

    const applying = applyManifestToProvidedSession(session, targetManifest);
    await applyStarted;
    const serializing = serializeSandboxRuntimeState({
      client,
      sandboxState: undefined,
      sessionsByAgentKey: new Map([['SandboxWorker', session]]),
      sessionAgentNamesByKey: new Map([['SandboxWorker', 'SandboxWorker']]),
      ownedSessionAgentKeys: new Set(),
    });
    await Promise.resolve();
    expect(serializeSessionState).not.toHaveBeenCalled();

    releaseApply();
    await applying;
    const serialized = await serializing;

    expect(serializeSessionState).toHaveBeenCalledOnce();
    expect(serialized?.sessionState).toMatchObject({
      manifest: {
        entries: {
          'committed.txt': { type: 'file' },
        },
      },
    });
  });

  it('records provided-session authority from the latest provider state', async () => {
    const originalManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'original-access-key',
          secretAccessKey: 'original-secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    captureLiveMountCredentialAuthority(originalManifest);
    const client = new FakeSandboxClient();
    const session = client.makeSession({
      manifest: originalManifest,
      sessionId: 'provided-session',
    });
    let signalProviderApply!: () => void;
    const providerApplyStarted = new Promise<void>((resolve) => {
      signalProviderApply = resolve;
    });
    let signalRotationCommitted!: () => void;
    const rotationCommitted = new Promise<void>((resolve) => {
      signalRotationCommitted = resolve;
    });
    session.applyManifest = async (manifestDelta) => {
      await withExclusiveSandboxManifestMutation(session.state, async () => {
        session.state.manifest = mergeManifestDelta(
          session.state.manifest,
          manifestDelta,
        );
      });
      signalProviderApply();
      await rotationCommitted;
    };
    const targetManifest = mergeManifestDelta(
      originalManifest,
      new Manifest({
        entries: {
          'committed.txt': file({ content: 'committed' }),
        },
      }),
    );

    const applying = applyManifestToProvidedSession(session, targetManifest);
    await providerApplyStarted;
    const rotatedManifest = mergeManifestDelta(
      session.state.manifest,
      new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            accessKeyId: 'rotated-access-key',
            secretAccessKey: 'rotated-secret-key',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
      }),
    ).withInContainerMountCredentialExposureAcknowledged('remote');
    await withExclusiveSandboxManifestMutation(session.state, async () => {
      captureLiveMountCredentialAuthority(rotatedManifest);
      session.state.manifest = rotatedManifest;
    });
    signalRotationCommitted();
    await applying;

    expect(session.state.manifest.entries).toHaveProperty('committed.txt');
    expect(
      liveMountCredentialAuthorityMatches(
        session.state.manifest,
        rotatedManifest,
      ),
    ).toBe(true);
    expect(
      liveMountCredentialAuthorityMatches(
        session.state.manifest,
        originalManifest,
      ),
    ).toBe(false);
  });

  it('requires a trusted manifest before deserializing Docker RunState', async () => {
    const client = new FakeSandboxClient();
    Object.defineProperty(client, 'backendId', { value: 'docker' });
    const deserializeSessionState = vi.spyOn(client, 'deserializeSessionState');

    await expect(
      deserializeSandboxSessionStateEntry(client, {
        backendId: 'docker',
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState: fakeSandboxSessionStateEnvelope(
          {
            sessionId: 'persisted',
          },
          {
            backendId: 'docker',
          },
        ),
      }),
    ).rejects.toThrow(
      'Docker RunState resume requires a current trusted manifest for the sandbox agent.',
    );
    expect(deserializeSessionState).not.toHaveBeenCalled();
  });

  it('resets required tool choice after a sandbox agent uses a tool', async () => {
    const client = new FakeSandboxClient();
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'tool-1',
            type: 'function_call',
            name: 'exec_command',
            callId: 'tool-1',
            status: 'completed',
            arguments: JSON.stringify({ cmd: 'pwd' }),
          },
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      modelSettings: {
        toolChoice: 'required',
      },
      defaultManifest: new Manifest({ root: '/workspace' }),
      capabilities: [shell()],
    });

    const result = await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(result.finalOutput).toBe('sandbox done');
    expect(sandboxModel.requests[0]?.modelSettings.toolChoice).toBe('required');
    expect(sandboxModel.requests[1]?.modelSettings.toolChoice).toBeUndefined();
  });

  it('resets required tool choice after a sandbox agent uses a shell tool', async () => {
    const client = new FakeSandboxClient();
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'shell-1',
            type: 'shell_call',
            callId: 'shell-1',
            status: 'completed',
            action: {
              commands: ['pwd'],
            },
          },
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      modelSettings: {
        toolChoice: 'required',
      },
      defaultManifest: new Manifest({ root: '/workspace' }),
      capabilities: [new ShellToolCapability()],
    });

    const result = await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(result.finalOutput).toBe('sandbox done');
    expect(sandboxModel.requests[0]?.modelSettings.toolChoice).toBe('required');
    expect(sandboxModel.requests[1]?.modelSettings.toolChoice).toBeUndefined();
  });

  it('allows reserved function tool names returned from sandbox capabilities', async () => {
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      defaultManifest: new Manifest({ root: '/workspace' }),
      capabilities: [new ReservedFunctionNameCapability()],
    });

    const result = await run(sandboxAgent, 'Hello', {
      sandbox: {
        client: new FakeSandboxClient(),
      },
    });

    const toolsByName = new Map(
      sandboxModel.requests[0]?.tools.map((tool) => [tool.name, tool.type]),
    );

    expect(result.finalOutput).toBe('sandbox done');
    expect(toolsByName.get('shell')).toBe('function');
  });

  it.each([false, true])(
    'refreshes application tools after returning to a sandbox agent (stream=%s)',
    async (stream) => {
      const client = new FakeSandboxClient();
      const oldExecute = vi.fn(() => 'old result');
      const newExecute = vi.fn(() => 'new result');
      const oldTool = tool({
        name: 'old_tool',
        description: 'Original application tool.',
        parameters: z.object({}),
        execute: oldExecute,
      });
      const newTool = tool({
        name: 'new_tool',
        description: 'Replacement application tool.',
        parameters: z.object({}),
        execute: newExecute,
      });
      const functionCall = (
        name: string,
        callId: string,
        args = '{}',
      ): protocol.FunctionCallItem => ({
        type: 'function_call',
        name,
        callId,
        status: 'completed',
        arguments: args,
      });
      const responses: ModelResponse[] = [
        { output: [functionCall('transfer_to_B', 'to-b')], usage: new Usage() },
        {
          output: [
            functionCall('new_tool', 'new-call'),
            functionCall('exec_command', 'shell-call', '{"cmd":"pwd"}'),
          ],
          usage: new Usage(),
        },
        { output: [fakeModelMessage('done')], usage: new Usage() },
      ];
      const model = stream
        ? new RecordingStreamingModel(responses)
        : new RecordingModel(
            responses.map((response) => modelResponse(response)),
          );
      const returnResponse = {
        output: [functionCall('transfer_to_A', 'to-a')],
        usage: new Usage(),
      };
      const other = new Agent({
        name: 'B',
        model: stream
          ? new RecordingStreamingModel([returnResponse])
          : new RecordingModel([modelResponse(returnResponse)]),
      });
      const agent = new SandboxAgent({
        name: 'A',
        model,
        tools: [oldTool],
        capabilities: [shell()],
        handoffs: [other],
      });
      other.handoffs = [agent];
      let starts = 0;
      agent.on('agent_start', () => {
        if (++starts === 2) {
          agent.tools = [newTool];
        }
      });

      if (stream) {
        const result = await run(agent, 'Start', {
          sandbox: { client },
          stream: true,
        });
        await result.completed;
        expect(result.finalOutput).toBe('done');
      } else {
        const result = await run(agent, 'Start', { sandbox: { client } });
        expect(result.finalOutput).toBe('done');
      }

      expect(starts).toBe(2);
      expect(
        model.requests[0].tools.map((candidate) => candidate.name),
      ).toContain('old_tool');
      expect(
        model.requests[0].tools.map((candidate) => candidate.name),
      ).not.toContain('new_tool');
      expect(
        model.requests[1].tools.map((candidate) => candidate.name),
      ).toContain('new_tool');
      expect(
        model.requests[1].tools.map((candidate) => candidate.name),
      ).not.toContain('old_tool');
      expect(
        model.requests[2].tools.map((candidate) => candidate.name),
      ).toContain('new_tool');
      expect(oldExecute).not.toHaveBeenCalled();
      expect(newExecute).toHaveBeenCalledOnce();
      expect(
        model.requests[1].tools.map((candidate) => candidate.name),
      ).toContain('exec_command');
      expect(client.createCalls).toHaveLength(1);
      expect(client.execCommandCalls).toHaveLength(1);
      expect(client.execCommandCalls[0]).toMatchObject({ cmd: 'pwd' });
      expect(agent.tools).toEqual([newTool]);
    },
  );

  it('keeps bound capability tool identities when refreshing cached application tools', async () => {
    const client = new FakeSandboxClient();
    const session = client.makeSession({
      sessionId: 'tool-refresh',
      manifest: new Manifest(),
    });
    const agent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'Worker',
      capabilities: [shell()],
    });
    const manager = new SandboxRuntimeManager({
      startingAgent: agent,
      sandboxConfig: { client, session },
    });
    const first = await manager.prepareAgent({
      currentAgent: agent,
      turnInput: [],
    });
    const boundTools = [...first.executionAgent.tools];
    const applicationTool = tool({
      name: 'application_tool',
      description: 'New tool.',
      parameters: z.object({}),
      execute: () => 'ok',
    });
    agent.tools = [applicationTool];
    const second = await manager.prepareAgent({
      currentAgent: agent,
      turnInput: [],
    });

    expect(second.executionAgent).toBe(first.executionAgent);
    expect(second.executionAgent.tools[0]).toBe(applicationTool);
    expect(second.executionAgent.tools.slice(1)).toHaveLength(
      boundTools.length,
    );
    for (const [index, candidate] of boundTools.entries()) {
      expect(second.executionAgent.tools[index + 1]).toBe(candidate);
    }
    expect(agent.tools).toEqual([applicationTool]);
  });

  it.each([false, true])(
    'preserves empty tool configuration when refreshing a cached agent (explicit=%s)',
    async (explicit) => {
      const client = new FakeSandboxClient();
      const session = client.makeSession({
        sessionId: 'empty-tools',
        manifest: new Manifest(),
      });
      const agent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'Worker',
        capabilities: [],
        ...(explicit ? { tools: [] } : {}),
      });
      const manager = new SandboxRuntimeManager({
        startingAgent: agent,
        sandboxConfig: { client, session },
      });
      const first = await manager.prepareAgent({
        currentAgent: agent,
        turnInput: [],
      });
      expect(first.executionAgent.hasExplicitToolConfig()).toBe(explicit);
      agent.tools = [
        tool({
          name: 'temporary_tool',
          description: 'Temporary tool.',
          parameters: z.object({}),
          execute: () => 'ok',
        }),
      ];
      const second = await manager.prepareAgent({
        currentAgent: agent,
        turnInput: [],
      });
      expect(second.executionAgent.hasExplicitToolConfig()).toBe(true);
      agent.tools = [];
      const third = await manager.prepareAgent({
        currentAgent: agent,
        turnInput: [],
      });
      expect(third.executionAgent).toBe(first.executionAgent);
      expect(third.executionAgent.tools).toEqual([]);
      expect(third.executionAgent.hasExplicitToolConfig()).toBe(explicit);
    },
  );

  it('checks replacement application tools against bound capability tool names', async () => {
    const client = new FakeSandboxClient();
    const execute = vi.fn(() => 'unexpected');
    const replacement = tool({
      name: 'exec_command',
      description: 'Conflicting application tool.',
      parameters: z.object({}),
      execute,
    });
    const other = new Agent({
      name: 'B',
      model: new RecordingModel([
        modelResponse({
          output: [
            {
              type: 'function_call',
              name: 'transfer_to_A',
              callId: 'return',
              status: 'completed',
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        }),
      ]),
    });
    const model = new RecordingModel([
      modelResponse({
        output: [
          {
            type: 'function_call',
            name: 'transfer_to_B',
            callId: 'leave',
            status: 'completed',
            arguments: '{}',
          },
        ],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'A',
      model,
      capabilities: [shell()],
      handoffs: [other],
    });
    other.handoffs = [agent];
    let starts = 0;
    agent.on('agent_start', () => {
      if (++starts === 2) agent.tools = [replacement];
    });
    const runner = new Runner({ toolNameCollisionPolicy: 'error' });

    await expect(
      runner.run(agent, 'Start', { sandbox: { client } }),
    ).rejects.toThrow('unique routed names');
    expect(starts).toBe(2);
    expect(model.requests).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    expect(client.execCommandCalls).toHaveLength(0);
    expect(client.closeCalls).toEqual(['session-1']);
  });

  it('uses the public sandbox agent for tool enablement and MCP filtering', async () => {
    const enabledAgents: unknown[] = [];
    const filteredAgents: unknown[] = [];
    const execute = vi.fn(() => 'application result');
    const callTool = vi.fn(async () => [
      { type: 'text' as const, text: 'MCP result' },
    ]);
    const server: MCPServer = {
      name: 'identity-server',
      cacheToolsList: false,
      connect: async () => {},
      close: async () => {},
      invalidateToolsCache: async () => {},
      listTools: async () => [
        {
          name: 'remote_tool',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
            additionalProperties: false,
          },
        },
      ],
      callTool,
      toolFilter: async ({ agent: candidate }) => {
        filteredAgents.push(candidate);
        return candidate === agent;
      },
    };
    const applicationTool = tool({
      name: 'application_tool',
      description: 'Tool requiring the public agent identity.',
      parameters: z.object({}),
      execute,
      isEnabled: ({ agent: candidate }): boolean => {
        enabledAgents.push(candidate);
        return candidate === agent;
      },
    });
    const model = new RecordingModel([
      modelResponse({
        output: ['application_tool', 'remote_tool'].map((name) => ({
          type: 'function_call',
          name,
          callId: name,
          status: 'completed',
          arguments: '{}',
        })),
        usage: new Usage(),
      }),
      modelResponse({ output: [fakeModelMessage('done')], usage: new Usage() }),
    ]);
    const agent = new SandboxAgent({
      name: 'PublicIdentity',
      model,
      tools: [applicationTool],
      mcpServers: [server],
      capabilities: [],
    });
    const result = await run(agent, 'Start', {
      sandbox: { client: new FakeSandboxClient() },
    });

    expect(result.finalOutput).toBe('done');
    expect(model.requests[0].tools.map((candidate) => candidate.name)).toEqual([
      'remote_tool',
      'application_tool',
    ]);
    expect(enabledAgents).toEqual([agent, agent]);
    expect(filteredAgents).toEqual([agent, agent]);
    expect(execute).toHaveBeenCalledOnce();
    expect(callTool).toHaveBeenCalledOnce();
  });

  it('uses the public sandbox agent for filters, hooks, and run items', async () => {
    const client = new FakeSandboxClient();
    const seenFilterAgents: unknown[] = [];
    const runnerStartAgents: unknown[] = [];
    const runnerEndAgents: unknown[] = [];
    const runnerToolStartAgents: unknown[] = [];
    const runnerToolEndAgents: unknown[] = [];
    const agentStartAgents: unknown[] = [];
    let agentToolStarts = 0;
    let agentToolEnds = 0;
    const sandboxTool = tool({
      name: 'sandbox_tool',
      description: 'Sandbox tool.',
      parameters: z.object({}).strict(),
      execute: async () => 'tool result',
    });
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'fc_sandbox_tool',
            type: 'function_call',
            name: 'sandbox_tool',
            callId: 'call_sandbox_tool',
            status: 'completed',
            arguments: '{}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      tools: [sandboxTool],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const runner = new Runner();
    runner.on('agent_start', (_context, agent) => {
      runnerStartAgents.push(agent);
    });
    runner.on('agent_end', (_context, agent) => {
      runnerEndAgents.push(agent);
    });
    runner.on('agent_tool_start', (_context, agent) => {
      runnerToolStartAgents.push(agent);
    });
    runner.on('agent_tool_end', (_context, agent) => {
      runnerToolEndAgents.push(agent);
    });
    sandboxAgent.on('agent_start', (_context, agent) => {
      agentStartAgents.push(agent);
    });
    sandboxAgent.on('agent_tool_start', () => {
      agentToolStarts += 1;
    });
    sandboxAgent.on('agent_tool_end', () => {
      agentToolEnds += 1;
    });

    const result = await runner.run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
      callModelInputFilter: ({ agent, modelData }) => {
        seenFilterAgents.push(agent);
        return modelData;
      },
    });

    expect(result.finalOutput).toBe('sandbox done');
    expect(seenFilterAgents).toEqual([sandboxAgent, sandboxAgent]);
    expect(runnerStartAgents).toEqual([sandboxAgent]);
    expect(runnerEndAgents).toEqual([sandboxAgent]);
    expect(runnerToolStartAgents).toEqual([sandboxAgent]);
    expect(runnerToolEndAgents).toEqual([sandboxAgent]);
    expect(agentStartAgents).toEqual([sandboxAgent]);
    expect(agentToolStarts).toBe(1);
    expect(agentToolEnds).toBe(1);
    expect(result.lastAgent).toBe(sandboxAgent);
    expect(result.newItems.length).toBeGreaterThan(0);
    const resultItemsWithAgents = result.newItems.filter(
      (item): item is typeof item & { agent: unknown } => 'agent' in item,
    );
    expect(resultItemsWithAgents).toHaveLength(result.newItems.length);
    expect(
      resultItemsWithAgents.every((item) => item.agent === sandboxAgent),
    ).toBe(true);
  });

  it('uses the public sandbox agent for streamed filters and item events', async () => {
    const client = new FakeSandboxClient();
    const seenFilterAgents: unknown[] = [];
    const sandboxTool = tool({
      name: 'sandbox_tool',
      description: 'Sandbox tool.',
      parameters: z.object({}).strict(),
      execute: async () => 'tool result',
    });
    const sandboxModel = new RecordingStreamingModel([
      {
        output: [
          {
            type: 'reasoning',
            id: 'rs_sandbox',
            content: [{ type: 'input_text', text: 'reasoning trace' }],
          } satisfies protocol.ReasoningItem,
          {
            id: 'fc_sandbox_tool',
            type: 'function_call',
            name: 'sandbox_tool',
            callId: 'call_sandbox_tool',
            status: 'completed',
            arguments: '{}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      },
      {
        output: [fakeModelMessage('streamed sandbox done')],
        usage: new Usage(),
      },
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'StreamedSandboxWorker',
      model: sandboxModel,
      tools: [sandboxTool],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });

    const result = await run(sandboxAgent, 'Hello', {
      stream: true,
      sandbox: {
        client,
      },
      callModelInputFilter: ({ agent, modelData }) => {
        seenFilterAgents.push(agent);
        return modelData;
      },
    });
    const events = [];
    for await (const event of result.toStream()) {
      events.push(event);
    }
    await result.completed;
    const itemEvents = events.filter(
      (event): event is RunItemStreamEvent =>
        event instanceof RunItemStreamEvent,
    );

    expect(result.finalOutput).toBe('streamed sandbox done');
    expect(result.currentAgent).toBe(sandboxAgent);
    expect(seenFilterAgents).toEqual([sandboxAgent, sandboxAgent]);
    expect(itemEvents.length).toBeGreaterThan(0);
    const itemEventsWithAgents = itemEvents.filter(
      (event): event is RunItemStreamEvent & { item: { agent: unknown } } =>
        'agent' in event.item,
    );
    expect(itemEventsWithAgents).toHaveLength(itemEvents.length);
    expect(
      itemEventsWithAgents.every((event) => event.item.agent === sandboxAgent),
    ).toBe(true);
  });

  it('finishes streamed cleanup when both the model and input persistence fail', async () => {
    const processor = new RecordingTracingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const client = new FakeSandboxClient();
    const session = new MemorySession();
    const write = vi
      .spyOn(session, 'addItems')
      .mockRejectedValue(new Error('write failed'));
    const failure = new Error('stream failed');
    const dispose = vi.fn();
    const agent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new ScriptedModel([
        modelError(failure),
        modelResponse({
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        }),
      ]),
      tools: [
        computerTool({
          computer: { create: async () => new FakeComputer(), dispose },
        }),
      ],
    });

    const result = await run(agent, 'hello', {
      stream: true,
      session,
      sandbox: { client },
    });
    await expect(result.completed).rejects.toBe(failure);
    expect(result.error).toBe(failure);
    expect(write).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(client.closeCalls).toEqual(['session-1']);
    for (const type of ['agent', 'task']) {
      const spans = processor.spansEnded.filter(
        (span) => span.spanData.type === type,
      );
      expect(spans).toHaveLength(1);
      expect(spans[0].error?.data?.error).toBe(String(failure));
    }

    const next = await run(agent, 'again', { sandbox: { client } });
    expect(next.finalOutput).toBe('done');
  });

  it('keeps a maxTurns handler failure when streamed input persistence also fails', async () => {
    const client = new FakeSandboxClient();
    const session = new MemorySession();
    const write = vi
      .spyOn(session, 'addItems')
      .mockRejectedValue(new Error('write failed'));
    const failure = new Error('handler failed');
    const lookup = tool({
      name: 'lookup',
      description: 'Look up a value.',
      parameters: z.object({}),
      execute: async () => 'value',
    });
    const agent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new ScriptedModel([
        [functionCall(lookup.name, {}, { callId: 'lookup-1' })],
      ]),
      tools: [lookup],
    });

    const result = await run(agent, 'hello', {
      stream: true,
      session,
      maxTurns: 1,
      errorHandlers: {
        maxTurns: async () => {
          throw failure;
        },
      },
      sandbox: { client },
    });
    await expect(result.completed).rejects.toBe(failure);
    expect(result.error).toBe(failure);
    expect(result.failureStage).toBeUndefined();
    expect(write).toHaveBeenCalledOnce();
    expect(client.closeCalls).toEqual(['session-1']);
  });

  it('keeps a reasonless stream rejection primary if cancellation arrives during the write', async () => {
    const client = new FakeSandboxClient();
    const controller = new AbortController();
    const session = new MemorySession();
    vi.spyOn(session, 'addItems').mockImplementation(async () => {
      controller.abort();
      throw new Error('write failed');
    });
    const agent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new ScriptedModel([
        modelStreamResponder(
          () =>
            new ReadableStream<never>({
              start(stream) {
                stream.error();
              },
            }),
        ),
      ]),
    });

    const result = await run(agent, 'hello', {
      stream: true,
      session,
      signal: controller.signal,
      sandbox: { client },
    });
    await expect(result.completed).rejects.toBeUndefined();
    expect(result.cancelled).toBe(true);
    expect(client.closeCalls).toEqual(['session-1']);
  });

  it.each(['cancellation', 'approval'])(
    'releases resources on %s when an input write cannot be reconciled',
    async (pause) => {
      const client = new FakeSandboxClient();
      const controller = new AbortController();
      const session = new MemorySession();
      const failure = new Error('write failed');
      const dispose = vi.fn();
      const execute = vi.fn(async () => 'approved');
      const confirm = tool({
        name: 'confirm',
        description: 'Confirm the request.',
        parameters: z.object({}),
        needsApproval: true,
        execute,
      });
      const agent = new SandboxAgent({
        name: 'SandboxWorker',
        model: new ScriptedModel([
          modelResponder(() => {
            // Storage becomes unavailable after the initial history read.
            vi.spyOn(session, 'getItems').mockRejectedValueOnce(
              new Error('read failed'),
            );
            vi.spyOn(session, 'addItems').mockRejectedValueOnce(failure);
            if (pause === 'cancellation') {
              controller.abort();
              throw new DOMException('stopped', 'AbortError');
            }
            // The guardrail defers the hosted output until approval is resolved.
            return {
              usage: new Usage(),
              output: [
                functionCall(confirm.name, {}, { callId: 'confirm-1' }),
                {
                  type: 'hosted_tool_call',
                  name: 'file_search_call',
                  status: 'completed',
                  providerData: {
                    type: 'file_search_call',
                    queries: ['hello'],
                  },
                },
              ],
            };
          }),
        ]),
        toolUseBehavior: 'stop_on_first_tool',
        outputGuardrails: [
          {
            name: 'check output',
            execute: async () => ({
              outputInfo: undefined,
              tripwireTriggered: false,
            }),
          },
        ],
        tools: [
          confirm,
          computerTool({
            computer: { create: async () => new FakeComputer(), dispose },
          }),
        ],
      });

      const result = await run(agent, 'hello', {
        stream: true,
        session,
        signal: controller.signal,
        sandbox: { client },
      });
      await expect(result.completed).rejects.toBe(failure);
      expect(() => result.state.toString()).toThrow('streamed input');
      expect(result.cancelled).toBe(pause === 'cancellation');
      if (pause === 'approval') {
        expect(result.interruptions).toHaveLength(1);
        result.state.approve(result.interruptions[0]!);
      }
      expect(dispose).toHaveBeenCalledOnce();
      expect(client.closeCalls).toEqual(['session-1']);
      await expect(
        run(agent, result.state, { session, sandbox: { client } }),
      ).rejects.toThrow('Cannot verify Session history');
      expect(execute).not.toHaveBeenCalled();
      expect(await session.getItems()).toEqual([]);
    },
  );

  it('keeps the sandbox for a cancelled stream that needs to retry compaction input', async () => {
    const client = new FakeSandboxClient();
    const controller = new AbortController();
    const session = new MemorySession({ initialItems: [user('previous')] });
    const failure = new Error('clear failed');
    vi.spyOn(session, 'clearSession').mockRejectedValueOnce(failure);
    const input: AgentInputItem[] = [
      { type: 'compaction', id: 'cmp_cancel', encrypted_content: 'ciphertext' },
      user('retained'),
    ];
    const agent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new ScriptedModel([
        modelStreamResponder(() => {
          controller.abort();
          throw new DOMException('stopped', 'AbortError');
        }),
        [fakeModelMessage('done')],
      ]),
    });
    const result = await run(agent, input, {
      stream: true,
      session,
      signal: controller.signal,
      sandbox: { client },
    });
    await expect(result.completed).rejects.toBe(failure);
    expect(result.cancelled).toBe(true);
    expect(client.closeCalls).toEqual([]);
    const resumed = await run(agent, result.state, {
      session,
      sandbox: { client },
    });
    expect(resumed.finalOutput).toBe('done');
    expect(await session.getItems()).toMatchObject([
      ...input,
      fakeModelMessage('done'),
    ]);
    expect(client.createCalls).toHaveLength(1);
    expect(client.closeCalls).toEqual(['session-1']);
  });

  it.each([
    { committed: false, cancelAfterRejection: false },
    { committed: true, cancelAfterRejection: false },
    { committed: false, cancelAfterRejection: true },
    { committed: true, cancelAfterRejection: true },
  ])(
    'resumes a cancelled sandbox when input persistence fails (committed: $committed, late cancellation: $cancelAfterRejection)',
    async ({ committed, cancelAfterRejection }) => {
      const client = new FakeSandboxClient();
      const controller = new AbortController();
      const session = new MemorySession();
      const failure = new Error('write failed');
      const append = session.addItems.bind(session);
      vi.spyOn(session, 'addItems').mockImplementationOnce((items) => {
        const write = (committed ? append(items) : Promise.resolve()).then(
          () => {
            throw failure;
          },
        );
        if (cancelAfterRejection) {
          // Abort as the rejected append propagates from persistence to the runner.
          void write.catch(() => {
            queueMicrotask(() => queueMicrotask(() => controller.abort()));
          });
        }
        return write;
      });
      const agent = new SandboxAgent({
        name: 'SandboxWorker',
        model: new ScriptedModel([
          modelStreamResponder(() => {
            if (!cancelAfterRejection) controller.abort();
            throw new DOMException('stopped', 'AbortError');
          }),
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
      });

      const result = await run(agent, 'hello', {
        stream: true,
        session,
        signal: controller.signal,
        sandbox: { client },
      });
      await expect(result.completed).rejects.toBe(failure);
      expect(result.cancelled).toBe(true);
      expect(client.closeCalls).toEqual([]);

      const resumed = await run(agent, result.state, {
        session,
        sandbox: { client },
      });
      expect(resumed.finalOutput).toBe('done');
      expect(await session.getItems()).toMatchObject([
        { role: 'user', content: 'hello' },
        fakeModelMessage('done'),
      ]);
      expect(client.createCalls).toHaveLength(1);
      expect(client.closeCalls).toEqual(['session-1']);
    },
  );

  it.each([
    { cancel: 'provider', committed: false },
    { cancel: 'dispose', committed: false },
    { cancel: 'dispose', committed: true },
    { cancel: 'never', committed: false },
  ])(
    'retains input after a stream error (cancel: $cancel, committed: $committed)',
    async ({ cancel, committed }) => {
      const controller = new AbortController();
      const session = new MemorySession();
      const append = session.addItems.bind(session);
      vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
        if (committed) await append(items);
        throw new Error('write failed');
      });
      const failure = new Error('stream failed');
      const agent = new Agent({
        name: 'Worker',
        model: new ScriptedModel([
          modelStreamResponder(() => {
            if (cancel === 'provider') controller.abort();
            throw failure;
          }),
          [fakeModelMessage('done')],
        ]),
        tools: [
          computerTool({
            computer: {
              create: async () => new FakeComputer(),
              async dispose() {
                if (cancel === 'dispose') controller.abort();
              },
            },
          }),
        ],
      });
      const result = await run(agent, 'hello', {
        stream: true,
        session,
        signal: controller.signal,
      });
      await expect(result.completed).rejects.toBe(failure);
      expect(result.cancelled).toBe(cancel !== 'never');
      expect(() => result.state.toString()).toThrow(
        /streamed input.*same Session/,
      );
      expect(() => result.state.toJSON()).toThrow(UserError);
      expect(() => JSON.stringify(result.state)).toThrow(UserError);
      expect(result.error).toBe(failure);
      expect(session.addItems).toHaveBeenCalledOnce();

      const resumed = await run(agent, result.state, { session });
      expect(resumed.finalOutput).toBe('done');
      await expect(
        RunState.fromString(agent, resumed.state.toString()),
      ).resolves.toBeInstanceOf(RunState);
      expect(await session.getItems()).toMatchObject([
        { role: 'user', content: 'hello' },
        fakeModelMessage('done'),
      ]);
    },
  );

  it('checks the entire history before resuming a failed input append', async () => {
    const controller = new AbortController();
    const message = {
      type: 'message',
      role: 'user',
      content: 'hello',
    } as const;
    const session = new MemorySession({ initialItems: [message] });
    const failure = new Error('write failed');
    vi.spyOn(session, 'addItems').mockRejectedValueOnce(failure);
    const model = new ScriptedModel([
      modelStreamResponder(() => {
        controller.abort();
        throw new DOMException('stopped', 'AbortError');
      }),
      [fakeModelMessage('done')],
    ]);
    const agent = new Agent({ name: 'Worker', model });
    const result = await run(agent, 'hello', {
      stream: true,
      session,
      signal: controller.signal,
    });
    await expect(result.completed).rejects.toBe(failure);

    await session.addItems([user('unrelated')]);
    await expect(
      run(agent, result.state, { session, stream: true }),
    ).rejects.toThrow('Session history changed');
    expect(() => result.state.toString()).toThrow('streamed input');
    expect(await session.getItems()).toMatchObject([
      message,
      user('unrelated'),
    ]);
    await session.popItem();

    const resumed = await run(agent, result.state, { session, stream: true });
    await resumed.completed;
    expect(await session.getItems()).toMatchObject([
      message,
      message,
      fakeModelMessage('done'),
    ]);
  });

  it('preserves owned sandbox sessions for a resumable streamed cancellation', async () => {
    const client = new FakeSandboxClient();
    let markToolStarted: (() => void) | undefined;
    let releaseTool: (() => void) | undefined;
    const toolStarted = new Promise<void>((resolve) => {
      markToolStarted = resolve;
    });
    const toolCanFinish = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const sandboxTool = tool({
      name: 'sandbox_tool',
      description: 'Settles when the streamed run is cancelled.',
      parameters: z.object({}).strict(),
      execute: async (_input, _context, details) => {
        markToolStarted?.();
        const signal = details?.signal;
        if (!signal?.aborted) {
          await Promise.race([
            toolCanFinish,
            new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
            }),
          ]);
        }
        return 'cancelled tool result';
      },
    });
    const sandboxModel = new RecordingStreamingModel([
      {
        output: [
          {
            id: 'fc_cancelled_sandbox_tool',
            type: 'function_call',
            name: 'sandbox_tool',
            callId: 'call_cancelled_sandbox_tool',
            status: 'completed',
            arguments: '{}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      },
      {
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      },
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'CancelledSandboxWorker',
      model: sandboxModel,
      tools: [sandboxTool],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const runner = new Runner();
    const cancelled = await runner.run(sandboxAgent, 'Hello', {
      stream: true,
      sandbox: { client },
    });
    const reader = (cancelled.toStream() as any).getReader();

    await toolStarted;
    await reader.cancel('stop');
    releaseTool?.();
    await cancelled.completed;

    expect(cancelled.cancelled).toBe(true);
    expect(client.closeCalls).toEqual([]);
    expect(cancelled.state._sandbox).toBeDefined();
    expect(
      cancelled.state._generatedItems.some(
        (item) => item.rawItem.type === 'function_call_result',
      ),
    ).toBe(true);

    const resumed = await runner.run(sandboxAgent, cancelled.state, {
      stream: true,
      sandbox: { client },
    });
    for await (const _event of resumed) {
      // Drain the resumed run.
    }

    expect(resumed.finalOutput).toBe('done');
    expect(client.createCalls).toHaveLength(1);
    expect(client.closeCalls).toEqual(['session-1']);
  });

  it('clears prior sandbox state when a resumed turn does not touch sandbox agents', async () => {
    const agent = new Agent<unknown, any>({ name: 'PlainAgent' });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      agent,
      1,
    );
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        sessionId: 'persisted',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: fakeSandboxSessionStateEnvelope({
            sessionId: 'persisted',
          }),
        },
      },
    };
    const client = new FakeSandboxClient();

    const manager = new SandboxRuntimeManager({
      startingAgent: agent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await manager.cleanup(state);

    expect(state._sandbox).toBeUndefined();
    expect(client.createCalls).toHaveLength(0);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.closeCalls).toEqual([]);
  });

  it('resets the current tracing span when final sandbox cleanup fails', async () => {
    setTracingDisabled(false);
    const agent = new Agent<unknown, any>({ name: 'PlainAgent' });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      agent,
      1,
    );
    const cleanupError = new Error('cleanup failed');
    const sandboxRuntime = {
      enqueueMemoryGeneration: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn().mockRejectedValue(cleanupError),
    } as unknown as SandboxRuntimeManager<unknown>;

    await withTrace('Sandbox cleanup failure trace reset test', async () => {
      const span = createAgentSpan({ data: { name: 'PlainAgent' } });
      state._currentAgentSpan = span;
      setCurrentSpan(span);

      expect(getCurrentSpan()).toBe(span);
      await expect(
        finalizeSandboxRuntime({
          state,
          sandboxRuntime,
          preserveSessionsForInterruption: false,
          runAgent: async () => ({ finalOutput: undefined }),
        }),
      ).rejects.toBe(cleanupError);
      expect(getCurrentSpan()).toBeNull();
    });

    expect(sandboxRuntime.cleanup).toHaveBeenCalledOnce();
  });

  it('finishes an interrupted agent span when task tracing owns its lifecycle', async () => {
    setTracingDisabled(false);
    const agent = new Agent<unknown, any>({ name: 'InterruptedAgent' });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      agent,
      1,
    );
    const cleanupError = new Error('cleanup failed');
    const sandboxRuntime = {
      enqueueMemoryGeneration: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn().mockRejectedValue(cleanupError),
    } as unknown as SandboxRuntimeManager<unknown>;

    await withTrace('Interrupted agent span cleanup test', async () => {
      const span = createAgentSpan({ data: { name: 'InterruptedAgent' } });
      state._currentAgentSpan = span;
      span.start();
      setCurrentSpan(span);

      await expect(
        finalizeSandboxRuntime({
          state,
          sandboxRuntime,
          preserveSessionsForInterruption: true,
          finishAgentSpanForInterruption: true,
          runAgent: async () => ({ finalOutput: undefined }),
        }),
      ).rejects.toBe(cleanupError);
      expect(span.endedAt).not.toBeNull();
      expect(getCurrentSpan()).toBeNull();
    });

    expect(sandboxRuntime.cleanup).toHaveBeenCalledOnce();
  });

  it('preserves serialized sessions for sandbox agents untouched by a resumed run', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        root: '/workspace',
        sessionId: 'sandbox-worker-old',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'sandbox-worker-old',
          }),
        },
        OtherWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'OtherWorker',
          currentAgentName: 'OtherWorker',
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'other-worker-old',
          }),
        },
      },
    };

    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('Sandbox state preservation test', async () => {
      await manager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });
      await manager.cleanup(state);
    });

    expect(client.resumeCalls.map((call) => call.state.sessionId)).toEqual([
      'sandbox-worker-old',
    ]);
    expect(state._sandbox).toMatchObject({
      currentAgentKey: 'SandboxWorker',
      sessionsByAgent: {
        SandboxWorker: {
          sessionState: {
            providerState: {
              sessionId: 'sandbox-worker-old',
            },
          },
        },
        OtherWorker: {
          sessionState: {
            providerState: {
              sessionId: 'other-worker-old',
            },
          },
        },
      },
    });
  });

  it('emits sandbox lifecycle custom spans during a traced run', async () => {
    const processor = new RecordingTracingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);

    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await withTrace('Sandbox trace test', async () => {
      await run(sandboxAgent, 'Hello', {
        sandbox: {
          client: new FakeSandboxClient(),
        },
      });
    });

    const customSpanNames = processor.spansEnded
      .filter((span) => span.spanData.type === 'custom')
      .map((span) => span.spanData.name);

    expect(customSpanNames).toEqual(
      expect.arrayContaining([
        'sandbox.prepare_agent',
        'sandbox.create_session',
        'sandbox.cleanup',
        'sandbox.cleanup_sessions',
        'sandbox.shutdown',
      ]),
    );
  });

  it.each([true, false])(
    'keeps parallel sandbox lifecycle spans in their own browser-runtime traces (task/turn=%s)',
    async (includeTaskAndTurnSpans) => {
      setTracingContextStorage(new BrowserAsyncLocalStorage());
      const processor = new RecordingTracingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const waitForCreatePeers = createSandboxBarrier(2);
      const waitForClosePeers = createSandboxBarrier(2);
      const agentA = new SandboxAgent({
        name: `Parallel Sandbox Worker A ${includeTaskAndTurnSpans}`,
        model: new RecordingModel([
          modelResponse({
            output: [fakeModelMessage('sandbox A done')],
            usage: new Usage(),
          }),
        ]),
      });
      const agentB = new SandboxAgent({
        name: `Parallel Sandbox Worker B ${includeTaskAndTurnSpans}`,
        model: new RecordingModel([
          modelResponse({
            output: [fakeModelMessage('sandbox B done')],
            usage: new Usage(),
          }),
        ]),
      });

      await Promise.all([
        run(agentA, 'Hello A', {
          sandbox: {
            client: new CoordinatedTracingSandboxClient(
              waitForCreatePeers,
              waitForClosePeers,
            ),
          },
          tracing: { includeTaskAndTurnSpans },
        }),
        run(agentB, 'Hello B', {
          sandbox: {
            client: new CoordinatedTracingSandboxClient(
              waitForCreatePeers,
              waitForClosePeers,
            ),
          },
          tracing: { includeTaskAndTurnSpans },
        }),
      ]);

      for (const agent of [agentA, agentB]) {
        const agentSpan = processor.spansEnded.find(
          (span) =>
            span.spanData.type === 'agent' && span.spanData.name === agent.name,
        );
        const taskSpan = processor.spansEnded.find(
          (span) =>
            span.spanData.type === 'task' &&
            span.spanId === agentSpan?.parentId,
        );
        const turnSpan = processor.spansEnded.find(
          (span) =>
            span.spanData.type === 'turn' &&
            span.spanData.agent_name === agent.name,
        );
        const rootSpan = includeTaskAndTurnSpans ? taskSpan : agentSpan;
        const shutdownSpan = processor.spansEnded.find(
          (span) =>
            span.spanData.type === 'custom' &&
            span.spanData.name === 'sandbox.shutdown' &&
            span.spanData.data.agent_name === agent.name,
        );
        const prepareSpan = processor.spansEnded.find(
          (span) =>
            span.spanData.type === 'custom' &&
            span.spanData.name === 'sandbox.prepare_agent' &&
            span.spanData.data.agent_name === agent.name,
        );
        const createSpan = processor.spansEnded.find(
          (span) =>
            span.spanData.type === 'custom' &&
            span.spanData.name === 'sandbox.create_session' &&
            span.spanData.data.agent_name === agent.name,
        );
        const cleanupSessionsSpan = processor.spansEnded.find(
          (span) =>
            span.spanData.type === 'custom' &&
            span.spanData.name === 'sandbox.cleanup_sessions' &&
            span.traceId === rootSpan?.traceId,
        );
        const cleanupSpan = processor.spansEnded.find(
          (span) =>
            span.spanData.type === 'custom' &&
            span.spanData.name === 'sandbox.cleanup' &&
            span.traceId === rootSpan?.traceId,
        );
        expect(shutdownSpan?.traceId).toBe(rootSpan?.traceId);
        expect(prepareSpan?.parentId).toBe(
          includeTaskAndTurnSpans ? turnSpan?.spanId : agentSpan?.spanId,
        );
        expect(createSpan?.parentId).toBe(prepareSpan?.spanId);
        expect(cleanupSpan?.parentId).toBe(rootSpan?.spanId);
        expect(cleanupSessionsSpan?.parentId).toBe(cleanupSpan?.spanId);
        expect(shutdownSpan?.parentId).toBe(cleanupSessionsSpan?.spanId);
      }
    },
  );

  it('omits shell commands from capability spans when trace details are disabled', async () => {
    const processor = new RecordingTracingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const agent = new SandboxAgent({
      name: 'Sandbox',
      model: new ScriptedModel([
        [
          functionCall(
            'exec_command',
            { cmd: 'echo synthetic-secret' },
            { callId: 'test' },
          ),
        ],
        [fakeModelMessage('done')],
      ]),
      capabilities: [shell()],
    });
    await new Runner({ traceIncludeSensitiveData: false }).run(agent, 'start', {
      sandbox: { client: new FakeSandboxClient() },
    });
    const execution = processor.spansEnded.find(
      (span) =>
        span.spanData.type === 'custom' &&
        span.spanData.name === 'sandbox.exec',
    );
    expect(execution).toBeDefined();
    expect(JSON.stringify(execution?.spanData)).not.toContain(
      'synthetic-secret',
    );
  });

  it('omits generated skill paths from traces during shell-only memory hydration', async () => {
    const processor = new RecordingTracingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const skill = 'memories/skills/private-topic/SKILL.md';
    const summary = 'memories/memory_summary.md';
    const store: MemoryStore = {
      list: async () => [summary, skill],
      read: async (path) =>
        new TextEncoder().encode(path === skill ? 'Skill.' : 'Summary.'),
      write: async () => {},
    };
    const session = scriptedSandboxSession([
      {
        method: 'execCommand',
        result: 'Process exited with code 0\nOutput:\npresent',
      },
      {
        method: 'execCommand',
        result: 'Process exited with code 0\nOutput:\nmissing',
      },
      { method: 'materializeEntry', result: undefined },
    ]);
    const agent = new SandboxAgent({
      name: 'Reader',
      model: new ScriptedModel([[fakeModelMessage('done')]]),
      capabilities: [
        shell(),
        memory({ store, read: { liveUpdate: false }, generate: false }),
      ],
    });
    await new Runner({ traceIncludeSensitiveData: false }).run(
      agent,
      'Recall.',
      { sandbox: { session } },
    );
    session.assertComplete();
    expect(session.calls.at(-1)).toMatchObject({
      method: 'materializeEntry',
      args: [{ path: skill }],
    });
    expect(processor.spansEnded.length).toBeGreaterThan(0);
    expect(
      JSON.stringify(processor.spansEnded.map((span) => span.spanData)),
    ).not.toContain('private-topic');
  });

  it.each([false, true])(
    'honors sensitive tracing on memory restore failure (include=%s)',
    async (traceIncludeSensitiveData) => {
      const processor = new RecordingTracingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const skill = 'memories/skills/private-topic/SKILL.md';
      const store: MemoryStore = {
        list: async () => [skill],
        read: async (path) => {
          throw new Error(`Unable to restore ${path}`);
        },
        write: async () => {},
      };
      const agent = new SandboxAgent({
        name: 'Writer',
        model: new ScriptedModel([[fakeModelMessage('done')]]),
        capabilities: [memory({ store, read: false })],
      });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await expect(
          new Runner({ traceIncludeSensitiveData }).run(agent, 'Learn.', {
            sandbox: {
              session: {
                state: { manifest: new Manifest() },
                pathExists: async () => false,
                materializeEntry: async () => {},
              },
            },
          }),
        ).rejects.toThrow('Unable to restore');
        expect(warn).toHaveBeenCalledWith(
          'Failed to enqueue sandbox memory generation:',
          expect.anything(),
        );
        const spans = processor.spansEnded.map((span) => span.spanData);
        expect(spans).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'sandbox.memory.enqueue_rollout' }),
            expect.objectContaining({ name: 'sandbox.memory.flush' }),
          ]),
        );
        expect(JSON.stringify(spans).includes('private-topic')).toBe(
          traceIncludeSensitiveData,
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('keeps parallel sandbox capability spans under their function spans in browser runtimes', async () => {
    setTracingContextStorage(new BrowserAsyncLocalStorage());
    const processor = new RecordingTracingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const waitForBothGuardrails = createSandboxBarrier(2);

    const createAgent = (label: string) =>
      new SandboxAgent({
        name: `Parallel sandbox capability agent ${label}`,
        model: new RecordingModel([
          modelResponse({
            output: [
              {
                id: `tool-${label}`,
                type: 'function_call',
                name: 'exec_command',
                callId: `tool-${label}`,
                status: 'completed',
                arguments: JSON.stringify({ cmd: `echo ${label}` }),
              },
            ],
            usage: new Usage(),
          }),
          modelResponse({
            output: [fakeModelMessage(`sandbox ${label} done`)],
            usage: new Usage(),
          }),
        ]),
        capabilities: [
          shell({
            configureTools: (tools) =>
              tools.map((capabilityTool) =>
                capabilityTool.type === 'function' &&
                capabilityTool.name === 'exec_command'
                  ? {
                      ...capabilityTool,
                      inputGuardrails: [
                        {
                          type: 'tool_input' as const,
                          name: `wait-for-peer-${label}`,
                          run: async () => {
                            await waitForBothGuardrails();
                            return ToolGuardrailFunctionOutputFactory.allow();
                          },
                        },
                      ],
                    }
                  : capabilityTool,
              ),
          }),
        ],
      });

    const agents = [createAgent('A'), createAgent('B')];
    await Promise.all(
      agents.map((agent, index) =>
        run(agent, `Hello ${index}`, {
          sandbox: { client: new FakeSandboxClient() },
        }),
      ),
    );

    for (const label of ['A', 'B']) {
      const functionSpan = processor.spansEnded.find(
        (span) =>
          span.spanData.type === 'function' &&
          span.spanData.name === 'exec_command' &&
          span.spanData.input === JSON.stringify({ cmd: `echo ${label}` }),
      );
      const sandboxSpan = processor.spansEnded.find(
        (span) =>
          span.spanData.type === 'custom' &&
          span.spanData.name === 'sandbox.exec' &&
          span.spanData.data.cmd === `echo ${label}`,
      );
      expect(sandboxSpan?.parentId).toBe(functionSpan?.spanId);
      expect(sandboxSpan?.traceId).toBe(functionSpan?.traceId);
    }
  });

  it('keeps parallel sandbox memory-read spans under their turn spans in browser runtimes', async () => {
    setTracingContextStorage(new BrowserAsyncLocalStorage());
    const processor = new RecordingTracingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const waitForBothReads = createSandboxBarrier(2);

    const createAgent = (label: string) => {
      const store: MemoryStore = {
        read: async () => {
          await waitForBothReads();
          return null;
        },
        write: async () => undefined,
      };
      return new SandboxAgent({
        name: `Parallel sandbox memory agent ${label}`,
        model: new RecordingModel([
          modelResponse({
            output: [fakeModelMessage(`sandbox ${label} done`)],
            usage: new Usage(),
          }),
        ]),
        capabilities: [
          shell(),
          memory({
            read: { liveUpdate: false },
            generate: false,
            layout: { memoriesDir: `memories-${label.toLowerCase()}` },
            store,
          }),
        ],
      });
    };

    const agents = [createAgent('A'), createAgent('B')];
    await Promise.all(
      agents.map((agent, index) =>
        run(agent, `Hello ${index}`, {
          sandbox: { client: new FakeSandboxClient() },
        }),
      ),
    );

    for (const label of ['A', 'B']) {
      const turnSpan = processor.spansEnded.find(
        (span) =>
          span.spanData.type === 'turn' &&
          span.spanData.agent_name === `Parallel sandbox memory agent ${label}`,
      );
      const memorySpan = processor.spansEnded.find(
        (span) =>
          span.spanData.type === 'custom' &&
          span.spanData.name === 'sandbox.memory.read_summary' &&
          span.spanData.data.path ===
            `memories-${label.toLowerCase()}/memory_summary.md`,
      );
      expect(memorySpan?.parentId).toBe(turnSpan?.spanId);
      expect(memorySpan?.traceId).toBe(turnSpan?.traceId);
    }
  });

  it('does not emit sandbox spans when runner tracing is disabled', async () => {
    const processor = new RecordingTracingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const sandboxAgent = new SandboxAgent({
      name: 'Tracing-disabled sandbox agent',
      model: new RecordingModel([
        modelResponse({
          output: [
            {
              id: 'tool-disabled',
              type: 'function_call',
              name: 'exec_command',
              callId: 'tool-disabled',
              status: 'completed',
              arguments: JSON.stringify({ cmd: 'echo disabled' }),
            },
          ],
          usage: new Usage(),
        }),
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
      capabilities: [shell()],
    });

    await new Runner({ tracingDisabled: true }).run(sandboxAgent, 'Hello', {
      sandbox: { client: new FakeSandboxClient() },
    });

    expect(processor.spansEnded).toHaveLength(0);
    expect(processor.tracesStarted).toHaveLength(0);
    expect(processor.tracesEnded).toHaveLength(0);
  });

  it('rejects concurrent reuse of the same SandboxAgent across runs', async () => {
    let releaseFirstRun: (() => void) | undefined;
    const blockingModel = new ScriptedModel([
      modelResponder(async (call) => {
        await new Promise<void>((resolve) => {
          releaseFirstRun = resolve;
        });
        return {
          output: [
            fakeModelMessage(String(call.request.systemInstructions ?? 'done')),
          ],
          usage: new Usage(),
        };
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: blockingModel,
    });
    const runner = new Runner();
    const client = new FakeSandboxClient();

    const firstRun = runner.run(sandboxAgent, 'first', {
      sandbox: { client },
    });
    while (!releaseFirstRun) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    await expect(
      runner.run(sandboxAgent, 'second', {
        sandbox: { client },
      }),
    ).rejects.toThrow(
      "SandboxAgent 'SandboxWorker' cannot be reused concurrently across runs",
    );

    releaseFirstRun?.();
    await firstRun;
  });

  it('closes owned sandbox sessions during cleanup', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(client.closeCalls).toEqual(['session-1']);
  });

  it('closes a shared owned sandbox session once during cleanup', async () => {
    const client = new FakeSandboxClient();
    const sharedSession = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'shared-session',
    });
    const firstAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const secondAgent = new SandboxAgent({
      name: 'SandboxReviewer',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      firstAgent as Agent<unknown, any>,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      runState: state,
    });
    const managerInternals = manager as unknown as {
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
      sessionAgentNamesByKey: Map<string, string>;
      ownedSessionAgentKeys: Set<string>;
    };

    managerInternals.sessionsByAgentKey.set('SandboxWorker', sharedSession);
    managerInternals.sessionsByAgentKey.set('SandboxReviewer', sharedSession);
    managerInternals.sessionAgentNamesByKey.set(
      'SandboxWorker',
      firstAgent.name,
    );
    managerInternals.sessionAgentNamesByKey.set(
      'SandboxReviewer',
      secondAgent.name,
    );
    managerInternals.ownedSessionAgentKeys.add('SandboxWorker');
    managerInternals.ownedSessionAgentKeys.add('SandboxReviewer');

    await withTrace('shared owned session close test', async () => {
      await manager.cleanup(state);
    });

    expect(client.closeCalls).toEqual(['shared-session']);
  });

  it('starts owned sandbox sessions before agent execution', async () => {
    const client = new StartableFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(client.startCalls).toEqual([
      {
        sessionId: 'session-1',
        reason: 'create',
      },
    ]);
  });

  it('retains live child results when approval resume rebinds sandbox execution tools', async () => {
    const client = new FakeSandboxClient();
    const childModel = new ScriptedModel([[fakeModelMessage('child result')]]);
    const child = new Agent({ name: 'Child', model: childModel });
    const consult = child.asTool({
      toolName: 'consult',
      toolDescription: 'Consult child.',
    });
    const gated = tool({
      name: 'gated',
      description: 'Requires approval.',
      parameters: z.object({}),
      needsApproval: true,
      execute: vi.fn(async () => 'approved'),
    });
    const model = new ScriptedModel([
      [
        {
          type: 'function_call',
          name: 'consult',
          callId: 'consult',
          status: 'completed',
          arguments: '{"input":"hello"}',
        },
        {
          type: 'function_call',
          name: 'gated',
          callId: 'gated',
          status: 'completed',
          arguments: '{}',
        },
      ],
    ]);
    const parent = new SandboxAgent({
      name: 'Parent',
      model,
      tools: [consult, gated],
      toolUseBehavior: async (_context, results) => {
        const childOutput = results[0];
        expect(
          childOutput.type === 'function_output' &&
            childOutput.agentRunResult?.finalOutput,
        ).toBe('child result');
        return {
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: 'finished',
        };
      },
    });
    const first = await run(parent, 'begin', { sandbox: { client } });
    const originalRouting = first.state._lastProcessedResponse;
    expect(first.interruptions).toHaveLength(1);
    first.state.approve(first.interruptions[0]!);
    const result = await run(parent, first.state, {
      sandbox: {
        client,
        sessionState: {
          manifest: new Manifest({ root: '/workspace' }),
          sessionId: 'explicit-session',
        },
      },
    });
    expect(result.state._lastProcessedResponse).not.toBe(originalRouting);
    expect(result.finalOutput).toBe('finished');
    expect(childModel.calls).toHaveLength(1);
    expect(model.calls).toHaveLength(1);
  });

  it.each([false, true])(
    'restores a named snapshot across fresh runs without exists (stream=%s)',
    async (stream) => {
      const backing = new InMemoryRemoteSnapshotStore();
      const store = {
        load: vi.fn(backing.load.bind(backing)),
        save: backing.save.bind(backing),
      };
      const snapshot = {
        type: 'remote' as const,
        id: 'project',
        store,
        restoreOnCreate: true,
      };
      const runner = new Runner({ tracingDisabled: true });

      async function runCommand(cmd: string, sandbox: SandboxRunConfig) {
        const agent = new SandboxAgent({
          name: 'Writer',
          defaultManifest: new Manifest({
            entries: {
              scratch: { type: 'dir', ephemeral: true },
              'scratch/input.txt': {
                type: 'file',
                content: 'runtime-only-input',
              },
              'scratchpad.txt': { type: 'file', content: 'durable-sibling' },
            },
          }),
          model: new ScriptedModel([
            [functionCall('exec_command', { cmd }, { callId: 'shell' })],
            [fakeModelMessage('done')],
          ]),
          capabilities: [shell()],
        });
        const result = stream
          ? await runner.run(agent, 'go', { sandbox, stream: true })
          : await runner.run(agent, 'go', { sandbox });
        if ('completed' in result) await result.completed;
        const checkpoint = result.state.toString();
        expect(checkpoint).not.toContain('runtime-only-input');
        expect(checkpoint).toContain('scratchpad.txt');
        return result.newItems;
      }

      await runCommand('echo saved-note > note.txt', {
        client: new UnixLocalSandboxClient(),
        snapshot,
      });
      const items = await runCommand('cat note.txt', {
        client: new UnixLocalSandboxClient({ snapshot }),
        options: { snapshot: undefined },
      });
      const output = items.find(
        (item) => item.type === 'tool_call_output_item',
      );
      expect(output?.output).toContain('saved-note');
      expect(store.load).toHaveBeenCalledTimes(2);
      const saved = await backing.load({ id: snapshot.id });
      expect(
        JSON.parse(new TextDecoder().decode(saved.data)).files,
      ).toContainEqual({
        path: 'note.txt',
        data: Buffer.from('saved-note\n').toString('base64'),
      });
    },
  );

  it.each([false, true])(
    'redacts remote snapshot failures from sandbox spans (stream=%s)',
    async (stream) => {
      const processor = new RecordingTracingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const failure = new Error('private-lookup-marker');
      const store = new InMemoryRemoteSnapshotStore();
      vi.spyOn(store, 'exists').mockRejectedValue(failure);
      const sandbox = {
        client: new UnixLocalSandboxClient(),
        snapshot: {
          type: 'remote',
          id: 'project',
          store,
          restoreOnCreate: true,
        },
      };
      const runner = new Runner({ traceIncludeSensitiveData: false });
      const agent = new SandboxAgent({
        name: 'Reader',
        model: new ScriptedModel([[fakeModelMessage('done')]]),
      });
      if (stream) {
        const result = await runner.run(agent, 'go', { sandbox, stream: true });
        await expect(result.completed).rejects.toBe(failure);
      } else {
        await expect(runner.run(agent, 'go', { sandbox })).rejects.toBe(
          failure,
        );
      }
      for (const name of ['sandbox.prepare_agent', 'sandbox.create_session']) {
        const span = processor.spansEnded.find(
          (s) => s.spanData.type === 'custom' && s.spanData.name === name,
        );
        expect(span?.error?.message).toBe('Sandbox operation failed.');
        expect(JSON.stringify([span?.spanData, span?.error])).not.toContain(
          failure.message,
        );
      }
    },
  );

  it('preserves both saved names or rejects the restore before saving on a case-insensitive host', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'sandbox-names-'));
    onTestFinished(() => rm(baseDir, { recursive: true, force: true }));
    await writeFile(join(baseDir, 'Probe'), '');
    const ignoresCase = existsSync(join(baseDir, 'probe'));
    const files = [
      { path: 'Note', data: 'YQ==' },
      { path: 'note', data: 'Yg==' },
    ];
    const data = new TextEncoder().encode(
      JSON.stringify({ version: 1, directories: [], files }),
    );
    const store = new InMemoryRemoteSnapshotStore();
    await store.save({ id: 'project', data });
    const save = vi.spyOn(store, 'save');
    const remove = vi.spyOn(store, 'delete');
    const model = new ScriptedModel([[fakeModelMessage('done')]]);
    const run = new Runner({ tracingDisabled: true }).run(
      new SandboxAgent({ name: 'Reader', model }),
      'go',
      {
        sandbox: {
          client: new UnixLocalSandboxClient({ workspaceBaseDir: baseDir }),
          snapshot: {
            type: 'remote',
            id: 'project',
            store,
            restoreOnCreate: true,
          },
        },
      },
    );
    if (ignoresCase) {
      await expect(run).rejects.toThrow(/Duplicate workspace archive/);
      expect(model.calls).toHaveLength(0);
      expect(save).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect((await store.load({ id: 'project' })).data).toEqual(data);
    } else {
      await run;
      expect(save).toHaveBeenCalled();
      const saved = await store.load({ id: 'project' });
      expect(JSON.parse(new TextDecoder().decode(saved.data)).files).toEqual(
        expect.arrayContaining(files),
      );
    }
  });

  it.each([
    ['JSON', Buffer.from('invalid archive')],
    [
      'base64',
      Buffer.from(
        JSON.stringify({
          version: 1,
          directories: [],
          files: [{ path: 'note', data: 'Y!==' }],
        }),
      ),
    ],
    [
      'UTF-8',
      Buffer.concat([
        Buffer.from('{"version":1,"directories":["'),
        Buffer.from([0xff]),
        Buffer.from('"],"files":[]}'),
      ]),
    ],
  ] as const)(
    'rejects invalid snapshot %s before the model or any store write',
    async (kind, bytes) => {
      const data = new Uint8Array(bytes);
      const store = new InMemoryRemoteSnapshotStore();
      await store.save({ id: 'project', data });
      const save = vi.spyOn(store, 'save');
      const remove = vi.spyOn(store, 'delete');
      const model = new ScriptedModel([[fakeModelMessage('done')]]);
      const agent = new SandboxAgent({ name: 'Reader', model });
      const sandbox = {
        client: new UnixLocalSandboxClient(),
        snapshot: {
          type: 'remote',
          id: 'project',
          store,
          restoreOnCreate: true,
        },
      };
      await expect(
        new Runner({ tracingDisabled: true }).run(agent, 'go', { sandbox }),
      ).rejects.toMatchObject({
        message: `Invalid remote snapshot archive ${kind}.`,
      });
      expect(model.calls).toHaveLength(0);
      expect(save).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect((await store.load({ id: 'project' })).data).toEqual(data);
    },
  );

  it.each([false, true])(
    'preserves the snapshot when an adopted sandbox fails to start (stream=%s)',
    async (stream) => {
      const store = new InMemoryRemoteSnapshotStore();
      const save = vi.spyOn(store, 'save');
      const report = new TextEncoder().encode('saved report');
      let workspace: Uint8Array = report;
      const close = vi.fn(async () => {});
      const client: SandboxClient = {
        backendId: 'lazy-restore',
        create: async () =>
          scriptedSandboxSession([{ method: 'close', result: undefined }]),
        canReusePreservedOwnedSession: () => false,
        serializeSessionState: async () =>
          store.save({ id: 'report', data: workspace }),
        deserializeSessionState: async ({ id }) => ({
          manifest: new Manifest(),
          id,
        }),
        resume: async (state) => {
          workspace = new Uint8Array();
          return scriptedSandboxSession([
            {
              method: 'start',
              respond: async () => {
                workspace = (await store.load({ id: String(state.id) })).data;
              },
            },
            { method: 'close', respond: close },
          ]);
        },
      };
      const read = vi.fn(async () => new TextDecoder().decode(workspace));
      const agent = new SandboxAgent({
        name: 'Worker',
        model: new ScriptedModel([
          [functionCall('read_report', {}, { callId: 'read-1' })],
        ]),
        capabilities: [],
        tools: [
          tool({
            name: 'read_report',
            description: 'Read the report.',
            parameters: z.object({}),
            needsApproval: true,
            execute: read,
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const sandbox = { client };
      const first = await run(agent, 'Read the report', { sandbox });
      first.state.approve(first.interruptions[0]!);
      const saved = first.state.toString();
      const state = await RunState.fromString(agent, saved);
      const failure = new Error('Snapshot unavailable');
      vi.spyOn(store, 'load').mockRejectedValueOnce(failure);
      if (stream) {
        const result = await run(agent, state, { sandbox, stream: true });
        await expect(result.completed).rejects.toBe(failure);
      } else {
        await expect(run(agent, state, { sandbox })).rejects.toBe(failure);
      }
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect((await store.load({ id: 'report' })).data).toEqual(report);
      expect(save).toHaveBeenCalledOnce();

      const retry = await run(agent, await RunState.fromString(agent, saved), {
        sandbox,
      });
      expect(retry.finalOutput).toBe('saved report');
      expect(read).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(2);
    },
  );

  class ApprovalRetryClient extends StartOnlyFakeSandboxClient {
    constructor(private readonly persist: boolean) {
      super();
    }
    canPersistOwnedSessionState(
      _state: FakeSandboxSessionState,
    ): boolean | Promise<boolean> {
      return this.persist;
    }
    override async resume(state: FakeSandboxSessionState) {
      if (
        !(await this.canPersistOwnedSessionState(state)) &&
        this.closeCalls.includes(state.sessionId)
      ) {
        throw new Error('Cannot resume a destroyed workspace');
      }
      return super.resume(state);
    }
  }

  // This client saves a reconnect ID only on close and can fail to restart.
  class DeferredStartupClient extends DurableOnCloseClientEnvironmentPreparingFakeSandboxClient {
    override async deserializeSessionState(state: Record<string, unknown>) {
      if (typeof state.sessionId !== 'string') {
        throw new SandboxSnapshotNotRestorableError('No terminal capture');
      }
      return super.deserializeSessionState(state);
    }
    override makeSession(state: FakeSandboxSessionState) {
      return { ...super.makeSession(state), start: async () => {} };
    }
  }

  it.each([
    { persist: true, closeFailures: 0, opaque: true },
    { persist: true, closeFailures: 0, opaque: true, readFailure: 'generic' },
    { persist: true, closeFailures: 0, opaque: true, readFailure: 'retryable' },
    { persist: false, closeFailures: 0, deferred: true },
    { persist: false, closeFailures: 1, deferred: true },
    { persist: false, closeFailures: 0, opaque: true, missingOnResume: true },
    { persist: true, closeFailures: 0, outage: true },
    { persist: true, closeFailures: 0, policyOutage: true },
    { persist: true, closeFailures: 2, opaque: true, readFailure: 'retryable' },
    { persist: true, closeFailures: 0 },
    { persist: true, closeFailures: 1, retry: 'cancel stream' },
    { persist: true, closeFailures: 1, retry: 'model lookup' },
    { persist: true, closeFailures: 1, retry: 'fail startup' },
    { persist: true, closeFailures: 1, retry: 'fail startup and close' },
    { persist: false, closeFailures: 0 },
    { persist: false, closeFailures: 1 },
    { persist: true, closeFailures: 2 },
    { persist: false, closeFailures: 2 },
  ])(
    'honors persistence after live startup fails on the next turn %j',
    async ({
      persist,
      closeFailures,
      retry: retryAction,
      deferred,
      opaque,
      readFailure,
      missingOnResume,
      policyOutage,
      outage,
    }) => {
      const client: FakeSandboxClient = deferred
        ? new DeferredStartupClient()
        : opaque
          ? new StartOnlyFakeSandboxClient()
          : new ApprovalRetryClient(persist);
      const execute = vi.fn(async () => 'approved');
      const model = new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'approval' })],
        [fakeModelMessage('done')],
      ]);
      const getModel = vi.fn(async () => model);
      const runner = new Runner({
        modelProvider: { getModel },
        sandbox: { client },
      });
      const agent = new SandboxAgent({
        name: 'Worker',
        model: 'test',
        tools: [
          tool({
            name: 'confirm',
            description: 'Confirm the request.',
            parameters: z.object({}),
            needsApproval: true,
            execute,
          }),
        ],
      });
      const first = await runner.run(agent, 'Start');
      first.state.approve(first.interruptions[0]!);
      const failure = new Error('Live startup failed');
      vi.spyOn(client.createdSessions[0]!, 'start').mockRejectedValueOnce(
        failure,
      );

      const close = vi.spyOn(client.createdSessions[0]!, 'close');
      const closeFailure = new Error('Close failed');
      for (let i = 0; i < closeFailures; i++) {
        close.mockRejectedValueOnce(closeFailure);
      }
      if (policyOutage && client instanceof ApprovalRetryClient) {
        vi.spyOn(client, 'canPersistOwnedSessionState').mockRejectedValueOnce(
          new SandboxProviderError('Temporary policy outage', { status: 503 }),
        );
      }
      const read = outage
        ? vi.spyOn(client, 'deserializeSessionState').mockRejectedValue(
            new SandboxProviderError('Temporary metadata outage', {
              status: 503,
            }),
          )
        : undefined;
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await expect(runner.run(agent, first.state)).rejects.toBe(failure);
        expect(warn).toHaveBeenCalledTimes(
          closeFailures || policyOutage ? 1 : 0,
        );
      } finally {
        read?.mockRestore();
        warn.mockRestore();
      }
      expect(execute).toHaveBeenCalledOnce();
      expect(client.resumeCalls).toHaveLength(0);
      expect(close).toHaveBeenCalledOnce();
      expect(client.serializedStates).toHaveLength(1);

      if (readFailure) {
        const error =
          readFailure === 'generic'
            ? new Error('Provider read failed')
            : new SandboxSnapshotNotRestorableError('Try again later', {
                retryable: true,
              });
        vi.spyOn(client, 'deserializeSessionState').mockRejectedValueOnce(
          error,
        );
        const readWarn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
          await expect(runner.run(agent, first.state)).rejects.toBe(error);
          expect(readWarn).toHaveBeenCalledTimes(closeFailures === 2 ? 1 : 0);
        } finally {
          readWarn.mockRestore();
        }
        expect(client.createCalls).toHaveLength(1);
        expect(execute).toHaveBeenCalledOnce();
      }
      if (retryAction === 'cancel stream') {
        const cancelled = await runner.run(agent, first.state, {
          stream: true,
          signal: AbortSignal.abort(),
        });
        await cancelled.completed;
        expect(cancelled.cancelled).toBe(true);
        expect(client.resumeCalls).toHaveLength(0);
        expect(close).toHaveBeenCalledOnce();
      } else if (retryAction === 'model lookup') {
        const lookupError = new Error('Model lookup failed');
        getModel.mockRejectedValueOnce(lookupError);
        await expect(runner.run(agent, first.state)).rejects.toBe(lookupError);
        expect(client.resumeCalls).toHaveLength(0);
      } else if (retryAction) {
        const failClose = retryAction === 'fail startup and close';
        const replacementFailure = new Error('Replacement startup failed');
        const makeSession = client.makeSession.bind(client);
        vi.spyOn(client, 'makeSession').mockImplementationOnce((state) => {
          const session = makeSession(state);
          vi.spyOn(session, 'start').mockRejectedValueOnce(replacementFailure);
          if (failClose)
            vi.spyOn(session, 'close').mockRejectedValueOnce(closeFailure);
          return session;
        });
        const replacementWarn = vi
          .spyOn(logger, 'warn')
          .mockImplementation(() => {});
        try {
          await expect(runner.run(agent, first.state)).rejects.toBe(
            replacementFailure,
          );
          expect(replacementWarn).toHaveBeenCalledTimes(failClose ? 1 : 0);
        } finally {
          replacementWarn.mockRestore();
        }
        expect(client.resumeCalls.map(({ state }) => state.sessionId)).toEqual([
          'session-1',
        ]);
        client.resumeCalls.length = 0;
      } else if (closeFailures === 2 && !readFailure) {
        // Replacement fails to close the old handle, then final cleanup succeeds.
        await expect(runner.run(agent, first.state)).rejects.toBe(closeFailure);
        expect(close).toHaveBeenCalledTimes(3);
        expect(client.resumeCalls).toHaveLength(0);
        expect(client.serializedStates).toHaveLength(1);
      }
      if (missingOnResume) {
        vi.spyOn(client, 'resume').mockRejectedValueOnce(
          new SandboxSnapshotNotRestorableError('Checkpoint missing'),
        );
      }
      const resume = client.resume.bind(client);
      vi.spyOn(client, 'resume').mockImplementationOnce(async (state) => {
        // Release both the original and any failed replacement before reconnecting.
        expect(client.closeCalls).toEqual(
          retryAction?.startsWith('fail')
            ? ['session-1', 'session-1']
            : ['session-1'],
        );
        return resume(state);
      });
      const retry = await runner.run(agent, first.state);
      expect(retry.finalOutput).toBe('done');
      expect(client.resumeCalls.map(({ state }) => state.sessionId)).toEqual(
        persist ? ['session-1'] : [],
      );
      expect(client.createCalls).toHaveLength(persist ? 1 : 2);
      expect(close).toHaveBeenCalledTimes(closeFailures + 1);
      expect(execute).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    'retries a failed live sandbox close after native approval startup fails (persist=%s)',
    async (persist) => {
      const client = new ApprovalRetryClient(persist);
      const shell = new FakeShell();
      class ApprovedShell extends Capability {
        readonly type = 'approved_shell';
        tools() {
          return [shellTool({ shell, needsApproval: true })];
        }
      }
      const agent = new SandboxAgent({
        name: 'Worker',
        capabilities: [new ApprovedShell()],
        model: new ScriptedModel([
          [
            {
              type: 'shell_call',
              callId: 'approval',
              status: 'completed',
              action: { commands: ['synthetic'] },
            },
          ],
          [fakeModelMessage('done')],
        ]),
      });
      const sandbox = { client };
      const first = await run(agent, 'Start', { sandbox });
      first.state.approve(first.interruptions[0]!);
      const session = client.createdSessions[0]!;
      const failure = new Error('Live startup failed');
      const start = vi.spyOn(session, 'start').mockRejectedValueOnce(failure);
      const close = vi
        .spyOn(session, 'close')
        .mockRejectedValueOnce(new Error('Close failed before termination'));
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await expect(run(agent, first.state, { sandbox })).rejects.toBe(
          failure,
        );
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
      expect(close).toHaveBeenCalledOnce();
      expect(client.serializedStates).toHaveLength(1);
      const retry = await run(agent, first.state, { sandbox });
      expect(retry.finalOutput).toBe('done');
      expect(close).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledOnce();
      expect(client.resumeCalls).toHaveLength(persist ? 1 : 0);
      expect(client.createCalls).toHaveLength(persist ? 1 : 2);
    },
  );

  function approvalHandoff(
    toolUseBehavior: 'stop_on_first_tool' | 'run_llm_again',
    returnToRouter = false,
  ) {
    const execute = vi.fn(async () => 'approved');
    const worker = new SandboxAgent({
      name: 'Worker',
      toolUseBehavior,
      model: new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'approval' })],
        [fakeModelMessage('approved')],
      ]),
      tools: [
        tool({
          name: 'confirm',
          description: 'Confirm the request.',
          parameters: z.object({}),
          needsApproval: true,
          execute,
        }),
      ],
    });
    const transfer = handoff(worker);
    const agent = new SandboxAgent({
      name: 'Router',
      handoffs: [transfer],
      model: new ScriptedModel([
        [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
        [fakeModelMessage('returned')],
      ]),
    });
    if (returnToRouter) {
      const back = handoff(agent);
      worker.handoffs = [back];
      worker.model = new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'approval' })],
        [functionCall(back.toolName, {}, { callId: 'return' })],
      ]);
    }
    return { agent, worker, execute };
  }

  it.each(['session', 'manifest'])(
    'resumes the declared sandbox handoff with its own %s',
    async (mode) => {
      const client =
        mode === 'session'
          ? new ApprovalRetryClient(true)
          : new ClientEnvironmentPreparingFakeSandboxClient();
      const sandbox = { client };
      function graph() {
        const {
          agent: first,
          worker: second,
          execute,
        } = approvalHandoff('stop_on_first_tool');
        first.name = second.name;
        first.defaultManifest = new Manifest({ root: '/first' });
        second.defaultManifest = new Manifest({ root: '/second' });
        const transfer = handoff(new Agent({ name: 'Support' })).clone({
          onInvokeHandoff: () => first,
          targetAgents: [first],
        });
        const root = new Agent({
          name: 'Desk',
          handoffs: [transfer],
          model: new ScriptedModel([
            [functionCall(transfer.toolName, {}, { callId: 'route' })],
          ]),
        });
        return { root, execute };
      }
      const paused = await run(graph().root, 'Hello', { sandbox });
      const { root, execute } = graph();
      const restored = await RunState.fromString(root, paused.state.toString());
      restored.approve(restored.getInterruptions()[0]!);
      client.startCalls.length = 0;
      const result = await run(root, restored, { sandbox });
      expect(result.finalOutput).toBe('approved');
      expect(execute).toHaveBeenCalledOnce();
      if (client instanceof ApprovalRetryClient) {
        expect(client.startCalls).toEqual([
          { sessionId: 'session-2', reason: 'resume' },
        ]);
      } else {
        expect(
          client.resumeOptions.map((o) => o.trustedManifest?.root),
        ).toEqual(['/first', '/second']);
      }
    },
  );

  it.each([false, true])(
    'rejects ambiguous declared workspaces before opening a span or session (stream=%s)',
    async (stream) => {
      const processor = new RecordingTracingProcessor();
      const startSpan = vi.spyOn(processor, 'onSpanStart');
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const client = new ApprovalRetryClient(true);
      const first = new SandboxAgent({ name: 'Worker' });
      const transfer = handoff(new Agent({ name: 'Support' })).clone({
        onInvokeHandoff: () => first,
        targetAgents: [first, first.clone({})],
      });
      const root = new Agent({
        name: 'Desk',
        handoffs: [transfer],
        model: new ScriptedModel(),
      });
      const sandbox = { client };
      await expect(
        stream
          ? run(root, 'Hello', { sandbox, stream: true })
          : run(root, 'Hello', { sandbox }),
      ).rejects.toThrow(/distinct routes/);
      expect(processor.tracesStarted).toHaveLength(1);
      expect(processor.tracesEnded).toEqual(processor.tracesStarted);
      expect(startSpan).not.toHaveBeenCalled();
      expect(client.createCalls).toHaveLength(0);
    },
  );

  it('rejects a workspace reached only through indistinguishable routers in either order', async () => {
    const client = new ApprovalRetryClient(true);
    const worker = new SandboxAgent({ name: 'Worker' });
    const routers = ['left', 'right'].map(
      (toolNameOverride) =>
        new Agent({
          name: 'Router',
          handoffs: [handoff(worker, { toolNameOverride })],
        }),
    );
    for (const order of [routers, [...routers].reverse()]) {
      const root = new Agent({
        name: 'Desk',
        model: new ScriptedModel(),
        handoffs: [
          handoff(new Agent({ name: 'Support' })).clone({
            onInvokeHandoff: () => routers[0]!,
            targetAgents: order,
          }),
        ],
      });
      await expect(run(root, 'Hello', { sandbox: { client } })).rejects.toThrow(
        /distinct routes/,
      );
    }
    expect(client.createCalls).toHaveLength(0);
  });

  function failRouterPersistenceLookup(client: ApprovalRetryClient) {
    return vi
      .spyOn(client, 'canPersistOwnedSessionState')
      .mockImplementation(async (state) => {
        if (state.sessionId === 'session-1') {
          throw new SandboxProviderError('Router policy unavailable', {
            status: 503,
          });
        }
        return true;
      });
  }

  it.each([
    { durableWorker: true, live: false },
    { durableWorker: false, live: false },
    { durableWorker: true, live: true },
  ])(
    'resumes the unopened router on a return handoff after startup failure %j',
    async ({ durableWorker, live }) => {
      const { agent, execute } = approvalHandoff('run_llm_again', true);
      const client = new ApprovalRetryClient(true);
      const sandbox = { client };
      const first = await run<typeof agent, unknown>(agent, 'Hello', {
        sandbox,
      });
      const pending = live
        ? first
        : await run(
            agent,
            await RunState.fromString(agent, first.state.toString()),
            { sandbox },
          );
      pending.state.approve(pending.interruptions[0]!);
      const failure = new Error('Worker startup failed');
      const closeFailure = new Error('Worker close failed');
      if (!durableWorker) {
        vi.spyOn(client, 'canPersistOwnedSessionState').mockImplementation(
          (state) => state.sessionId === 'session-1',
        );
        vi.spyOn(client.resumedSessions[1]!, 'close')
          .mockRejectedValueOnce(closeFailure)
          .mockRejectedValueOnce(closeFailure);
      }
      const policy = live ? failRouterPersistenceLookup(client) : undefined;
      const worker = live
        ? client.createdSessions[1]!
        : client.resumedSessions[1]!;
      vi.spyOn(worker, 'start').mockRejectedValueOnce(failure);
      client.serializedStates.length = 0;
      client.resumeCalls.length = 0;
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await expect(run(agent, pending.state, { sandbox })).rejects.toBe(
          failure,
        );
        if (policy) {
          expect(
            policy.mock.calls.filter(
              ([state]) => state.sessionId === 'session-1',
            ),
          ).toHaveLength(1);
          expect(warn).toHaveBeenCalledOnce();
        }
      } finally {
        policy?.mockRestore();
        warn.mockRestore();
      }
      if (!durableWorker) {
        await expect(run(agent, pending.state, { sandbox })).rejects.toBe(
          closeFailure,
        );
      }
      expect(execute).toHaveBeenCalledOnce();
      expect(client.serializedStates).toHaveLength(0);
      const retry = await run(agent, pending.state, { sandbox });
      expect(retry.finalOutput).toBe('returned');
      expect(execute).toHaveBeenCalledOnce();
      expect(client.resumeCalls.map(({ state }) => state.sessionId)).toEqual(
        durableWorker ? ['session-2', 'session-1'] : ['session-1'],
      );
      expect(client.createCalls).toHaveLength(durableWorker ? 2 : 3);
    },
  );

  it('replaces a live-only worker after its last close succeeds during interrupted cleanup', async () => {
    const { agent, execute } = approvalHandoff('run_llm_again', true);
    const client = new ApprovalRetryClient(true);
    const sandbox = { client };
    const first = await run(agent, 'Start', { sandbox });
    first.state.approve(first.interruptions[0]!);
    const state = await RunState.fromString(agent, first.state.toString());
    vi.spyOn(client, 'canPersistOwnedSessionState').mockImplementation(
      (s) => s.sessionId === 'session-1',
    );
    const startError = new Error('Worker startup failed');
    const closeError = new Error('Worker close failed');
    const makeSession = client.makeSession.bind(client);
    vi.spyOn(client, 'makeSession')
      .mockImplementationOnce(makeSession)
      .mockImplementationOnce((state) => {
        const worker = makeSession(state);
        vi.spyOn(worker, 'start').mockRejectedValueOnce(startError);
        vi.spyOn(worker, 'close')
          .mockRejectedValueOnce(closeError)
          .mockRejectedValueOnce(closeError);
        return worker;
      });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(run(agent, state, { sandbox })).rejects.toBe(startError);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
    await expect(run(agent, state, { sandbox })).rejects.toBe(closeError);
    expect(execute).not.toHaveBeenCalled();
    const retry = await run(agent, state, { sandbox });
    expect(retry.finalOutput).toBe('returned');
    expect(execute).toHaveBeenCalledOnce();
    expect(client.createCalls).toHaveLength(3);
  });

  it('starts a shared replacement once across a return handoff after approval', async () => {
    const { agent, execute } = approvalHandoff('run_llm_again', true);
    const client = new ApprovalRetryClient(true);
    const sandbox = { client };
    const shared = client.makeSession({
      sessionId: 'shared',
      manifest: new Manifest(),
    });
    vi.spyOn(client, 'create').mockResolvedValue(shared);
    const first = await run(agent, 'Start', { sandbox });
    first.state.approve(first.interruptions[0]!);
    const startError = new Error('Shared startup failed');
    vi.spyOn(shared, 'start').mockRejectedValueOnce(startError);
    await expect(run(agent, first.state, { sandbox })).rejects.toBe(startError);
    expect(execute).toHaveBeenCalledOnce();
    const restored = client.makeSession(shared.state);
    vi.spyOn(client, 'resume').mockResolvedValue(restored);
    const start = vi.spyOn(restored, 'start');
    const close = vi.spyOn(restored, 'close');
    const retry = await run(agent, first.state, { sandbox });
    expect(retry.finalOutput).toBe('returned');
    expect(execute).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'retries cleanup before replacing a shared restored workspace (persist=%s)',
    async (persist) => {
      const { agent, execute } = approvalHandoff('run_llm_again');
      const client = new ApprovalRetryClient(persist);
      const sandbox = { client };
      // Both agents use one workspace ID and reconnect to the same handle.
      const shared = client.makeSession({
        manifest: new Manifest(),
        sessionId: 'shared',
      });
      vi.spyOn(client, 'create')
        .mockResolvedValueOnce(shared)
        .mockResolvedValueOnce(shared);
      const first = await run(agent, 'Hello', { sandbox });
      first.state.approve(first.interruptions[0]!);
      const state = await RunState.fromString(agent, first.state.toString());
      const restored = client.makeSession(shared.state);
      const resume = vi
        .spyOn(client, 'resume')
        .mockResolvedValueOnce(restored)
        .mockResolvedValueOnce(restored);
      const failure = new Error('Shared startup failed');
      vi.spyOn(restored, 'start').mockRejectedValueOnce(failure);
      const close = vi
        .spyOn(restored, 'close')
        .mockRejectedValueOnce(new Error('Close failed'));
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await expect(run(agent, state, { sandbox })).rejects.toBe(failure);
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
      expect(close).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      resume.mockClear();
      const retry = await run(agent, state, { sandbox });
      expect(retry.finalOutput).toBe('approved');
      expect(execute).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledTimes(2);
      if (persist) {
        expect(resume).toHaveBeenCalled();
        expect(close.mock.invocationCallOrder[1]).toBeLessThan(
          resume.mock.invocationCallOrder[0]!,
        );
      } else {
        expect(resume).not.toHaveBeenCalled();
        expect(client.createCalls).toHaveLength(1);
      }
    },
  );

  it.each(['local', 'noop', 'remote'] as const)(
    'retries a cancelled UnixLocal run after model lookup fails with %s snapshots',
    async (type) => {
      const baseDir = await mkdtemp(join(tmpdir(), 'sandbox-retry-'));
      onTestFinished(() => rm(baseDir, { recursive: true, force: true }));
      const client = new UnixLocalSandboxClient({ workspaceBaseDir: baseDir });
      const create = vi.spyOn(client, 'create');
      const resume = vi.spyOn(client, 'resume');
      const store = new InMemoryRemoteSnapshotStore();
      const load = vi.spyOn(store, 'load');
      const sandbox = {
        client,
        snapshot:
          type === 'remote'
            ? { type, store }
            : type === 'local'
              ? { type, baseDir }
              : { type },
      };
      const controller = new AbortController();
      const model = new ScriptedModel([
        modelStreamResponder(() => {
          controller.abort();
          throw new DOMException('stopped', 'AbortError');
        }),
        [fakeModelMessage('finished')],
      ]);
      const agent = new SandboxAgent({ name: 'Worker', model: 'test' });
      const getModel = vi.fn(async () => model);
      const runner = new Runner({ modelProvider: { getModel } });
      const result = await runner.run(agent, 'Start', {
        sandbox,
        stream: true,
        signal: controller.signal,
      });
      await result.completed;
      expect(result.cancelled).toBe(true);
      expect(create).toHaveBeenCalledOnce();
      const saved = result.state.toString();
      const snapshot = result.state._sandbox?.sessionState.snapshot;
      const failure = new Error('Temporary lookup failure');
      getModel.mockRejectedValueOnce(failure);
      await expect(runner.run(agent, result.state, { sandbox })).rejects.toBe(
        failure,
      );
      // A process restart must still be able to read the original saved snapshot.
      const state =
        type === 'noop'
          ? result.state
          : await RunState.fromString<undefined, typeof agent>(agent, saved);
      const retry = await runner.run(agent, state, { sandbox });
      expect(retry.finalOutput).toBe('finished');
      expect(create).toHaveBeenCalledTimes(type === 'noop' ? 2 : 1);
      expect(resume).toHaveBeenCalledTimes(type === 'noop' ? 0 : 1);
      if (type === 'remote')
        expect(load).toHaveBeenCalledWith({ id: snapshot?.id });
    },
  );

  async function cancelWorkerStream(
    sandbox: { client: FakeSandboxClient; cwd?: string },
    returnToRouter: boolean,
  ) {
    const controller = new AbortController();
    const worker = new SandboxAgent({ name: 'Worker' });
    const transfer = handoff(worker);
    const agent = new SandboxAgent({
      name: 'Router',
      handoffs: [transfer],
      model: new ScriptedModel([
        [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
        [fakeModelMessage('returned')],
      ]),
    });
    const back = handoff(agent);
    worker.handoffs = [back];
    const model = new ScriptedModel([
      modelStreamResponder(() => {
        controller.abort();
        throw new DOMException('stopped', 'AbortError');
      }),
      returnToRouter
        ? [functionCall(back.toolName, {}, { callId: 'return' })]
        : [fakeModelMessage('done')],
    ]);
    worker.model = 'test';
    const getModel = vi.fn(async () => model);
    const runner = new Runner({ modelProvider: { getModel } });
    const result = await runner.run(agent, 'Start', {
      sandbox,
      stream: true,
      signal: controller.signal,
    });
    await result.completed;
    expect(result.cancelled).toBe(true);
    return { agent, runner, result, getModel };
  }

  it('releases the live router if saving a resumed worker checkpoint fails', async () => {
    const client = new FakeSandboxClient();
    const sandbox = { client };
    const { agent, runner, result, getModel } = await cancelWorkerStream(
      sandbox,
      false,
    );
    getModel.mockResolvedValue(
      new ScriptedModel([
        modelResponse({
          output: [],
          usage: new Usage(),
          checkpointReason: 'yield',
        }),
      ]),
    );
    const routerClose = vi
      .spyOn(client.createdSessions[0]!, 'close')
      .mockRejectedValueOnce(new Error('temporary close failure'));
    const failure = new Error('worker save failed');
    const save = vi
      .spyOn(client, 'serializeSessionState')
      .mockRejectedValueOnce(failure);
    await expect(runner.run(agent, result.state, { sandbox })).rejects.toBe(
      failure,
    );
    expect(save.mock.calls.map(([state]) => state.sessionId)).toEqual([
      'session-2',
    ]);
    expect(routerClose).toHaveBeenCalledTimes(2);
    expect([...client.closeCalls].sort()).toEqual(['session-1', 'session-2']);
    expect(client.resumeCalls).toHaveLength(0);
    expect(() => result.state.toString()).toThrow(
      /sandbox workspace could not be saved/,
    );
  });

  it('replaces a live-only worker after restart fails on a cancelled stream', async () => {
    const client = new DeferredStartupClient();
    const sandbox = { client };
    const { agent, runner, result } = await cancelWorkerStream(sandbox, true);
    const failure = new Error('Worker startup failed');
    vi.spyOn(client.createdSessions[1]!, 'start').mockRejectedValueOnce(
      failure,
    );
    client.serializedStates.length = 0;
    await expect(runner.run(agent, result.state, { sandbox })).rejects.toBe(
      failure,
    );
    expect(client.serializedStates.map((state) => state.sessionId)).toEqual([
      'session-1',
    ]);
    const retry = await runner.run(agent, result.state, { sandbox });
    expect(retry.finalOutput).toBe('returned');
    expect(client.resumeCalls.map(({ state }) => state.sessionId)).toEqual([
      'session-1',
    ]);
    expect(client.createCalls).toHaveLength(3);
  });

  it.each([false, true])(
    'captures durable checkpoints after model lookup fails (router save fails=%s)',
    async (failSave) => {
      const client =
        new DurableOnCloseClientEnvironmentPreparingFakeSandboxClient();
      const sandbox = { client };
      const { agent, runner, result, getModel } = await cancelWorkerStream(
        sandbox,
        true,
      );
      expect(client.closeCalls).toEqual([]);
      const failure = new Error('Temporary lookup failure');
      getModel.mockRejectedValueOnce(failure);
      if (failSave) {
        const save = client.serializeSessionState.bind(client);
        vi.spyOn(client, 'serializeSessionState').mockImplementation(
          async (state, options) => {
            if (
              state.sessionId === 'session-1' &&
              options?.willCloseAfterSerialize
            )
              throw new Error('Router snapshot failed');
            return save(state, options);
          },
        );
      }
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await expect(runner.run(agent, result.state, { sandbox })).rejects.toBe(
          failure,
        );
        expect(warn).toHaveBeenCalledTimes(failSave ? 1 : 0);
      } finally {
        warn.mockRestore();
      }
      expect(client.closeCalls.sort()).toEqual(['session-1', 'session-2']);
      const retry = await runner.run(agent, result.state, { sandbox });
      expect(retry.finalOutput).toBe('returned');
      expect(client.resumeCalls.map(({ state }) => state.sessionId)).toEqual(
        failSave ? ['session-2'] : ['session-2', 'session-1'],
      );
      expect(client.createCalls).toHaveLength(failSave ? 3 : 2);
    },
  );

  it('creates a new workspace when cleanup deletes a paused sandbox after model lookup fails', async () => {
    // Daytona can reconnect after a pause, but final cleanup also deletes the sandbox.
    const deleted = new Set<string>();
    class Client extends ApprovalRetryClient {
      override readonly backendId = 'daytona';
      override makeSession(state: FakeSandboxSessionState) {
        state.pauseOnExit = true;
        return {
          ...super.makeSession(state),
          shutdown: async () => {},
          delete: async () => {
            deleted.add(state.sessionId);
          },
        };
      }
      override async resume(state: FakeSandboxSessionState) {
        if (deleted.has(state.sessionId)) throw new Error('Deleted sandbox');
        return super.resume(state);
      }
    }
    const client = new Client(true);
    const sandbox = { client };
    const { agent, runner, result, getModel } = await cancelWorkerStream(
      sandbox,
      false,
    );
    const failure = new Error('Temporary lookup failure');
    getModel.mockRejectedValueOnce(failure);
    await expect(runner.run(agent, result.state, { sandbox })).rejects.toBe(
      failure,
    );
    expect(deleted).toContain('session-2');
    const retry = await runner.run(agent, result.state, { sandbox });
    expect(retry.finalOutput).toBe('done');
    expect(client.createCalls).toHaveLength(3);
  });

  it.each([false, true])(
    'retains the router checkpoint across repeated cleanup failures (cancel retry=%s)',
    async (cancelRetry) => {
      const client = new ApprovalRetryClient(true);
      const sandbox = { client };
      const { agent, runner, result } = await cancelWorkerStream(sandbox, true);
      const closeFailure = new Error('Router close failed again');
      const close = vi
        .spyOn(client.createdSessions[0]!, 'close')
        .mockRejectedValueOnce(new Error('Router close failed'))
        .mockRejectedValueOnce(closeFailure);
      const failure = new Error('Worker startup failed');
      vi.spyOn(client.createdSessions[1]!, 'start').mockRejectedValueOnce(
        failure,
      );
      const makeSession = client.makeSession.bind(client);
      const controller = new AbortController();
      const replacement = (state: FakeSandboxSessionState) => {
        const session = makeSession(state);
        const start = vi.spyOn(session, 'start');
        if (cancelRetry)
          start.mockImplementationOnce(async () => controller.abort());
        start.mockRejectedValueOnce(failure);
        return session;
      };
      const make = vi
        .spyOn(client, 'makeSession')
        .mockImplementationOnce(replacement);
      if (!cancelRetry) make.mockImplementationOnce(replacement);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const failStartup = () =>
          expect(runner.run(agent, result.state, { sandbox })).rejects.toBe(
            failure,
          );
        await failStartup();
        if (cancelRetry) {
          const cancelled = await runner.run(agent, result.state, {
            sandbox,
            stream: true,
            signal: controller.signal,
          });
          await expect(cancelled.completed).rejects.toBe(closeFailure);
        } else {
          await failStartup();
        }
        await failStartup();
      } finally {
        warn.mockRestore();
      }
      expect(close).toHaveBeenCalledTimes(3);
      client.resumeCalls.length = 0;
      const retry = await runner.run(agent, result.state, { sandbox });
      expect(retry.finalOutput).toBe('returned');
      expect(client.resumeCalls.map(({ state }) => state.sessionId)).toEqual([
        'session-2',
        'session-1',
      ]);
      expect(client.createCalls).toHaveLength(2);
    },
  );

  it('drops every alias of a shared live-only workspace after a preparation failure', async () => {
    class Client extends ApprovalRetryClient {
      override makeSession(state: FakeSandboxSessionState) {
        return {
          ...super.makeSession(state),
          directoryExists: async () => true,
        };
      }
    }
    const client = new Client(false);
    const shared = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'shared',
    });
    vi.spyOn(client, 'create')
      .mockResolvedValueOnce(shared)
      .mockResolvedValueOnce(shared);
    const sandbox = { client, cwd: 'tasks/a' };
    const { agent, runner, result } = await cancelWorkerStream(sandbox, true);
    expect(client.closeCalls).toEqual([]);
    const failure = new Error('Directory check failed');
    vi.spyOn(shared, 'directoryExists').mockRejectedValueOnce(failure);
    await expect(runner.run(agent, result.state, { sandbox })).rejects.toBe(
      failure,
    );
    expect(client.closeCalls).toEqual(['shared']);
    const retry = await runner.run(agent, result.state, { sandbox });
    expect(retry.finalOutput).toBe('returned');
    expect(client.resumeCalls).toHaveLength(0);
  });

  it.each([
    { mode: 'success', live: true },
    { mode: 'model lookup', live: true },
    { mode: 'startup', live: true },
    { mode: 'startup', live: true, policyOutage: true },
    { mode: 'model lookup', live: true, policyOutage: true },
    { mode: 'model lookup', live: false },
    { mode: 'startup', live: false },
  ])(
    'releases the router after resuming a cancelled worker stream %j',
    async ({ mode, live, policyOutage }) => {
      const failed = mode !== 'success';
      class Client extends ApprovalRetryClient {
        canReusePreservedOwnedSession() {
          return live;
        }
      }
      const client = new Client(true);
      const sandbox = { client };
      const { agent, runner, result, getModel } = await cancelWorkerStream(
        sandbox,
        failed,
      );
      expect(client.createCalls).toHaveLength(2);
      expect(client.closeCalls).toHaveLength(live ? 0 : 2);
      client.closeCalls.length = 0;
      if (failed) {
        const failure = new Error('Worker preparation failed');
        if (mode === 'model lookup') getModel.mockRejectedValueOnce(failure);
        else if (live) {
          vi.spyOn(client.createdSessions[1]!, 'start').mockRejectedValueOnce(
            failure,
          );
        } else {
          const makeSession = client.makeSession.bind(client);
          vi.spyOn(client, 'makeSession').mockImplementationOnce((state) => {
            const worker = makeSession(state);
            vi.spyOn(worker, 'start').mockRejectedValueOnce(failure);
            return worker;
          });
        }
        const policy = policyOutage
          ? failRouterPersistenceLookup(client)
          : vi.spyOn(client, 'canPersistOwnedSessionState');
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        client.serializedStates.length = 0;
        try {
          await expect(
            runner.run(agent, result.state, { sandbox }),
          ).rejects.toBe(failure);
          if (live) {
            expect(
              policy.mock.calls.filter(
                ([state]) => state.sessionId === 'session-1',
              ),
            ).toHaveLength(1);
          }
          if (policyOutage) {
            expect(
              client.serializedStates.map((s) => s.sessionId),
            ).not.toContain('session-1');
          }
          expect(warn).toHaveBeenCalledTimes(policyOutage ? 1 : 0);
        } finally {
          policy.mockRestore();
          warn.mockRestore();
        }
      } else {
        expect(
          (await runner.run(agent, result.state, { sandbox })).finalOutput,
        ).toBe('done');
      }
      const acquired = live
        ? ['session-1', 'session-2']
        : mode === 'startup'
          ? ['session-2']
          : [];
      expect(client.closeCalls.sort()).toEqual(acquired);
      if (failed) {
        client.resumeCalls.length = 0;
        const retry = await runner.run(agent, result.state, { sandbox });
        expect(retry.finalOutput).toBe('returned');
        expect(client.resumeCalls.map(({ state }) => state.sessionId)).toEqual([
          'session-2',
          'session-1',
        ]);
        expect(client.createCalls).toHaveLength(2);
      }
    },
  );

  it.each([
    'unstarted',
    'legacy',
    'legacy close failure',
    'legacy startup and close failure',
    'startup and close failure',
    'startup and preStop failure',
    'startup, preStop and close failure',
    'startup and stop failure',
    'startup, stop and delete failure',
    'running',
    'reusable',
  ])(
    'handles a %s handoff workspace across another interruption',
    async (mode) => {
      const failStart = mode.includes('startup');
      const failClose =
        mode.endsWith('close failure') || mode.endsWith('delete failure');
      const failCleanup = failStart || failClose;
      const legacy = mode.startsWith('legacy');
      const reusable =
        (legacy && failClose) || mode === 'running' || mode === 'reusable';
      class Client extends StartOnlyFakeSandboxClient {
        canReusePreservedOwnedSession() {
          return reusable;
        }
        override async resume(state: FakeSandboxSessionState) {
          if (reusable && this.closeCalls.includes(state.sessionId)) {
            throw new Error('Cannot reconnect to a closed workspace');
          }
          const session = await super.resume(state);
          if (mode === 'running') {
            session.running = async () => true;
          }
          return session;
        }
      }
      const client = new Client();
      const { agent, execute } = failCleanup
        ? approvalHandoff('run_llm_again', true)
        : approvalHandoff('stop_on_first_tool');
      const sandbox = { client };
      const first = await run(agent, 'Hello', { sandbox });
      const saved = JSON.parse(first.state.toString());
      if (legacy) {
        // Version 4 entries are readable but cannot be carried forward untouched.
        saved.$schemaVersion = '1.19';
        delete saved.currentResponseGeneratedItemOwnership;
        saved.sandbox.sessionState.version = 4;
        saved.sandbox.sessionsByAgent.Router.sessionState.version = 4;
        saved.sandbox.sessionsByAgent.Worker.sessionState.version = 4;
      }
      const state = await RunState.fromString(agent, JSON.stringify(saved));
      const original = structuredClone(state._sandbox!.sessionsByAgent.Router);
      client.serializedStates.length = 0;
      client.closeCalls.length = 0;
      client.startCalls.length = 0;
      if (failCleanup) {
        const closeError = new Error('Router close failed');
        const makeSession = client.makeSession.bind(client);
        vi.spyOn(client, 'makeSession').mockImplementationOnce((state) => {
          const router = makeSession(state);
          if (mode.includes('preStop')) {
            router.preStop = vi
              .fn()
              .mockRejectedValueOnce(new Error('Router preStop failed'));
          }
          if (mode.includes('stop')) {
            router.stop = vi
              .fn()
              .mockRejectedValueOnce(new Error('Router stop failed'));
            router.shutdown = async () => {};
            router.delete = async () => {};
          }
          const close = vi.spyOn(router, router.delete ? 'delete' : 'close');
          if (failClose) close.mockRejectedValueOnce(closeError);
          return router;
        });
        if (failStart) {
          const failure = new Error('Worker startup failed');
          vi.mocked(client.makeSession).mockImplementationOnce((state) => {
            const worker = makeSession(state);
            vi.spyOn(worker, 'start').mockRejectedValueOnce(failure);
            return worker;
          });
          const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
          try {
            await expect(run(agent, state, { sandbox })).rejects.toBe(failure);
            expect(warn).toHaveBeenCalledOnce();
          } finally {
            warn.mockRestore();
          }
          const router = client.resumedSessions[0]!;
          const close = vi.mocked(router.delete ?? router.close!);
          const resume = vi.spyOn(client, 'resume');
          const pending = await run(agent, state, { sandbox });
          expect(pending.interruptions).toHaveLength(1);
          expect(close).toHaveBeenCalledTimes(failClose ? 2 : 1);
          if (!legacy) {
            expect(resume.mock.calls[0]![0].sessionId).toBe('session-1');
            expect(close.mock.invocationCallOrder.at(-1)).toBeLessThan(
              resume.mock.invocationCallOrder[0]!,
            );
            pending.state.approve(pending.interruptions[0]!);
            expect(
              (await run(agent, pending.state, { sandbox })).finalOutput,
            ).toBe('returned');
            expect(execute).toHaveBeenCalledOnce();
          }
          return;
        }
        await expect(run(agent, state, { sandbox })).rejects.toBe(closeError);
        expect(state._sandbox?.sessionsByAgent.Router).toBeUndefined();
        state.approve(state.getInterruptions()[0]!);
        const create = client.create.bind(client);
        vi.spyOn(client, 'create').mockImplementationOnce(async (args) => {
          expect(client.closeCalls).toContain('session-1');
          return create(args);
        });
        const done = await run(agent, state, { sandbox });
        expect(done.finalOutput).toBe('returned');
        expect(client.closeCalls.sort()).toEqual([
          'session-1',
          'session-2',
          'session-3',
        ]);
        return;
      }
      const pending = await run(agent, state, { sandbox });
      expect(pending.interruptions).toHaveLength(1);
      if (reusable) {
        expect(client.closeCalls).toEqual([]);
        expect(client.serializedStates.map((s) => s.sessionId)).toEqual(
          mode === 'running' ? ['session-1', 'session-2'] : ['session-2'],
        );
        pending.state.approve(pending.interruptions[0]!);
        const done = await run(agent, pending.state, { sandbox });
        expect(done.finalOutput).toBe('approved');
        if (mode === 'reusable') {
          expect(client.serializedStates.map((s) => s.sessionId)).not.toContain(
            'session-1',
          );
        }
        expect(client.closeCalls.sort()).toEqual(['session-1', 'session-2']);
        return;
      }
      expect(pending.state._sandbox!.sessionsByAgent.Router).toEqual(
        mode === 'legacy' ? undefined : original,
      );
      expect(client.startCalls).toEqual([
        { sessionId: 'session-2', reason: 'resume' },
      ]);
      expect(client.serializedStates.map((s) => s.sessionId)).toEqual([
        'session-2',
      ]);
      expect(client.closeCalls.sort()).toEqual(['session-1', 'session-2']);
    },
  );

  it('starts adopted preserved sandbox sessions before agent execution', async () => {
    const client = new StartableFakeSandboxClient();
    const archiveLimits = {
      maxInputBytes: 10,
      maxExtractedBytes: 20,
      maxMembers: 30,
    };
    const clientOptions = { resumeAs: 'current-user' };
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        root: '/workspace',
        sessionId: 'resumed-session',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          preservedOwnedSession: true,
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'resumed-session',
          }),
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        archiveLimits,
        options: clientOptions,
      },
      runState: state,
    });

    await withTrace('adopted preserved session start test', async () => {
      await manager.adoptPreservedOwnedSessions();
      await manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await manager.cleanup(state);
    });

    expect(client.resumeCalls.map((call) => call.state.sessionId)).toEqual([
      'resumed-session',
    ]);
    expect(client.resumeCalls[0]?.archiveLimits).toEqual(archiveLimits);
    expect(client.resumeCalls[0]?.clientOptions).toBe(clientOptions);
    expect(client.startCalls).toEqual([
      {
        sessionId: 'resumed-session',
        reason: 'resume',
      },
    ]);
  });

  it('rejects serialized preserved replacement without trusted ownership', async () => {
    const client = new OptionFreshCreatingSerializedResumeFakeSandboxClient();
    const clientOptions = { resourcePolicy: 'new' };
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const sessionState = fakeSandboxSessionStateEnvelope({
      sessionId: 'preserved-with-old-resources',
    });
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          preservedOwnedSession: true,
          sessionState,
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, options: clientOptions },
      runState: state,
    });

    await expect(manager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'Sandbox client "fake-sandbox" cannot safely replace an owned sandbox from untrusted serialized state because remote ownership cannot be verified. Reconnect through a caller-managed sandbox selection, or explicitly clean up the old sandbox before starting a new run.',
    );

    expect(client.freshCreationChecks).toEqual([
      { archiveLimits: undefined, clientOptions },
    ]);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createCalls).toHaveLength(0);
    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toBeDefined();
  });

  it.each(['create', 'resume', 'provided', 'close failure'] as const)(
    'respects %s session ownership when sandbox startup fails',
    async (mode) => {
      const failure = new Error('Cannot start sandbox');
      const session = scriptedSandboxSession([
        { method: 'running', result: false },
        { method: 'start', error: failure },
        mode === 'close failure'
          ? { method: 'close', error: new Error('Cannot close sandbox') }
          : { method: 'close', result: undefined },
      ]);
      const serializeSessionState = vi.fn(async () => ({ id: 'unready' }));
      const client: SandboxClient = {
        backendId: 'test',
        create: async () => session,
        resume: async () => session,
        serializeSessionState,
      };
      const model = new ScriptedModel([]);
      const agent = new SandboxAgent({
        name: 'Worker',
        capabilities: [],
        model,
      });
      const sandbox =
        mode === 'provided'
          ? { session }
          : mode === 'resume'
            ? { client, sessionState: session.state }
            : { client };

      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await expect(run(agent, 'Hello', { sandbox })).rejects.toBe(failure);
        expect(warn).toHaveBeenCalledTimes(mode === 'close failure' ? 1 : 0);
      } finally {
        warn.mockRestore();
      }
      expect(model.calls).toHaveLength(0);
      expect(serializeSessionState).not.toHaveBeenCalled();
      expect(session.calls.map((call) => call.method)).toEqual(
        mode === 'provided'
          ? ['running', 'start']
          : ['running', 'start', 'close'],
      );
    },
  );

  it('does not restart provided sandbox sessions that report running', async () => {
    const client = new StartableFakeSandboxClient();
    const providedSession = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'provided-session',
    });
    await providedSession.start?.({ reason: 'test' });
    client.startCalls.length = 0;
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        session: providedSession,
      },
    });

    expect(client.startCalls).toEqual([]);
  });

  it('starts a shared provided sandbox session only once across agent keys', async () => {
    const client = new StartOnlyFakeSandboxClient();
    const providedSession = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'provided-session',
    });
    const firstAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const secondAgent = new SandboxAgent({
      name: 'SandboxReviewer',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      firstAgent as Agent<unknown, any>,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: {
        session: providedSession,
      },
      runState: state,
    });

    await withTrace('shared provided session start test', async () => {
      await manager.prepareAgent({
        currentAgent: firstAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await manager.prepareAgent({
        currentAgent: secondAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await manager.cleanup(state);
    });

    expect(client.startCalls).toEqual([
      {
        sessionId: 'provided-session',
        reason: 'provided',
      },
    ]);
  });

  it('allocates unique keys for runtime sandbox agents with duplicate names', async () => {
    const client = new FakeSandboxClient();
    const startingAgent = new Agent({
      name: 'Router',
      model: new RecordingModel([]),
    }) as Agent<unknown, AgentOutputType>;
    const firstAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'RuntimeWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        entries: {
          'first.txt': {
            type: 'file',
            content: 'first\n',
          },
        },
      }),
    });
    const secondAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'RuntimeWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        entries: {
          'second.txt': {
            type: 'file',
            content: 'second\n',
          },
        },
      }),
    });
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      startingAgent,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('runtime duplicate sandbox agent key test', async () => {
      await manager.prepareAgent({
        currentAgent: firstAgent,
        turnInput: [],
      });
      await manager.prepareAgent({
        currentAgent: secondAgent,
        turnInput: [],
      });
      await manager.cleanup(state, { preserveOwnedSessions: true });
    });

    expect(client.createCalls).toHaveLength(2);
    expect(client.createCalls[0]?.manifest.entries).toHaveProperty('first.txt');
    expect(client.createCalls[1]?.manifest.entries).toHaveProperty(
      'second.txt',
    );
    expect(Object.keys(state._sandbox?.sessionsByAgent ?? {})).toEqual([
      'RuntimeWorker',
      'RuntimeWorker_2',
    ]);
    expect(state._sandbox?.currentAgentKey).toBe('RuntimeWorker_2');
  });

  it('rebinds preserved runtime agent path grants with their original identities', async () => {
    const client = new RedactedHostPathSerializedResumeFakeSandboxClient();
    const startingAgent = new Agent({
      name: 'Router',
      model: new RecordingModel([]),
    }) as Agent<unknown, AgentOutputType>;
    const firstAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'RuntimeWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: '/private/tmp/runtime-worker-first',
            readOnly: true,
          },
        ],
      }),
    });
    const secondAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'RuntimeWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        extraPathGrants: [
          {
            path: '/mnt/shared-data',
            hostPath: '/private/tmp/runtime-worker-second',
            readOnly: true,
          },
        ],
      }),
    });
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      startingAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent,
      sandboxConfig: {
        client,
      },
    });

    await firstManager.prepareAgent({
      currentAgent: firstAgent,
      turnInput: [],
    });
    await firstManager.prepareAgent({
      currentAgent: secondAgent,
      turnInput: [],
    });
    state._currentAgent = secondAgent;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    expect(state._sandbox?.currentAgentKey).toBe('RuntimeWorker_2');
    expect(JSON.stringify(state._sandbox)).not.toContain('hostPath');

    const secondManager = new SandboxRuntimeManager({
      startingAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();

    expect(
      client.resumeCalls.map(
        ({ state: resumedState }) =>
          resumedState.manifest.extraPathGrants[0]?.hostPath,
      ),
    ).toEqual([
      '/private/tmp/runtime-worker-first',
      '/private/tmp/runtime-worker-second',
    ]);

    await secondManager.cleanup(state);
  });

  it('runs preStop without stopping provided sandbox sessions during cleanup', async () => {
    const client = new StandardLifecycleFakeSandboxClient();
    const providedSession = client.makeSession({
      manifest: new Manifest(),
      sessionId: 'provided-session',
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        session: providedSession,
      },
    });

    expect(client.lifecycleCalls).toEqual([
      {
        hook: 'preStop',
        sessionId: 'provided-session',
        reason: 'cleanup',
      },
    ]);
  });

  it('uses standardized shutdown hooks for owned sandbox cleanup', async () => {
    const client = new ShutdownOnlyFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(client.shutdownCalls).toEqual([
      {
        sessionId: 'session-1',
        reason: 'cleanup',
      },
    ]);
    expect(client.closeCalls).toEqual([]);
  });

  it('keeps lifecycle preStop when managed pre-stop hooks are installed', async () => {
    const calls: string[] = [];
    const session = scriptedSandboxSession([
      {
        method: 'preStop',
        respond: (call) => {
          calls.push(`preStop:${call.args[0]?.reason}`);
        },
      },
      {
        method: 'close',
        respond: () => {
          calls.push('close');
        },
      },
    ]);

    registerSandboxPreStopHook(session, () => {
      calls.push('hook');
    });

    await cleanupSandboxSession(session);

    expect(calls).toEqual(['hook', 'preStop:cleanup', 'close']);
    session.assertComplete();
  });

  it('passes preserveOwnedSessions through standardized lifecycle cleanup', async () => {
    const session = scriptedSandboxSession([
      {
        method: 'shutdown',
        match: (options) => {
          expect(options).toEqual({
            reason: 'cleanup',
            preserveOwnedSessions: true,
          });
        },
        result: undefined,
      },
    ]);

    await cleanupSandboxSession(session, { preserveOwnedSessions: true });

    session.assertComplete();
  });

  it('runs managed provider pre-stop hooks before serialization', async () => {
    const calls: string[] = [];
    const providerHooks = new Set<() => Promise<void> | void>();
    const session = scriptedSandboxSession([
      {
        method: 'registerPreStopHook',
        respond: (call) => {
          const hook = call.args[0];
          providerHooks.add(hook);
          return () => {
            providerHooks.delete(hook);
          };
        },
      },
    ]);

    const unregister = registerSandboxPreStopHook(session, () => {
      calls.push('hook');
    });

    await runSandboxSessionPreStopHooks(session);
    expect(calls).toEqual(['hook']);

    calls.length = 0;
    for (const hook of providerHooks) {
      await hook();
    }
    expect(calls).toEqual([]);

    unregister();
    expect(providerHooks.size).toBe(0);
    session.assertComplete();
  });

  it('cleans up sessions that only expose provider pre-stop hooks', async () => {
    const calls: string[] = [];
    const providerHooks = new Set<() => Promise<void> | void>();
    const session = scriptedSandboxSession([
      {
        method: 'registerPreStopHook',
        respond: (call) => {
          const hook = call.args[0];
          providerHooks.add(hook);
          return () => {
            providerHooks.delete(hook);
          };
        },
      },
    ]);

    registerSandboxPreStopHook(session, () => {
      calls.push('hook');
    });

    await cleanupSandboxSession(session);

    expect(calls).toEqual(['hook']);
    session.assertComplete();
  });

  it('runs standardized lifecycle cleanup hooks in order', async () => {
    const client = new StandardLifecycleFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(client.lifecycleCalls).toEqual([
      {
        hook: 'preStop',
        sessionId: 'session-1',
        reason: 'cleanup',
      },
      {
        hook: 'stop',
        sessionId: 'session-1',
        reason: 'cleanup',
      },
      {
        hook: 'shutdown',
        sessionId: 'session-1',
        reason: 'cleanup',
      },
      {
        hook: 'delete',
        sessionId: 'session-1',
        reason: 'cleanup',
      },
    ]);
    expect(client.closeCalls).toEqual([]);
  });

  it('continues lifecycle cleanup after an earlier hook fails', async () => {
    const client = new FailingStopLifecycleFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await expect(
      run(sandboxAgent, 'Hello', {
        sandbox: {
          client,
        },
      }),
    ).rejects.toThrow('stop failed');

    expect(client.lifecycleCalls).toEqual([
      {
        hook: 'preStop',
        sessionId: 'session-1',
        reason: 'cleanup',
      },
      {
        hook: 'stop',
        sessionId: 'session-1',
        reason: 'cleanup',
      },
      {
        hook: 'shutdown',
        sessionId: 'session-1',
        reason: 'cleanup',
      },
      {
        hook: 'delete',
        sessionId: 'session-1',
        reason: 'cleanup',
      },
    ]);
  });

  it.each(['save', 'release', 'caller-owned'])(
    'resumes a streamed approval only with a surviving workspace (%s)',
    async (phase) => {
      // Force the runner to close the live handle even after a successful save.
      const client = new SerializedResumeFakeSandboxClient();
      const sandbox =
        phase === 'caller-owned'
          ? {
              client,
              session: client.makeSession({
                manifest: new Manifest(),
                sessionId: 'provided',
              }),
            }
          : { client };
      const failure = new Error(phase + ' failed');
      const serialize = client.serializeSessionState.bind(client);
      vi.spyOn(client, 'serializeSessionState').mockImplementationOnce(
        async (state, options) => {
          if (phase !== 'release') throw failure;
          vi.spyOn(client.createdSessions[0]!, 'close').mockRejectedValueOnce(
            failure,
          );
          return serialize(state, options);
        },
      );
      const dispose = vi.fn();
      const processor = new RecordingTracingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const executed: unknown[] = [];
      class WorkspaceShell extends Capability {
        readonly type = 'workspace_shell';
        tools() {
          return [
            shellTool({
              needsApproval: true,
              shell: {
                run: async () => {
                  executed.push(this._session?.state.sessionId);
                  return { output: [] };
                },
              },
            }),
          ];
        }
      }
      const model = new ScriptedModel([
        [
          {
            type: 'shell_call',
            callId: 'write',
            status: 'completed',
            action: { commands: ['write marker'] },
          },
        ],
        [fakeModelMessage('done')],
      ]);
      const agent = new SandboxAgent({
        name: 'Worker',
        model,
        capabilities: [new WorkspaceShell()],
        tools: [
          computerTool({
            computer: { create: async () => new FakeComputer(), dispose },
          }),
        ],
      });
      const stream = await run(agent, 'Write', { stream: true, sandbox });
      await expect(stream.completed).rejects.toBe(failure);
      expect(stream.interruptions).toHaveLength(1);
      expect(executed).toEqual([]);
      expect(dispose).toHaveBeenCalledTimes(phase === 'save' ? 1 : 0);
      if (phase === 'caller-owned') {
        stream.state.approve(stream.interruptions[0]!);
        await run(agent, stream.state, { sandbox });
        expect(executed).toEqual(['provided']);
        expect(client.closeCalls).toEqual([]);
        return;
      }
      if (phase === 'release') {
        const restored = await RunState.fromString(
          agent,
          stream.state.toString(),
        );
        restored.approve(restored.getInterruptions()[0]!);
        expect((await run(agent, restored, { sandbox })).finalOutput).toBe(
          'done',
        );
        expect(client.resumeCalls[0]?.state.sessionId).toBe('session-1');
        expect(executed).toEqual(['session-1']);
        return;
      }

      expect(client.closeCalls).toEqual(['session-1']);
      expect(
        processor.spansEnded.filter((span) => span.spanData.type === 'agent'),
      ).toHaveLength(1);
      const lost = /sandbox workspace could not be saved/;
      expect(() => stream.state.toString()).toThrow(lost);
      expect(() => JSON.stringify(stream.state)).toThrow(lost);
      expect(() => stream.state.toJSON()).toThrow(lost);
      stream.state.approve(stream.interruptions[0]!);
      await expect(run(agent, stream.state, { sandbox })).rejects.toThrow(lost);
      expect(client.createCalls).toHaveLength(1);
      expect(executed).toEqual([]);
      expect(model.calls).toHaveLength(1);
    },
  );

  it('keeps the Session error but blocks recovery when the checkpoint workspace was lost', async () => {
    const client = new FakeSandboxClient();
    const sandbox = { client };
    const failure = new Error('Lost Session acknowledgement');
    const session = new MemorySession();
    const append = session.addItems.bind(session);
    vi.spyOn(session, 'addItems').mockImplementationOnce(async (items) => {
      await append(items);
      throw failure;
    });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    vi.spyOn(client, 'serializeSessionState').mockRejectedValueOnce(
      new Error('private save error'),
    );
    const model = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Wait')],
        usage: new Usage(),
        checkpointReason: 'yield',
      }),
    ]);
    const agent = new SandboxAgent({ name: 'Worker', model });
    const stream = await run(agent, 'Go', { session, sandbox, stream: true });
    await expect(stream.completed).rejects.toBe(failure);
    expect(warn).toHaveBeenCalledWith(
      'Sandbox save failed after an earlier run error.',
    );
    expect(stream.state.checkpointReason).toBe('yield');
    expect(() => stream.state.toString()).toThrow(
      /sandbox workspace could not be saved/,
    );
    const read = vi.spyOn(session, 'getItems');
    await expect(
      run(agent, stream.state, { session, sandbox, stream: true }),
    ).rejects.toThrow(/sandbox workspace could not be saved/);
    expect(read).not.toHaveBeenCalled();
    expect(model.calls).toHaveLength(1);
    expect(client.closeCalls).toEqual(['session-1']);
  });

  function sandboxConfirmation(model: ScriptedModel) {
    const execute = vi.fn(async () => 'ok');
    const agent = new SandboxAgent({
      name: 'Worker',
      model,
      tools: [
        tool({
          name: 'confirm',
          description: 'Confirm',
          parameters: z.object({}),
          needsApproval: true,
          execute,
        }),
      ],
    });
    return { agent, execute };
  }

  it('keeps an approved tool append failure primary when the workspace save also fails', async () => {
    const client = new FakeSandboxClient();
    const session = new MemorySession();
    const options = { sandbox: { client }, session };
    const { agent, execute } = sandboxConfirmation(
      new ScriptedModel([
        [functionCall('confirm', {}, { callId: 'confirm-1' })],
      ]),
    );
    const paused = await run(agent, 'Go', options);
    paused.state.approve(paused.interruptions[0]!);
    const failure = new Error('Append failed');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    vi.spyOn(session, 'addItems').mockRejectedValueOnce(failure);
    vi.spyOn(client, 'serializeSessionState').mockRejectedValueOnce(
      new Error('snapshot failed'),
    );
    await expect(run(agent, paused.state, options)).rejects.toBe(failure);
    expect(warn).toHaveBeenCalledWith(
      'Sandbox save failed after an earlier run error.',
    );
    expect(() => paused.state.toString()).toThrow(
      /sandbox workspace could not be saved/,
    );
    await expect(run(agent, paused.state, options)).rejects.toThrow(
      /sandbox workspace could not be saved/,
    );
    expect(execute).toHaveBeenCalledOnce();
  });

  it('leaves the previous sandbox checkpoint usable when a resumed approval cannot be saved', async () => {
    const client = new SerializedResumeFakeSandboxClient();
    const sandbox = { client };
    const model = new ScriptedModel([
      modelResponse({
        output: [],
        usage: new Usage(),
        checkpointReason: 'yield',
      }),
      [functionCall('confirm', {}, { callId: 'first' })],
      [functionCall('confirm', {}, { callId: 'retry' })],
      [fakeModelMessage('done')],
    ]);
    const { agent, execute } = sandboxConfirmation(model);
    const first = await run(agent, 'Go', { sandbox });
    const saved = first.state.toString();
    const failure = new Error('snapshot failed');
    vi.spyOn(client, 'serializeSessionState').mockRejectedValueOnce(failure);
    await expect(run(agent, first.state, { sandbox })).rejects.toBe(failure);
    first.state.approve(first.state.getInterruptions()[0]!);
    await expect(run(agent, first.state, { sandbox })).rejects.toThrow(
      /sandbox workspace could not be saved/,
    );
    expect(execute).not.toHaveBeenCalled();
    const retry = await run(agent, await RunState.fromString(agent, saved), {
      sandbox,
    });
    retry.state.approve(retry.interruptions[0]!);
    expect((await run(agent, retry.state, { sandbox })).finalOutput).toBe(
      'done',
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(client.createCalls).toHaveLength(1);
  });

  it('blocks the remaining approval when a bound live function ran before a failed save', async () => {
    const client = new FakeSandboxClient();
    const sandbox = { client };
    const agent = new SandboxAgent({
      name: 'Worker',
      capabilities: [
        shell({
          configureTools: (tools) =>
            tools.map((t) =>
              t.type === 'function' && t.name === 'exec_command'
                ? { ...t, needsApproval: async () => true }
                : t,
            ),
        }),
      ],
      model: new ScriptedModel([
        ['one', 'two'].map((callId) =>
          functionCall('exec_command', { cmd: callId }, { callId }),
        ),
      ]),
    });
    const paused = await run(agent, 'Go', { sandbox });
    paused.state.approve(paused.interruptions[0]!);
    const close = vi
      .spyOn(client.createdSessions[0]!, 'close')
      .mockRejectedValueOnce(new Error('temporary close failure'));
    const failure = new Error('snapshot failed');
    vi.spyOn(client, 'serializeSessionState').mockRejectedValueOnce(failure);
    await expect(run(agent, paused.state, { sandbox })).rejects.toBe(failure);
    expect(close).toHaveBeenCalledTimes(2);
    expect(client.closeCalls).toEqual(['session-1']);
    expect(paused.interruptions).toHaveLength(1);
    expect(client.execCommandCalls).toHaveLength(1);
    expect(() => paused.state.toString()).toThrow(
      /sandbox workspace could not be saved/,
    );
    paused.state.approve(paused.interruptions[0]!);
    await expect(run(agent, paused.state, { sandbox })).rejects.toThrow(
      /sandbox workspace could not be saved/,
    );
    expect(client.execCommandCalls).toHaveLength(1);
  });

  it('retries only unreleased owned handles once when a streamed handoff cannot be saved', async () => {
    const client = new FakeSandboxClient();
    const { agent } = approvalHandoff('run_llm_again');
    const failure = new Error('snapshot failed');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    const close = vi.fn(async () => {
      throw new Error('private release error');
    });
    const serialize = vi
      .spyOn(client, 'serializeSessionState')
      .mockImplementationOnce(async () => {
        const [router, worker] = client.createdSessions;
        // The router's final close succeeds despite its earlier lifecycle error.
        router!.preStop = async () => {
          throw new Error('pre-stop failed');
        };
        worker!.close = close;
        throw failure;
      });
    const stream = await run(agent, 'Go', {
      stream: true,
      sandbox: { client },
    });
    await expect(stream.completed).rejects.toBe(failure);
    expect(serialize).toHaveBeenCalledOnce();
    expect(client.closeCalls).toEqual(['session-1']);
    expect(close).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls).toEqual([
      ['Failed to release a sandbox session after retrying cleanup.'],
    ]);
    expect(() => stream.state.toString()).toThrow(
      /sandbox workspace could not be saved/,
    );
  });

  it.each(['append', 'handler'])(
    'preserves the stopped turn error and blocks retry after a failed save (%s)',
    async (source) => {
      const client = new FakeSandboxClient();
      const session = new MemorySession();
      const options = { sandbox: { client }, session };
      const model = new ScriptedModel([
        [functionCall('edit', {}, { callId: 'edit-1' })],
        [fakeModelMessage('done')],
      ]);
      const execute = vi.fn(async () => 'ok');
      const agent: Agent = new SandboxAgent({
        name: 'Worker',
        model,
        tools: [
          tool({
            name: 'edit',
            description: 'Edit',
            parameters: z.object({}),
            execute,
          }),
        ],
      });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      onTestFinished(() => {
        warn.mockRestore();
      });
      vi.spyOn(client, 'serializeSessionState').mockRejectedValueOnce(
        new Error('snapshot failed'),
      );
      let state: NonNullable<MaxTurnsExceededError['state']>;
      if (source === 'handler') {
        const failure = new Error('handler failed');
        const maxTurns = vi.fn((_input: { error: MaxTurnsExceededError }) => {
          throw failure;
        });
        await expect(
          run(agent, 'Go', {
            ...options,
            maxTurns: 1,
            errorHandlers: { maxTurns },
          }),
        ).rejects.toBe(failure);
        state = maxTurns.mock.calls[0]![0].error.state!;
      } else {
        vi.spyOn(session, 'addItems').mockRejectedValueOnce(
          new Error('append failed'),
        );
        const stream = await run(agent, 'Go', {
          ...options,
          stream: true,
          maxTurns: 1,
        });
        await expect(stream.completed).rejects.toBeInstanceOf(
          MaxTurnsExceededError,
        );
        state = stream.state;
      }
      expect(client.closeCalls).toEqual(['session-1']);
      expect(execute).toHaveBeenCalledOnce();
      const read = vi.spyOn(session, 'getItems');
      await expect(
        run(agent, state, { ...options, maxTurns: 2 }),
      ).rejects.toThrow(/sandbox workspace could not be saved/);
      expect(read).not.toHaveBeenCalled();
      expect(model.calls).toHaveLength(1);
      expect(warn).toHaveBeenCalled();
    },
  );

  it('closes owned sandbox sessions when serialization fails during cleanup', async () => {
    const client = new FakeSandboxClient();
    vi.spyOn(client, 'serializeSessionState').mockRejectedValue(
      new Error('snapshot failed'),
    );
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [fakeModelMessage('sandbox done')],
          usage: new Usage(),
        }),
      ]),
    });

    await expect(
      run(sandboxAgent, 'Hello', {
        sandbox: {
          client,
        },
      }),
    ).rejects.toThrow('snapshot failed');

    expect(client.closeCalls).toEqual(['session-1']);
  });

  it('does not preserve owned sessions when interruption serialization fails', async () => {
    const client = new ShutdownOnlyFakeSandboxClient();
    vi.spyOn(client, 'serializeSessionState').mockRejectedValue(
      new Error('snapshot failed'),
    );
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        sessionId: 'preserved-session',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          preservedOwnedSession: true,
          sessionState: fakeSandboxSessionStateEnvelope({
            sessionId: 'preserved-session',
          }),
        },
        OtherWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'OtherWorker',
          currentAgentName: 'OtherWorker',
          preservedOwnedSession: true,
          sessionState: fakeSandboxSessionStateEnvelope({
            sessionId: 'untouched-session',
          }),
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    await expect(
      manager.cleanup(state, { preserveOwnedSessions: true }),
    ).rejects.toThrow('snapshot failed');

    expect(client.shutdownCalls).toEqual([
      {
        sessionId: 'preserved-session',
        reason: 'cleanup',
      },
    ]);
    expect(state._sandbox).toMatchObject({
      currentAgentKey: 'OtherWorker',
      currentAgentName: 'OtherWorker',
      sessionState: {
        providerState: {
          sessionId: 'untouched-session',
        },
      },
      sessionsByAgent: {
        OtherWorker: {
          sessionState: {
            providerState: {
              sessionId: 'untouched-session',
            },
          },
        },
      },
    });
    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toBeUndefined();
  });

  it('keeps owned sandbox sessions alive across approval interruptions', async () => {
    const client = new NonPersistentFakeSandboxClient();
    const approvalTool = tool({
      name: 'needs_approval',
      description: 'requires approval',
      parameters: z.object({}).strict(),
      execute: async () => 'approved',
      needsApproval: true,
    });
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'approval-1',
            type: 'function_call',
            name: 'needs_approval',
            callId: 'approval-1',
            status: 'completed',
            arguments: '{}',
          } as any,
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      tools: [approvalTool],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const runner = new Runner();

    const firstResult = await runner.run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(firstResult.interruptions).toHaveLength(1);
    expect(firstResult.interruptions?.[0]?.agent).toBe(sandboxAgent);
    expect(firstResult.state._sandbox).toMatchObject({
      sessionsByAgent: {
        SandboxWorker: {
          currentAgentName: 'SandboxWorker',
        },
      },
    });
    expect(client.createCalls).toHaveLength(1);
    expect(client.closeCalls).toEqual([]);

    const approval = firstResult.interruptions?.[0];
    if (!approval) {
      throw new Error('Expected an approval interruption');
    }
    firstResult.state.approve(approval);

    const resumedResult = await runner.run(sandboxAgent, firstResult.state, {
      sandbox: {
        client,
      },
    });

    expect(resumedResult.finalOutput).toBe('sandbox done');
    expect(resumedResult.lastAgent).toBe(sandboxAgent);
    expect(client.createCalls).toHaveLength(1);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.closeCalls).toEqual(['session-1']);
  });

  async function approvedShellSession(
    client: ClosedHandleSerializedResumeFakeSandboxClient,
  ) {
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'shell-approval-1',
            type: 'function_call',
            name: 'exec_command',
            callId: 'shell-approval-1',
            status: 'completed',
            arguments: '{"cmd":"echo hi"}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      capabilities: [
        shell({
          configureTools: (tools) =>
            tools.map((capabilityTool) =>
              capabilityTool.type === 'function' &&
              capabilityTool.name === 'exec_command'
                ? { ...capabilityTool, needsApproval: async () => true }
                : capabilityTool,
            ),
        }),
      ],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const runner = new Runner();

    const firstResult = await runner.run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(firstResult.interruptions).toHaveLength(1);
    expect(client.execCommandCalls).toHaveLength(0);
    expect(client.closeCalls).toEqual(['session-1']);
    expect(
      firstResult.state._sandbox?.sessionsByAgent.SandboxWorker,
    ).toMatchObject({
      preservedOwnedSession: true,
      reuseLiveSession: false,
    });

    const approval = firstResult.interruptions?.[0];
    if (!approval) {
      throw new Error('Expected a shell approval interruption');
    }
    firstResult.state.approve(approval);

    return { runner, sandboxAgent, firstResult };
  }

  it('rebinds interrupted sandbox capability tools after resuming a closed preserved session', async () => {
    const client = new ClosedHandleSerializedResumeFakeSandboxClient();
    const { runner, sandboxAgent, firstResult } =
      await approvedShellSession(client);
    const resumedResult = await runner.run(sandboxAgent, firstResult.state, {
      sandbox: {
        client,
      },
    });

    expect(resumedResult.finalOutput).toBe('sandbox done');
    expect(client.resumeCalls).toHaveLength(1);
    expect(client.execCommandCalls).toHaveLength(1);
    expect(client.closeCalls).toEqual(['session-1', 'session-1']);
  });

  it('rebinds approved capability tools after a failed restore discards the last handle', async () => {
    const failure = new Error('Workspace startup failed');
    class Client extends ClosedHandleSerializedResumeFakeSandboxClient {
      canPersistOwnedSessionState() {
        return false;
      }
      override async resume(state: FakeSandboxSessionState) {
        const session = await super.resume(state);
        session.start = async () => {
          throw failure;
        };
        return session;
      }
    }
    const client = new Client();
    const { runner, sandboxAgent, firstResult } =
      await approvedShellSession(client);
    const sandbox = { client };
    await expect(
      runner.run(sandboxAgent, firstResult.state, { sandbox }),
    ).rejects.toBe(failure);
    expect(client.execCommandCalls).toHaveLength(0);
    const retry = await runner.run(sandboxAgent, firstResult.state, {
      sandbox,
    });
    expect(retry.finalOutput).toBe('sandbox done');
    expect(client.execCommandCalls).toHaveLength(1);
    expect(client.createCalls).toHaveLength(2);
  });

  it.each([
    'live',
    'restored',
    'replaced',
    'shadowed',
    'reapproved',
    'provided',
  ])(
    'native approval resume checks the prepared workspace (%s)',
    async (mode) => {
      const workspaces: (string | undefined)[] = [];
      // Capture the bound scope without executing any commands on the session.
      class WorkspaceShell extends Capability {
        readonly type = 'workspace_shell';
        tools() {
          return [
            shellTool({
              needsApproval: true,
              shell: {
                run: async () => {
                  workspaces.push(this._workspaceScope?.cwd);
                  return { output: [] };
                },
              },
            }),
          ];
        }
      }
      const client =
        new CwdAwareClosedHandleSerializedResumeFakeSandboxClient();
      const reapprove = mode === 'reapproved' || mode === 'provided';
      const sandbox =
        mode === 'provided'
          ? {
              session: client.makeSession({
                manifest: new Manifest({ root: '/workspace' }),
                sessionId: 'provided-session',
              }),
            }
          : { client };
      const agent = new SandboxAgent({
        name: 'workspace',
        model: new RecordingModel([
          modelResponse({
            output: (reapprove ? ['workspace', 'second'] : ['workspace']).map(
              (callId) => ({
                type: 'shell_call' as const,
                callId,
                status: 'completed' as const,
                action: { commands: ['synthetic'] },
              }),
            ),
            usage: new Usage(),
          }),
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
        capabilities: [new WorkspaceShell()],
        defaultManifest: new Manifest({ root: '/workspace' }),
      });
      const first = await run(agent, 'start', {
        sandbox: { ...sandbox, cwd: 'before' },
      });
      first.state.approve(first.interruptions[0]);
      if (reapprove) {
        const second = first.interruptions[1];
        first.state.reject(second);
        agent.on('agent_tool_end', (context) => context.approveTool(second));
        await expect(
          run(agent, first.state, { sandbox: { ...sandbox, cwd: 'after' } }),
        ).rejects.toThrow(/approved after workspace preparation/);
        expect(workspaces).toEqual(['after']);
        const retry = await run(agent, first.state, {
          sandbox: { ...sandbox, cwd: 'after' },
        });
        expect(retry.finalOutput).toBe('done');
        expect(workspaces).toEqual(['after', 'after']);
        return;
      }
      if (mode === 'replaced' || mode === 'shadowed') {
        if (mode === 'shadowed') {
          class OtherShell extends Capability {
            readonly type = 'other_shell';
            tools() {
              return [
                shellTool({
                  name: 'other',
                  allowedCallers: ['programmatic'],
                  shell: new FakeShell(),
                }),
              ];
            }
          }
          agent.capabilities.unshift(new OtherShell());
        } else {
          agent.capabilities = [new WorkspaceShell()];
        }
        await expect(
          run(agent, first.state, { sandbox: { client, cwd: 'after' } }),
        ).rejects.toThrow(
          mode === 'shadowed'
            ? /caller direct/
            : /different sandbox capability/,
        );
        expect(workspaces).toEqual([]);
        return;
      }
      const state =
        mode === 'restored'
          ? await RunState.fromString<undefined, typeof agent>(
              agent,
              first.state.toString(),
            )
          : first.state;
      const resumed = await run(agent, state, {
        sandbox: { client, cwd: 'after' },
      });
      expect(resumed.finalOutput).toBe('done');
      expect(workspaces).toEqual(['after']);
    },
  );

  it.each(['live', 'restored', 'provided', 'allowed', 'late'])(
    'native approval resume checks the prepared application recipient (%s)',
    async (mode) => {
      const client =
        new CwdAwareClosedHandleSerializedResumeFakeSandboxClient();
      const session =
        mode === 'provided'
          ? client.makeSession({
              manifest: new Manifest({ root: '/workspace' }),
              sessionId: 'provided-session',
            })
          : undefined;
      const shell = new FakeShell();
      const agent = new SandboxAgent({
        name: 'workspace',
        model: new RecordingModel([
          modelResponse({
            output: [
              {
                type: 'shell_call',
                callId: 'app',
                status: 'completed',
                action: { commands: ['synthetic'] },
              },
            ],
            usage: new Usage(),
          }),
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
        capabilities: [filesystem()],
        tools: [shellTool({ shell, needsApproval: true })],
        defaultManifest: new Manifest({ root: '/workspace' }),
      });
      const first = await run(agent, 'start', {
        sandbox: session ? { session } : { client, cwd: 'before' },
      });
      first.state.approve(first.interruptions[0]);
      if (mode !== 'live') {
        const prepared = new FakeShell();
        class WorkspaceShell extends Capability {
          readonly type = 'workspace_shell';
          tools() {
            return [
              shellTool({
                shell: prepared,
                allowedCallers:
                  mode === 'allowed' ? ['direct'] : ['programmatic'],
              }),
            ];
          }
        }
        if (mode === 'late') {
          agent.on('agent_tool_start', () => {
            agent.capabilities.push(new WorkspaceShell());
          });
        } else {
          agent.capabilities.push(new WorkspaceShell());
        }
        const restored = await RunState.fromString(
          agent,
          first.state.toString(),
        );
        const resumed = run(agent, restored, {
          sandbox: session
            ? { session }
            : {
                client,
                sessionState: {
                  manifest: new Manifest({ root: '/workspace' }),
                  sessionId: 'explicit-session',
                },
              },
        });
        if (mode === 'allowed') {
          expect((await resumed).finalOutput).toBe('done');
          expect(prepared.calls).toHaveLength(1);
        } else {
          await expect(resumed).rejects.toThrow(
            mode === 'late' ? /configuration changed/ : /caller direct/,
          );
          expect(prepared.calls).toHaveLength(0);
        }
      } else {
        agent.tools = [shellTool({ shell })];
        await expect(
          run(agent, first.state, { sandbox: { client, cwd: 'after' } }),
        ).rejects.toThrow(/configuration changed/);
      }
      expect(shell.calls).toHaveLength(0);
    },
  );

  it('rebinds an approved shell call to explicit session state', async () => {
    class SessionRecordingClient extends ClientEnvironmentPreparingFakeSandboxClient {
      readonly execSessionIds: string[] = [];

      override makeSession(
        state: FakeSandboxSessionState,
      ): SandboxSessionLike<FakeSandboxSessionState> {
        const session = super.makeSession(state);
        const execCommand = session.execCommand!.bind(session);
        return {
          ...session,
          execCommand: async (args) => {
            this.execSessionIds.push(state.sessionId);
            return await execCommand(args);
          },
        };
      }
    }

    const client = new SessionRecordingClient();
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'explicit-shell-approval-1',
            type: 'function_call',
            name: 'exec_command',
            callId: 'explicit-shell-approval-1',
            status: 'completed',
            arguments: '{"cmd":"echo explicit"}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      capabilities: [
        shell({
          configureTools: (tools) =>
            tools.map((capabilityTool) =>
              capabilityTool.type === 'function' &&
              capabilityTool.name === 'exec_command'
                ? { ...capabilityTool, needsApproval: async () => true }
                : capabilityTool,
            ),
        }),
      ],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const runner = new Runner();

    const firstResult = await runner.run(sandboxAgent, 'Hello', {
      sandbox: { client },
    });
    const approval = firstResult.interruptions?.[0];
    if (!approval) {
      throw new Error('Expected a shell approval interruption');
    }
    firstResult.state.approve(approval);

    const resumedResult = await runner.run(sandboxAgent, firstResult.state, {
      sandbox: {
        client,
        sessionState: {
          manifest: new Manifest({ root: '/workspace' }),
          sessionId: 'explicit-session',
        },
      },
    });

    expect(resumedResult.finalOutput).toBe('sandbox done');
    expect(client.resumeCalls.map((call) => call.state.sessionId)).toEqual([
      'explicit-session',
    ]);
    expect(client.execSessionIds).toEqual(['explicit-session']);
    expect(client.closeCalls).toEqual(['session-1', 'explicit-session']);
  });

  it('rebinds an approved shell call to the current cwd after interruption resume', async () => {
    const client = new CwdAwareClosedHandleSerializedResumeFakeSandboxClient();
    const sandboxModel = new RecordingModel([
      modelResponse({
        output: [
          {
            id: 'shell-cwd-approval-1',
            type: 'function_call',
            name: 'exec_command',
            callId: 'shell-cwd-approval-1',
            status: 'completed',
            arguments: '{"cmd":"pwd"}',
          } satisfies protocol.FunctionCallItem,
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('sandbox done')],
        usage: new Usage(),
      }),
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: sandboxModel,
      capabilities: [
        shell({
          configureTools: (tools) =>
            tools.map((capabilityTool) =>
              capabilityTool.type === 'function' &&
              capabilityTool.name === 'exec_command'
                ? { ...capabilityTool, needsApproval: async () => true }
                : capabilityTool,
            ),
        }),
      ],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const runner = new Runner();

    const firstResult = await runner.run(sandboxAgent, 'Hello', {
      sandbox: { client, cwd: 'tasks/a' },
    });
    const approval = firstResult.interruptions?.[0];
    if (!approval) {
      throw new Error('Expected a shell approval interruption');
    }
    firstResult.state.approve(approval);

    const resumedResult = await runner.run(sandboxAgent, firstResult.state, {
      sandbox: { client, cwd: 'tasks/b' },
    });

    expect(resumedResult.finalOutput).toBe('sandbox done');
    expect(client.resumeCalls).toHaveLength(1);
    expect(client.execCommandCalls).toEqual([
      expect.objectContaining({ cmd: 'pwd', workdir: 'tasks/b' }),
    ]);
  });

  it('preserves a terminal abort when closing the approved tool sandbox fails', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    const client = new RecoverableCloseFakeSandboxClient();
    const model = new ScriptedModel([
      [functionCall('confirm', {}, { callId: 'confirm-1' })],
      [fakeModelMessage('done')],
    ]);
    const agent = new SandboxAgent({
      name: 'Worker',
      model,
      modelSettings: { timeoutMs: 30_000 },
      tools: [
        tool({
          name: 'confirm',
          description: 'Confirm the request.',
          parameters: z.object({}),
          needsApproval: true,
          execute: async () => 'approved',
        }),
      ],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const sandbox = { client };
    const pending = await run(agent, 'hello', {
      conversationId: 'conv',
      sandbox,
    });
    pending.state.addInput('extra context');
    pending.state.approve(pending.interruptions[0]!);
    const controller = new AbortController();
    const reason = new Error('stop');
    const stream = await run(agent, pending.state, {
      sandbox,
      stream: true,
      signal: controller.signal,
    });
    for await (const event of stream) {
      if (
        event.type === 'raw_model_stream_event' &&
        event.data.type === 'response_done'
      ) {
        controller.abort(reason);
      }
    }
    await expect(stream.completed).rejects.toBe(reason);
    expect(client.closeAttempts).toEqual(['session-1']);
    expect(warn.mock.calls).toEqual([
      ['Sandbox cleanup failed after stream cancellation.'],
    ]);
    client.shouldFailClose = false;
    await expect(run(agent, stream.state, { sandbox })).rejects.toThrow(
      /accepted model response could not be processed/i,
    );
    expect(model.calls).toHaveLength(2);
  });

  it('reacquires preserved sessions when host approval completes the run', async () => {
    const client = new NonPersistentFakeSandboxClient();
    const approvalTool = tool({
      name: 'needs_approval',
      description: 'requires approval',
      parameters: z.object({}).strict(),
      execute: async () => 'approved',
      needsApproval: true,
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [
            {
              id: 'approval-1',
              type: 'function_call',
              name: 'needs_approval',
              callId: 'approval-1',
              status: 'completed',
              arguments: '{}',
            } as any,
          ],
          usage: new Usage(),
        }),
      ]),
      tools: [approvalTool],
      toolUseBehavior: 'stop_on_first_tool',
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const runner = new Runner();

    const firstResult = await runner.run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });
    const approval = firstResult.interruptions?.[0];
    if (!approval) {
      throw new Error('Expected an approval interruption');
    }
    firstResult.state.approve(approval);

    const resumedResult = await runner.run(sandboxAgent, firstResult.state, {
      sandbox: {
        client,
      },
    });

    expect(resumedResult.finalOutput).toBe('approved');
    expect(client.createCalls).toHaveLength(1);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.closeCalls).toEqual(['session-1']);
    expect(resumedResult.state._sandbox).toBeUndefined();
  });

  it('clears preserved sandbox state for non-sandbox interruption resumes without a client', async () => {
    const plainAgent = new Agent({
      name: 'PlainAgent',
      model: new RecordingModel([]),
    }) as Agent<unknown, AgentOutputType>;
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      plainAgent,
      1,
    );
    state._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [] },
    };
    state._lastTurnResponse = {
      output: [],
      usage: new Usage(),
    };
    state._lastProcessedResponse = {
      newItems: [],
      functions: [],
      computerActions: [],
      shellActions: [],
      applyPatchActions: [],
      handoffs: [],
      mcpApprovalRequests: [],
      toolsUsed: [],
    } as any;
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        root: '/workspace',
        sessionId: 'sandbox-worker-old',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          preservedOwnedSession: true,
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'sandbox-worker-old',
          }),
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: plainAgent,
      runState: state,
    });

    await expect(
      prepareSandboxInterruptedTurnResume({
        startingAgent: plainAgent,
        state,
        sandboxRuntime: manager,
      }),
    ).resolves.toBeUndefined();
    await manager.cleanup(state);

    expect(state._sandbox).toBeUndefined();
  });

  it('closes live preserved owned sessions on non-sandbox interruption cleanup', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const plainAgent = new Agent({
      name: 'PlainAgent',
      model: new RecordingModel([]),
    }) as Agent<unknown, AgentOutputType>;
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await firstManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });
    expect(client.closeCalls).toEqual([]);

    state._currentAgent = plainAgent;
    state._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [] },
    };
    state._lastTurnResponse = {
      output: [],
      usage: new Usage(),
    };
    state._lastProcessedResponse = {
      newItems: [],
      functions: [],
      computerActions: [],
      shellActions: [],
      applyPatchActions: [],
      handoffs: [],
      mcpApprovalRequests: [],
      toolsUsed: [],
    } as any;

    const secondManager = new SandboxRuntimeManager({
      startingAgent: plainAgent,
      runState: state,
    });

    await prepareSandboxInterruptedTurnResume({
      startingAgent: plainAgent,
      state,
      sandboxRuntime: secondManager,
    });
    await secondManager.cleanup(state);

    expect(client.closeCalls).toEqual(['session-1']);
    expect(state._sandbox).toBeUndefined();
  });

  it('continues closing live preserved owned sessions after a close failure', async () => {
    const failingSessionIds = new Set(['session-1']);
    const client = new SelectiveCloseFailureFakeSandboxClient(
      failingSessionIds,
    );
    const firstSandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const secondSandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const plainAgent = new Agent({
      name: 'PlainAgent',
      model: new RecordingModel([]),
    }) as Agent<unknown, AgentOutputType>;
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      firstSandboxAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstSandboxAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await firstManager.prepareAgent({
      currentAgent: firstSandboxAgent,
      turnInput: [],
    });
    await firstManager.prepareAgent({
      currentAgent: secondSandboxAgent,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    state._currentAgent = plainAgent;
    state._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [] },
    };
    state._lastTurnResponse = {
      output: [],
      usage: new Usage(),
    };
    state._lastProcessedResponse = {
      newItems: [],
      functions: [],
      computerActions: [],
      shellActions: [],
      applyPatchActions: [],
      handoffs: [],
      mcpApprovalRequests: [],
      toolsUsed: [],
    } as any;

    const secondManager = new SandboxRuntimeManager({
      startingAgent: plainAgent,
      runState: state,
    });

    await prepareSandboxInterruptedTurnResume({
      startingAgent: plainAgent,
      state,
      sandboxRuntime: secondManager,
    });
    await expect(secondManager.cleanup(state)).rejects.toThrow(
      'Failed to close session-1',
    );

    expect(client.closeAttempts).toEqual(['session-1', 'session-2']);
    expect(client.closeCalls).toEqual(['session-2']);
    expect(state._sandbox?.sessionsByAgent.FirstSandboxWorker).toBeDefined();
    expect(state._sandbox?.sessionsByAgent.SecondSandboxWorker).toBeUndefined();

    failingSessionIds.clear();
    const thirdManager = new SandboxRuntimeManager({
      startingAgent: plainAgent,
      runState: state,
    });
    await thirdManager.cleanup(state);

    expect(client.closeAttempts).toEqual([
      'session-1',
      'session-2',
      'session-1',
    ]);
    expect(client.closeCalls).toEqual(['session-2', 'session-1']);
    expect(state._sandbox).toBeUndefined();
  });

  it('retains failed serialized cleanup entries when a sibling close succeeds', async () => {
    const failingSessionIds = new Set(['session-1']);
    const client = new SelectiveCloseFailureFakeSandboxClient(
      failingSessionIds,
    );
    const firstAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const secondAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      firstAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent,
      turnInput: [],
    });
    await firstManager.prepareAgent({
      currentAgent: secondAgent,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const restoredState = await RunState.fromString(
      firstAgent,
      state.toString(),
    );
    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: restoredState,
    });
    await expect(secondManager.cleanup(restoredState)).rejects.toThrow(
      'Failed to close session-1',
    );

    expect(client.closeCalls).toEqual(['session-2']);
    expect(
      restoredState._sandbox?.sessionsByAgent.FirstSandboxWorker,
    ).toBeDefined();
    expect(
      restoredState._sandbox?.sessionsByAgent.SecondSandboxWorker,
    ).toBeUndefined();

    failingSessionIds.clear();
    const thirdManager = new SandboxRuntimeManager({
      startingAgent: firstAgent,
      sandboxConfig: { client },
      runState: restoredState,
    });
    await thirdManager.cleanup(restoredState);

    expect(client.closeCalls).toEqual(['session-2', 'session-1']);
    expect(restoredState._sandbox).toBeUndefined();
  });

  it('closes mixed live and restorable preserved sessions on non-sandbox interruption cleanup', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const plainAgent = new Agent({
      name: 'PlainAgent',
      model: new RecordingModel([]),
    }) as Agent<unknown, AgentOutputType>;
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await firstManager.prepareAgent({
      currentAgent: sandboxAgent,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });
    state._sandbox!.sessionsByAgent.OtherWorker = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'OtherWorker',
      currentAgentName: 'OtherWorker',
      preservedOwnedSession: true,
      sessionState: fakeSandboxSessionStateEnvelope({
        root: '/workspace',
        sessionId: 'other-worker-old',
      }),
    };

    state._currentAgent = plainAgent;
    state._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [] },
    };
    state._lastTurnResponse = {
      output: [],
      usage: new Usage(),
    };
    state._lastProcessedResponse = {
      newItems: [],
      functions: [],
      computerActions: [],
      shellActions: [],
      applyPatchActions: [],
      handoffs: [],
      mcpApprovalRequests: [],
      toolsUsed: [],
    } as any;

    const secondManager = new SandboxRuntimeManager({
      startingAgent: plainAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await prepareSandboxInterruptedTurnResume({
      startingAgent: plainAgent,
      state,
      sandboxRuntime: secondManager,
    });
    await secondManager.cleanup(state);

    expect(client.resumeCalls.map((call) => call.state.sessionId)).toEqual([
      'other-worker-old',
    ]);
    expect(client.closeCalls).toEqual(['session-1', 'other-worker-old']);
    expect(state._sandbox).toBeUndefined();
  });

  it('closes restorable preserved owned sessions on non-sandbox interruption cleanup', async () => {
    const client = new FakeSandboxClient();
    const plainAgent = new Agent({
      name: 'PlainAgent',
      model: new RecordingModel([]),
    }) as Agent<unknown, AgentOutputType>;
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      plainAgent,
      1,
    );
    state._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [] },
    };
    state._lastTurnResponse = {
      output: [],
      usage: new Usage(),
    };
    state._lastProcessedResponse = {
      newItems: [],
      functions: [],
      computerActions: [],
      shellActions: [],
      applyPatchActions: [],
      handoffs: [],
      mcpApprovalRequests: [],
      toolsUsed: [],
    } as any;
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        root: '/workspace',
        sessionId: 'sandbox-worker-old',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          preservedOwnedSession: true,
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'sandbox-worker-old',
          }),
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: plainAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await prepareSandboxInterruptedTurnResume({
      startingAgent: plainAgent,
      state,
      sandboxRuntime: manager,
    });
    expect(client.resumeCalls).toHaveLength(0);

    await manager.cleanup(state);

    expect(client.resumeCalls.map((call) => call.state.sessionId)).toEqual([
      'sandbox-worker-old',
    ]);
    expect(client.closeCalls).toEqual(['sandbox-worker-old']);
    expect(state._sandbox).toBeUndefined();
  });

  it('preserves sandbox state when interruption resume setup cannot adopt preserved sessions', async () => {
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const sandboxState = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        root: '/workspace',
        sessionId: 'sandbox-worker-old',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          preservedOwnedSession: true,
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'sandbox-worker-old',
          }),
        },
      },
    };
    state._currentStep = {
      type: 'next_step_interruption',
      data: { interruptions: [] },
    };
    state._lastTurnResponse = {
      output: [],
      usage: new Usage(),
    };
    state._lastProcessedResponse = {
      newItems: [],
      functions: [],
      computerActions: [],
      shellActions: [],
      applyPatchActions: [],
      handoffs: [],
      mcpApprovalRequests: [],
      toolsUsed: [],
    } as any;
    state._sandbox = sandboxState;
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      runState: state,
    });

    await expect(
      prepareSandboxInterruptedTurnResume({
        startingAgent: sandboxAgent,
        state,
        sandboxRuntime: manager,
      }),
    ).rejects.toThrow(
      'Sandbox client must be configured to restore preserved sandbox sessions.',
    );
    await manager.cleanup(state, { preserveOwnedSessions: true });

    expect(state._sandbox).toBe(sandboxState);
  });

  it('closes untouched preserved owned sessions after interruption resume', async () => {
    const client = new NonPersistentFakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/workspace' }),
    });
    const state = new RunState<unknown, Agent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState: fakeSandboxSessionStateEnvelope({
        root: '/workspace',
        sessionId: 'sandbox-worker-old',
      }),
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          preservedOwnedSession: true,
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'sandbox-worker-old',
          }),
        },
        OtherWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'OtherWorker',
          currentAgentName: 'OtherWorker',
          preservedOwnedSession: true,
          sessionState: fakeSandboxSessionStateEnvelope({
            root: '/workspace',
            sessionId: 'other-worker-old',
          }),
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('preserved owned session cleanup test', async () => {
      await manager.adoptPreservedOwnedSessions();
      await manager.prepareAgent({
        currentAgent: sandboxAgent,
        turnInput: [],
      });
      await manager.cleanup(state);
    });

    expect(client.resumeCalls.map((call) => call.state.sessionId)).toEqual([
      'sandbox-worker-old',
      'other-worker-old',
    ]);
    expect(client.closeCalls).toEqual([
      'sandbox-worker-old',
      'other-worker-old',
    ]);
    expect(state._sandbox).toBeUndefined();
  });

  it('closes owned sandbox sessions on interruption when state cannot be serialized', async () => {
    const client = new FakeSandboxClient();
    Object.defineProperty(client, 'serializeSessionState', {
      value: undefined,
    });
    const approvalTool = tool({
      name: 'needs_approval',
      description: 'requires approval',
      parameters: z.object({}).strict(),
      execute: async () => 'approved',
      needsApproval: true,
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([
        modelResponse({
          output: [
            {
              id: 'approval-1',
              type: 'function_call',
              name: 'needs_approval',
              callId: 'approval-1',
              status: 'completed',
              arguments: '{}',
            } as any,
          ],
          usage: new Usage(),
        }),
      ]),
      tools: [approvalTool],
      defaultManifest: new Manifest({ root: '/workspace' }),
    });

    const result = await new Runner().run(sandboxAgent, 'Hello', {
      sandbox: {
        client,
      },
    });

    expect(result.interruptions).toHaveLength(1);
    expect(result.state._sandbox).toBeUndefined();
    expect(client.closeCalls).toEqual(['session-1']);
  });

  it('drops stale preserved owned sessions when owned sessions are not serialized', async () => {
    const client = new FakeSandboxClient();
    const currentSession = client.makeSession({
      manifest: new Manifest({ root: '/workspace' }),
      sessionId: 'current-session',
    });

    const result = await serializeSandboxRuntimeState({
      client,
      sandboxState: {
        backendId: 'fake-sandbox',
        currentAgentKey: 'PreservedWorker',
        currentAgentName: 'PreservedWorker',
        sessionState: fakeSandboxSessionStateEnvelope({
          root: '/workspace',
          sessionId: 'preserved-session',
        }),
        sessionsByAgent: {
          PreservedWorker: {
            backendId: 'fake-sandbox',
            currentAgentKey: 'PreservedWorker',
            currentAgentName: 'PreservedWorker',
            preservedOwnedSession: true,
            sessionState: fakeSandboxSessionStateEnvelope({
              root: '/workspace',
              sessionId: 'preserved-session',
            }),
          },
          HandoffWorker: {
            backendId: 'fake-sandbox',
            currentAgentKey: 'HandoffWorker',
            currentAgentName: 'HandoffWorker',
            sessionState: fakeSandboxSessionStateEnvelope({
              root: '/workspace',
              sessionId: 'handoff-session',
            }),
          },
        },
      },
      sessionsByAgentKey: new Map([['CurrentWorker', currentSession]]),
      sessionAgentNamesByKey: new Map([['CurrentWorker', 'CurrentWorker']]),
      ownedSessionAgentKeys: new Set(['CurrentWorker']),
      includeOwnedSessions: false,
      preferredCurrentAgentKey: 'CurrentWorker',
    });

    expect(result?.currentAgentKey).toBe('CurrentWorker');
    expect(result?.sessionsByAgent.PreservedWorker).toBeUndefined();
    expect(
      result?.sessionsByAgent.HandoffWorker?.sessionState.providerState,
    ).toMatchObject({
      sessionId: 'handoff-session',
    });
    expect(
      result?.sessionsByAgent.CurrentWorker?.preservedOwnedSession,
    ).toBeUndefined();
    expect(client.serializedOptions).toEqual([
      {
        preserveOwnedSession: false,
        reuseLiveSession: true,
        willCloseAfterSerialize: true,
      },
    ]);
  });

  it('retains untouched released v5 sessions across RunState reserialization and later resume', async () => {
    const client = new FakeSandboxClient();
    const agent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const other = new SandboxAgent<unknown, AgentOutputType>({
      name: 'OtherWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState(new RunContext(), 'Hello', agent, 1);
    const entry = (name: string, sessionId: string) => ({
      backendId: client.backendId,
      currentAgentKey: name,
      currentAgentName: name,
      sessionState: fakeSandboxSessionStateEnvelope(
        { sessionId },
        { version: 5 },
      ),
    });
    const current = entry('SandboxWorker', 'current-v5');
    state._sandbox = {
      ...current,
      sessionsByAgent: {
        SandboxWorker: current,
        OtherWorker: entry('OtherWorker', 'untouched-v5'),
      },
    };
    expect(state.toJSON().$schemaVersion).toBe('1.23');
    const restored = await RunState.fromString(agent, state.toString());
    const manager = new SandboxRuntimeManager({
      startingAgent: agent,
      sandboxConfig: { client },
      runState: restored,
    });
    await manager.prepareAgent({ currentAgent: agent, turnInput: [] });
    await manager.cleanup(restored, { preserveOwnedSessions: true });
    expect(
      restored._sandbox?.sessionsByAgent.OtherWorker?.sessionState,
    ).toMatchObject({
      version: 5,
      providerState: { sessionId: 'untouched-v5' },
    });
    expect(restored.toJSON().$schemaVersion).toBe('1.24');
    const resumed = await RunState.fromString(agent, restored.toString());
    const later = new SandboxRuntimeManager({
      startingAgent: agent,
      sandboxConfig: { client },
      runState: resumed,
    });
    await later.prepareAgent({ currentAgent: other, turnInput: [] });
    expect(client.resumeCalls.map((call) => call.state.sessionId)).toContain(
      'untouched-v5',
    );
    expect(client.createCalls).toHaveLength(0);
    await later.cleanup(resumed);
  });

  it('drops untouched legacy session envelopes when serializing current runtime state', async () => {
    const client = new FakeSandboxClient();
    const currentSession = client.makeSession({
      manifest: new Manifest({ root: '/workspace' }),
      sessionId: 'current-session',
    });
    const legacySessionState = fakeSandboxSessionStateEnvelope(
      {
        sessionId: 'legacy-session',
        environment: {
          AWS_SECRET_ACCESS_KEY: 'LEGACY_PROVIDER_SECRET_SENTINEL',
        },
      },
      { version: 2 },
    );

    const result = await serializeSandboxRuntimeState({
      client,
      sandboxState: {
        backendId: 'fake-sandbox',
        currentAgentKey: 'LegacyWorker',
        currentAgentName: 'LegacyWorker',
        sessionState: legacySessionState,
        sessionsByAgent: {
          LegacyWorker: {
            backendId: 'fake-sandbox',
            currentAgentKey: 'LegacyWorker',
            currentAgentName: 'LegacyWorker',
            sessionState: legacySessionState,
          },
        },
      },
      sessionsByAgentKey: new Map([['CurrentWorker', currentSession]]),
      sessionAgentNamesByKey: new Map([['CurrentWorker', 'CurrentWorker']]),
      ownedSessionAgentKeys: new Set(['CurrentWorker']),
      preferredCurrentAgentKey: 'CurrentWorker',
    });

    expect(result?.sessionsByAgent.LegacyWorker).toBeUndefined();
    expect(result?.sessionsByAgent.CurrentWorker?.sessionState.version).toBe(
      SANDBOX_SESSION_STATE_VERSION,
    );
    expect(JSON.stringify(result)).not.toContain(
      'LEGACY_PROVIDER_SECRET_SENTINEL',
    );
  });

  it('does not reapply an unchanged manifest to a provided session', async () => {
    const applyManifest = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        root: '/workspace',
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'template\n',
          },
        },
      }),
    });
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state: {
        sessionId: 'provided-session',
        manifest: new Manifest({
          root: '/workspace',
          entries: {
            'notes.txt': {
              type: 'file',
              content: 'template\n',
            },
          },
        }),
      },
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        session: providedSession,
      },
    });

    await withTrace('provided session test', async () => {
      await manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
    });

    expect(applyManifest).not.toHaveBeenCalled();
  });

  it('preserves an existing provider-native mount in additive provided-session overrides', async () => {
    const liveManifest = new Manifest({
      root: '/workspace',
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountStrategy: { type: 'modal_cloud_bucket' },
        }),
      },
    });
    captureLiveMountCredentialAuthority(liveManifest, {});
    const applyManifest = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      defaultManifest: new Manifest({
        root: '/workspace',
        entries: {
          'added.txt': file({ content: 'added' }),
        },
      }),
    });
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state: {
        sessionId: 'provided-session',
        manifest: liveManifest,
        environment: {},
      },
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { session: providedSession },
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(applyManifest).toHaveBeenCalledOnce();
    expect(applyManifest.mock.calls[0]?.[0].entries).toMatchObject({
      'added.txt': { type: 'file' },
    });
    expect(providedSession.state.manifest.mountTargets()).toHaveLength(1);
  });

  it.each([
    {
      label: 'removed provider credentials',
      liveManifest: () =>
        new Manifest({
          entries: {
            remote: s3Mount({
              bucket: 'private',
              mountStrategy: inContainerMountStrategy(),
            }),
          },
        }).withInContainerMountBroadCredentialExposureAcknowledged('remote'),
      targetManifest: (live: Manifest) => live,
      liveEnvironment: {
        AWS_ACCESS_KEY_ID: 'old-access',
        AWS_SECRET_ACCESS_KEY: 'old-secret',
      },
    },
    {
      label: 'rotated manifest resolver credentials',
      liveManifest: () => {
        let accessKey = 'old-access';
        const manifest = new Manifest({
          environment: {
            AWS_ACCESS_KEY_ID: async () => accessKey,
            AWS_SECRET_ACCESS_KEY: async () => 'shared-secret',
          },
          entries: {
            remote: s3Mount({
              bucket: 'private',
              mountStrategy: inContainerMountStrategy(),
            }),
          },
        }).withInContainerMountBroadCredentialExposureAcknowledged('remote');
        accessKey = 'new-access';
        return manifest;
      },
      targetManifest: (live: Manifest) => live,
      liveEnvironment: {
        AWS_ACCESS_KEY_ID: 'old-access',
        AWS_SECRET_ACCESS_KEY: 'shared-secret',
      },
    },
  ])(
    'rejects provided mounts with $label before reuse',
    async ({ liveManifest, targetManifest, liveEnvironment }) => {
      const manifest = liveManifest();
      captureLiveMountCredentialAuthority(manifest, liveEnvironment);
      const applyManifest = vi.fn();
      const sandboxAgent = new SandboxAgent({
        name: 'SandboxWorker',
        defaultManifest: targetManifest(manifest),
      });
      const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
        state: {
          sessionId: 'provided-session',
          manifest,
          environment: liveEnvironment,
        },
        createEditor: () => new StubEditor(),
        execCommand: async () => 'ok',
        applyManifest,
      };
      const manager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent as Agent<unknown, any>,
        sandboxConfig: { session: providedSession },
      });

      await expect(
        manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        }),
      ).rejects.toThrow(/mount environment authority/u);
      expect(applyManifest).not.toHaveBeenCalled();
    },
  );

  it('rejects a tombstoned provided session before unchanged reuse', async () => {
    const applyManifest = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      capabilities: [],
    });
    const state: FakeSandboxSessionState = {
      sessionId: 'provided-session',
      manifest: new Manifest(),
    };
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state,
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      applyManifest,
    };
    markSandboxSessionStateUnsafe(state);
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { session: providedSession },
    });

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      }),
    ).rejects.toThrow(/privileged manifest transition failed/u);
    expect(applyManifest).not.toHaveBeenCalled();
  });

  it('rejects a tombstoned session cached by the same manager', async () => {
    const client = new FakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      capabilities: [],
    });
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    markSandboxSessionStateUnsafe(client.createdSessions[0]!.state);

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      }),
    ).rejects.toThrow(/privileged manifest transition failed/u);
    expect(client.createdSessions).toHaveLength(1);
  });

  it.each([
    {
      label: 'explicit',
      manifest: new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            accessKeyId: 'access-key',
            secretAccessKey: 'secret-key',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
      }),
      environment: {},
      expectedError: /model-controlled sandbox/u,
    },
    {
      label: 'ambient',
      manifest: new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
      }),
      environment: {
        AWS_ACCESS_KEY_ID: 'ambient-access',
        AWS_SECRET_ACCESS_KEY: 'ambient-secret',
      },
      expectedError: /model-controlled sandbox/u,
    },
    {
      label: 'typed opaque config',
      manifest: new Manifest({
        entries: {
          remote: {
            type: 's3_mount',
            bucket: 'private',
            config: { token: 'TYPED_CONFIG_SENTINEL' },
            mountStrategy: inContainerMountStrategy(),
          },
        },
      }),
      environment: {},
      expectedError: /does not support exposing these credential fields/u,
    },
  ])(
    'rejects $label credentials on provided live sessions',
    async ({ manifest, environment, expectedError }) => {
      const applyManifest = vi.fn();
      const sandboxAgent = new SandboxAgent({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: manifest,
      });
      const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
        state: {
          sessionId: 'provided-session',
          manifest,
          environment: environment as Record<string, string>,
        },
        createEditor: () => new StubEditor(),
        execCommand: async () => 'ok',
        viewImage: async () => ({
          type: 'image',
          image: {
            data: Uint8Array.from([137, 80, 78, 71]),
            mediaType: 'image/png',
          },
        }),
        applyManifest,
      };
      const manager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent as Agent<unknown, any>,
        sandboxConfig: { session: providedSession },
      });

      await expect(
        manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        }),
      ).rejects.toThrow(expectedError);
      expect(applyManifest).not.toHaveBeenCalled();
    },
  );

  it('rejects provided sessions whose resolved credential file is a manifest entry', async () => {
    const manifest = new Manifest({
      environment: {
        GOOGLE_APPLICATION_CREDENTIALS: async () => '/workspace/gcp.json',
      },
      entries: {
        'gcp.json': file({ content: 'GCP_FILE_SECRET_SENTINEL' }),
        remote: {
          type: 'gcs_mount',
          bucket: 'private',
          mountStrategy: inContainerMountStrategy(),
        },
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const applyManifest = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: manifest,
    });
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state: {
        sessionId: 'provided-session',
        manifest,
        environment: {
          GOOGLE_APPLICATION_CREDENTIALS: '/workspace/gcp.json',
        },
      },
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { session: providedSession },
    });

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      }),
    ).rejects.toThrow(/serialized manifest entry/u);
    expect(applyManifest).not.toHaveBeenCalled();
  });

  it('accepts acknowledged credentials on a provided live session', async () => {
    const manifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const applyManifest = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: manifest,
    });
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state: { sessionId: 'provided-session', manifest, environment: {} },
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { session: providedSession },
    });

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      }),
    ).resolves.toBeDefined();
    expect(applyManifest).not.toHaveBeenCalled();
  });

  it('accepts a credential-redacted provided mount when live authority matches the trusted manifest', async () => {
    const trustedManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'access-key',
          secretAccessKey: 'secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const liveManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    });
    recordLiveMountCredentialAuthority(liveManifest, trustedManifest);
    const applyManifest = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: trustedManifest,
    });
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state: {
        sessionId: 'provided-session',
        manifest: liveManifest,
        environment: {},
      },
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { session: providedSession },
    });

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      }),
    ).resolves.toBeDefined();
    expect(applyManifest).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'ambient values',
      environment: {
        AWS_ACCESS_KEY_ID: 'manifest-access',
        AWS_SECRET_ACCESS_KEY: 'manifest-secret',
      },
      entries: {},
      expectedError: /model-controlled sandbox/u,
    },
    {
      label: 'credential-file values',
      environment: {
        AWS_SHARED_CREDENTIALS_FILE: '/workspace/aws-credentials',
      },
      entries: {
        'aws-credentials': file({
          content: '[default]\naws_access_key_id=secret\n',
        }),
      },
      expectedError: /serialized manifest entry/u,
    },
  ])(
    'rejects provided sessions with $label declared only in Manifest.environment',
    async ({ environment, entries, expectedError }) => {
      const manifest = new Manifest({
        environment: environment as unknown as Record<string, string>,
        entries: {
          ...(entries as Record<string, Entry>),
          remote: s3Mount({
            bucket: 'private',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
      });
      const applyManifest = vi.fn();
      const sandboxAgent = new SandboxAgent({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: manifest,
      });
      const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
        state: { sessionId: 'provided-session', manifest },
        createEditor: () => new StubEditor(),
        execCommand: async () => 'ok',
        viewImage: async () => ({
          type: 'image',
          image: {
            data: Uint8Array.from([137, 80, 78, 71]),
            mediaType: 'image/png',
          },
        }),
        applyManifest,
      };
      const manager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent as Agent<unknown, any>,
        sandboxConfig: { session: providedSession },
      });

      await expect(
        manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        }),
      ).rejects.toThrow(expectedError);
      expect(applyManifest).not.toHaveBeenCalled();
    },
  );

  it('bases implicit provided-session manifests on the live session root', async () => {
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      capabilities: [new ManifestFileCapability()],
    });
    const state: FakeSandboxSessionState = {
      sessionId: 'provided-session',
      manifest: new Manifest({ root: '/app' }),
    };
    const applyManifest = createManifestApplyingSpy(state);
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state,
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        session: providedSession,
      },
    });

    await withTrace('provided session custom root test', async () => {
      await manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
    });

    expect(applyManifest).toHaveBeenCalledOnce();
    expect(applyManifest.mock.calls[0]?.[0].root).toBe('/app');
    expect(providedSession.state.manifest.root).toBe('/app');
    expect(providedSession.state.manifest.entries).toMatchObject({
      'generated.txt': {
        type: 'file',
        content: 'generated\n',
      },
    });
  });

  it('serializes the implicit trusted manifest from a client-prepared provided session', async () => {
    const client = new ClientEnvironmentPreparingFakeSandboxClient();
    const sandboxAgent = new SandboxAgent<unknown, AgentOutputType>({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const providedManifest = new Manifest({
      root: '/app',
      environment: { MODE: 'provided' },
    });
    const providedSession = client.makeSession({
      sessionId: 'provided-session',
      manifest: providedManifest,
      environment: { MODE: 'provided' },
    });
    const state = new RunState<unknown, SandboxAgent<unknown, AgentOutputType>>(
      new RunContext(),
      'Hello',
      sandboxAgent,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent,
      sandboxConfig: { client, session: providedSession },
      runState: state,
    });

    await manager.prepareAgent({ currentAgent: sandboxAgent, turnInput: [] });
    await manager.cleanup(state);

    expect(state._sandbox?.sessionState.manifest).toMatchObject({
      root: '/app',
      environment: { MODE: { value: 'provided' } },
    });
  });

  it('applies metadata-only manifest deltas to provided sessions', async () => {
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        root: '/workspace',
        extraPathGrants: [{ path: '/tmp/data', readOnly: true }],
      }),
    });
    const state: FakeSandboxSessionState = {
      sessionId: 'provided-session',
      manifest: new Manifest({ root: '/workspace' }),
    };
    const applyManifest = createManifestApplyingSpy(state);
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state,
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        session: providedSession,
      },
    });

    await withTrace(
      'provided session metadata-only manifest test',
      async () => {
        await manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        });
      },
    );

    expect(applyManifest).toHaveBeenCalledOnce();
    expect(applyManifest.mock.calls[0]?.[0].extraPathGrants).toEqual([
      { path: '/tmp/data', readOnly: true },
    ]);
    expect(providedSession.state.manifest.extraPathGrants).toEqual([
      { path: '/tmp/data', readOnly: true },
    ]);
  });

  it('applies missing nested manifest entries to a provided session', async () => {
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        root: '/workspace',
        entries: {
          repo: {
            type: 'dir',
            children: {
              'task.md': {
                type: 'file',
                content: 'todo\n',
              },
            },
          },
        },
      }),
    });
    const state: FakeSandboxSessionState = {
      sessionId: 'provided-session',
      manifest: new Manifest({
        root: '/workspace',
        entries: {
          repo: {
            type: 'dir',
          },
        },
      }),
    };
    const applyManifest = createManifestApplyingSpy(state);
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state,
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        session: providedSession,
      },
    });

    await withTrace('provided session nested manifest test', async () => {
      await manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
    });

    expect(applyManifest).toHaveBeenCalledOnce();
    expect(applyManifest.mock.calls[0]?.[0]).toMatchObject({
      entries: {
        'repo/task.md': {
          type: 'file',
          content: 'todo\n',
        },
      },
    });
  });

  it('rejects changed file entries on provided sessions', async () => {
    const applyManifest = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        root: '/workspace',
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'new\n',
          },
        },
      }),
    });
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state: {
        sessionId: 'provided-session',
        manifest: new Manifest({
          root: '/workspace',
          entries: {
            'notes.txt': {
              type: 'file',
              content: 'old\n',
            },
          },
        }),
      },
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        session: providedSession,
      },
    });

    await expect(
      withTrace('provided session changed file manifest test', async () => {
        await manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        });
      }),
    ).rejects.toThrow('cannot change manifest entries');

    expect(applyManifest).not.toHaveBeenCalled();
    expect(
      (providedSession.state.manifest.entries['notes.txt'] as any).content,
    ).toBe('old\n');
  });

  it('rejects environment deltas on provided sessions that materialize entries', async () => {
    const materializeEntry = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        root: '/workspace',
        entries: {
          'notes.txt': {
            type: 'file',
            content: 'template\n',
          },
        },
        environment: {
          TOKEN: 'manifest',
          FEATURE_FLAG: 'enabled',
        },
      }),
    });
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state: {
        sessionId: 'provided-session',
        manifest: new Manifest({
          root: '/workspace',
          environment: {
            TOKEN: 'manifest',
          },
        }),
        environment: {
          TOKEN: 'override',
        },
      },
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      materializeEntry,
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        session: providedSession,
      },
    });

    await expect(
      withTrace('provided session env test', async () => {
        await manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        });
      }),
    ).rejects.toThrow('cannot change manifest environment variables');

    expect(materializeEntry).not.toHaveBeenCalled();
    expect(providedSession.state.environment).toEqual({
      TOKEN: 'override',
    });
    expect(providedSession.state.manifest.environment.TOKEN?.value).toBe(
      'manifest',
    );
    expect(
      providedSession.state.manifest.environment.FEATURE_FLAG,
    ).toBeUndefined();
  });

  it('rejects environment deltas on provided sessions that apply manifests', async () => {
    const applyManifest = vi.fn();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({
        root: '/workspace',
        environment: {
          TOKEN: 'manifest',
          FEATURE_FLAG: 'enabled',
        },
      }),
    });
    const providedSession: SandboxSessionLike<FakeSandboxSessionState> = {
      state: {
        sessionId: 'provided-session',
        manifest: new Manifest({
          root: '/workspace',
          environment: {
            TOKEN: 'manifest',
          },
        }),
        environment: {
          TOKEN: 'override',
        },
      },
      createEditor: () => new StubEditor(),
      execCommand: async () => 'ok',
      viewImage: async () => ({
        type: 'image',
        image: {
          data: Uint8Array.from([137, 80, 78, 71]),
          mediaType: 'image/png',
        },
      }),
      applyManifest,
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        session: providedSession,
      },
    });

    await expect(
      withTrace('provided session apply manifest env test', async () => {
        await manager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        });
      }),
    ).rejects.toThrow('cannot change manifest environment variables');

    expect(applyManifest).not.toHaveBeenCalled();
    expect(providedSession.state.environment).toEqual({
      TOKEN: 'override',
    });
    expect(providedSession.state.manifest.environment.TOKEN?.value).toBe(
      'manifest',
    );
    expect(
      providedSession.state.manifest.environment.FEATURE_FLAG,
    ).toBeUndefined();
  });

  it('reuses preserved live owned sessions during same-process resumes', async () => {
    const client = new RevalidatingLiveProcessFakeSandboxClient();
    const manifest = new Manifest({
      extraPathGrants: [
        {
          path: '/mnt/shared-data',
          readOnly: true,
        },
      ],
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
      },
      runState: state,
    });

    await withTrace('owned session prepare test', async () => {
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
    });
    const liveSession = client.createdSessions[0];
    expect(liveSession).toBeDefined();
    const activeProcess = await liveSession!.exec!({
      cmd: 'sleep 60',
    });

    await withTrace('owned session preserve test', async () => {
      await firstManager.cleanup(state, { preserveOwnedSessions: true });
    });
    expect(client.closeCalls).toEqual([]);

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
      },
      runState: state,
    });

    await withTrace('owned session adopt live test', async () => {
      await secondManager.adoptPreservedOwnedSessions();
      const adoptedSession = (
        secondManager as unknown as {
          sessionsByAgentKey: Map<
            string,
            SandboxSessionLike<FakeSandboxSessionState>
          >;
        }
      ).sessionsByAgentKey.get('SandboxWorker');
      expect(adoptedSession).toBe(liveSession);
      await expect(
        adoptedSession!.writeStdin!({
          sessionId: activeProcess.sessionId!,
          chars: 'next',
        }),
      ).resolves.toBe('continued');
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await secondManager.cleanup(state);
    });

    expect(client.resumeCalls).toHaveLength(0);
    expect(client.reuseChecks).toHaveLength(2);
    expect(client.reuseChecks[1]?.extraPathGrants).toEqual([
      {
        path: '/mnt/shared-data',
        readOnly: true,
      },
    ]);
    expect(client.closeCalls).toEqual([liveSession?.state.sessionId]);
  });

  it('commits provider metadata after accepting live reuse', async () => {
    const client = new RebindingLiveStateFakeSandboxClient();
    const manifest = new Manifest();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: { resourcePolicy: 'initial' },
      },
      runState: state,
    });

    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    liveSession.state.resourcePolicy = 'initial';
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: { resourcePolicy: 'updated' },
      },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();

    expect(liveSession.state.resourcePolicy).toBe('updated');
    expect(client.rebindClientOptions).toEqual([{ resourcePolicy: 'updated' }]);
    await secondManager.cleanup(state);
  });

  it('fails closed when changed resources require unverifiable serialized cleanup', async () => {
    const client = new FreshCreatingLiveStateFakeSandboxClient();
    const manifest = new Manifest();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const secondAgent = new SandboxAgent({
      name: 'SandboxReviewer',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: { resourcePolicy: 'initial' },
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    liveSession.state.resourcePolicy = 'initial';
    const firstManagerInternals = firstManager as unknown as {
      agentsByKey: Map<string, Agent<unknown, any>>;
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
      sessionAgentNamesByKey: Map<string, string>;
      ownedSessionAgentKeys: Set<string>;
    };
    firstManagerInternals.agentsByKey.set(
      secondAgent.name,
      secondAgent as Agent<unknown, any>,
    );
    firstManagerInternals.sessionsByAgentKey.set(secondAgent.name, liveSession);
    firstManagerInternals.sessionAgentNamesByKey.set(
      secondAgent.name,
      secondAgent.name,
    );
    firstManagerInternals.ownedSessionAgentKeys.add(secondAgent.name);
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: { resourcePolicy: 'updated' },
      },
      runState: state,
    });
    client.failingSessionIds.add(liveSession.state.sessionId);
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      `Failed to close ${liveSession.state.sessionId}`,
    );
    expect(client.createdSessions).toHaveLength(1);
    expect(client.resumeCalls).toEqual([]);
    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toMatchObject({
      preservedOwnedSession: true,
      reuseLiveSession: false,
      requiresFreshCreation: true,
    });
    expect(state._sandbox?.sessionsByAgent.SandboxReviewer).toMatchObject({
      preservedOwnedSession: true,
      reuseLiveSession: false,
      requiresFreshCreation: true,
    });

    const restoredAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const restoredState = await RunState.fromString(
      restoredAgent as Agent<unknown, any>,
      state.toString(),
    );
    const deserializeSessionState = vi.spyOn(client, 'deserializeSessionState');
    const thirdManager = new SandboxRuntimeManager({
      startingAgent: restoredAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: { resourcePolicy: 'updated' },
      },
      runState: restoredState,
    });
    await expect(thirdManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'cannot safely replace an owned sandbox from untrusted serialized state',
    );
    expect(client.createdSessions).toHaveLength(1);
    expect(restoredState._sandbox?.sessionsByAgent.SandboxWorker).toBeDefined();
    expect(
      restoredState._sandbox?.sessionsByAgent.SandboxReviewer,
    ).toBeDefined();

    expect(liveSession.state.resourcePolicy).toBe('initial');
    expect(client.closeCalls).toEqual([]);
    expect(client.closeAttempts).toEqual([liveSession.state.sessionId]);
    expect(client.resumeCalls).toEqual([]);
    expect(deserializeSessionState).not.toHaveBeenCalled();
    expect(client.createdSessions).toHaveLength(1);
  });

  it('fresh-creates after retrying a rejected live cleanup without resource options', async () => {
    const client = new FreshCreatingLiveStateFakeSandboxClient();
    const manifest = new Manifest();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: { resourcePolicy: 'initial' },
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    liveSession.state.resourcePolicy = 'initial';
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: { resourcePolicy: 'updated' },
      },
      runState: state,
    });
    client.failingSessionIds.add(liveSession.state.sessionId);
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      `Failed to close ${liveSession.state.sessionId}`,
    );

    const invalidRetryManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: { resourcePolicy: 'invalid' },
      },
      runState: state,
    });
    await expect(
      invalidRetryManager.adoptPreservedOwnedSessions(),
    ).rejects.toThrow('Invalid current resource policy.');
    expect(client.closeAttempts).toEqual([liveSession.state.sessionId]);
    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toBeDefined();

    client.failingSessionIds.clear();
    const retryManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });
    await retryManager.adoptPreservedOwnedSessions();
    await retryManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.closeAttempts).toEqual([
      liveSession.state.sessionId,
      liveSession.state.sessionId,
    ]);
    expect(client.closeCalls).toEqual([liveSession.state.sessionId]);
    expect(client.resumeCalls).toEqual([]);
    expect(client.createdSessions).toHaveLength(2);
  });

  it('fresh-creates after successful serialization-time rejection cleanup', async () => {
    const client = new FreshCreatingLiveStateFakeSandboxClient();
    const options: SandboxClientOptions = { resourcePolicy: 'initial' };
    const manifest = new Manifest();
    const firstAgent = new SandboxAgent({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
    });
    const secondAgent = new SandboxAgent({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      firstAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest, options },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await firstManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });
    client.createdSessions[0]!.state.resourcePolicy = 'initial';
    client.createdSessions[1]!.state.resourcePolicy = 'updated';
    options.resourcePolicy = 'updated';

    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    expect(client.closeCalls).toEqual(['session-1']);
    expect(state._sandbox?.sessionsByAgent.FirstSandboxWorker).toBeUndefined();
    expect(state._sandbox?.sessionsByAgent.SecondSandboxWorker).toBeDefined();

    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest, options },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await secondManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await secondManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toEqual([]);
    expect(client.createdSessions).toHaveLength(3);
    await secondManager.cleanup(state);
  });

  it('invalidates every alias when a shared live session requires fresh creation', async () => {
    const client = new ManifestSelectiveFreshCreatingFakeSandboxClient();
    const firstAgent = new SandboxAgent({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/rejected' }),
    });
    const secondAgent = new SandboxAgent({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/accepted' }),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      firstAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    const firstManagerInternals = firstManager as unknown as {
      agentsByKey: Map<string, Agent<unknown, any>>;
      sessionsByAgentKey: Map<string, SandboxSessionLike>;
      sessionAgentNamesByKey: Map<string, string>;
      ownedSessionAgentKeys: Set<string>;
    };
    firstManagerInternals.agentsByKey.set(
      secondAgent.name,
      secondAgent as Agent<unknown, any>,
    );
    firstManagerInternals.sessionsByAgentKey.set(secondAgent.name, liveSession);
    firstManagerInternals.sessionAgentNamesByKey.set(
      secondAgent.name,
      secondAgent.name,
    );
    firstManagerInternals.ownedSessionAgentKeys.add(secondAgent.name);

    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    expect(client.closeAttempts).toEqual([liveSession.state.sessionId]);
    expect(client.closeCalls).toEqual([liveSession.state.sessionId]);
    expect(state._sandbox).toBeUndefined();

    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await secondManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await secondManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toEqual([]);
    expect(client.createdSessions).toHaveLength(3);
    await secondManager.cleanup(state);
  });

  it('invalidates successful serialization-time closes before reporting sibling failures', async () => {
    const client = new FreshCreatingLiveStateFakeSandboxClient();
    const options: SandboxClientOptions = { resourcePolicy: 'initial' };
    const manifest = new Manifest();
    const firstAgent = new SandboxAgent({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
    });
    const secondAgent = new SandboxAgent({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      firstAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest, options },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await firstManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });
    client.createdSessions[0]!.state.resourcePolicy = 'initial';
    client.createdSessions[1]!.state.resourcePolicy = 'initial';
    options.resourcePolicy = 'updated';
    client.failingSessionIds.add('session-1');

    await expect(
      firstManager.cleanup(state, { preserveOwnedSessions: true }),
    ).rejects.toThrow('Failed to close session-1');

    expect(client.closeCalls).toEqual(['session-2']);
    expect(state._sandbox?.sessionsByAgent.FirstSandboxWorker).toBeDefined();
    expect(state._sandbox?.sessionsByAgent.SecondSandboxWorker).toBeUndefined();

    client.failingSessionIds.clear();
    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest, options },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await secondManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await secondManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.closeCalls).toEqual(['session-2', 'session-1']);
    expect(client.resumeCalls).toEqual([]);
    expect(client.createdSessions).toHaveLength(4);
    await secondManager.cleanup(state);
  });

  it('persists fresh creation without discarding unrelated live sessions', async () => {
    const client = new FreshCreatingLiveStateFakeSandboxClient();
    const options: SandboxClientOptions = { resourcePolicy: 'initial' };
    const manifest = new Manifest();
    const firstAgent = new SandboxAgent({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
    });
    const secondAgent = new SandboxAgent({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      firstAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest, options },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await firstManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });
    client.createdSessions[0]!.state.resourcePolicy = 'initial';
    client.createdSessions[1]!.state.resourcePolicy = 'updated';
    options.resourcePolicy = 'updated';

    client.failingSessionIds.add('session-1');
    await expect(
      firstManager.cleanup(state, { preserveOwnedSessions: true }),
    ).rejects.toThrow('Failed to close session-1');

    expect(state._sandbox?.sessionsByAgent.FirstSandboxWorker).toMatchObject({
      preservedOwnedSession: true,
      reuseLiveSession: false,
      requiresFreshCreation: true,
    });
    expect(state._sandbox?.sessionsByAgent.SecondSandboxWorker).toMatchObject({
      preservedOwnedSession: true,
    });
    expect(
      state._sandbox?.sessionsByAgent.SecondSandboxWorker,
    ).not.toHaveProperty('requiresFreshCreation');
    expect(client.closeAttempts).toEqual(['session-1']);
    expect(client.closeCalls).toEqual([]);

    client.failingSessionIds.clear();
    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest, options },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    expect(client.closeAttempts).toEqual(['session-1', 'session-1']);
    expect(client.closeCalls).toEqual(['session-1']);
    await secondManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await secondManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toEqual([]);
    expect(client.createdSessions).toHaveLength(3);
    expect(state._sandbox?.sessionsByAgent.FirstSandboxWorker).toBeUndefined();

    await secondManager.cleanup(state);
  });

  it('waits to inspect live reuse while a manifest transition is pending', async () => {
    const client = new RevalidatingLiveProcessFakeSandboxClient();
    const manifest = new Manifest();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    let releaseTransition!: () => void;
    const transitionGate = new Promise<void>((resolve) => {
      releaseTransition = resolve;
    });
    const transition = withExclusiveSandboxManifestMutation(
      liveSession.state,
      async () => await transitionGate,
    );
    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });

    const adopting = secondManager.adoptPreservedOwnedSessions();
    await Promise.resolve();
    expect(client.reuseChecks).toHaveLength(1);

    releaseTransition();
    await transition;
    await adopting;
    expect(client.reuseChecks).toHaveLength(2);
    await secondManager.cleanup(state);
  });

  it('holds live reuse validation and rebinding under the state locks', async () => {
    let blockReuse = false;
    let signalReuseCheck!: () => void;
    const reuseCheckStarted = new Promise<void>((resolve) => {
      signalReuseCheck = resolve;
    });
    let releaseReuseCheck!: () => void;
    const reuseCheckGate = new Promise<void>((resolve) => {
      releaseReuseCheck = resolve;
    });
    let rebindFinished = false;
    class LockingReuseClient extends ClientEnvironmentPreparingFakeSandboxClient {
      async canReusePreservedOwnedSession(): Promise<boolean> {
        if (blockReuse) {
          signalReuseCheck();
          await reuseCheckGate;
        }
        return true;
      }

      rebindPreservedOwnedSessionState(): void {
        rebindFinished = true;
      }
    }

    const client = new LockingReuseClient();
    const manifest = new Manifest({ environment: { TOKEN: 'current' } });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    blockReuse = true;
    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });
    const adopting = secondManager.adoptPreservedOwnedSessions();
    await reuseCheckStarted;

    let mutationStarted = false;
    let mutationSawCompletedRebind = false;
    const mutating = withExclusiveSandboxManifestMutation(
      liveSession.state,
      async () => {
        mutationStarted = true;
        mutationSawCompletedRebind = rebindFinished;
      },
    );
    await Promise.resolve();
    expect(mutationStarted).toBe(false);

    releaseReuseCheck();
    await adopting;
    await mutating;

    expect(rebindFinished).toBe(true);
    expect(mutationSawCompletedRebind).toBe(true);
    await secondManager.cleanup(state);
  });

  it('recreates a preserved live session when aliased credentials are removed', async () => {
    const client = new RevalidatingLiveProcessFakeSandboxClient();
    const credentialedManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'old-access-key',
          secretAccessKey: 'old-secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: credentialedManifest,
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });
    delete (credentialedManifest.entries.remote as { accessKeyId?: string })
      .accessKeyId;
    delete (credentialedManifest.entries.remote as { secretAccessKey?: string })
      .secretAccessKey;

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: credentialedManifest,
      },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await secondManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.closeCalls).toEqual([liveSession.state.sessionId]);
    expect(client.reuseChecks).toHaveLength(1);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createdSessions).toHaveLength(2);
    expect(
      client.createdSessions[1]?.state.manifest.entries.remote,
    ).not.toHaveProperty('accessKeyId');

    await secondManager.cleanup(state);
  });

  it('invalidates stale mount resume state before live cleanup can fail', async () => {
    const client = new FailingBeforeLiveCleanupFakeSandboxClient(1);
    const manifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'old-access-key',
          secretAccessKey: 'old-secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });
    delete (manifest.entries.remote as { accessKeyId?: string }).accessKeyId;
    delete (manifest.entries.remote as { secretAccessKey?: string })
      .secretAccessKey;

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'live cleanup failed before termination',
    );
    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toMatchObject({
      preservedOwnedSession: true,
      reuseLiveSession: false,
      requiresFreshCreation: true,
    });

    const thirdManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });
    await thirdManager.adoptPreservedOwnedSessions();
    await thirdManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createdSessions).toHaveLength(2);
    await thirdManager.cleanup(state, { preserveOwnedSessions: true });

    const fourthManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });
    await fourthManager.cleanup(state);
    expect(client.closeCalls).toEqual([
      client.createdSessions[0]!.state.sessionId,
      client.createdSessions[1]!.state.sessionId,
    ]);
  });

  it.each(['SandboxWorker', 'SandboxReviewer'])(
    'invalidates every owner of a shared live session when %s changes mount authority',
    async (changedAgentName) => {
      const client = new FailingBeforeLiveCleanupFakeSandboxClient(1);
      const trustedManifest = new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            accessKeyId: 'shared-access-key',
            secretAccessKey: 'shared-secret-key',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
      }).withInContainerMountCredentialExposureAcknowledged('remote');
      const firstAgent = new SandboxAgent({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
        defaultManifest: trustedManifest,
      });
      const secondAgent = new SandboxAgent({
        name: 'SandboxReviewer',
        model: new RecordingModel([]),
        defaultManifest: trustedManifest,
      });
      const state = new RunState<unknown, Agent<unknown, any>>(
        new RunContext(),
        'Hello',
        firstAgent as Agent<unknown, any>,
        1,
      );
      const sharedSession = client.makeSession({
        manifest: new Manifest(
          trustedManifest,
        ).withInContainerMountCredentialExposureAcknowledged('remote'),
        sessionId: 'shared-session',
      });
      captureLiveMountCredentialAuthority(sharedSession.state.manifest);
      const firstManager = new SandboxRuntimeManager({
        startingAgent: firstAgent as Agent<unknown, any>,
        sandboxConfig: { client },
        runState: state,
      });
      const firstManagerInternals = firstManager as unknown as {
        agentsByKey: Map<string, Agent<unknown, any>>;
        sessionsByAgentKey: Map<string, SandboxSessionLike>;
        sessionAgentNamesByKey: Map<string, string>;
        ownedSessionAgentKeys: Set<string>;
      };
      firstManagerInternals.agentsByKey.set(
        secondAgent.name,
        secondAgent as Agent<unknown, any>,
      );
      for (const agent of [firstAgent, secondAgent]) {
        firstManagerInternals.sessionsByAgentKey.set(agent.name, sharedSession);
        firstManagerInternals.sessionAgentNamesByKey.set(
          agent.name,
          agent.name,
        );
        firstManagerInternals.ownedSessionAgentKeys.add(agent.name);
      }
      await firstManager.cleanup(state, { preserveOwnedSessions: true });

      const changedAgent =
        changedAgentName === firstAgent.name ? firstAgent : secondAgent;
      (
        changedAgent.defaultManifest!.entries.remote as {
          accessKeyId: string;
        }
      ).accessKeyId = 'rotated-access-key';

      const secondManager = new SandboxRuntimeManager({
        startingAgent: firstAgent as Agent<unknown, any>,
        sandboxConfig: { client },
        runState: state,
      });
      await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
        'live cleanup failed before termination',
      );

      const secondManagerInternals = secondManager as unknown as {
        sessionsByAgent: Map<number, SandboxSessionLike>;
        sessionsByAgentKey: Map<string, SandboxSessionLike>;
        ownedSessionAgentKeys: Set<string>;
      };
      expect(state._sandbox?.sessionsByAgent.SandboxWorker).toMatchObject({
        preservedOwnedSession: true,
        reuseLiveSession: false,
        requiresFreshCreation: true,
      });
      expect(state._sandbox?.sessionsByAgent.SandboxReviewer).toMatchObject({
        preservedOwnedSession: true,
        reuseLiveSession: false,
        requiresFreshCreation: true,
      });
      expect(secondManagerInternals.sessionsByAgent.size).toBe(0);
      expect(secondManagerInternals.sessionsByAgentKey.size).toBe(0);
      expect(secondManagerInternals.ownedSessionAgentKeys.size).toBe(0);

      const cleanupManager = new SandboxRuntimeManager({
        startingAgent: firstAgent as Agent<unknown, any>,
        sandboxConfig: { client },
        runState: state,
      });
      await cleanupManager.cleanup(state);
      expect(client.closeCalls).toEqual(['shared-session']);
    },
  );

  it('refreshes environment references before reusing a live remote session', async () => {
    const resolveCounts = new Map<string, number>();
    class LiveSecretReference extends EnvValueReference {
      static readonly type = 'test.live_remote_secret_reference';

      constructor(readonly key: string) {
        super();
      }

      override serialize(): Record<string, unknown> {
        return { key: this.key };
      }

      override async resolve(): Promise<string> {
        const count = (resolveCounts.get(this.key) ?? 0) + 1;
        resolveCounts.set(this.key, count);
        return `credential-${count}:${this.key}`;
      }
    }

    const unregister = registerEnvValueReference(
      LiveSecretReference,
      (payload) => {
        if (typeof payload.key !== 'string') {
          throw new TypeError('Live secret reference key must be a string.');
        }
        return new LiveSecretReference(payload.key);
      },
    );
    try {
      const client = new FakeSandboxClient();
      const manifest = new Manifest({
        entries: {
          remote: s3Mount({
            bucket: 'private',
            accessKeyId: 'current-access-key',
            secretAccessKey: 'current-secret-key',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
        environment: {
          ROTATING_TOKEN: new LiveSecretReference('rotating'),
          REMOVED_TOKEN: new LiveSecretReference('removed'),
          REPLACED_TOKEN: new LiveSecretReference('replaced'),
        },
      }).withInContainerMountCredentialExposureAcknowledged('remote');
      const trustedManifest = new Manifest({
        entries: structuredClone(manifest.entries),
        environment: {
          ROTATING_TOKEN: new LiveSecretReference('rotating'),
          REPLACED_TOKEN: 'configured-value',
        },
      }).withInContainerMountCredentialExposureAcknowledged('remote');
      const sandboxAgent = new SandboxAgent({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
      });
      const state = new RunState<unknown, Agent<unknown, any>>(
        new RunContext(),
        'Hello',
        sandboxAgent as Agent<unknown, any>,
        1,
      );
      const firstManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent as Agent<unknown, any>,
        sandboxConfig: {
          client,
          manifest,
        },
        runState: state,
      });
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
      const liveSession = client.createdSessions[0]!;
      liveSession.state.environment = {
        RUNTIME_ONLY: 'preserved',
        ...(liveSession.state.environment ?? {}),
      };
      expect(resolveCounts).toEqual(
        new Map([
          ['rotating', 1],
          ['removed', 1],
          ['replaced', 1],
        ]),
      );
      await firstManager.cleanup(state, { preserveOwnedSessions: true });

      const secondManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent as Agent<unknown, any>,
        sandboxConfig: {
          client,
          manifest: trustedManifest,
        },
        runState: state,
      });
      await secondManager.adoptPreservedOwnedSessions();

      expect(resolveCounts).toEqual(
        new Map([
          ['rotating', 2],
          ['removed', 1],
          ['replaced', 1],
        ]),
      );
      expect(liveSession.state.environment).toEqual({
        RUNTIME_ONLY: 'preserved',
        ROTATING_TOKEN: 'credential-2:rotating',
        REPLACED_TOKEN: 'configured-value',
      });
      expect(
        isEnvValueReference(
          liveSession.state.manifest.environment.ROTATING_TOKEN,
        ),
      ).toBe(true);
      expect(liveSession.state.manifest.environment.REPLACED_TOKEN.value).toBe(
        'configured-value',
      );
      expect(liveSession.state.manifest.environment.REMOVED_TOKEN).toBe(
        undefined,
      );
      expect(client.resumeCalls).toHaveLength(0);
      expect(client.createdSessions).toHaveLength(1);
      await secondManager.cleanup(state, { preserveOwnedSessions: true });

      const thirdManager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent as Agent<unknown, any>,
        sandboxConfig: { client, manifest: trustedManifest },
        runState: state,
      });
      await thirdManager.adoptPreservedOwnedSessions();
      expect(client.createdSessions).toHaveLength(1);
      expect(client.resumeCalls).toHaveLength(0);
      await thirdManager.cleanup(state);
    } finally {
      unregister();
    }
  });

  it('refreshes trusted environment values before reusing a live Docker session', async () => {
    let resolvedSecret = 'initial-secret';
    const client = new DockerRevalidatingLiveProcessFakeSandboxClient();
    const manifest = new Manifest({
      environment: {
        SECRET_ENV: {
          value: '',
          resolve: () => resolvedSecret,
          ephemeral: true,
        },
      },
      extraPathGrants: [
        {
          path: '/mnt/shared-data',
          readOnly: true,
        },
      ],
      remoteMountCommandAllowlist: ['mount-old'],
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest,
        options: {
          image: 'trusted-image',
          exposedPorts: [8080],
        },
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    liveSession.state.environment = {
      SECRET_ENV: 'initial-secret',
      PROVIDER_ENV: 'provider-value',
    };
    await firstManager.cleanup(state, { preserveOwnedSessions: true });
    resolvedSecret = 'refreshed-secret';
    const refreshedManifest = new Manifest({
      environment: {
        SECRET_ENV: {
          value: '',
          resolve: () => resolvedSecret,
          ephemeral: true,
        },
        ADDED_ENV: 'added-value',
      },
      extraPathGrants: [
        {
          path: '/mnt/shared-data',
          readOnly: true,
        },
      ],
      remoteMountCommandAllowlist: ['mount-new'],
    });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: refreshedManifest,
        options: {
          image: 'trusted-image',
          exposedPorts: [8080],
        },
      },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();

    expect(client.reuseEnvironments).toEqual([
      {
        SECRET_ENV: 'initial-secret',
        PROVIDER_ENV: 'provider-value',
      },
      {
        SECRET_ENV: 'refreshed-secret',
        ADDED_ENV: 'added-value',
        PROVIDER_ENV: 'provider-value',
      },
    ]);
    expect(client.reuseClientOptions).toEqual([
      {
        image: 'trusted-image',
        exposedPorts: [8080],
      },
      {
        image: 'trusted-image',
        exposedPorts: [8080],
      },
    ]);
    expect(liveSession.state.environment).toEqual({
      SECRET_ENV: 'refreshed-secret',
      ADDED_ENV: 'added-value',
      PROVIDER_ENV: 'provider-value',
    });
    expect(Object.keys(liveSession.state.manifest.environment)).toEqual([
      'SECRET_ENV',
      'ADDED_ENV',
    ]);
    expect(liveSession.state.manifest.remoteMountCommandAllowlist).toEqual([
      'mount-new',
    ]);

    await secondManager.cleanup(state);
  });

  it.each(['live', 'serialized'])(
    'preserves %s Docker sessions when a handoff agent requests unsupported storage',
    async (mode) => {
      // Track Docker session ownership and retries without requiring a daemon.
      const client = new DockerRevalidatingLiveProcessFakeSandboxClient();
      vi.spyOn(client, 'canReusePreservedOwnedSession').mockReturnValue(true);
      const resolve = vi.fn(() => 'value');
      const call = (name: string) =>
        modelResponse({
          output: [
            {
              type: 'function_call',
              id: name,
              callId: name,
              name,
              status: 'completed',
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        });
      const worker = new SandboxAgent<unknown, AgentOutputType>({
        name: 'Worker',
        defaultManifest: new Manifest({
          environment: { APP_MODE: resolve },
          entries: {
            remote: s3Mount({
              bucket: 'fixture',
              mountStrategy: inContainerMountStrategy(),
            }),
          },
        }),
        tools: [
          tool({
            name: 'needs_approval',
            description: 'Needs approval.',
            parameters: z.object({}),
            needsApproval: true,
            execute: async () => 'approved',
          }),
        ],
        model: new RecordingModel([
          call('needs_approval'),
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
      });
      const transfer = handoff(worker);
      const agent = new SandboxAgent<unknown, AgentOutputType>({
        name: 'Start',
        handoffs: [transfer],
        model: new RecordingModel([call(transfer.toolName)]),
      });
      const runner = new Runner();
      const sandbox = { client, manifest: new Manifest() };
      const first = await runner.run(agent, 'Hello', { sandbox });
      const state =
        mode === 'live'
          ? first.state
          : await RunState.fromString<undefined, typeof agent>(
              agent,
              first.state.toString(),
            );
      state.approve(state.getInterruptions()[0]!);
      const checkpoint = structuredClone(state._sandbox);
      expect(Object.keys(checkpoint!.sessionsByAgent)).toEqual([
        'Start',
        'Worker',
      ]);

      // Omitting the override exposes the second agent's unsupported default.
      await expect(
        runner.run(agent, state, { sandbox: { client } }),
      ).rejects.toMatchObject({
        code: 'mount_config_invalid',
      });
      expect(state._sandbox).toEqual(checkpoint);
      expect(resolve).not.toHaveBeenCalled();
      expect(client.closeCalls).toEqual([]);
      expect(client.resumeCalls).toHaveLength(0);

      const result = await runner.run(agent, state, { sandbox });
      expect(result.finalOutput).toBe('done');
      expect(client.createCalls).toHaveLength(2);
      expect(client.resumeCalls).toHaveLength(mode === 'live' ? 0 : 2);
      expect(client.closeCalls.sort()).toEqual(['session-1', 'session-2']);
    },
  );

  it('recreates hookless live sessions when ambient mount authority changes', async () => {
    const client = new FakeSandboxClient();
    const initialManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
      environment: {
        AWS_ACCESS_KEY_ID: 'initial-access',
        AWS_SECRET_ACCESS_KEY: 'initial-secret',
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('remote');
    const currentManifest = new Manifest({
      entries: structuredClone(initialManifest.entries),
      environment: {
        AWS_ACCESS_KEY_ID: 'rotated-access',
        AWS_SECRET_ACCESS_KEY: 'rotated-secret',
      },
    }).withInContainerMountBroadCredentialExposureAcknowledged('remote');
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest: initialManifest },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const firstSessionId = client.createdSessions[0]!.state.sessionId;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest: currentManifest },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await secondManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.closeCalls).toContain(firstSessionId);
    expect(client.createdSessions).toHaveLength(2);
    await secondManager.cleanup(state);
  });

  it('rejects live Docker reuse when trusted environment removes a key', async () => {
    const client = new DockerRevalidatingLiveProcessFakeSandboxClient();
    const initialManifest = new Manifest({
      environment: {
        REVOKED_ENV: 'credential',
      },
      extraPathGrants: [
        {
          path: '/mnt/shared-data',
          readOnly: true,
        },
      ],
    });
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: initialManifest,
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    liveSession.state.environment = {
      REVOKED_ENV: 'credential',
      PROVIDER_ENV: 'provider-value',
    };
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: new Manifest({
          extraPathGrants: [
            {
              path: '/mnt/shared-data',
              readOnly: true,
            },
          ],
        }),
      },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();

    expect(client.reuseChecks).toHaveLength(1);
    expect(client.closeCalls).toEqual([liveSession.state.sessionId]);
    expect(client.resumeCalls).toHaveLength(1);
    expect(client.resumeCalls[0]?.state.environment).toBeUndefined();

    await secondManager.cleanup(state);
  });

  it('revalidates preserved live sessions before reusing their handles', async () => {
    const client = new RevalidatingLiveProcessFakeSandboxClient([true, false]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0];
    const activeProcess = await liveSession!.exec!({
      cmd: 'sleep 60',
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();

    const adoptedSession = (
      secondManager as unknown as {
        sessionsByAgentKey: Map<
          string,
          SandboxSessionLike<FakeSandboxSessionState>
        >;
      }
    ).sessionsByAgentKey.get('SandboxWorker');
    expect(client.reuseChecks).toHaveLength(2);
    expect(client.resumeCalls).toHaveLength(1);
    expect(adoptedSession).toBe(client.resumedSessions[0]);
    expect(adoptedSession).not.toBe(liveSession);
    await expect(
      liveSession!.writeStdin!({
        sessionId: activeProcess.sessionId!,
        chars: 'next',
      }),
    ).rejects.toThrow('Unknown process session 1');
    expect(client.closeCalls).toEqual([liveSession?.state.sessionId]);

    await secondManager.cleanup(state);
  });

  it('recreates Docker when the trusted mount-authority manifest changes', async () => {
    const client = new DockerRevalidatingLiveProcessFakeSandboxClient([
      true,
      false,
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: new Manifest({
          root: '/old-workspace',
          entries: {
            oldBind: {
              type: 'mount',
              source: '/private/old-bind',
              mountStrategy: {
                type: 'local_bind',
              },
            },
          },
          extraPathGrants: [
            {
              path: '/mnt/changed-data',
              hostPath: '/private/changed-data',
              readOnly: false,
            },
            {
              path: '/mnt/removed-data',
              hostPath: '/private/removed-data',
              readOnly: false,
            },
          ],
        }),
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0];
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const trustedManifest = new Manifest({
      root: '/new-workspace',
      entries: {
        newBind: {
          type: 'mount',
          source: '/private/new-bind',
          mountStrategy: {
            type: 'local_bind',
          },
        },
      },
      extraPathGrants: [
        {
          path: '/mnt/changed-data',
          readOnly: true,
        },
        {
          path: '/mnt/added-data',
          readOnly: true,
        },
      ],
    });
    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: trustedManifest,
      },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await secondManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.reuseChecks).toHaveLength(1);
    expect(client.closeCalls).toEqual([liveSession?.state.sessionId]);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createdSessions).toHaveLength(2);
    expect(client.createdSessions[1]?.state.manifest.extraPathGrants).toEqual(
      trustedManifest.extraPathGrants,
    );
    expect(client.createdSessions[1]?.state.manifest.root).toBe(
      trustedManifest.root,
    );
    expect(client.createdSessions[1]?.state.manifest.entries).toEqual(
      trustedManifest.entries,
    );

    await secondManager.cleanup(state);
  });

  it('rejects live Docker reuse when non-mount entries change', async () => {
    const client = new DockerRejectingManifestEntriesFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: new Manifest({
          entries: {
            'config.txt': {
              type: 'file',
              content: 'old',
            },
          },
        }),
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0]!;
    await liveSession.exec!({ cmd: 'sleep 60' });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        manifest: new Manifest({
          entries: {
            'config.txt': {
              type: 'file',
              content: 'new',
            },
          },
        }),
      },
      runState: state,
    });

    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'Docker sandbox resume cannot apply changes to non-mount manifest entries',
    );
    expect(client.reuseChecks).toHaveLength(2);
    expect(client.reuseManifestEntryRevalidations).toEqual([false, true]);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.closeCalls).toHaveLength(0);
    await expect(
      liveSession.writeStdin!({
        sessionId: 1,
        chars: 'still-running',
      }),
    ).resolves.toBe('continued');

    await secondManager.cleanup(state);
  });

  it('keeps a rejected live handle open until serialized resume succeeds', async () => {
    const client = new DockerRetryableResumeFakeSandboxClient([
      true,
      false,
      true,
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0];
    await liveSession!.exec!({
      cmd: 'sleep 60',
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'resume failed',
    );
    expect(client.closeCalls).toEqual([]);
    await expect(
      liveSession!.writeStdin!({
        sessionId: 1,
        chars: 'still-running',
      }),
    ).resolves.toBe('continued');
    await secondManager.adoptPreservedOwnedSessions();

    const adoptedSession = (
      secondManager as unknown as {
        sessionsByAgentKey: Map<
          string,
          SandboxSessionLike<FakeSandboxSessionState>
        >;
      }
    ).sessionsByAgentKey.get('SandboxWorker');
    expect(client.reuseChecks).toHaveLength(2);
    expect(adoptedSession).toBe(client.resumedSessions[0]);
    expect(adoptedSession).not.toBe(liveSession);
    expect(client.closeCalls).toEqual([liveSession?.state.sessionId]);

    await secondManager.cleanup(state);
  });

  it('does not retry a rejected live handle after its cleanup fails', async () => {
    const client = new DockerFailingLiveCleanupFakeSandboxClient([
      true,
      false,
      true,
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0];
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'live cleanup failed',
    );
    await secondManager.adoptPreservedOwnedSessions();

    const adoptedSession = (
      secondManager as unknown as {
        sessionsByAgentKey: Map<
          string,
          SandboxSessionLike<FakeSandboxSessionState>
        >;
      }
    ).sessionsByAgentKey.get('SandboxWorker');
    expect(client.reuseChecks).toHaveLength(2);
    expect(client.resumeCalls).toHaveLength(2);
    expect(adoptedSession).toBe(client.resumedSessions[1]);
    expect(adoptedSession).not.toBe(liveSession);
    expect(client.closeCalls).toEqual([
      liveSession?.state.sessionId,
      liveSession?.state.sessionId,
      liveSession?.state.sessionId,
    ]);

    await secondManager.cleanup(state);
  });

  it('keeps cleanup rejection monotonic across preserve retries', async () => {
    const client = new FailingBeforeLiveCleanupFakeSandboxClient(2);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const rejectedLiveSession = client.createdSessions[0];
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await expect(secondManager.cleanup(state)).rejects.toThrow(
      'live cleanup failed before termination',
    );
    await expect(
      secondManager.cleanup(state, { preserveOwnedSessions: true }),
    ).rejects.toThrow('live cleanup failed before termination');
    const reuseCheckCountBeforeReplacement = client.reuseChecks.length;

    const thirdManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await thirdManager.adoptPreservedOwnedSessions();

    const adoptedSession = (
      thirdManager as unknown as {
        sessionsByAgentKey: Map<
          string,
          SandboxSessionLike<FakeSandboxSessionState>
        >;
      }
    ).sessionsByAgentKey.get('SandboxWorker');
    expect(client.reuseChecks).toHaveLength(reuseCheckCountBeforeReplacement);
    expect(client.resumeCalls).toHaveLength(1);
    expect(adoptedSession).toBe(client.resumedSessions[0]);
    expect(adoptedSession).not.toBe(rejectedLiveSession);
    expect(client.closeCalls).toEqual([rejectedLiveSession?.state.sessionId]);

    await thirdManager.cleanup(state);
  });

  it('retains both rejected live handles when replacement cleanup also fails', async () => {
    const client = new DockerFailingEachHandleCleanupFakeSandboxClient([
      true,
      false,
      true,
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'Failed to close the rejected live sandbox session and its replacement.',
    );
    expect(client.closeAttempts).toEqual(['handle-1', 'handle-2']);

    await secondManager.cleanup(state);

    expect(client.closeAttempts).toEqual([
      'handle-1',
      'handle-2',
      'handle-1',
      'handle-2',
    ]);
    expect(client.closeCalls).toHaveLength(2);
  });

  it('does not activate a replacement while a rejected sibling handle remains', async () => {
    const client = new DockerAsymmetricHandleCleanupFakeSandboxClient([
      true,
      false,
      true,
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'Failed to close the rejected live sandbox session and its replacement.',
    );
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'cleanup failed for handle-2',
    );

    const secondManagerInternals = secondManager as unknown as {
      sessionsByAgentKey: Map<
        string,
        SandboxSessionLike<FakeSandboxSessionState>
      >;
    };
    expect(secondManagerInternals.sessionsByAgentKey.size).toBe(0);
    expect(client.resumeCalls).toHaveLength(2);
    expect(client.closeAttempts).toEqual([
      'handle-1',
      'handle-2',
      'handle-1',
      'handle-2',
      'handle-3',
    ]);

    await secondManager.adoptPreservedOwnedSessions();

    expect(
      secondManagerInternals.sessionsByAgentKey.get(sandboxAgent.name),
    ).toBe(client.resumedSessions[2]);
    expect(
      secondManagerInternals.sessionsByAgentKey.get(sandboxAgent.name),
    ).not.toBe(client.resumedSessions[1]);
    expect(client.resumeCalls).toHaveLength(3);
    expect(client.closeAttempts).toEqual([
      'handle-1',
      'handle-2',
      'handle-1',
      'handle-2',
      'handle-3',
      'handle-2',
    ]);
    await secondManager.cleanup(state);
  });

  it('retains serialized retry authority until every rejected handle closes', async () => {
    const client = new DockerAsymmetricHandleCleanupFakeSandboxClient([
      true,
      false,
      true,
    ]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'Failed to close the rejected live sandbox session and its replacement.',
    );
    expect(client.closeAttempts).toEqual(['handle-1', 'handle-2']);

    await expect(secondManager.cleanup(state)).rejects.toThrow(
      'cleanup failed for handle-2',
    );
    expect(client.closeAttempts).toEqual([
      'handle-1',
      'handle-2',
      'handle-1',
      'handle-2',
    ]);
    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toBeDefined();

    await secondManager.cleanup(state);
    expect(client.closeAttempts).toEqual([
      'handle-1',
      'handle-2',
      'handle-1',
      'handle-2',
      'handle-2',
    ]);
    expect(state._sandbox).toBeUndefined();
  });

  it('keeps failed rejected-session authority while serializing another active session', async () => {
    class SelectiveRejectedCleanupClient extends RevalidatingLiveProcessFakeSandboxClient {
      readonly preservedOwnedSessionReuseRejectionRequiresFreshCreation = true;
      readonly closeAttempts: string[] = [];
      rejectSelectedManifest = false;
      private cleanupFailuresRemaining = 2;

      override canReusePreservedOwnedSession(
        state: FakeSandboxSessionState,
        options: SandboxPreservedSessionReuseOptions = {},
      ): boolean {
        this.reuseChecks.push(state.manifest);
        this.reuseEnvironments.push(
          state.environment ? { ...state.environment } : undefined,
        );
        this.reuseClientOptions.push(options.clientOptions);
        this.reuseManifestEntryRevalidations.push(
          options.revalidateManifestEntries === true,
        );
        return !(
          this.rejectSelectedManifest &&
          options.trustedManifest?.root === '/rejected'
        );
      }

      override makeSession(
        sessionState: FakeSandboxSessionState,
      ): SandboxSessionLike<FakeSandboxSessionState> {
        const session = super.makeSession(sessionState);
        const close = session.close!.bind(session);
        return {
          ...session,
          close: async () => {
            this.closeAttempts.push(sessionState.sessionId);
            if (
              sessionState.manifest.root === '/rejected' &&
              this.cleanupFailuresRemaining > 0
            ) {
              this.cleanupFailuresRemaining -= 1;
              throw new Error('rejected cleanup failed');
            }
            await close();
          },
        };
      }
    }

    const client = new SelectiveRejectedCleanupClient();
    const firstAgent = new SandboxAgent({
      name: 'RejectedSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/rejected' }),
    });
    const secondAgent = new SandboxAgent({
      name: 'ActiveSandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: new Manifest({ root: '/active' }),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      firstAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: firstAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await firstManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const rejectedSessionId = client.createdSessions[0]!.state.sessionId;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    client.rejectSelectedManifest = true;
    const secondManager = new SandboxRuntimeManager({
      startingAgent: firstAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await expect(secondManager.adoptPreservedOwnedSessions()).rejects.toThrow(
      'rejected cleanup failed',
    );
    await secondManager.prepareAgent({
      currentAgent: secondAgent as Agent<unknown, any>,
      turnInput: [],
    });

    await expect(secondManager.cleanup(state)).rejects.toThrow(
      'rejected cleanup failed',
    );

    expect(
      client.closeAttempts.filter((id) => id === rejectedSessionId),
    ).toHaveLength(2);
    expect(
      state._sandbox?.sessionsByAgent.RejectedSandboxWorker
        ?.preservedOwnedSession,
    ).toBe(true);
    expect(state._sandbox?.sessionsByAgent.ActiveSandboxWorker).toBeDefined();
    const restoredState = await RunState.fromString(
      firstAgent as Agent<unknown, any>,
      state.toString(),
    );
    expect(
      restoredState._sandbox?.sessionsByAgent.RejectedSandboxWorker,
    ).toBeDefined();
    expect(
      restoredState._sandbox?.sessionsByAgent.ActiveSandboxWorker,
    ).toBeDefined();

    await secondManager.cleanup(state);
  });

  it('does not reuse an adopted live handle after cleanup fails', async () => {
    const client = new FailingLiveCleanupFakeSandboxClient([true, true, true]);
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0];
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    vi.spyOn(client, 'serializeSessionState').mockRejectedValueOnce(
      new Error('snapshot failed'),
    );
    await expect(secondManager.cleanup(state)).rejects.toThrow(
      'live cleanup failed',
    );

    const thirdManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await thirdManager.adoptPreservedOwnedSessions();

    const adoptedSession = (
      thirdManager as unknown as {
        sessionsByAgentKey: Map<
          string,
          SandboxSessionLike<FakeSandboxSessionState>
        >;
      }
    ).sessionsByAgentKey.get('SandboxWorker');
    expect(client.reuseChecks).toHaveLength(2);
    expect(client.resumeCalls).toHaveLength(1);
    expect(adoptedSession).toBe(client.resumedSessions[0]);
    expect(adoptedSession).not.toBe(liveSession);
    expect(client.closeCalls).toEqual([
      liveSession?.state.sessionId,
      liveSession?.state.sessionId,
    ]);

    await thirdManager.cleanup(state);
  });

  it('reuses preserved live owned sessions when the client has no resume API', async () => {
    const client = new FakeSandboxClient();
    (client as unknown as { resume?: undefined }).resume = undefined;
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('owned session no-resume preserve test', async () => {
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await firstManager.cleanup(state, { preserveOwnedSessions: true });
    });

    const liveSession = client.createdSessions[0];
    expect(liveSession).toBeDefined();

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('owned session no-resume adopt live test', async () => {
      await secondManager.adoptPreservedOwnedSessions();
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await secondManager.cleanup(state);
    });

    expect(client.resumeCalls).toHaveLength(0);
    expect(client.closeCalls).toEqual([liveSession?.state.sessionId]);
  });

  it('retains owned session handles so cleanup can retry after close failure', async () => {
    const client = new RecoverableCloseFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('owned session close retry setup', async () => {
      await manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
    });

    await expect(
      withTrace('owned session close failure test', async () => {
        await manager.cleanup(state);
      }),
    ).rejects.toThrow('Failed to close session-1');

    client.shouldFailClose = false;

    await withTrace('owned session close retry test', async () => {
      await manager.cleanup(state);
    });

    expect(client.closeAttempts).toEqual(['session-1', 'session-1']);
    expect(client.closeCalls).toEqual(['session-1']);
  });

  it('preserves serialized resume authority after rejected live cleanup succeeds', async () => {
    const client = new RecoverableCloseFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const originalSession = client.createdSessions[0]!;
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await expect(secondManager.cleanup(state)).rejects.toThrow(
      `Failed to close ${originalSession.state.sessionId}`,
    );

    client.shouldFailClose = false;
    await secondManager.cleanup(state, { preserveOwnedSessions: true });
    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toBeDefined();

    const thirdManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await thirdManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    const thirdManagerSession = (
      thirdManager as unknown as {
        sessionsByAgentKey: Map<
          string,
          SandboxSessionLike<FakeSandboxSessionState>
        >;
      }
    ).sessionsByAgentKey.get(sandboxAgent.name);
    expect(thirdManagerSession).toBe(client.resumedSessions[0]);
    expect(thirdManagerSession).not.toBe(originalSession);
    expect(client.resumeCalls).toHaveLength(1);
    expect(client.closeAttempts).toEqual([
      originalSession.state.sessionId,
      originalSession.state.sessionId,
    ]);
    await thirdManager.cleanup(state);
  });

  it('settles every owned session close and retries only failed sessions', async () => {
    const client = new DelayedSelectiveCloseFailureFakeSandboxClient();
    const firstSandboxAgent = new SandboxAgent({
      name: 'FirstSandboxWorker',
      model: new RecordingModel([]),
    });
    const secondSandboxAgent = new SandboxAgent({
      name: 'SecondSandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      firstSandboxAgent as Agent<unknown, any>,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: firstSandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });

    await manager.prepareAgent({
      currentAgent: firstSandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    await manager.prepareAgent({
      currentAgent: secondSandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    let cleanupSettled = false;
    const firstCleanup = manager.cleanup(state).then(
      () => undefined,
      (error: unknown) => error,
    );
    void firstCleanup.finally(() => {
      cleanupSettled = true;
    });
    await vi.waitFor(() => {
      expect(client.closeAttempts).toEqual(['session-1', 'session-2']);
    });
    await Promise.resolve();
    expect(cleanupSettled).toBe(false);

    client.releaseSuccessfulClose();
    await expect(firstCleanup).resolves.toEqual(
      expect.objectContaining({ message: 'Failed to close session-1' }),
    );
    expect(client.closeCalls).toEqual(['session-2']);

    client.failingSessionIds.clear();
    await manager.cleanup(state);

    expect(client.closeAttempts).toEqual([
      'session-1',
      'session-2',
      'session-1',
    ]);
    expect(client.closeCalls).toEqual(['session-2', 'session-1']);
  });

  it('forgets a preserved live handle after successful adopted cleanup', async () => {
    const client = new RecoverableCloseFakeSandboxClient();
    client.shouldFailClose = false;
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });

    await withTrace(
      'owned session preserve before successful close',
      async () => {
        await firstManager.prepareAgent({
          currentAgent: sandboxAgent as Agent<unknown, any>,
          turnInput: [],
        });
        await firstManager.cleanup(state, { preserveOwnedSessions: true });
      },
    );

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await withTrace('owned session successful adopted close', async () => {
      await secondManager.adoptPreservedOwnedSessions();
      await secondManager.cleanup(state);
    });

    const thirdManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await withTrace('owned session post-close lifecycle pass', async () => {
      await thirdManager.cleanup(state);
    });

    expect(client.closeAttempts).toEqual(['session-1']);
    expect(client.closeCalls).toEqual(['session-1']);
  });

  it('closes owned session backends when live reuse is unavailable', async () => {
    const client = new SerializedShutdownOnlyFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });
    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    await manager.cleanup(state, { preserveOwnedSessions: true });

    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toMatchObject({
      preservedOwnedSession: true,
      reuseLiveSession: false,
    });
    expect(client.shutdownCalls).toEqual([
      {
        sessionId: 'session-1',
        reason: 'cleanup',
      },
    ]);
  });

  it('resumes serialized preserved sessions when live reuse is disabled', async () => {
    const client = new SerializedResumeFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('owned session serialized preserve test', async () => {
      await firstManager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await firstManager.cleanup(state, { preserveOwnedSessions: true });
    });

    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toMatchObject({
      preservedOwnedSession: true,
      reuseLiveSession: false,
    });
    expect(client.serializedOptions).toEqual([
      {
        preserveOwnedSession: true,
        reuseLiveSession: false,
        willCloseAfterSerialize: true,
      },
    ]);
    expect(client.closeCalls).toEqual(['session-1']);

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('owned session serialized adopt test', async () => {
      await secondManager.adoptPreservedOwnedSessions();
      await secondManager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await secondManager.cleanup(state);
    });

    expect(client.resumeCalls).toHaveLength(1);
    expect(client.closeCalls).toEqual(['session-1', 'session-1']);
  });

  it('reuses an unchanged live in-container mount with exact authority', async () => {
    const client = new FakeSandboxClient();
    const manifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'current-access-key',
          secretAccessKey: 'current-secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: manifest,
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const firstManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await firstManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });
    const liveSession = client.createdSessions[0];
    await firstManager.cleanup(state, { preserveOwnedSessions: true });

    const secondManager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });
    await secondManager.adoptPreservedOwnedSessions();
    await secondManager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.createdSessions).toHaveLength(1);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.closeCalls).toEqual([]);
    await secondManager.cleanup(state);
    expect(client.closeCalls).toEqual([liveSession?.state.sessionId]);
  });

  it('rejects opaque command authority before session creation', async () => {
    const client = new FakeSandboxClient();
    const manifest = new Manifest({
      entries: {
        remote: {
          type: 'mount',
          source: 'memory://fixture',
          mountStrategy: inContainerMountStrategy({
            pattern: { type: 'fuse', command: 'custom-mount' },
          }),
        },
      },
      environment: { CUSTOM_SECRET: 'original-secret' },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
      defaultManifest: manifest,
    });
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
    });
    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      }),
    ).rejects.toThrow(/SDK-supported strategy/u);
    expect(client.createdSessions).toHaveLength(0);
  });

  it('recreates serialized sessions with in-container mounts instead of resuming them', async () => {
    const client = new SerializedResumeFakeSandboxClient();
    const manifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          accessKeyId: 'current-access-key',
          secretAccessKey: 'current-secret-key',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }).withInContainerMountCredentialExposureAcknowledged('remote');
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const sessionState = fakeSandboxSessionStateEnvelope(
      {
        sessionId: 'persisted',
        __openaiAgentsRedactedMountCredentialPaths: ['remote'],
      },
      {
        manifest: {
          version: 1,
          root: '/workspace',
          entries: {
            remote: s3Mount({
              bucket: 'private',
              mountStrategy: inContainerMountStrategy(),
            }),
          },
          environment: {},
        },
      },
    );
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState,
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest },
      runState: state,
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createCalls).toHaveLength(1);
    expect(
      client.createdSessions[0]?.state.manifest.entries.remote,
    ).toMatchObject({
      accessKeyId: 'current-access-key',
      secretAccessKey: 'current-secret-key',
    });
    await manager.cleanup(state);
  });

  it('recreates serialized sessions with opaque non-resumable mount authority', async () => {
    const client = new SerializedResumeFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const sessionState = fakeSandboxSessionStateEnvelope({
      sessionId: 'persisted',
      [NON_RESUMABLE_MOUNT_AUTHORITY_KEY]: true,
    });
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState,
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createCalls).toHaveLength(1);
    await manager.cleanup(state);
  });

  it('recreates marker-stripped sessions when trusted Docker driver options are opaque', async () => {
    const client = new SerializedResumeFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const persistedManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          mountStrategy: dockerVolumeMountStrategy({
            driver: 'rclone',
            driverOptions: { bucket: 'bucket-a' },
          }),
        }),
      },
    });
    const currentManifest = new Manifest({
      entries: {
        remote: s3Mount({
          bucket: 'private',
          mountStrategy: dockerVolumeMountStrategy({
            driver: 'rclone',
            driverOptions: { bucket: 'bucket-b' },
          }),
        }),
      },
    });
    const sessionState = fakeSandboxSessionStateEnvelope(
      { sessionId: 'persisted' },
      { manifest: serializeManifestRecord(persistedManifest) },
    );
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState,
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, manifest: currentManifest },
      runState: state,
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createCalls).toHaveLength(1);
    expect(
      (
        client.createdSessions[0]?.state.manifest.entries.remote as {
          mountStrategy?: { driverOptions?: Record<string, string> };
        }
      ).mountStrategy?.driverOptions,
    ).toEqual({ bucket: 'bucket-b' });
    await manager.cleanup(state);
  });

  it('recreates provider-declared non-resumable state when markers are absent', async () => {
    const client = new SerializedResumeFakeSandboxClient();
    Object.defineProperty(
      client,
      'serializedSessionStateRequiresFreshCreation',
      {
        value: true,
      },
    );
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const sessionState = fakeSandboxSessionStateEnvelope({
      sessionId: 'persisted-with-deleted-marker',
    });
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState,
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client },
      runState: state,
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createCalls).toHaveLength(1);
    await manager.cleanup(state);
  });

  it('rejects serialized replacement without trusted ownership', async () => {
    const client = new OptionFreshCreatingSerializedResumeFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const sessionState = fakeSandboxSessionStateEnvelope({
      sessionId: 'persisted-with-old-resources',
    });
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState,
        },
      },
    };
    const clientOptions = { resourcePolicy: 'new' };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, options: clientOptions },
      runState: state,
    });

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      }),
    ).rejects.toThrow(
      'cannot safely replace an owned sandbox from untrusted serialized state',
    );

    expect(client.freshCreationChecks).toEqual([
      { archiveLimits: undefined, clientOptions },
    ]);
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createCalls).toHaveLength(0);
    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toBeDefined();
  });

  it('resumes serialized state when the provider exempts a selected sandbox', async () => {
    const client = new OptionFreshCreatingSerializedResumeFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const sessionState = fakeSandboxSessionStateEnvelope({
      sessionId: 'persisted-selected-sandbox',
      resourcePolicy: 'selected',
    });
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState,
        },
      },
    };
    const clientOptions = { resourcePolicy: 'new' };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: { client, options: clientOptions },
      runState: state,
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.resumeCalls).toHaveLength(1);
    expect(client.resumeCalls[0]?.state.sessionId).toBe(
      'persisted-selected-sandbox',
    );
    expect(client.createCalls).toHaveLength(0);
    await manager.cleanup(state);
  });

  it('retains selected serialized state when current options are invalid', async () => {
    const client = new OptionFreshCreatingSerializedResumeFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const sessionState = fakeSandboxSessionStateEnvelope({
      sessionId: 'persisted-invalid-selected-sandbox',
      resourcePolicy: 'selected',
    });
    state._sandbox = {
      backendId: 'fake-sandbox',
      currentAgentKey: 'SandboxWorker',
      currentAgentName: 'SandboxWorker',
      sessionState,
      sessionsByAgent: {
        SandboxWorker: {
          backendId: 'fake-sandbox',
          currentAgentKey: 'SandboxWorker',
          currentAgentName: 'SandboxWorker',
          sessionState,
        },
      },
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        options: { resourcePolicy: 'invalid' },
      },
      runState: state,
    });

    await expect(
      manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      }),
    ).rejects.toThrow('Invalid current resource policy.');

    expect(state._sandbox?.sessionsByAgent.SandboxWorker).toBeDefined();
    expect(client.resumeCalls).toHaveLength(0);
    expect(client.createCalls).toHaveLength(0);
  });

  it('passes explicit session state to the provider before option-aware resume decisions', async () => {
    const client = new OptionFreshCreatingSerializedResumeFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const explicitSessionState: FakeSandboxSessionState = {
      manifest: new Manifest(),
      sessionId: 'explicit-selected-sandbox',
      resourcePolicy: 'selected',
    };
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
        options: { resourcePolicy: 'new' },
        sessionState: explicitSessionState,
      },
      runState: state,
    });

    await manager.prepareAgent({
      currentAgent: sandboxAgent as Agent<unknown, any>,
      turnInput: [],
    });

    expect(client.freshCreationChecks).toHaveLength(0);
    expect(client.resumeCalls).toHaveLength(1);
    expect(client.resumeCalls[0]?.state.sessionId).toBe(
      'explicit-selected-sandbox',
    );
    expect(client.rawResumeOptions[0]).not.toHaveProperty('trustedManifest');
    expect(client.createCalls).toHaveLength(0);
    await manager.cleanup(state);
  });

  it.each([false, true])(
    'recreates stale serialized in-container topology when resume is unavailable=%s',
    async (resumeUnavailable) => {
      const client = new SerializedResumeFakeSandboxClient();
      if (resumeUnavailable) {
        Object.defineProperty(client, 'resume', { value: undefined });
      }
      const sandboxAgent = new SandboxAgent({
        name: 'SandboxWorker',
        model: new RecordingModel([]),
      });
      const state = new RunState<unknown, Agent<unknown, any>>(
        new RunContext(),
        'Hello',
        sandboxAgent as Agent<unknown, any>,
        1,
      );
      const sessionState = fakeSandboxSessionStateEnvelope(
        { sessionId: 'persisted' },
        {
          manifest: {
            version: 1,
            root: '/workspace',
            entries: {
              stale: s3Mount({
                bucket: 'stale',
                mountStrategy: inContainerMountStrategy(),
              }),
            },
            environment: {},
          },
        },
      );
      state._sandbox = {
        backendId: 'fake-sandbox',
        currentAgentKey: 'SandboxWorker',
        currentAgentName: 'SandboxWorker',
        sessionState,
        sessionsByAgent: {
          SandboxWorker: {
            backendId: 'fake-sandbox',
            currentAgentKey: 'SandboxWorker',
            currentAgentName: 'SandboxWorker',
            sessionState,
          },
        },
      };
      const manager = new SandboxRuntimeManager({
        startingAgent: sandboxAgent as Agent<unknown, any>,
        sandboxConfig: { client, manifest: new Manifest() },
        runState: state,
      });

      await manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });

      expect(client.resumeCalls).toHaveLength(0);
      expect(client.createCalls).toHaveLength(1);
      expect(client.createdSessions[0]?.state.manifest.entries).toEqual({});
      await manager.cleanup(state);
    },
  );

  it('skips persisting owned sessions when the client says cleanup destroys them', async () => {
    const client = new NonPersistentFakeSandboxClient();
    const sandboxAgent = new SandboxAgent({
      name: 'SandboxWorker',
      model: new RecordingModel([]),
    });
    const state = new RunState<unknown, Agent<unknown, any>>(
      new RunContext(),
      'Hello',
      sandboxAgent as Agent<unknown, any>,
      1,
    );
    const manager = new SandboxRuntimeManager({
      startingAgent: sandboxAgent as Agent<unknown, any>,
      sandboxConfig: {
        client,
      },
      runState: state,
    });

    await withTrace('owned session persistence test', async () => {
      await manager.prepareAgent({
        currentAgent: sandboxAgent as Agent<unknown, any>,
        turnInput: [],
      });
      await manager.cleanup(state);
    });

    expect(state._sandbox).toBeUndefined();
    expect(client.serializedStates).toHaveLength(0);
    expect(client.closeCalls).toEqual(['session-1']);
  });
});
