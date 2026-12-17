import { defineInputGuardrail, defineOutputGuardrail } from '../src/guardrail';
import * as shims from '@openai/agents-core/_shims';
import {
  defineToolInputGuardrail,
  defineToolOutputGuardrail,
  ToolGuardrailFunctionOutputFactory,
} from '../src/toolGuardrail';
import { getAllMcpTools, mcpToFunctionTool } from '../src/mcp';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../src/logger';
import { applyDiff } from '../src/utils/applyDiff';
import type {
  ApplyPatchOperation,
  ApplyPatchResult,
  Editor,
} from '../src/editor';
import { Agent } from '../src/agent';
import { handoff } from '../src/handoff';
import { run, Runner } from '../src/run';
import { RunState } from '../src/runState';
import {
  runToolInputGuardrails,
  runToolOutputGuardrails,
  MemorySession as HistorySession,
  RunContext,
  shellTool,
  hostedMcpTool,
  applyPatchTool,
  setDefaultModelProvider,
} from '../src';
import {
  attachClientToolSearchExecutor,
  invokeFunctionTool,
  computerTool,
  tool,
  toolNamespace,
  type HostedTool,
} from '../src/tool';
import type { Model, ModelProvider } from '../src/model';
import {
  Capability,
  file,
  filesystem,
  Manifest,
  InMemoryMemoryStore,
  inContainerMountStrategy,
  s3Mount,
  memory,
  shell,
  SandboxAgent,
  type Entry,
  type ExecCommandArgs,
  type ListDirectoryArgs,
  type MaterializeEntryArgs,
  type SandboxDirectoryEntry,
  type SandboxSessionLike,
  type SandboxSessionState,
} from '../src/sandbox';
import { getOrCreateSandboxMemoryGenerationManager } from '../src/sandbox/memory/generation';
import {
  renderMemoryConsolidationPrompt,
  renderMemoryReadPrompt,
  renderRolloutExtractionInstructions,
  renderRolloutExtractionUserPrompt,
} from '../src/sandbox/memory/prompts';
import {
  renderPhaseOnePrompt,
  validateRolloutId,
} from '../src/sandbox/memory/rollouts';
import { SandboxMemoryStorage } from '../src/sandbox/memory/storage';
import { Usage } from '../src/usage';
import { FakeComputer, ScriptedModelProvider, fakeModelMessage } from './stubs';
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  modelResponse,
  modelResponder,
  scriptedSandboxSession,
} from '../src/testing';

const PROGRAMMATIC_TOOL_CALLING_TOOL: HostedTool = {
  type: 'hosted_tool',
  name: 'programmatic_tool_calling',
  providerData: { type: 'programmatic_tool_calling' },
};

class MemoryPhaseModelProvider implements ModelProvider {
  readonly calls: string[] = [];

  async getModel(modelName: string): Promise<Model> {
    this.calls.push(modelName);
    if (
      ['phase-one-model', 'gpt-5.4-mini', 'gpt-5.5', 'gpt-6-luna'].includes(
        modelName,
      )
    ) {
      return new ScriptedModel([
        modelResponse({
          output: [
            fakeModelMessage(
              JSON.stringify({
                rollout_summary: '# Rollout\n\nUsed runner provider.',
                rollout_slug: 'runner-provider',
                raw_memory: '- Use the invoking Runner model provider.',
              }),
            ),
          ],
          usage: new Usage(),
        }),
      ]);
    }
    if (['phase-two-model', 'gpt-5.4', 'gpt-6.2-sol'].includes(modelName)) {
      return new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('Consolidated memory.')],
          usage: new Usage(),
        }),
      ]);
    }
    throw new Error(`Unexpected model lookup: ${modelName}`);
  }
}

class RecordingModel extends ScriptedModel {
  get requests(): readonly Readonly<Parameters<Model['getResponse']>[0]>[] {
    return this.calls.map((call) => call.request);
  }
}

function createNoopMemoryGenerationConfig(count = 1) {
  return {
    phaseOneModel: new ScriptedModel(
      Array.from(
        Array.from({ length: count }, () => ({
          output: [
            fakeModelMessage(
              JSON.stringify({
                rollout_summary: '',
                rollout_slug: '',
                raw_memory: '',
              }),
            ),
          ],
          usage: new Usage(),
        })),
        modelResponse,
      ),
    ),
    phaseTwoModel: new ScriptedModel([]),
  };
}

class MemoryEditor implements Editor {
  async createFile(
    _operation: Extract<ApplyPatchOperation, { type: 'create_file' }>,
  ): Promise<ApplyPatchResult> {
    return { output: 'created' };
  }

  async updateFile(
    _operation: Extract<ApplyPatchOperation, { type: 'update_file' }>,
  ): Promise<ApplyPatchResult> {
    return { output: 'updated' };
  }

  async deleteFile(
    _operation: Extract<ApplyPatchOperation, { type: 'delete_file' }>,
  ): Promise<ApplyPatchResult> {
    return { output: 'deleted' };
  }
}

class MemorySession implements SandboxSessionLike<SandboxSessionState> {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();
  readonly execCalls: ExecCommandArgs[] = [];
  readonly pathExistsCalls: Array<{ path: string; runAs?: string }> = [];
  readonly readFileCalls: Array<{
    path: string;
    maxBytes?: number;
    runAs?: string;
  }> = [];
  readonly materializeEntryCalls: MaterializeEntryArgs[] = [];
  readonly listDirCalls: ListDirectoryArgs[] = [];
  state: SandboxSessionState = {
    manifest: new Manifest(),
  };
  runPreStopHooks?: () => Promise<void>;

  createEditor(): Editor {
    return new MemoryEditor();
  }

  async execCommand(args: ExecCommandArgs): Promise<string> {
    this.execCalls.push(args);
    return 'ok';
  }

  async pathExists(path: string, runAs?: string): Promise<boolean> {
    this.pathExistsCalls.push({ path, runAs });
    return this.files.has(path) || this.dirs.has(path);
  }

  async readFile(args: {
    path: string;
    maxBytes?: number;
    runAs?: string;
  }): Promise<string> {
    this.readFileCalls.push(args);
    const content = this.files.get(args.path);
    if (content === undefined) {
      const error = new Error(`Missing file: ${args.path}`) as Error & {
        code: string;
      };
      error.code = 'ENOENT';
      throw error;
    }
    return typeof args.maxBytes === 'number'
      ? content.slice(0, args.maxBytes)
      : content;
  }

  async materializeEntry(args: MaterializeEntryArgs): Promise<void> {
    this.materializeEntryCalls.push(args);
    this.state.manifest = new Manifest({
      ...this.state.manifest,
      entries: {
        ...this.state.manifest.entries,
        [args.path]: args.entry,
      },
    });
    this.materialize(args.path, args.entry);
  }

  async listDir(args: ListDirectoryArgs): Promise<SandboxDirectoryEntry[]> {
    this.listDirCalls.push(args);
    const prefix = args.path ? `${args.path}/` : '';
    const names = new Map<string, SandboxDirectoryEntry>();
    for (const path of [...this.files.keys(), ...this.dirs]) {
      if (!path.startsWith(prefix)) {
        continue;
      }
      const rest = path.slice(prefix.length);
      if (!rest || rest.includes('/')) {
        continue;
      }
      names.set(rest, {
        name: rest,
        path,
        type: this.dirs.has(path) ? 'dir' : 'file',
      });
    }
    return [...names.values()].sort((left, right) =>
      left.name.localeCompare(right.name),
    );
  }

  async close(): Promise<void> {
    await this.runPreStopHooks?.();
  }

  async applyManifest(manifest: Manifest): Promise<void> {
    this.state.manifest = new Manifest({
      ...this.state.manifest,
      entries: {
        ...this.state.manifest.entries,
        ...manifest.entries,
      },
    });
    for (const [path, entry] of Object.entries(manifest.entries)) {
      this.materialize(path, entry);
    }
  }

  private materialize(path: string, entry: Entry): void {
    if (entry.type === 'dir') {
      this.dirs.add(path);
      for (const [childPath, childEntry] of Object.entries(
        entry.children ?? {},
      )) {
        this.materialize(`${path}/${childPath}`, childEntry);
      }
      return;
    }
    if (entry.type === 'file') {
      this.files.set(
        path,
        typeof entry.content === 'string'
          ? entry.content
          : new TextDecoder().decode(entry.content),
      );
    }
  }
}

function scriptedShellReadSession(content: string) {
  return scriptedSandboxSession([
    {
      method: 'execCommand',
      result:
        'Process exited with code 0\n' +
        'Output:\n' +
        `__OPENAI_AGENTS_MEMORY_READ_BEGIN__\n${content}` +
        '__OPENAI_AGENTS_MEMORY_READ_STATUS__0' +
        '__OPENAI_AGENTS_MEMORY_READ_END__',
    },
  ]);
}

class MemorySnapshotClient {
  readonly backendId = 'memory-snapshot';
  readonly session = new MemorySession();
  readonly serializedFiles: Array<Map<string, string>> = [];

  async create(): Promise<MemorySession> {
    return this.session;
  }

  async serializeSessionState(): Promise<Record<string, unknown>> {
    this.serializedFiles.push(new Map(this.session.files));
    return {
      files: Object.fromEntries(this.session.files),
    };
  }

  canPersistOwnedSessionState(): boolean {
    return true;
  }
}

function missingFileError(path: string): Error & { code: string } {
  const error = new Error(`Missing file: ${path}`) as Error & { code: string };
  error.code = 'ENOENT';
  return error;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('Sandbox memory generation', () => {
  beforeEach(() => {
    setDefaultModelProvider(new ScriptedModelProvider());
  });

  it('validates Python-compatible rollout ids', () => {
    expect(validateRolloutId('abc-123._x')).toBe('abc-123._x');
    expect(() => validateRolloutId('')).toThrow(
      'Sandbox memory rollout ID must be a file-safe ID',
    );
    expect(() => validateRolloutId('../escape')).toThrow(
      'Sandbox memory rollout ID must be a file-safe ID',
    );
    expect(() => validateRolloutId('nested/path')).toThrow(
      'Sandbox memory rollout ID must be a file-safe ID',
    );
  });

  it('renders Python-style memory prompts with extra guidance and selection detail', () => {
    const phaseOne = renderRolloutExtractionInstructions(
      'Remember repository-specific verification commands.',
    );
    expect(phaseOne).toContain('DEVELOPER-SPECIFIC EXTRA GUIDANCE');
    expect(phaseOne).toContain('TASK OUTCOME TRIAGE');
    expect(phaseOne).toContain('`raw_memory` FORMAT (STRICT)');
    expect(phaseOne).toContain('Evidence and attribution rules (strict)');
    expect(phaseOne).toContain(
      'Do not be terse in task sections. Include validation signal, failure mode, reusable procedure,',
    );
    expect(phaseOne).toContain(
      'Return exactly one JSON object with required keys',
    );
    expect(phaseOne).toContain(
      'Remember repository-specific verification commands.',
    );
    expect(renderRolloutExtractionInstructions()).not.toContain(
      'DEVELOPER-SPECIFIC EXTRA GUIDANCE',
    );

    const phaseTwo = renderMemoryConsolidationPrompt({
      memoryRoot: 'memories',
      selection: {
        selected: [
          {
            rolloutId: 'new-rollout',
            updatedAt: '2026-04-19T00:00:00.000Z',
            rolloutPath: 'sessions/new-rollout.jsonl',
            rolloutSummaryFile: 'rollout_summaries/new-rollout_task.md',
            terminalState: 'completed',
          },
          {
            rolloutId: 'retained-rollout',
            updatedAt: '2026-04-18T00:00:00.000Z',
            rolloutPath: 'sessions/retained-rollout.jsonl',
            rolloutSummaryFile: 'rollout_summaries/retained-rollout_task.md',
            terminalState: 'failed',
          },
        ],
        retainedRolloutIds: new Set(['retained-rollout']),
        removed: [
          {
            rolloutId: 'removed-rollout',
            updatedAt: '2026-04-17T00:00:00.000Z',
            rolloutPath: 'sessions/removed-rollout.jsonl',
            rolloutSummaryFile: 'rollout_summaries/removed-rollout_task.md',
            terminalState: 'completed',
          },
        ],
      },
      extraPrompt: 'Prioritize user preferences.',
    });

    expect(phaseTwo).toContain('selected inputs this run: 2');
    expect(phaseTwo).toContain('2) `memory_summary.md` FORMAT (STRICT)');
    expect(phaseTwo).toContain(
      'use update-style edits for these paths, not create-only edits',
    );
    expect(phaseTwo).toContain(
      'for `MEMORY.md` or `memory_summary.md`; use `update_file`',
    );
    expect(phaseTwo).toContain('Recent Active Memory Window behavior');
    expect(phaseTwo).toContain('Evidence deep-dive rule (both modes)');
    expect(phaseTwo).toContain(
      "You should dive deep and make sure you didn't miss any important information",
    );
    expect(phaseTwo).toContain(
      '[added] rollout_id=new-rollout, rollout_summary_file=rollout_summaries/new-rollout_task.md',
    );
    expect(phaseTwo).toContain(
      '[retained] rollout_id=retained-rollout, rollout_summary_file=rollout_summaries/retained-rollout_task.md',
    );
    expect(phaseTwo).toContain(
      'rollout_id=removed-rollout, rollout_summary_file=rollout_summaries/removed-rollout_task.md',
    );
    expect(phaseTwo).toContain('DEVELOPER-SPECIFIC EXTRA GUIDANCE');
    expect(phaseTwo).toContain('Prioritize user preferences.');
  });

  it('matches golden hashes for full Python-style prompt renderers', () => {
    const selection = {
      selected: [
        {
          rolloutId: 'new-rollout',
          updatedAt: '2026-04-19T00:00:00.000+00:00',
          rolloutPath: 'sessions/new-rollout.jsonl',
          rolloutSummaryFile: 'rollout_summaries/new-rollout_task.md',
          terminalState: 'completed',
        },
        {
          rolloutId: 'retained-rollout',
          updatedAt: '2026-04-18T00:00:00.000+00:00',
          rolloutPath: 'sessions/retained-rollout.jsonl',
          rolloutSummaryFile: 'rollout_summaries/retained-rollout_task.md',
          terminalState: 'failed',
        },
      ],
      retainedRolloutIds: new Set(['retained-rollout']),
      removed: [
        {
          rolloutId: 'removed-rollout',
          updatedAt: '2026-04-17T00:00:00.000+00:00',
          rolloutPath: 'sessions/removed-rollout.jsonl',
          rolloutSummaryFile: 'rollout_summaries/removed-rollout_task.md',
          terminalState: 'completed',
        },
      ],
    };

    const cases = [
      [
        'memoryReadLive',
        renderMemoryReadPrompt({
          memoryDir: 'memories',
          memorySummary: 'SUMMARY',
          liveUpdate: true,
        }),
        4036,
        '7d10e5ef754fa56abe26420f8eb7243cb1ddb8bc4279814e1968246ce7c82b7c',
      ],
      [
        'memoryReadOnly',
        renderMemoryReadPrompt({
          memoryDir: 'memories',
          memorySummary: 'SUMMARY',
          liveUpdate: false,
        }),
        3193,
        '75f8252627d3505c4bc88c47f63e3c964897bcc4fcb6a5c622709ef10bba2a93',
      ],
      [
        'phaseOneNoExtra',
        renderRolloutExtractionInstructions(),
        29590,
        '19301489d61f44e8a93328ccbb8600f9e5983f0544427692a0146f460f44dd61',
      ],
      [
        'phaseOneExtra',
        renderRolloutExtractionInstructions('Prioritize user preferences.'),
        30082,
        '200c4c72ba8fb475f009b2e47ecf63e2ac9ee2993e6dc81548bfb783fc413a09',
      ],
      [
        'rolloutUser',
        renderRolloutExtractionUserPrompt({
          terminalMetadataJson: '{"terminal_state":"completed"}',
          rolloutContents: '{"x":1}\n',
        }),
        691,
        '4ad74c829d14dd0cb19caf77cd81bf3d9d4b4e42bc74e6ca406481f5161aec7e',
      ],
      [
        'phaseTwoExtra',
        renderMemoryConsolidationPrompt({
          memoryRoot: 'memories',
          selection,
          extraPrompt: 'Prioritize user preferences.',
        }),
        48128,
        '77cfbac4c5e7b096431ca3e1f3d131f5a8eff6a249cb960c314c057a226eaaba',
      ],
    ] as const;

    for (const [name, rendered, expectedLength, expectedHash] of cases) {
      expect(
        { name, length: rendered.length, sha256: sha256(rendered) },
        name,
      ).toEqual({
        name,
        length: expectedLength,
        sha256: expectedHash,
      });
    }
  });

  it('renders phase-one terminal metadata in Python-compatible JSON format', () => {
    const rendered = renderPhaseOnePrompt(
      `${JSON.stringify({
        terminal_metadata: {
          terminal_state: 'completed',
          has_final_output: true,
          exception_type: null,
          exception_message: null,
        },
      })}\n`,
    );

    expect(rendered).toBe(
      [
        '{',
        '  "exception_message":null,',
        '  "exception_type":null,',
        '  "has_final_output":true,',
        '  "terminal_state":"completed"',
        '}',
      ].join('\n'),
    );
  });

  it('marks and truncates large phase-one rollout prompts with head and tail context', () => {
    const rolloutContents = `${'A'.repeat(720_000)}TAIL_CONTEXT`;
    const rendered = renderRolloutExtractionUserPrompt({
      terminalMetadataJson: '{"terminal_state":"completed"}',
      rolloutContents,
    });

    expect(rendered).toContain('original_chars=');
    expect(rendered).toContain('rendered_chars=');
    expect(rendered).toContain(
      'Do not assume the rendered rollout below is complete.',
    );
    expect(rendered).toContain('TAIL_CONTEXT');
    expect(rendered).toContain('...'); // ASCII truncation marker.
    expect(rendered).not.toContain('…');
  });

  it('rejects conflicting memory generation layouts in one session', () => {
    const session = new MemorySession();
    const runAgent = async () => ({ finalOutput: undefined });
    const base = memory({
      read: false,
      generate: { phaseOneModel: 'a', phaseTwoModel: 'b' },
    });

    getOrCreateSandboxMemoryGenerationManager({
      session,
      memory: base,
      runAgent,
    });

    expect(() =>
      getOrCreateSandboxMemoryGenerationManager({
        session,
        memory: memory({
          read: false,
          generate: { phaseOneModel: 'different', phaseTwoModel: 'b' },
        }),
        runAgent,
      }),
    ).toThrow(
      'Sandbox session already has a different Memory generation config attached for this memory layout.',
    );

    expect(() =>
      getOrCreateSandboxMemoryGenerationManager({
        session,
        memory: memory({
          read: false,
          layout: { memoriesDir: 'memories', sessionsDir: 'other-sessions' },
        }),
        runAgent,
      }),
    ).toThrow(
      'Sandbox session already has a Memory generation capability for memoriesDir=memories.',
    );

    expect(() =>
      getOrCreateSandboxMemoryGenerationManager({
        session,
        memory: memory({
          read: false,
          layout: { memoriesDir: 'other-memories', sessionsDir: 'sessions' },
        }),
        runAgent,
      }),
    ).toThrow(
      'Sandbox session already has a Memory generation capability for sessionsDir=sessions.',
    );
  });

  it('compares normalized phase-two turn budgets when reusing a manager', () => {
    const session = new MemorySession();
    const runAgent = async () => ({ finalOutput: undefined });
    const manager = getOrCreateSandboxMemoryGenerationManager({
      session,
      memory: memory(),
      runAgent,
    });
    expect(
      getOrCreateSandboxMemoryGenerationManager({
        session,
        memory: memory({ generate: { phaseTwoMaxTurns: 500 } }),
        runAgent,
      }),
    ).toBe(manager);
    expect(() =>
      getOrCreateSandboxMemoryGenerationManager({
        session,
        memory: memory({ generate: { phaseTwoMaxTurns: 2 } }),
        runAgent,
      }),
    ).toThrow('different Memory generation config');
  });

  it('propagates updated runAs to reused memory generation storage', async () => {
    const session = new MemorySession();
    const runAgent = async () => ({ finalOutput: undefined });
    const capability = memory({
      read: false,
      generate: createNoopMemoryGenerationConfig(),
    });

    const manager = getOrCreateSandboxMemoryGenerationManager({
      session,
      memory: capability,
      runAs: 'first-user',
      runAgent,
    });
    const reusedManager = getOrCreateSandboxMemoryGenerationManager({
      session,
      memory: capability,
      runAs: 'second-user',
      runAgent,
    });

    expect(reusedManager).toBe(manager);

    await reusedManager.enqueueState(
      {
        _originalInput: 'Remember the current sandbox user.',
        _generatedItems: [],
        _currentStep: {
          type: 'next_step_final_output',
          output: 'done',
        },
        getInterruptions: () => [],
      } as any,
      {
        rolloutIdentity: {
          groupId: 'shared-run-as-rollout',
        },
      },
    );

    expect(session.materializeEntryCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'sessions/shared-run-as-rollout.jsonl',
          runAs: 'second-user',
        }),
      ]),
    );
    expect(
      session.materializeEntryCalls.map((call) => call.runAs),
    ).not.toContain('first-user');
    expect(session.pathExistsCalls.map((call) => call.runAs)).not.toContain(
      'first-user',
    );
  });

  it('persists rollout artifacts and invokes consolidation during cleanup', async () => {
    const session = new MemorySession();
    const phaseOneModel = new RecordingModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nUsed pnpm for tests.',
              rollout_slug: 'pnpm-tests',
              raw_memory: '- Use `pnpm test` for validation.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated memory.')],
        usage: new Usage(),
      }),
    ]);
    const agentModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: agentModel,
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });

    const result = await run(agent, 'Remember the validation command.', {
      sandbox: { session },
    });

    expect(result.finalOutput).toBe('done');
    expect(
      [...session.files.keys()].some((path) => path.startsWith('sessions/')),
    ).toBe(true);
    expect([...session.files.keys()]).toEqual(
      expect.arrayContaining([
        'memories/MEMORY.md',
        'memories/memory_summary.md',
        'memories/raw_memories.md',
        'memories/phase_two_selection.json',
      ]),
    );
    expect(
      [...session.files.keys()].some((path) => path.startsWith('sessions/')),
    ).toBe(true);
    expect(
      [...session.files.keys()].some((path) =>
        path.startsWith('memories/raw_memories/'),
      ),
    ).toBe(true);
    expect(
      [...session.files.keys()].some((path) =>
        path.includes('memories/rollout_summaries/'),
      ),
    ).toBe(true);
    expect(session.files.get('memories/raw_memories.md')).toContain(
      'Use `pnpm test` for validation.',
    );
    expect(session.files.get('memories/raw_memories.md')).not.toMatch(/\n$/);
    expect(session.files.get('memories/phase_two_selection.json')).toContain(
      'pnpm-tests',
    );
    expect(phaseOneModel.requests[0]?.systemInstructions).toContain(
      '# Filesystem',
    );
    expect(phaseTwoModel.requests[0]?.systemInstructions).toContain(
      '# Filesystem',
    );
  });

  it.each([undefined, 2])(
    'forwards phase-two turn budget %s',
    async (phaseTwoMaxTurns) => {
      const session = new MemorySession();
      const calls: Array<{ agentName: string; maxTurns?: number }> = [];
      const runAgent = async (
        agent: { name: string },
        _input: unknown,
        options: { maxTurns?: number },
      ) => {
        calls.push({ agentName: agent.name, maxTurns: options.maxTurns });
        if (agent.name === 'sandbox-memory-phase-one') {
          return {
            finalOutput: {
              rollout_summary: '# Rollout\n\nBounded memory.',
              rollout_slug: 'bounded-memory',
              raw_memory: '- Phase two should run with a turn bound.',
            },
          };
        }
        return { finalOutput: 'Consolidated memory.' };
      };
      const manager = getOrCreateSandboxMemoryGenerationManager({
        session,
        memory: memory({
          read: false,
          generate: {
            phaseOneModel: new ScriptedModel([]),
            phaseTwoModel: new ScriptedModel([]),
            phaseTwoMaxTurns,
          },
        }),
        runAgent,
      });

      await manager.enqueueState(
        {
          _originalInput: 'Remember bounded consolidation.',
          _generatedItems: [],
          _currentStep: {
            type: 'next_step_final_output',
            output: 'done',
          },
          getInterruptions: () => [],
        } as any,
        {
          rolloutIdentity: {
            groupId: 'bounded-memory',
          },
        },
      );
      await manager.flush();

      expect(calls).toEqual([
        { agentName: 'sandbox-memory-phase-one', maxTurns: 500 },
        {
          agentName: 'sandbox-memory-phase-two',
          maxTurns: phaseTwoMaxTurns ?? 500,
        },
      ]);
    },
  );

  it.each([
    { limit: 1, stream: false, owned: false },
    { limit: 2, stream: false, owned: false },
    { limit: undefined, stream: false, owned: false },
    { limit: 1, stream: true, owned: false },
    { limit: 1, stream: false, owned: true },
  ])(
    'enforces the consolidation budget: %j',
    async ({ limit, stream, owned }) => {
      const client = new MemorySnapshotClient();
      const session = client.session;
      const close = vi.spyOn(session, 'close');
      const editor = new MemoryEditor();
      editor.createFile = async (operation) => {
        session.files.set(
          operation.path,
          applyDiff('', operation.diff, 'create'),
        );
        return { status: 'completed' };
      };
      vi.spyOn(session, 'createEditor').mockReturnValue(editor);
      const selectionPath = 'memories/phase_two_selection.json';
      const previousSelection = '{"selected": []}\n';
      session.files.set(selectionPath, previousSelection);
      const phaseOneModel = new ScriptedModel([
        [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nRemember the turn budget.',
              rollout_slug: 'turn-budget',
              raw_memory: '- Limit consolidation model turns.',
            }),
          ),
        ],
      ]);
      const phaseTwoModel = new ScriptedModel([
        [
          {
            type: 'apply_patch_call',
            callId: 'write-memory',
            status: 'completed',
            operation: {
              type: 'create_file',
              path: 'memories/turn-budget.md',
              diff: '+Consolidated entry',
            },
          },
        ],
        [fakeModelMessage('Consolidated memory.')],
      ]);
      const agent = new SandboxAgent({
        name: 'sandbox',
        model: new ScriptedModel([[fakeModelMessage('done')]]),
        capabilities: [
          memory({
            read: false,
            generate: { phaseOneModel, phaseTwoModel, phaseTwoMaxTurns: limit },
          }),
        ],
      });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const runner = new Runner({ tracingDisabled: true });
        const sandbox = owned ? { client } : { session };
        if (stream) {
          const result = await runner.run(agent, 'Remember the turn budget.', {
            sandbox,
            maxTurns: 1,
            stream: true,
          });
          for await (const _event of result) {
            // Consume the public stream through finalization.
          }
          await result.completed;
          expect(result.finalOutput).toBe('done');
        } else {
          const result = await runner.run(agent, 'Remember the turn budget.', {
            sandbox,
            maxTurns: 1,
          });
          expect(result.finalOutput).toBe('done');
        }
        expect(phaseOneModel.calls).toHaveLength(1);
        expect(phaseTwoModel.calls).toHaveLength(limit === 1 ? 1 : 2);
        expect(session.files.get('memories/turn-budget.md')).toBe(
          'Consolidated entry',
        );
        expect(session.files.get('memories/raw_memories.md')).toContain(
          'Limit consolidation model turns.',
        );
        if (limit === 1) {
          expect(session.files.get(selectionPath)).toBe(previousSelection);
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn.mock.calls[0]?.[0]).toBe(
            'Sandbox memory phase 2 failed:',
          );
        } else {
          expect(session.files.get(selectionPath)).toContain('turn-budget');
          expect(warn).not.toHaveBeenCalled();
        }
        if (owned) {
          expect(close).toHaveBeenCalledTimes(1);
          expect(client.serializedFiles[0]?.get(selectionPath)).toBe(
            previousSelection,
          );
        }
        await session.close();
        expect(phaseTwoModel.calls).toHaveLength(limit === 1 ? 1 : 2);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('flushes generated memory before serializing owned sessions', async () => {
    const client = new MemorySnapshotClient();
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nSerialized memory.',
              rollout_slug: 'serialized-memory',
              raw_memory: '- Serialized memory survives snapshots.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated serialized memory.')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        }),
      ]),
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });

    await run(agent, 'Remember serialized memory.', {
      sandbox: { client },
      conversationId: 'serialized-memory',
    });

    expect(client.serializedFiles).toHaveLength(1);
    expect(
      client.serializedFiles[0]?.get('memories/raw_memories.md'),
    ).toContain('Serialized memory survives snapshots.');
  });

  it('flushes and continues recording memory on a reused provided session', async () => {
    const session = new MemorySession();
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nFirst preserved turn.',
              rollout_slug: 'first-preserved-turn',
              raw_memory: '- First memory survives pre-stop.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nSecond resumed turn.',
              rollout_slug: 'second-resumed-turn',
              raw_memory: '- Second memory records after resume.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated first memory.')],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('Consolidated second memory.')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('first done')],
          usage: new Usage(),
        }),
        modelResponse({
          output: [fakeModelMessage('second done')],
          usage: new Usage(),
        }),
      ]),
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });

    await run(agent, 'Remember the first preserved turn.', {
      sandbox: { session },
      conversationId: 'first-preserved-turn',
    });

    expect(session.files.get('memories/raw_memories.md')).toContain(
      'First memory survives pre-stop.',
    );

    await run(agent, 'Remember the second resumed turn.', {
      sandbox: { session },
      conversationId: 'second-resumed-turn',
    });

    expect(session.files.has('sessions/second-resumed-turn.jsonl')).toBe(true);
    expect(session.files.get('memories/raw_memories.md')).toContain(
      'Second memory records after resume.',
    );
    expect(session.files.get('memories/phase_two_selection.json')).toContain(
      'second-resumed-turn',
    );
  });

  it('filters non-memory-safe input and reasoning items from rollout payloads', async () => {
    const session = new MemorySession();
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: new ScriptedModel([
        modelResponse({
          output: [
            {
              type: 'reasoning',
              id: 'reasoning-1',
              content: [{ type: 'input_text', text: 'REASONING_SECRET' }],
              rawContent: [
                { type: 'reasoning_text', text: 'RAW_REASONING_SECRET' },
              ],
            },
            fakeModelMessage('ASSISTANT_KEEP'),
          ],
          usage: new Usage(),
        }),
      ]),
      capabilities: [
        memory({
          read: false,
          generate: createNoopMemoryGenerationConfig(),
        }),
      ],
    });

    await run(
      agent,
      [
        { role: 'system', content: 'SYSTEM_SECRET' },
        { role: 'developer', content: 'DEVELOPER_SECRET' },
        { type: 'message', role: 'user', content: 'USER_KEEP' },
        { type: 'compaction', encrypted_content: 'COMPACTION_SECRET' },
        { type: 'unknown', providerData: { value: 'UNKNOWN_SECRET' } },
      ] as any,
      {
        sandbox: { session },
      },
    );

    const rolloutFile = [...session.files.keys()].find(
      (path) => path.startsWith('sessions/') && path.endsWith('.jsonl'),
    );
    expect(rolloutFile).toBeDefined();
    const payload = JSON.parse(session.files.get(rolloutFile!) ?? '{}');
    const serialized = JSON.stringify(payload);

    expect(payload.updated_at).toMatch(/\+00:00$/);
    expect(payload.terminal_metadata).toMatchObject({
      terminal_state: 'completed',
      exception_type: null,
      exception_message: null,
      has_final_output: true,
    });
    expect(serialized).toContain('USER_KEEP');
    expect(serialized).toContain('ASSISTANT_KEEP');
    expect(serialized).not.toContain('SYSTEM_SECRET');
    expect(serialized).not.toContain('DEVELOPER_SECRET');
    expect(serialized).not.toContain('COMPACTION_SECRET');
    expect(serialized).not.toContain('UNKNOWN_SECRET');
    expect(serialized).not.toContain('REASONING_SECRET');
    expect(serialized).not.toContain('RAW_REASONING_SECRET');
  });

  it('preserves Programmatic Tool Calling items in rollout payloads', async () => {
    const session = new MemorySession();
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: new ScriptedModel([
        modelResponse({
          output: [
            {
              type: 'program',
              id: 'prog_1',
              callId: 'call_prog_1',
              code: 'text("PROGRAM_RESULT")',
              fingerprint: 'fp_1',
            },
            {
              type: 'program_output',
              id: 'prog_out_1',
              callId: 'call_prog_1',
              output: 'PROGRAM_RESULT',
              status: 'completed',
            },
            fakeModelMessage('Program completed.'),
          ],
          usage: new Usage(),
        }),
      ]),
      tools: [PROGRAMMATIC_TOOL_CALLING_TOOL],
      capabilities: [
        memory({
          read: false,
          generate: createNoopMemoryGenerationConfig(),
        }),
      ],
    });

    await run(agent, 'Run the program.', { sandbox: { session } });

    const rolloutFile = [...session.files.keys()].find(
      (path) => path.startsWith('sessions/') && path.endsWith('.jsonl'),
    );
    expect(rolloutFile).toBeDefined();
    const payload = JSON.parse(session.files.get(rolloutFile!) ?? '{}');

    expect(payload.generated_items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'program',
          callId: 'call_prog_1',
        }),
        expect.objectContaining({
          type: 'program_output',
          callId: 'call_prog_1',
          output: 'PROGRAM_RESULT',
        }),
      ]),
    );
  });

  it('clears active memory when handing off to a non-sandbox agent', async () => {
    const session = new MemorySession();
    const nonSandboxAgent = new Agent({
      name: 'non-sandbox',
      model: new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('done outside sandbox')],
          usage: new Usage(),
        }),
      ]),
    });
    const handoffToNonSandbox = handoff(nonSandboxAgent);
    const sandboxAgent = new SandboxAgent({
      name: 'sandbox',
      model: new ScriptedModel([
        modelResponse({
          output: [
            {
              type: 'function_call',
              id: 'handoff-1',
              callId: 'handoff-1',
              name: handoffToNonSandbox.toolName,
              status: 'completed',
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        }),
      ]),
      handoffs: [handoffToNonSandbox],
      capabilities: [
        memory({
          read: false,
          generate: createNoopMemoryGenerationConfig(),
        }),
      ],
    });

    const result = await run(sandboxAgent, 'Remember handoff context.', {
      sandbox: { session },
      conversationId: 'handoff-memory',
    });

    expect(result.finalOutput).toBe('done outside sandbox');
    expect(session.files.has('sessions/handoff-memory.jsonl')).toBe(false);
  });

  it('uses the current session manifest for memory generation phase agents', async () => {
    const session = new MemorySession();
    session.state.manifest = new Manifest({
      root: '/repo',
    });
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nUsed custom roots.',
              rollout_slug: 'custom-roots',
              raw_memory: '- Keep memory generation on the session root.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated memory.')],
        usage: new Usage(),
      }),
    ]);
    const agentModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: agentModel,
      defaultManifest: new Manifest({ root: '/repo' }),
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });

    const result = await run(agent, 'Remember the custom root.', {
      sandbox: { session },
    });

    expect(result.finalOutput).toBe('done');
    await session.close();
    expect(session.files.get('memories/phase_two_selection.json')).toContain(
      'custom-roots',
    );
  });

  it.each([
    'handoff',
    'agent tool',
    'partial persistence',
    'return handoff',
    'sandbox parents',
  ])('preserves sandbox ownership across a %s', async (mode) => {
    const scripted = (name: string) =>
      new ScriptedModel([
        modelResponse({
          output: [
            functionCall(name, name === 'exec_command' ? { cmd: 'pwd' } : {}, {
              callId: name,
            }),
          ],
          usage: new Usage(),
        }),
      ]);
    const graph = (wrapFirst = false) => {
      if (mode === 'sandbox parents') {
        const parent = (action: string) => {
          const child = new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          });
          return new SandboxAgent({
            name: 'parent',
            model: scripted(action),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              child.asTool({ toolName: 'dispatch', toolDescription: 'work' }),
            ],
            capabilities: [
              shell({
                configureTools: (tools) =>
                  tools.map((t) => ({ ...t, needsApproval: async () => true })),
              }),
            ],
          });
        };
        const east = parent('peer');
        const west = parent('exec_command');
        east.handoffs = [handoff(west, { toolNameOverride: 'peer' })];
        return new Agent({
          name: 'root',
          model: scripted('east'),
          handoffs: [
            handoff(east, { toolNameOverride: 'east' }),
            handoff(west, { toolNameOverride: 'west' }),
          ],
        });
      }
      const first = new SandboxAgent({
        name: 'worker',
        model: scripted('peer'),
        capabilities: [memory({ read: false })],
      });
      const second = new SandboxAgent({
        name: 'worker',
        model: scripted(mode === 'return handoff' ? 'back' : 'exec_command'),
        toolUseBehavior: 'stop_on_first_tool',
        capabilities: [
          memory({ read: false }),
          shell({
            configureTools: (tools) =>
              tools.map((t) => ({ ...t, needsApproval: async () => true })),
          }),
        ],
      });
      if (mode === 'agent tool') {
        return new Agent({
          name: 'root',
          model: scripted('viaB'),
          handoffs: [handoff(second, { toolNameOverride: 'viaB' })],
          tools: [
            first.asTool({
              toolName: 'viaA',
              toolDescription: 'Delegate to A',
            }),
          ],
        });
      }
      if (mode === 'return handoff') {
        second.handoffs = [handoff(first, { toolNameOverride: 'back' })];
      }
      first.handoffs = [handoff(second, { toolNameOverride: 'peer' })];
      return new Agent({
        name: 'root',
        model: scripted('transfer_to_worker'),
        handoffs: [
          wrapFirst ? handoff(first) : first,
          handoff(second, { toolNameOverride: 'worker' }),
        ],
      });
    };
    const sessions: MemorySession[] = [];
    const client = {
      backendId: 'memory-workers',
      async create() {
        const session = new MemorySession();
        session.state.worker = sessions.length;
        sessions.push(session);
        return session;
      },
      canPersistOwnedSessionState(state: SandboxSessionState) {
        return mode !== 'partial persistence' || state.worker === 0;
      },
      async serializeSessionState(state: SandboxSessionState) {
        return { worker: state.worker };
      },
      async deserializeSessionState(saved: Record<string, unknown>) {
        return { ...saved, manifest: new Manifest() };
      },
      async resume(state: SandboxSessionState) {
        return sessions[Number(state.worker)];
      },
    };
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new MemoryPhaseModelProvider(),
    });
    const options = { sandbox: { client } };
    if (mode === 'return handoff') {
      const result = await runner.run(graph(), 'start', {
        ...options,
        maxTurns: 3,
        errorHandlers: { maxTurns: () => ({ finalOutput: 'stop' }) },
      });
      expect(result.finalOutput).toBe('stop');
      const saved = result.state.toString();
      const { sandbox, currentAgent } = JSON.parse(saved);
      expect(Object.keys(sandbox.sessionsByAgent)).toHaveLength(2);
      expect(currentAgent.identity).not.toBe(sandbox.currentAgentKey);
      await expect(
        RunState.fromString(graph(true), saved),
      ).resolves.toBeDefined();
      return;
    }
    const paused = await runner.run(graph(), 'start', options);
    expect(sessions).toHaveLength(mode === 'agent tool' ? 1 : 2);
    paused.state.approve(paused.interruptions[0]);
    const root = graph(true);
    root.handoffs.reverse();
    if (mode === 'partial persistence') {
      const completed = await runner.run(root, paused.state, options);
      const saved = completed.state.toString();
      expect(
        Object.keys(JSON.parse(saved).sandbox.sessionsByAgent),
      ).toHaveLength(1);
      await expect(RunState.fromString(root, saved)).resolves.toBeDefined();
      return;
    }
    const snapshot = paused.state.toString();
    if (mode === 'handoff') {
      const swapped = JSON.parse(snapshot);
      const entries = swapped.sandbox.sessionsByAgent;
      const [a, b] = Object.keys(entries);
      [entries[a], entries[b]] = [entries[b], entries[a]];
      await expect(
        RunState.fromString(root, JSON.stringify(swapped)),
      ).rejects.toThrow('sandbox session');
      const inactive = JSON.parse(snapshot);
      const key = inactive.sandbox.currentAgentKey === a ? b : a;
      inactive.sandbox.sessionsByAgent[key].sessionState =
        inactive.sandbox.sessionState;
      await expect(
        RunState.fromString(root, JSON.stringify(inactive)),
      ).rejects.toThrow('sandbox session');
      const mismatched = JSON.parse(snapshot);
      const sessions = mismatched.sandbox.sessionsByAgent;
      [sessions[a].sessionState, sessions[b].sessionState] = [
        sessions[b].sessionState,
        sessions[a].sessionState,
      ];
      await expect(
        RunState.fromString(root, JSON.stringify(mismatched)),
      ).rejects.toThrow('sandbox session');
    }
    const restored = await RunState.fromString(root, snapshot);
    await runner.run(root, restored, options);
    expect(
      sessions.map(
        (session) =>
          session.execCalls.filter((call) => call.cmd === 'pwd').length,
      ),
    ).toEqual(mode === 'agent tool' ? [1] : [0, 1]);
    if (mode === 'sandbox parents') return;
    const containsCommand = (session: MemorySession) =>
      [...session.files].some(
        ([path, text]) => path.endsWith('.jsonl') && text.includes('pwd'),
      );
    expect(sessions.map(containsCommand)).toEqual(
      mode === 'handoff' ? [false, true] : [true],
    );
  });

  it.each([
    [false, true],
    [true, true],
    [true, false],
  ])(
    'keeps a guarded child approval readable (namespace=%s, memory=%s)',
    async (namespaced, protectedChild) => {
      const sibling = vi.fn(() => 'complete');
      const child = new Agent({
        name: 'worker',
        handoffs: (protectedChild ? ['east', 'west'] : []).map((name) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: name },
          ),
        ),
        model: new ScriptedModel([
          modelResponse({
            output: [functionCall('check', {}, { callId: 'check' })],
            usage: new Usage(),
          }),
        ]),
        tools: [
          tool({
            name: 'check',
            description: 'check',
            parameters: z.object({}),
            needsApproval: true,
            execute: () => 'checked',
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const childTool = child.asTool({
        toolName: 'child',
        toolDescription: 'child',
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: [
              functionCall('sibling', {}, { callId: 'first' }),
              functionCall(
                'child',
                { input: 'go' },
                {
                  callId: 'second',
                  ...(namespaced ? { namespace: 'workers' } : {}),
                },
              ),
            ],
            usage: new Usage(),
          }),
        ]),
        tools: [
          tool({
            name: 'sibling',
            description: 'sibling',
            parameters: z.object({}),
            execute: sibling,
          }),
          ...(namespaced
            ? toolNamespace({
                name: 'workers',
                description: 'workers',
                tools: [childTool],
              })
            : [childTool]),
        ],
        outputGuardrails: [
          {
            name: 'check output',
            execute: async () => ({
              tripwireTriggered: false,
              outputInfo: null,
            }),
          },
        ],
        toolUseBehavior: { stopAtToolNames: ['child'] },
      });
      const runner = new Runner({ tracingDisabled: true });
      // Only the append-only Session API can cross a saved guardrail boundary.
      const history = new HistorySession();
      const session = {
        getSessionId: history.getSessionId.bind(history),
        getItems: history.getItems.bind(history),
        addItems: history.addItems.bind(history),
        popItem: history.popItem.bind(history),
        clearSession: history.clearSession.bind(history),
      };
      const paused = await runner.run(root, 'go', { session });
      const saved = paused.state.toString();
      if (!protectedChild) {
        // The released reader can inspect this ordinary namespace checkpoint.
        expect(
          JSON.parse(saved).currentResponseGeneratedItemOwnership,
        ).toBeUndefined();
        const loaded = await RunState.fromString(root, saved);
        expect(loaded.getInterruptions()).toHaveLength(1);
        return;
      }
      expect(
        JSON.parse(saved).currentResponseGeneratedItemOwnership
          ?.interruptionGeneratedItemIndexes,
      ).toEqual([null]);
      root.tools.reverse();
      const restored = await RunState.fromString(root, saved);
      restored.approve(restored.getInterruptions()[0]);
      const done = await runner.run(root, restored, { session });
      expect(done.finalOutput).toBe('checked');
      expect(sibling).toHaveBeenCalledTimes(1);
    },
  );

  function gatewayClient() {
    const sessions: MemorySession[] = [];
    const client = {
      backendId: 'siblings',
      async create() {
        const session = new MemorySession();
        session.state.worker = sessions.length;
        sessions.push(session);
        return session;
      },
      canPersistOwnedSessionState() {
        return true;
      },
      async serializeSessionState(state: SandboxSessionState) {
        return { worker: state.worker };
      },
      async deserializeSessionState(saved: Record<string, unknown>) {
        return { ...saved, manifest: new Manifest() };
      },
      async resume(state: SandboxSessionState) {
        return sessions[Number(state.worker)];
      },
    };
    return { client, sessions };
  }

  it.each([false, true])(
    'resumes the captured workspace under a cloned starting agent (stream %s)',
    async (stream) => {
      for (const declared of [false, true]) {
        const { client, sessions } = gatewayClient();
        const agentGraph = () =>
          new Agent({
            name: 'root',
            model: callModel('west'),
            handoffs: ['east', 'west'].map((side) =>
              handoff(
                new SandboxAgent({
                  name: 'worker',
                  toolUseBehavior: 'stop_on_first_tool',
                  model: callModel('exec_command', { cmd: 'pwd' }),
                  tools: declared
                    ? [
                        tool({
                          name: 'exec_command',
                          description: 'check',
                          parameters: z.object({ cmd: z.string() }),
                          needsApproval: true,
                          execute: () => 'ok',
                        }),
                      ]
                    : [],
                  capabilities: [
                    memory({ read: false }),
                    ...(declared
                      ? []
                      : [
                          shell({
                            configureTools: (tools) =>
                              tools.map((t) => ({
                                ...t,
                                needsApproval: async () => true,
                              })),
                          }),
                        ]),
                  ],
                }),
                { toolNameOverride: side },
              ),
            ),
          });
        const root = agentGraph();
        const runner = new Runner({
          tracingDisabled: true,
          modelProvider: new MemoryPhaseModelProvider(),
        });
        const options = { sandbox: { client } };
        const first = await runner.run(root, 'go', options);
        first.state.approve(first.interruptions[0]);
        const state = await RunState.fromString(root, first.state.toString());
        const starting = declared ? root.clone({}) : agentGraph();
        const next = stream
          ? await runner.run(starting, state, { ...options, stream: true })
          : await runner.run(starting, state, options);
        if ('completed' in next) await next.completed;
        expect(next.interruptions).toHaveLength(0);
        expect(sessions).toHaveLength(1);
      }
    },
  );

  it('binds each pending child sandbox to its own approval', async () => {
    const { client, sessions } = gatewayClient();
    const sides = ['west', 'east'];
    const root = new Agent({
      name: 'root',
      toolUseBehavior: 'stop_on_first_tool',
      model: new ScriptedModel([
        modelResponse({
          output: sides.map((side) =>
            functionCall(side, { input: 'work' }, { callId: side }),
          ),
          usage: new Usage(),
        }),
      ]),
      tools: sides.map((side) =>
        new SandboxAgent({
          name: 'worker',
          toolUseBehavior: 'stop_on_first_tool',
          capabilities: [
            memory({ read: false }),
            shell({
              configureTools: (tools) =>
                tools.map((t) => ({ ...t, needsApproval: async () => true })),
            }),
          ],
          model: new ScriptedModel([
            modelResponse({
              output: [
                functionCall(
                  'exec_command',
                  { cmd: 'pwd' },
                  { callId: 'shell-' + side },
                ),
              ],
              usage: new Usage(),
            }),
          ]),
        }).asTool({
          toolName: side,
          toolDescription: side,
          runOptions: { sandbox: { client } },
        }),
      ),
    });
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new MemoryPhaseModelProvider(),
    });
    const paused = await runner.run(root, 'go');
    expect(paused.interruptions).toHaveLength(2);
    const west = paused.interruptions.find(
      (item) =>
        item.rawItem.type === 'function_call' &&
        item.rawItem.callId === 'shell-west',
    )!;
    paused.state.approve(west);
    const saved = paused.state.toString();
    const snapshot = JSON.parse(saved);
    const children = snapshot.pendingAgentToolRuns;
    const [a, b] = Object.keys(children);
    const child = JSON.parse(children[a]);
    child.sandbox = JSON.parse(children[b]).sandbox;
    children[a] = JSON.stringify(child);
    root.tools.reverse();
    await expect(
      RunState.fromString(root, JSON.stringify(snapshot)),
    ).rejects.toThrow('sandbox session');
    const restored = await RunState.fromString(root, saved);
    const done = await runner.run(root, restored);
    expect(done.interruptions).toHaveLength(1);
    expect(done.interruptions[0].rawItem).toMatchObject({
      callId: 'shell-east',
    });
    expect(
      sessions.flatMap((s) => s.execCalls).filter((call) => call.cmd === 'pwd'),
    ).toHaveLength(1);
  });

  it.each([false, true])(
    'preserves the dispatching parent when a worker approval is nested=%s',
    async (nested) => {
      const visited: string[] = [];
      const scripted = (name: string, input: Record<string, unknown> = {}) =>
        new ScriptedModel([
          modelResponse({
            output: [functionCall(name, input, { callId: name })],
            usage: new Usage(),
          }),
        ]);
      function graph(reverse: boolean) {
        const parentModel = scripted('dispatch', { input: 'work' });
        const paths = ['east', 'west'].map((side) => {
          const worker = new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false, generate: true })],
            model: scripted('check'),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'check',
                description: 'check',
                parameters: z.object({}),
                needsApproval: nested,
                execute() {
                  visited.push(side);
                  return side;
                },
              }),
            ],
          });
          const parent = new Agent({
            name: 'parent',
            model: parentModel,
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              worker.asTool({
                toolName: 'dispatch',
                runOptions: { sandbox: { session: new MemorySession() } },
                toolDescription: 'work',
                needsApproval: !nested,
              }),
            ],
          });
          return handoff(parent, { toolNameOverride: side });
        });
        return new Agent({
          name: 'root',
          model: scripted('east'),
          handoffs: reverse ? paths.reverse() : paths,
        });
      }
      const runner = new Runner({
        tracingDisabled: true,
        modelProvider: new MemoryPhaseModelProvider(),
      });
      const result = await runner.run(graph(false), 'start');
      expect(result.interruptions).toHaveLength(1);
      result.state.approve(result.interruptions[0]);
      const current = graph(true);
      const restored = await RunState.fromString(
        current,
        result.state.toString(),
      );
      const done = await runner.run(current, restored);
      expect(done.interruptions).toHaveLength(0);
      expect(visited).toEqual(['east']);
    },
  );

  it.each([
    { conditional: true, nested: false, stream: false },
    { conditional: false, nested: false, stream: false },
    { conditional: true, nested: true, stream: false },
    { conditional: true, nested: true, stream: true },
  ])(
    'checks the agent tool target before dispatch (conditional=$conditional, nested=$nested, stream=$stream)',
    async ({ conditional, nested, stream }) => {
      let enabled = 'west';
      const visited: string[] = [];
      const scripted = (name: string, input: Record<string, unknown> = {}) =>
        new ScriptedModel([
          modelResponse({
            output: [functionCall(name, input, { callId: name })],
            usage: new Usage(),
          }),
        ]);
      const tools = ['east', 'west'].flatMap((side) => {
        const child = new SandboxAgent({
          name: 'worker',
          model: scripted('act'),
          capabilities: [memory({ read: false })],
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            tool({
              name: 'act',
              description: 'act',
              parameters: z.object({}),
              execute() {
                visited.push(side);
                return side;
              },
            }),
          ],
        });
        const options = {
          toolDescription: 'work',
          needsApproval: true,
          runOptions: { sandbox: { session: new MemorySession() } },
        };
        return [
          child.asTool({
            ...options,
            toolName: 'dispatch',
            isEnabled: () => !conditional || enabled === side,
          }),
          child.asTool({ ...options, toolName: side }),
        ];
      });
      const coordinator = new SandboxAgent({
        name: 'coordinator',
        capabilities: [],
        model: scripted('dispatch', { input: 'go' }),
        tools,
        toolUseBehavior: 'stop_on_first_tool',
      });
      const client = new MemorySnapshotClient();
      const close = vi.spyOn(client.session, 'close');
      const sibling = vi.fn(() => 'ok');
      const root = nested
        ? new Agent({
            name: 'root',
            model: new ScriptedModel([
              modelResponse({
                output: [
                  functionCall('sibling', {}, { callId: 'sibling' }),
                  functionCall(
                    'coordinator',
                    { input: 'work' },
                    { callId: 'outer' },
                  ),
                ],
                usage: new Usage(),
              }),
            ]),
            tools: [
              tool({
                name: 'sibling',
                description: 'sibling',
                needsApproval: true,
                parameters: z.object({}),
                execute: sibling,
              }),
              coordinator.asTool({
                toolName: 'coordinator',
                toolDescription: 'coordinator',
                ...(stream ? { onStream: async () => {} } : {}),
                runOptions: {
                  sandbox: {
                    client: Object.assign(client, {
                      async deserializeSessionState() {
                        return { manifest: new Manifest() };
                      },
                      async resume() {
                        return client.session;
                      },
                    }),
                  },
                },
              }),
            ],
            toolUseBehavior: 'stop_on_first_tool',
          })
        : new Agent({
            name: 'root',
            model: scripted('dispatch', { input: 'test' }),
            tools,
            toolUseBehavior: 'stop_on_first_tool',
          });
      const runner = new Runner({
        tracingDisabled: true,
        modelProvider: new MemoryPhaseModelProvider(),
      });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const result = await runner.run(root, 'start');
        expect(result.interruptions).toHaveLength(nested ? 2 : 1);
        for (const item of result.interruptions) result.state.approve(item);
        const saved = result.state.toString();
        const parent = nested
          ? await RunState.fromString(root, saved)
          : undefined;
        enabled = 'east';
        if (!conditional) root.tools.reverse();
        await expect(
          parent ? runner.run(root, parent) : RunState.fromString(root, saved),
        ).rejects.toThrow('different agent tool target');
        expect(visited).toEqual([]);
        expect(sibling).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
        enabled = 'west';
        if (!conditional) root.tools.reverse();
        const restored = parent ?? (await RunState.fromString(root, saved));
        await runner.run(root, restored);
        expect(visited).toEqual(['west']);
        if (nested) {
          expect(sibling).toHaveBeenCalledTimes(1);
          expect(close).toHaveBeenCalledTimes(1);
        }
        if (!conditional)
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('current dispatch winner'),
          );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('keeps the output of a completed disabled worker while the second worker awaits approval', async () => {
    let enabled = true;
    const calls: string[] = [];
    const tools = ['east', 'west'].map((side) => {
      const worker = new SandboxAgent({
        name: 'worker',
        capabilities: [memory({ read: false })],
        model: new ScriptedModel([
          modelResponse({
            output: [functionCall('act', {}, { callId: 'act' })],
            usage: new Usage(),
          }),
        ]),
        tools: [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            execute() {
              calls.push(side);
              return side;
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      return worker.asTool({
        toolName: side,
        toolDescription: 'work',
        runOptions: { sandbox: { session: new MemorySession() } },
        needsApproval: side === 'west',
        isEnabled: () => side === 'west' || enabled,
      });
    });
    const model = new ScriptedModel([
      modelResponse({
        output: ['east', 'west'].map((name) =>
          functionCall(name, { input: 'go' }, { callId: name }),
        ),
        usage: new Usage(),
      }),
      modelResponse({ output: [fakeModelMessage('done')], usage: new Usage() }),
    ]);
    const root = new Agent({ name: 'entry', model, tools });
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new MemoryPhaseModelProvider(),
    });
    const result = await runner.run(root, 'start');
    expect(calls).toEqual(['east']);
    result.state.approve(result.interruptions[0]);
    const saved = result.state.toString();
    enabled = false;
    const restored = await RunState.fromString(root, saved);
    const done = await runner.run(root, restored);
    expect(done.finalOutput).toBe('done');
    expect(calls).toEqual(['east', 'west']);
  });

  it('keeps a standing approval with the bare helper after reordering namespaced tools', async () => {
    const calls: string[] = [];
    const model = new ScriptedModel(
      ['one', 'two', 'three'].map((callId) =>
        modelResponse({
          output: [functionCall('charge', {}, { callId })],
          usage: new Usage(),
        }),
      ),
    );
    const helper = (label: string) =>
      new Agent({
        name: 'helper',
        model,
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          tool({
            name: 'charge',
            description: 'Charge',
            parameters: z.object({}),
            needsApproval: true,
            execute() {
              calls.push(label);
              return label;
            },
          }),
        ],
      });
    const east = helper('east');
    const west = helper('west');
    const root = new Agent({
      name: 'root',
      model: new ScriptedModel([
        modelResponse({
          output: [
            functionCall('west', { input: 'go' }, { callId: 'w' }),
            functionCall(
              'east',
              { input: 'go' },
              { callId: 'e', namespace: 'team' },
            ),
          ],
          usage: new Usage(),
        }),
      ]),
      toolUseBehavior: 'stop_on_first_tool',
      tools: [
        west.asTool({ toolName: 'west', toolDescription: 'West' }),
        ...toolNamespace({
          name: 'team',
          description: 'Team',
          tools: [east.asTool({ toolName: 'east', toolDescription: 'East' })],
        }),
      ],
      handoffs: ['left', 'right'].map((toolNameOverride) =>
        handoff(
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          }),
          { toolNameOverride },
        ),
      ),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(root, 'go');
    expect(paused.interruptions).toHaveLength(2);
    paused.state.approve(
      paused.interruptions.find((item) => item.agent === west)!,
      { alwaysApprove: true },
    );
    const saved = paused.state.toString();
    root.tools.reverse();
    const context = new RunContext({});
    const restored = await RunState.fromStringWithContext(root, saved, context);
    const resumed = await runner.run(root, restored);
    expect(calls).toEqual(['west']);
    expect(resumed.interruptions).toHaveLength(1);
    expect(resumed.interruptions[0].agent).toBe(east);
    expect(
      (await runner.run(east, 'again', { context })).interruptions,
    ).toHaveLength(1);
    expect(calls).toEqual(['west']);
  });

  it('can save an unrelated namespaced helper alongside competing workers', async () => {
    const helper = new Agent({
      name: 'helper',
      model: new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        }),
      ]),
    });
    const root = new Agent({
      name: 'root',
      model: new ScriptedModel([
        modelResponse({
          output: [
            functionCall(
              'ask',
              { input: 'work' },
              { callId: 'c', namespace: 'helpers' },
            ),
          ],
          usage: new Usage(),
        }),
      ]),
      toolUseBehavior: 'stop_on_first_tool',
      tools: toolNamespace({
        name: 'helpers',
        description: 'Helpers',
        tools: [
          helper.asTool({
            toolName: 'ask',
            toolDescription: 'Ask',
            needsApproval: true,
          }),
        ],
      }),
      handoffs: ['east', 'west'].map((side) =>
        handoff(
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          }),
          { toolNameOverride: side },
        ),
      ),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(root, 'start');
    paused.state.approve(paused.interruptions[0]);
    const saved = paused.state.toString();
    root.handoffs.reverse();
    const restored = await RunState.fromString(root, saved);
    expect((await runner.run(root, restored)).finalOutput).toBe('done');
  });

  it.each([false, true])(
    'retains statically disabled agent tool aliases with namespace=%s',
    async (namespaced) => {
      const calls: string[] = [];
      const tools = ['east', 'west'].flatMap((side) => {
        const worker = new SandboxAgent({
          name: 'worker',
          instructions: side,
          capabilities: [memory({ read: false })],
          model: new ScriptedModel([
            modelResponse({
              output: [functionCall('act', {}, { callId: 'act' })],
              usage: new Usage(),
            }),
          ]),
          tools: [
            tool({
              name: 'act',
              description: 'act',
              parameters: z.object({}),
              execute() {
                calls.push(side);
                return side;
              },
            }),
          ],
          toolUseBehavior: 'stop_on_first_tool',
        });
        return ['east', 'west'].map((alias) =>
          worker.asTool({
            toolName: alias,
            toolDescription: 'work',
            runOptions: { sandbox: { session: new MemorySession() } },
            needsApproval: true,
            isEnabled: alias === side,
          }),
        );
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: [
              functionCall(
                'west',
                { input: 'work' },
                {
                  callId: 'west',
                  ...(namespaced ? { namespace: 'workers' } : {}),
                },
              ),
            ],
            usage: new Usage(),
          }),
        ]),
        toolUseBehavior: 'stop_on_first_tool',
        tools: namespaced
          ? toolNamespace({ name: 'workers', description: 'Workers', tools })
          : tools,
      });
      const runner = new Runner({
        tracingDisabled: true,
        modelProvider: new MemoryPhaseModelProvider(),
      });
      const paused = await runner.run(root, 'start');
      paused.state.approve(paused.interruptions[0]);
      const saved = paused.state.toString();
      root.tools.reverse();
      const restored = await RunState.fromString(root, saved);
      await runner.run(root, restored);
      expect(calls).toEqual(['west']);
    },
  );

  it.each([false, true])(
    'does not replay a completed approval after a failed child checkpoint (stream=%s)',
    async (stream) => {
      for (const sibling of [false, true]) {
        const client = new MemorySnapshotClient();
        const close = vi.spyOn(client.session, 'close');
        const routes = ['dispatch', 'idle'].map((name, i) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: name, isEnabled: !i },
          ),
        );
        const execute = vi.fn(() => 'done');
        const approve = tool({
          name: 'approve',
          description: 'approve',
          parameters: z.object({}),
          needsApproval: true,
          execute,
        });
        const call = (name: string) => functionCall(name, {}, { callId: name });
        const step = (name: string) =>
          modelResponse({ output: [call(name)], usage: new Usage() });
        const target = new SandboxAgent({
          name: 'sandbox',
          capabilities: [],
          model: new ScriptedModel([step('confirm')]),
          tools: [
            tool({
              name: 'confirm',
              description: 'confirm',
              parameters: z.object({}),
              needsApproval: async () => {
                routes[1].toolName = 'dispatch';
                return true;
              },
              execute: () => 'ok',
            }),
          ],
          handoffs: routes,
        });
        const child = new Agent({
          name: 'child',
          tools: [approve],
          model: new ScriptedModel([
            ...(sibling ? [] : [step('approve')]),
            step('visit'),
          ]),
          handoffs: [handoff(target, { toolNameOverride: 'visit' })],
        });
        const work = child.asTool({
          toolName: 'work',
          toolDescription: 'work',
          needsApproval: sibling,
          runOptions: { sandbox: { client } },
          ...(stream ? { onStream: async () => {} } : {}),
        });
        const root = new Agent({
          name: 'root',
          tools: [approve, work],
          model: new ScriptedModel([
            modelResponse({
              output: [
                ...(sibling ? [call('approve')] : []),
                functionCall('work', { input: 'go' }, { callId: 'work' }),
              ],
              usage: new Usage(),
            }),
          ]),
        });
        const runner = new Runner({
          tracingDisabled: true,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        });
        const paused = await runner.run(root, 'go');
        const state = await RunState.fromString(root, paused.state.toString());
        for (const item of state.getInterruptions()) state.approve(item);
        const failure = await runner.run(root, state).then(
          () => undefined,
          (error: Error & { state?: typeof state }) => error,
        );
        expect(failure?.message).toContain(
          'Cannot distinguish sandbox memory workers',
        );
        routes[1].toolName = 'idle';
        expect(close).toHaveBeenCalledTimes(1);
        expect(failure?.state).toBe(state);
        expect(() => state.toString()).toThrow('repeat a tool call');
        await expect(runner.run(root, state)).rejects.toThrow(
          'repeat a tool call',
        );
        expect(execute).toHaveBeenCalledTimes(1);
      }
    },
  );

  function callModel(name: string, args: Record<string, string> = {}) {
    return new ScriptedModel([
      modelResponse({
        output: [functionCall(name, args, { callId: name })],
        usage: new Usage(),
      }),
    ]);
  }

  it('rejects approval routes introduced after session allocation', async () => {
    const calls: string[] = [];
    const worker = (side: string) =>
      new SandboxAgent({
        name: 'worker',
        capabilities: [memory({ read: false })],
        model: callModel('check'),
        tools: [
          tool({
            name: 'check',
            description: 'check',
            parameters: z.object({}),
            needsApproval: true,
            execute() {
              calls.push(side);
              return side;
            },
          }),
        ],
      });
    const first = worker('first'),
      second = worker('second');
    const via = (agent: typeof first) =>
      handoff(agent, { toolNameOverride: 'go' });
    const other = (agent: typeof first) =>
      agent.asTool({ toolName: 'other', toolDescription: 'other' });
    const root = new Agent({
      name: 'root',
      model: callModel('go'),
      handoffs: [via(first)],
    });
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new MemoryPhaseModelProvider(),
      sandbox: { session: new MemorySession() },
    });
    runner.on('agent_start', (_, agent) => {
      if (agent === root) root.tools = [other(second)];
    });
    const { state } = await runner.run(root, 'start');
    state.approve(state.getInterruptions()[0]);
    root.handoffs = [via(second)];
    root.tools = [other(first)];
    expect(() => state.toString()).toThrow('Cannot reassign');
    await expect(runner.run(root, state)).rejects.toThrow('Cannot reassign');
    expect(calls).toEqual([]);
  });

  it('keeps the inherited gateway workspace after reordering return handoffs', async () => {
    const { client, sessions } = gatewayClient();
    const cap = () => memory({ read: false, store: new InMemoryMemoryStore() });
    const child = new SandboxAgent({
      name: 'worker',
      capabilities: [cap()],
      model: callModel('east'),
    });
    const gateway = (model: ScriptedModel) =>
      new SandboxAgent({
        name: 'gateway',
        model,
        handoffs: [handoff(child, { toolNameOverride: 'back' })],
        toolUseBehavior: 'stop_on_first_tool',
        capabilities: [
          shell({
            configureTools: (tools) =>
              tools.map((t) => ({ ...t, needsApproval: async () => true })),
          }),
        ],
      });
    const east = gateway(callModel('next'));
    const west = gateway(callModel('exec_command', { cmd: 'pwd' }));
    east.handoffs.push(handoff(west, { toolNameOverride: 'next' }));
    child.handoffs = [
      handoff(east, { toolNameOverride: 'east' }),
      handoff(west, { toolNameOverride: 'west' }),
    ];
    const root = new Agent({
      name: 'root',
      model: callModel('work', { input: 'go' }),
      toolUseBehavior: 'stop_on_first_tool',
      handoffs: [new SandboxAgent({ name: 'worker', capabilities: [cap()] })],
      tools: [
        child.asTool({
          toolName: 'work',
          toolDescription: 'work',
          runOptions: { sandbox: { client } },
        }),
      ],
    });
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new MemoryPhaseModelProvider(),
    });
    const paused = await runner.run(root, 'start');
    expect(sessions).toHaveLength(3);
    paused.state.approve(paused.interruptions[0]);
    const saved = paused.state.toString();
    child.handoffs.reverse();
    const done = await runner.run(root, await RunState.fromString(root, saved));
    expect(done.interruptions).toHaveLength(0);
    expect(sessions.map((s) => s.execCalls.map((x) => x.cmd))).toEqual([
      [],
      [],
      ['pwd'],
    ]);
  });

  it.each([false, true])(
    'checks the root capability recipient after session callbacks (stream %s)',
    async (stream) => {
      const calls: string[] = [];
      const routers = ['east', 'west'].map(
        (side) =>
          new Agent({
            name: 'router',
            handoffs: [
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
            ],
            model: callModel('act'),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'act',
                description: 'act',
                parameters: z.object({}),
                execute: () => {
                  calls.push(side);
                  return side;
                },
              }),
            ],
          }),
      );
      let selected = 1;
      let resumed = false;
      let discovered = false;
      class Dispatch extends Capability {
        type = 'dispatch';
        override tools() {
          if (resumed) discovered = true;
          return [
            routers[selected].asTool({
              toolName: 'dispatch',
              toolDescription: 'work',
              needsApproval: true,
            }),
          ];
        }
      }
      class History extends HistorySession {
        override async getSessionId() {
          if (discovered) selected = 0;
          return super.getSessionId();
        }
      }
      const root = new SandboxAgent({
        name: 'root',
        capabilities: [new Dispatch()],
        handoffs: routers.map((router, i) =>
          handoff(router, { toolNameOverride: i ? 'west' : 'east' }),
        ),
        model: callModel('dispatch', { input: 'go' }),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const session = new History();
      const runner = new Runner({
        tracingDisabled: true,
        sandbox: { session: scriptedSandboxSession() },
      });
      const first = await runner.run(root, 'go', { session });
      first.state.approve(first.interruptions[0], { alwaysApprove: true });
      const caller = new RunContext({});
      const restored = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        caller,
      );
      resumed = true;
      const run = async () => {
        const result = stream
          ? await runner.run(root, restored, { session, stream: true })
          : await runner.run(root, restored, { session });
        if ('completed' in result) await result.completed;
      };
      await expect(run()).rejects.toThrow('different agent tool target');
      expect(calls).toEqual([]);
      expect(
        caller.isToolApproved({ toolName: 'dispatch', callId: 'next' }),
      ).toBeUndefined();
    },
  );

  it.each([false, true])(
    'stages a deferred delegate until its saved recipient matches (stream %s)',
    async (stream) => {
      const caller = new RunContext({});
      const runner = new Runner({ tracingDisabled: true });
      let selected = 0;
      const routes = ['east', 'west'].map(
        () =>
          new Agent({
            name: 'route',
            handoffs: [
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
            ],
          }),
      );
      const dispatch = (callId: string) =>
        modelResponse([functionCall('dispatch', { input: 'go' }, { callId })]);
      const router = new Agent({
        name: 'router',
        tools: routes.map((target, index) =>
          target.asTool({
            toolName: 'dispatch',
            toolDescription: 'work',
            needsApproval: true,
            isEnabled: () => selected === index,
          }),
        ),
        handoffs: routes.map((target, index) =>
          handoff(target, { toolNameOverride: index ? 'west' : 'east' }),
        ),
        mcpServers: [
          {
            name: 'local',
            cacheToolsList: false,
            async connect() {},
            async close() {},
            async invalidateToolsCache() {},
            async listTools() {
              return [];
            },
            async callTool() {
              return [];
            },
          },
        ],
        model: new ScriptedModel([dispatch('first'), dispatch('next')]),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const root = new Agent({
        name: 'root',
        tools: [
          router.asTool({
            toolName: 'route',
            toolDescription: 'route',
            runOptions: { context: caller },
            inputBuilder: () => 'go',
          }),
        ],
        model: new ScriptedModel([
          modelResponse([
            functionCall('route', { input: 'go' }, { callId: 'call' }),
          ]),
        ]),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const pause = await runner.run(root, 'go');
      const state = await RunState.fromStringWithContext(
        root,
        pause.state.toString(),
        new RunContext({}),
      );
      state.approve(state.getInterruptions()[0], { alwaysApprove: true });
      selected = 1;
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      await expect(resume()).rejects.toThrow(/different agent tool target/);
      expect(
        caller.isToolApproved({ toolName: 'dispatch', callId: 'next' }),
      ).toBeUndefined();
      expect(
        (await runner.run(router, 'fresh', { context: caller })).interruptions,
      ).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'stages a deferred delegate when the parent fails or is denied (stream %s)',
    async (stream) => {
      for (const mode of [
        'direct',
        'relay',
        'independent',
        'inner',
        'outerFailure',
        'sibling',
        'nestedSibling',
      ]) {
        const nestedSibling = mode === 'nestedSibling';
        const inner =
          mode === 'inner' || mode === 'outerFailure' || nestedSibling;
        for (const denied of [false, true]) {
          const caller = new RunContext({});
          const sibling = mode === 'sibling' || nestedSibling;
          const runner = new Runner({
            tracingDisabled: true,
            ...(sibling
              ? { toolExecution: { maxFunctionToolConcurrency: 1 } }
              : {}),
          });
          const effects: string[] = [];
          let selected = 0;
          let block = false;
          let failOuter = false;
          const routes = ['east', 'west'].map((name) => {
            const worker = new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
              model: new ScriptedModel([
                modelResponse([fakeModelMessage(name)]),
              ]),
            });
            worker.on('agent_start', () => {
              effects.push(name);
            });
            return worker;
          });
          const call = (name: string, callId: string) =>
            modelResponse([functionCall(name, { input: 'work' }, { callId })]);
          const router = new Agent({
            name: 'router',
            tools: routes.map((route, i) =>
              route.asTool({
                toolName: 'dispatch',
                toolDescription: 'work',
                runOptions: { sandbox: { session: scriptedSandboxSession() } },
                needsApproval: true,
                isEnabled: () => selected === i,
              }),
            ),
            handoffs: routes.map((route, i) =>
              handoff(route, { toolNameOverride: i ? 'west' : 'east' }),
            ),
            model: new ScriptedModel([
              call('dispatch', 'first'),
              call('dispatch', sibling && !denied ? 'first' : 'next'),
              call('dispatch', 'later'),
            ]),
            toolUseBehavior: 'stop_on_first_tool',
          });
          const delegate =
            mode === 'relay' || inner
              ? new Agent({
                  name: 'relay',
                  tools: [
                    router.asTool({
                      toolName: 'inner',
                      toolDescription: 'relay',
                      needsApproval: async () =>
                        inner && block && (nestedSibling || denied),
                    }),
                  ],
                  model: new ScriptedModel([
                    call('inner', 'a'),
                    call('inner', 'b'),
                  ]),
                  toolUseBehavior: 'stop_on_first_tool',
                })
              : router;
          const root = new Agent({
            name: 'root',
            tools: [
              delegate.asTool({
                toolName: 'route',
                toolDescription: 'route',
                inputBuilder: () => {
                  if (
                    failOuter ||
                    (block && (!inner || !denied) && !nestedSibling)
                  ) {
                    failOuter = false;
                    block = false;
                    throw Error('input failed');
                  }
                  return 'work';
                },
                needsApproval: async () =>
                  !inner && block && (sibling || denied),
              }),
              ...(sibling
                ? [
                    router.asTool({
                      toolName: 'separate',
                      toolDescription: 'independent branch',
                      needsApproval: true,
                    }),
                  ]
                : []),
            ],
            model: new ScriptedModel([
              sibling
                ? modelResponse([
                    functionCall(
                      'route',
                      { input: 'work' },
                      { callId: 'outer' },
                    ),
                    functionCall(
                      'separate',
                      { input: 'work' },
                      { callId: 'parallel' },
                    ),
                  ])
                : call('route', 'outer'),
              call('route', 'second'),
              modelResponse([fakeModelMessage('done')]),
            ]),
          });
          const pause = await runner.run(root, 'go');
          for (const item of pause.interruptions) {
            pause.state.approve(item, {
              alwaysApprove: !sibling || (denied && item.name === 'dispatch'),
            });
          }
          const loaded = await RunState.fromStringWithContext(
            root,
            pause.state.toString(),
            caller,
          );
          const resume = async (state: typeof loaded) => {
            if (!stream) return runner.run(root, state);
            const result = await runner.run(root, state, { stream: true });
            await result.completed;
            return result;
          };
          if (mode === 'independent') {
            const other = await runner.run(router, 'fresh', {
              context: caller,
            });
            other.state.approve(other.interruptions[0], {
              alwaysApprove: true,
            });
          } else selected = 1;
          block = true;
          let result = await resume(loaded);
          const decision = () =>
            caller.isToolApproved({ toolName: 'dispatch', callId: 'next' });
          if (sibling) {
            expect(effects).toEqual([]);
            expect(result.interruptions.map((i) => i.name).sort()).toEqual([
              'dispatch',
              nestedSibling ? 'inner' : 'route',
            ]);
            if (nestedSibling) {
              result.state.reject(
                result.interruptions.find((item) => item.name === 'inner')!,
              );
              const again = await RunState.fromStringWithContext(
                root,
                result.state.toString(),
                caller,
              );
              const next = await resume(again);
              expect(effects).toEqual([]);
              expect(next.interruptions.map((i) => i.name)).toEqual([
                'dispatch',
              ]);
            }
            expect(decision()).toBeUndefined();
            continue;
          }
          if (denied) {
            expect(result.interruptions.map((i) => i.name)).toEqual([
              inner ? 'inner' : 'route',
            ]);
            expect(decision()).toBe(mode === 'independent' ? true : undefined);
            block = false;
            result.state.reject(result.interruptions[0]);
            failOuter = mode === 'outerFailure';
            result = await resume(result.state);
          }
          if (mode === 'independent') {
            expect(effects).toEqual(['east']);
            expect(decision()).toBe(true);
            continue;
          }
          expect(effects).toEqual([]);
          expect(result.interruptions.map((i) => i.name)).toEqual(['dispatch']);
          expect(decision()).toBeUndefined();
        }
      }
    },
  );

  it.each([false, true])(
    'honors a late parent veto with a separate child caller (stream %s)',
    async (stream) => {
      const parent = new RunContext({});
      const child = new RunContext({});
      const effects: string[] = [];
      const revoke = vi.fn<() => void>();
      const agent = new Agent({
        name: 'router',
        tools: [
          shellTool({
            needsApproval: async () => true,
            shell: {
              async run() {
                effects.push('acted');
                return { output: [] };
              },
            },
          }),
        ],
        handoffs: ['east', 'west'].map((toolNameOverride) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride },
          ),
        ),
        model: new ScriptedModel([
          modelResponse([
            {
              type: 'shell_call',
              callId: 's',
              status: 'completed',
              action: { commands: ['test'] },
            },
          ]),
          modelResponse([fakeModelMessage('done')]),
        ]),
      });
      const root = new Agent({
        name: 'root',
        tools: [
          agent.asTool({
            toolName: 'route',
            toolDescription: 'route',
            runOptions: { context: child },
            inputBuilder: () => {
              revoke();
              return 'go';
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse([
            functionCall('route', { input: 'go' }, { callId: 'call' }),
          ]),
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const pause = await runner.run(root, 'go');
      const state = await RunState.fromStringWithContext(
        root,
        pause.state.toString(),
        parent,
      );
      const approval = state.getInterruptions()[0];
      state.approve(approval);
      revoke.mockImplementationOnce(() =>
        parent.rejectTool(approval, { message: 'cancelled' }),
      );
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('done');
      expect(effects).toEqual([]);
      expect(parent.isToolApproved({ toolName: 'shell', callId: 's' })).toBe(
        false,
      );
    },
  );

  it.each([false, true])(
    'replays child search after parent input for the approved team (stream %s)',
    async (stream) => {
      const calls: string[] = [];
      const context = new RunContext({ team: '' });
      const teams = ['east', 'west'];
      const search = attachClientToolSearchExecutor(
        {
          type: 'hosted_tool',
          name: 'tool_search',
          providerData: { type: 'tool_search', execution: 'client' },
        },
        ({ runContext }) => {
          const team = (runContext.context as { team: string }).team;
          return [
            tool({
              name: 'publish',
              description: 'Publish',
              parameters: z.object({}),
              needsApproval: true,
              execute() {
                calls.push(team);
                return team;
              },
            }),
          ];
        },
      );
      const router = new Agent({
        name: 'router',
        toolUseBehavior: 'stop_on_first_tool',
        handoffs: teams.map((team) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: 'to_' + team },
          ),
        ),
        model: new ScriptedModel(
          teams.map((team) =>
            modelResponse({
              usage: new Usage(),
              output: [
                {
                  type: 'tool_search_call',
                  id: 'search_' + team,
                  status: 'completed',
                  arguments: { paths: ['publish'] },
                  providerData: {
                    call_id: 'search_' + team,
                    execution: 'client',
                  },
                },
                functionCall('publish', {}, { callId: team }),
              ],
            }),
          ),
        ),
        tools: [search],
      });
      const root = new Agent({
        name: 'root',
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: teams.map((input) =>
              functionCall('work', { input }, { callId: 'work_' + input }),
            ),
          }),
        ]),
        tools: [
          router.asTool({
            toolName: 'work',
            toolDescription: 'work',
            inputBuilder: ({ params }) => {
              context.context.team = params.input;
              return params.input;
            },
          }),
        ],
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go', { context });
      const state = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        context,
      );
      expect(state.getInterruptions()).toHaveLength(2);
      for (const item of state.getInterruptions()) {
        if ('callId' in item.rawItem && item.rawItem.callId === 'east')
          state.approve(item);
        else state.reject(item);
      }
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in result) await result.completed;
      expect(result.interruptions).toHaveLength(0);
      expect(calls).toEqual(['east']);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      [
        'builder',
        'hook',
        'sandbox',
        'mixed',
        'delegate',
        'nested',
        'shell',
      ].map((setup) => ({
        stream,
        setup,
      })),
    ),
  )(
    'selects local child handlers after parent input setup ($setup, stream $stream)',
    async ({ stream, setup }) => {
      const teams = ['east', 'west'];
      const calls: string[] = [];
      const context = new RunContext({ team: '' });
      const sandbox = setup === 'sandbox';
      const router = new (sandbox ? SandboxAgent : Agent)({
        ...(sandbox && { capabilities: [] }),
        name: 'router',
        toolUseBehavior: 'stop_on_first_tool',
        handoffs: teams.map((team) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: 'to_' + team },
          ),
        ),
        model: new ScriptedModel(
          teams.map((team) =>
            modelResponse({
              usage: new Usage(),
              output: [
                setup === 'delegate'
                  ? functionCall(
                      'dispatch',
                      { input: team },
                      { callId: 'confirm_' + team },
                    )
                  : functionCall(team, {}, { callId: 'confirm_' + team }),
                ...(setup === 'shell'
                  ? [
                      {
                        type: 'shell_call' as const,
                        callId: 'shell_' + team,
                        status: 'completed' as const,
                        action: { commands: [team] },
                      },
                    ]
                  : []),
              ],
            }),
          ),
        ),
        tools: teams.map((name) =>
          tool({
            name,
            description: name,
            parameters: z.object({}),
            needsApproval: true,
            isEnabled: ({ runContext }) =>
              (runContext.context as { team: string }).team === name,
            execute: () => {
              calls.push(name);
              return name;
            },
          }),
        ),
      });
      if (setup === 'delegate') {
        router.tools = teams.flatMap((team) => {
          const gateway = new Agent({
            name: 'gateway',
            handoffs: [
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
            ],
            model: new ScriptedModel([[fakeModelMessage(team)]]),
          });
          gateway.on('agent_start', () => {
            calls.push(team);
          });
          return [
            gateway.asTool({
              toolName: 'dispatch',
              toolDescription: 'dispatch',
              needsApproval: true,
              isEnabled: ({ runContext }) =>
                (runContext.context as { team: string }).team === team,
            }),
            gateway.asTool({
              toolName: team,
              toolDescription: team,
              isEnabled: false,
            }),
          ];
        });
      }
      if (setup === 'mixed') {
        router.tools.push(
          new Agent({ name: 'consult' }).asTool({
            toolName: 'ask',
            toolDescription: 'ask',
          }),
        );
      }
      if (setup === 'shell') {
        router.tools.push(
          shellTool({
            needsApproval: async () => true,
            shell: {
              async run({ commands }) {
                calls.push('shell_' + commands[0]);
                return { output: [] };
              },
            },
          }),
        );
      }
      const parent =
        setup === 'nested'
          ? new Agent({
              name: 'middle',
              toolUseBehavior: 'stop_on_first_tool',
              model: new ScriptedModel(
                teams.map((input) =>
                  modelResponse({
                    usage: new Usage(),
                    output: [
                      functionCall(
                        'route',
                        { input },
                        { callId: 'route_' + input },
                      ),
                    ],
                  }),
                ),
              ),
              tools: [
                router.asTool({
                  toolName: 'route',
                  toolDescription: 'route',
                  needsApproval: async (ctx, args) =>
                    (ctx.context as { team: string }).team !== args.input,
                }),
              ],
            })
          : router;
      const root = new Agent({
        name: 'root',
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: teams.map((input) =>
              functionCall('work', { input }, { callId: input }),
            ),
          }),
        ]),
        tools: [
          parent.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: sandbox
              ? { sandbox: { session: scriptedSandboxSession() } }
              : undefined,
            inputBuilder:
              setup !== 'hook'
                ? ({ params }) => {
                    context.context.team = params.input;
                    return params.input;
                  }
                : undefined,
          }),
        ],
      });
      if (setup === 'hook')
        root.on('agent_tool_start', (_ctx, _tool, { toolCall }) => {
          if (toolCall.type === 'function_call') {
            context.context.team = JSON.parse(toolCall.arguments).input;
          }
        });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go', { context });
      expect(first.interruptions).toHaveLength(setup === 'shell' ? 4 : 2);
      for (const item of first.interruptions) first.state.approve(item);
      const state = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        context,
      );
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in result) await result.completed;
      expect(result.interruptions).toHaveLength(0);
      expect(calls).toEqual(
        setup === 'shell' ? teams.flatMap((t) => [t, 'shell_' + t]) : teams,
      );
    },
  );

  it.each([
    ['parent', false],
    ['child', false],
    ['parent', true],
    ['child', true],
  ] as const)(
    'checks a capability delegate on rehydration with a %s approval (stored %s)',
    async (approval, stored) => {
      const calls: string[] = [];
      const namespace = stored || approval === 'parent' ? undefined : 'team';
      const workers = ['east', 'west'].map(
        (side) =>
          new Agent({
            name: 'router',
            model: callModel('act'),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'act',
                description: 'act',
                parameters: z.object({}),
                needsApproval: approval === 'child',
                execute() {
                  calls.push(side);
                  return side;
                },
              }),
            ],
            handoffs: [
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
            ],
          }),
      );
      let selected = 1;
      const delegate = (worker: (typeof workers)[number]) =>
        worker.asTool({
          toolName: 'delegate',
          toolDescription: 'work',
          needsApproval: approval === 'parent',
        });
      class Dispatch extends Capability {
        readonly type = 'dispatch';
        readonly delegates = workers.map(delegate);
        override tools() {
          const tools = [
            stored ? this.delegates[selected] : delegate(workers[selected]),
          ];
          return namespace
            ? toolNamespace({ name: namespace, description: 'team', tools })
            : tools;
        }
      }
      const root = new SandboxAgent({
        name: 'root',
        capabilities: [new Dispatch()],
        tools: [
          tool({
            name: 'sibling',
            description: 'sibling',
            parameters: z.object({}),
            execute: () => 'done',
          }),
        ],
        outputGuardrails: [
          {
            name: 'check output',
            execute: async () => ({
              tripwireTriggered: false,
              outputInfo: null,
            }),
          },
        ],
        handoffs: workers.map((w, i) =>
          handoff(w, { toolNameOverride: i ? 'west' : 'east' }),
        ),
        model: new ScriptedModel([
          modelResponse({
            output: [
              functionCall('sibling', {}, { callId: 'sibling' }),
              functionCall(
                'delegate',
                { input: 'work' },
                { callId: 'delegate', namespace },
              ),
            ],
            usage: new Usage(),
          }),
        ]),
        toolUseBehavior: { stopAtToolNames: ['delegate'] },
      });
      const runner = new Runner({
        tracingDisabled: true,
        sandbox: { session: new MemorySession() },
      });
      const paused = await runner.run(root, 'start');
      paused.state.approve(paused.interruptions[0]);
      const saved = (
        await RunState.fromString(root, paused.state.toString())
      ).toString();
      selected = 0;
      await expect(
        runner.run(root, await RunState.fromString(root, saved)),
      ).rejects.toThrow('different agent tool target');
      expect(calls).toEqual([]);
      selected = 1;
      const resumed = await runner.run(
        root,
        await RunState.fromString(root, saved),
      );
      expect(resumed.interruptions).toHaveLength(0);
      expect(calls).toEqual(['west']);
    },
  );

  it.each([
    'direct',
    'input',
    'builder',
    'replace',
    'replace-shared',
    'replace-explicit',
    'ordinary',
    'nested',
    'capability',
    'explicit',
    'in-place',
  ] as const)(
    'isolates restored approvals until the actual recipient is known (%s)',
    async (kind) => {
      for (const stream of [false, true]) {
        let selected = 1;
        const context = new RunContext({ choice: 1 });
        const childContext =
          kind === 'explicit' || kind === 'replace-explicit'
            ? new RunContext({ choice: 1 })
            : context;
        const duringSession = kind === 'explicit' || kind === 'in-place';
        const calls: string[] = [];
        let invalidate = false;
        const replace = kind.startsWith('replace');
        const duringBuilder =
          kind === 'builder' || kind === 'ordinary' || replace;
        const session = duringSession
          ? {
              async getSessionId() {
                if (invalidate) {
                  if (kind === 'explicit') childContext.context = { choice: 0 };
                  else context.context.choice = 0;
                }
                return 'session';
              },
              async getItems() {
                return [];
              },
              async addItems() {},
              async popItem() {
                return undefined;
              },
              async clearSession() {},
            }
          : undefined;
        const targets = ['east', 'west'].map(
          (side) =>
            new Agent({
              name: 'gateway',
              handoffs: [
                new SandboxAgent({
                  name: 'worker',
                  capabilities: [memory({ read: false })],
                }),
              ],
              model: new ScriptedModel([
                modelResponse({
                  usage: new Usage(),
                  output: [fakeModelMessage(side)],
                }),
              ]),
            }),
        );
        const delegate = (who: number) =>
          targets[who].asTool({
            toolName: 'delegate',
            toolDescription: 'route',
            needsApproval: true,
            isEnabled: ({ runContext }) =>
              ((
                (kind === 'input'
                  ? runContext.toolInput
                  : runContext.context) as { choice?: number }
              )?.choice ?? 1) === who,
          });
        class Dispatch extends Capability {
          readonly type = 'dispatch';
          override tools() {
            return [delegate(selected)];
          }
        }
        const shared = {
          name: 'router',
          handoffs: targets.map((target, i) =>
            handoff(target, { toolNameOverride: i ? 'west' : 'east' }),
          ),
          model: new ScriptedModel(
            ['first', 'fresh'].map((callId) =>
              modelResponse({
                usage: new Usage(),
                output: [functionCall('delegate', { input: 'go' }, { callId })],
              }),
            ),
          ),
          toolUseBehavior: 'stop_on_first_tool' as const,
        };
        const router =
          kind !== 'capability'
            ? new Agent({
                ...shared,
                tools:
                  kind === 'ordinary'
                    ? [
                        tool({
                          name: 'delegate',
                          description: 'work',
                          parameters: z.object({ input: z.string() }),
                          needsApproval: true,
                          isEnabled: ({ runContext }) =>
                            (runContext.context as { choice?: number })
                              .choice === 1,
                          execute() {
                            calls.push('west');
                            return 'west';
                          },
                        }),
                      ]
                    : [delegate(0), delegate(1)],
              })
            : new SandboxAgent({ ...shared, capabilities: [new Dispatch()] });
        const root =
          kind === 'nested' || duringSession || duringBuilder
            ? new Agent({
                name: 'root',
                tools: [
                  ...(duringSession
                    ? [
                        tool({
                          name: 'sibling',
                          description: 'sibling',
                          parameters: z.object({}),
                          needsApproval: true,
                          execute() {
                            calls.push('sibling');
                            return 'sibling';
                          },
                        }),
                      ]
                    : []),
                  router.asTool({
                    toolName: 'route',
                    toolDescription: 'work',
                    async inputBuilder() {
                      if (replace && invalidate)
                        childContext.context = { choice: 0 };
                      else if (duringBuilder && invalidate)
                        context.context.choice = 0;
                      return 'go';
                    },
                    ...((kind === 'explicit' ||
                      kind === 'replace-explicit' ||
                      kind === 'replace-shared') && {
                      runOptions: { context: childContext },
                    }),
                  }),
                ],
                toolUseBehavior: { stopAtToolNames: ['route'] },
                model: new ScriptedModel([
                  modelResponse({
                    output: [
                      ...(duringSession
                        ? [functionCall('sibling', {}, { callId: 'sibling' })]
                        : []),
                      functionCall(
                        'route',
                        { input: 'go' },
                        { callId: 'route' },
                      ),
                    ],
                    usage: new Usage(),
                  }),
                ]),
              })
            : router;
        const runner = new Runner({
          tracingDisabled: true,
          sandbox:
            kind === 'capability'
              ? { session: new MemorySession() }
              : undefined,
        });
        const first = await runner.run(root, 'go', {
          session,
          context: new RunContext({ choice: 1 }),
        });
        for (const item of first.interruptions)
          first.state.approve(item, { alwaysApprove: true });
        const saved = first.state.toString();
        const state = await RunState.fromStringWithContext(
          root,
          saved,
          context,
        );
        if (duringSession || duringBuilder) invalidate = true;
        else if (kind === 'input') context.toolInput = { choice: 0 };
        else context.context = { choice: 0 };
        if (kind === 'direct' || kind === 'input') {
          context.usage = new Usage({ requests: 13 });
          const wire = state.toString();
          expect(JSON.parse(wire).context.usage.requests).toBe(13);
          await expect(
            RunState.fromString(root, wire).then((copy) =>
              runner.run(root, copy),
            ),
          ).rejects.toThrow('different agent tool target');
        }
        selected = 0;
        const resume = async () => {
          if (!stream) return runner.run(root, state, { session });
          const next = await runner.run(root, state, { session, stream: true });
          await next.completed;
          return next;
        };
        await expect(resume()).rejects.toThrow(
          kind === 'ordinary'
            ? 'disabled function'
            : kind === 'explicit' || replace
              ? 'agent tool context changed'
              : 'different agent tool target',
        );
        expect(calls).toEqual([]);
        invalidate = false;
        context.context = { choice: 0 };
        if (kind === 'ordinary') context.context = { choice: 1 };
        const fresh = await runner.run(router, 'new', { context });
        expect(fresh.interruptions).toHaveLength(1);
        context.rejectTool(fresh.interruptions[0]);
        context.context = { choice: 1 };
        childContext.context = { choice: 1 };
        if (kind === 'input') context.toolInput = { choice: 1 };
        selected = 1;
        const done = await resume();
        expect(calls).toEqual(
          duringSession ? ['sibling'] : kind === 'ordinary' ? ['west'] : [],
        );
        expect(done.interruptions).toHaveLength(0);
        expect(done.finalOutput).toBe('west');
        expect(done.state._context).toBe(context);
        expect(
          context.isToolApproved({
            agent: router,
            toolName: 'delegate',
            callId: 'fresh',
          }),
        ).toBe(false);
        expect(
          context.isToolApproved({
            agent: router,
            toolName: 'delegate',
            callId: 'another',
          }),
        ).toBe(true);
      }
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      [false, true].map((delegate) => ({ stream, delegate })),
    ),
  )(
    'checks a deferred child recipient before sibling effects (stream $stream, delegate $delegate)',
    async ({ stream, delegate }) => {
      let allowed = true,
        revoke = false;
      const effects: string[] = [];
      const action = (name: string) =>
        tool({
          name,
          description: name,
          parameters: z.object({}),
          needsApproval: true,
          isEnabled: () => name === 'charge' || allowed,
          execute: () => {
            effects.push(name);
            return name;
          },
        });
      const workers = ['east', 'west'].map(
        () =>
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
            model: new ScriptedModel([
              modelResponse([fakeModelMessage('worker')]),
            ]),
          }),
      );
      const child = new SandboxAgent({
        name: 'child',
        capabilities: [],
        defaultManifest: new Manifest(),
        model: delegate
          ? callModel('dispatch', { input: 'work' })
          : callModel('check'),
        tools: delegate
          ? workers.map((w, i) =>
              w.asTool({
                toolName: 'dispatch',
                toolDescription: 'dispatch',
                needsApproval: true,
                isEnabled: () => allowed === Boolean(i),
              }),
            )
          : [action('check')],
        handoffs: workers.map((worker, i) =>
          handoff(worker, { toolNameOverride: i ? 'west' : 'east' }),
        ),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const session = new (class extends HistorySession {
        override async getSessionId() {
          if (revoke) allowed = false;
          return super.getSessionId();
        }
      })();
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse([
            functionCall('charge', {}, { callId: 'charge' }),
            functionCall('child', { input: 'go' }, { callId: 'child' }),
          ]),
        ]),
        tools: [
          action('charge'),
          child.asTool({
            toolName: 'child',
            toolDescription: 'child',
            runOptions: { sandbox: { session: scriptedSandboxSession() } },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go', { session });
      expect(first.interruptions).toHaveLength(2);
      for (const item of first.interruptions) first.state.approve(item);
      const state = await RunState.fromString(root, first.state.toString());
      const pending = new Map(state._pendingAgentToolRuns);
      revoke = true;
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { session, stream: true })
          ).completed;
        else await runner.run(root, state, { session });
      };
      await expect(resume()).rejects.toThrow(
        delegate ? /different agent tool target/ : /disabled function/,
      );
      expect(effects).toEqual([]);
      expect(state._pendingAgentToolRuns).toEqual(pending);
      expect(() => state.toString()).not.toThrow();
    },
  );

  it.each([false, true])(
    'checks child MCP filters again after the session callback, before sibling effects (stream %s)',
    async (stream) => {
      const { root: template, calls } = approvalGraph();
      const context = new RunContext({ allowed: true });
      const child = new Agent({
        name: 'child',
        handoffs: template.handoffs,
        model: callModel('lookup'),
        toolUseBehavior: 'stop_on_first_tool',
        mcpConfig: { toolNeedsApproval: true },
        mcpServers: [
          {
            name: 'local',
            cacheToolsList: false,
            async connect() {},
            async close() {},
            async invalidateToolsCache() {},
            async toolFilter({ runContext }) {
              return (
                runContext.context === context.context &&
                context.context.allowed
              );
            },
            async listTools() {
              return [
                {
                  name: 'lookup',
                  inputSchema: {
                    type: 'object' as const,
                    properties: {},
                    required: [],
                    additionalProperties: false,
                  },
                },
              ];
            },
            async callTool() {
              calls.push('lookup');
              return [{ type: 'text' as const, text: 'ok' }];
            },
          },
        ],
      });
      const root = new Agent({
        name: 'parent',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall('act', {}, { callId: 'act' }),
              functionCall('delegate', { input: 'go' }, { callId: 'delegate' }),
            ],
          }),
        ]),
        tools: [
          ...template.tools,
          child.asTool({
            toolName: 'delegate',
            toolDescription: 'delegate',
            runOptions: { context },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      let revoke = false;
      class History extends HistorySession {
        override async getSessionId() {
          if (revoke) context.context.allowed = false;
          return super.getSessionId();
        }
      }
      const session = new History();
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go', { session });
      const state = await RunState.fromString(root, first.state.toString());
      for (const item of state.getInterruptions()) state.approve(item);
      revoke = true;
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true, session })
          ).completed;
        else await runner.run(root, state, { session });
      };
      await expect(resume()).rejects.toThrow(/disabled/);
      expect(calls).toEqual([]);
      revoke = false;
      context.context.allowed = true;
      await resume();
      expect(calls).toEqual(['act', 'lookup']);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      [false, true].map((revoke) => ({ stream, revoke })),
    ),
  )(
    'checks pending handoff enablement after the child input builder (stream $stream, revoke $revoke)',
    async ({ stream, revoke }) => {
      const { root: target, calls, runner } = approvalGraph();
      let allowed = true;
      let resumed = false;
      target.model = new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [fakeModelMessage('done')],
        }),
      ]);
      const child = new Agent({
        name: 'child',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall('act', {}, { callId: 'act' }),
              functionCall('send', {}, { callId: 'send' }),
            ],
          }),
        ]),
        tools: [
          tool({
            name: 'act',
            description: 'inactive alias',
            parameters: z.object({}),
            isEnabled: false,
            execute: () => {
              calls.push('wrong');
              return 'wrong';
            },
          }),
          ...target.tools,
        ],
        handoffs: [
          handoff(new Agent({ name: 'other' }), {
            toolNameOverride: 'send',
            isEnabled: false,
          }),
          handoff(target, {
            toolNameOverride: 'send',
            isEnabled: () => allowed,
            onHandoff() {
              calls.push('handoff');
            },
          }),
        ],
      });
      const root = new Agent({
        name: 'parent',
        model: callModel('delegate', { input: 'go' }),
        tools: [
          child.asTool({
            toolName: 'delegate',
            toolDescription: 'delegate',
            inputBuilder() {
              if (resumed) allowed = !revoke;
              return 'go';
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const first = await runner.run(root, 'go');
      allowed = false;
      const state = await RunState.fromString(root, first.state.toString());
      for (const item of state.getInterruptions()) state.approve(item);
      resumed = true;
      allowed = revoke;
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      if (revoke) {
        await expect(resume()).rejects.toThrow(/handoff/i);
        expect(calls).toEqual([]);
      } else {
        await resume();
        expect(calls).toEqual(['act', 'handoff']);
      }
    },
  );

  it.each([false, true])(
    'checks shell availability again on the same workspace after a child input builder (stream %s)',
    async (stream) => {
      const { root: template, runner } = approvalGraph();
      let allowed = true;
      let revoke = false;
      const session = scriptedSandboxSession([
        { method: 'execCommand', result: 'ok' },
      ]);
      const child = new SandboxAgent({
        name: 'child',
        model: callModel('exec_command', { cmd: 'pwd' }),
        handoffs: template.handoffs,
        capabilities: [
          shell({
            configureTools(tools) {
              return allowed
                ? tools.map((t) => ({ ...t, needsApproval: async () => true }))
                : [];
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const root = new Agent({
        name: 'parent',
        model: callModel('delegate', { input: 'go' }),
        tools: [
          child.asTool({
            toolName: 'delegate',
            toolDescription: 'delegate',
            runOptions: { sandbox: { session } },
            inputBuilder() {
              if (revoke) allowed = false;
              return 'go';
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const first = await runner.run(root, 'go');
      const state = await RunState.fromString(root, first.state.toString());
      for (const item of state.getInterruptions()) state.approve(item);
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      revoke = true;
      await expect(resume()).rejects.toThrow(/disabled/);
      expect(session.calls).toHaveLength(0);
      allowed = true;
      revoke = false;
      await resume();
      expect(session.calls.map((c) => c.method)).toEqual(['execCommand']);
    },
  );

  it.each([false, true])(
    'does not run a disabled copy with the same invoke function (stream %s)',
    async (stream) => {
      const { root: child, runner, calls } = approvalGraph();
      let active = 'before';
      let revoke = false;
      const common = child.tools[0];
      if (common.type !== 'function') throw new Error('Expected function');
      child.tools = ['before', 'after'].map((key) => ({
        ...common,
        isEnabled: async () => active === key,
        inputGuardrails: [
          {
            type: 'tool_input' as const,
            name: 'policy',
            run: async () => {
              calls.push(key);
              return { behavior: { type: 'allow' as const } };
            },
          },
        ],
      }));
      const root = new Agent({
        name: 'parent',
        model: callModel('delegate', { input: 'go' }),
        tools: [
          child.asTool({
            toolName: 'delegate',
            toolDescription: 'delegate',
            inputBuilder() {
              if (revoke) active = 'after';
              return 'go';
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const first = await runner.run(root, 'go');
      const state = await RunState.fromString(root, first.state.toString());
      for (const item of state.getInterruptions()) state.approve(item);
      calls.length = 0;
      revoke = true;
      await expect(
        (async () => {
          if (stream)
            await (
              await runner.run(root, state, { stream: true })
            ).completed;
          else await runner.run(root, state);
        })(),
      ).rejects.toThrow(/disabled/);
      expect(calls).toEqual([]);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      [false, true].map((sticky) => ({ stream, sticky })),
    ),
  )(
    'does not republish a retired rejection from another pause (sticky $sticky, stream $stream)',
    async ({ stream, sticky }) => {
      for (const veto of [false, true]) {
        const { root, runner, context, calls } = approvalGraph();
        root.model = new ScriptedModel(
          ['A', 'B'].map((callId) =>
            modelResponse({
              usage: new Usage(),
              output: [functionCall('act', {}, { callId })],
            }),
          ),
        );
        const first = await runner.run(root, 'first', { context });
        const second = await runner.run(root, 'second', { context });
        first.state.reject(first.interruptions[0], {
          alwaysReject: sticky,
          message: 'old',
        });
        const load = (wire: string) =>
          RunState.fromStringWithContext(root, wire, context);
        const a = await load(first.state.toString());
        const b = await load(second.state.toString());
        const item = a.getInterruptions()[0];
        a.approve(item, { alwaysApprove: sticky });
        const wire = a.toString();
        if (veto)
          context.rejectTool(item, { alwaysReject: sticky, message: 'later' });
        b.approve(b.getInterruptions()[0]);
        const resume = async (state: typeof a) => {
          const result = stream
            ? await runner.run(root, state, { stream: true })
            : await runner.run(root, state);
          if ('completed' in result) await result.completed;
          return result.finalOutput;
        };
        expect(await resume(b)).toBe('done');
        expect(context.isToolApproved({ toolName: 'act', callId: 'A' })).toBe(
          veto ? false : undefined,
        );
        expect(
          context.isToolApproved({ toolName: 'act', callId: 'future' }),
        ).toBe(veto && sticky ? false : undefined);
        expect(await resume(await load(wire))).toBe(veto ? 'later' : 'done');
        expect(calls).toEqual(veto ? ['act'] : ['act', 'act']);
      }
    },
  );

  it.each([false, true])(
    'keeps a revised decision private through another save (stream %s)',
    async (stream) => {
      for (const mode of ['before', 'after', 'later']) {
        const { root, context, runner, calls } = approvalGraph();
        const first = await runner.run(root, 'go', { context });
        if (mode === 'before') first.state.reject(first.interruptions[0]);
        const state = await RunState.fromStringWithContext(
          root,
          first.state.toString(),
          context,
        );
        if (mode !== 'before') state.reject(state.getInterruptions()[0]);
        state.approve(state.getInterruptions()[0]);
        expect(
          context.isToolApproved({
            agent: root,
            toolName: 'act',
            callId: 'act1',
          }),
        ).toBeUndefined();
        if (mode === 'later') context.rejectTool(state.getInterruptions()[0]);
        const restored = await RunState.fromStringWithContext(
          root,
          state.toString(),
          context,
        );
        if (stream)
          await (
            await runner.run(root, restored, { stream: true })
          ).completed;
        else await runner.run(root, restored);
        expect(calls).toEqual(mode === 'later' ? [] : ['act']);
      }
    },
  );

  it.each([false, true])(
    'rejects changes to execution authority between serial calls to the same child (stream %s)',
    async (stream) => {
      for (const mode of [
        'session',
        'cwd',
        'user',
        'withdraw',
        'replace',
        'manifest',
      ]) {
        const { root: template } = approvalGraph();
        const sessions = ['east', 'west'].map((result) =>
          scriptedSandboxSession([
            { method: 'execCommand', result },
            { method: 'execCommand', result },
          ]),
        );
        const options = {
          sandbox: {
            session: sessions[0],
            cwd: undefined as string | undefined,
          },
        };
        let resuming = false;
        if (mode === 'cwd') {
          Object.assign(sessions[0], { directoryExists: async () => true });
        }
        const child = new SandboxAgent({
          name: 'child',
          handoffs: template.handoffs,
          toolUseBehavior: 'stop_on_first_tool',
          model: new ScriptedModel(
            sessions.map((_, index) =>
              modelResponse({
                usage: new Usage(),
                output: [
                  functionCall(
                    'exec_command',
                    { cmd: 'pwd' },
                    { callId: 'check' + index },
                  ),
                ],
              }),
            ),
          ),
          capabilities: [
            shell({
              configureTools: (tools) =>
                tools.map((t) => ({ ...t, needsApproval: async () => true })),
            }),
          ],
        });
        if (mode === 'manifest') child.defaultManifest = new Manifest();
        const root = new Agent({
          name: 'parent',
          model: new ScriptedModel([
            modelResponse({
              usage: new Usage(),
              output: sessions.map((_, index) =>
                functionCall('work', { index }, { callId: 'work' + index }),
              ),
            }),
          ]),
          tools: [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              parameters: z.object({ index: z.number() }),
              runOptions: options,
              inputBuilder({ params }) {
                const side = params.index ? 'west' : 'east';
                if (mode === 'session')
                  options.sandbox.session = sessions[params.index];
                if (mode === 'cwd') options.sandbox.cwd = side;
                if (mode === 'user') child.runAs = side;
                if (resuming && mode === 'manifest')
                  child.defaultManifest = new Manifest();
                if (resuming && mode === 'withdraw')
                  child.capabilities.length = 0;
                if (resuming && mode === 'replace')
                  child.capabilities[0] = shell();
                return 'go';
              },
            }),
          ],
          toolUseBehavior: 'stop_on_first_tool',
        });
        const runner = new Runner({
          tracingDisabled: true,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        });
        const first = await runner.run(root, 'go');
        expect(first.interruptions).toHaveLength(2);
        const state = await RunState.fromString(root, first.state.toString());
        for (const item of state.getInterruptions()) state.approve(item);
        resuming = true;
        const resume = async () => {
          if (stream)
            await (
              await runner.run(root, state, { stream: true })
            ).completed;
          else await runner.run(root, state);
        };
        await expect(resume()).rejects.toThrow(/sandbox changed/);
        expect(sessions.map((session) => session.calls.length)).toEqual([0, 0]);
      }
    },
  );

  it.each([false, true])(
    'retains a gateway session when the delegate returns to the root (stream %s)',
    async (stream) => {
      const { root: template } = approvalGraph();
      const executor = new SandboxAgent({
        name: 'shell',
        capabilities: [
          shell({
            configureTools: (ts) =>
              ts.map((t) => ({ ...t, needsApproval: async () => true })),
          }),
        ],
        model: callModel('exec_command', { cmd: 'pwd' }),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel(
          ['gateway_east', 'first'].map((name) =>
            modelResponse({
              usage: new Usage(),
              output: [functionCall(name, {}, { callId: name })],
            }),
          ),
        ),
      });
      const sessions = ['east', 'west'].map((result) =>
        scriptedSandboxSession([{ method: 'execCommand', result }]),
      );
      const gateways = sessions.map(
        (session) =>
          new Agent({
            name: 'gateway',
            tools: [
              root.asTool({
                toolName: 'work',
                toolDescription: 'work',
                runOptions: { sandbox: { session } },
              }),
            ],
            model: callModel('work', { input: 'go' }),
            toolUseBehavior: 'stop_on_first_tool',
          }),
      );
      root.handoffs = [
        ...template.handoffs,
        ...[...gateways, executor].map((w, i) =>
          handoff(w, {
            toolNameOverride: ['gateway_east', 'gateway_west', 'first'][i],
          }),
        ),
      ];
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(root, 'start');
      first.state.approve(first.interruptions[0]);
      const saved = first.state.toString();
      root.handoffs.reverse();
      const state = await RunState.fromString(root, saved);
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(sessions.map((s) => s.calls.length)).toEqual([1, 0]);
    },
  );

  function approvalGraph(extraShell = false) {
    const calls: string[] = [];
    const shellCall = (callId: string) => ({
      type: 'shell_call' as const,
      callId,
      status: 'completed' as const,
      action: { commands: [callId] },
    });
    const root = new Agent({
      name: 'root',
      handoffs: ['east', 'west'].map((toolNameOverride) =>
        handoff(
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          }),
          { toolNameOverride },
        ),
      ),
      toolUseBehavior: extraShell ? 'run_llm_again' : 'stop_on_first_tool',
      model: new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [
            functionCall('act', {}, { callId: 'act1' }),
            ...(extraShell ? [shellCall('shell1')] : []),
          ],
        }),
        modelResponse({ usage: new Usage(), output: [shellCall('shell2')] }),
        modelResponse({
          usage: new Usage(),
          output: [fakeModelMessage('done')],
        }),
      ]),
      tools: [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          needsApproval: true,
          execute() {
            calls.push('act');
            return 'done';
          },
        }),
        ...(extraShell
          ? [
              shellTool({
                needsApproval: async () => true,
                shell: {
                  async run({ commands }) {
                    calls.push(...commands);
                    return {
                      output: [
                        {
                          stdout: 'ok',
                          stderr: '',
                          outcome: { type: 'exit' as const, exitCode: 0 },
                        },
                      ],
                    };
                  },
                },
              }),
            ]
          : []),
      ],
    });
    return {
      root,
      calls,
      runner: new Runner({ tracingDisabled: true }),
      context: new RunContext({}),
    };
  }

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'stages a deferred delegate without exposing the parent tool input to its child (stream %s, live %s)',
    async (stream, live) => {
      const { root: child, runner, calls } = approvalGraph();
      const parent = new Agent({
        name: 'parent',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall(
                'dispatch',
                { input: 'work' },
                { callId: 'dispatch' },
              ),
            ],
          }),
        ]),
        tools: [
          child.asTool({
            toolName: 'dispatch',
            toolDescription: 'work',
            customOutputExtractor: (result) =>
              result.runContext.toolInput === undefined ? 'empty' : 'exposed',
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const context = new RunContext<unknown>({});
      const paused = await runner.run(parent, 'go', { context });
      const state = live
        ? paused.state
        : await RunState.fromString(parent, paused.state.toString());
      const receivers: unknown[] = [];
      state.approve(state.getInterruptions()[0]);
      parent.on('agent_tool_start', (ctx) => {
        receivers.push(ctx);
        ctx.toolInput = { stage: 'parent' };
      });
      const resumed = stream
        ? await runner.run(parent, state, { stream: true })
        : await runner.run(parent, state);
      if ('completed' in resumed) await resumed.completed;
      if (live) {
        expect(receivers[0]).toBe(context);
        expect(resumed.runContext).toBe(context);
      }
      expect(resumed.finalOutput).toBe('empty');
      expect(resumed.runContext.toolInput).toEqual({ stage: 'parent' });
      expect(calls).toEqual(['act']);
    },
  );

  it.each([false, true])(
    'honors exact and sticky edits after restore on the same context (stream %s)',
    async (stream) => {
      for (const prior of [true, false]) {
        const { root, runner, context, calls } = approvalGraph();
        const paused = await runner.run(root, 'go', { context });
        if (prior)
          paused.state.approve(paused.interruptions[0], {
            alwaysApprove: true,
          });
        else
          paused.state.reject(paused.interruptions[0], { alwaysReject: true });
        const state = await RunState.fromStringWithContext(
          root,
          paused.state.toString(),
          context,
        );
        const item = state.getInterruptions()[0];
        if (prior) state.reject(item, { alwaysReject: true });
        else state.approve(item, { alwaysApprove: true });
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
        expect(calls).toEqual(prior ? [] : ['act']);
        expect(
          context.isToolApproved({
            agent: root,
            toolName: 'act',
            callId: 'act2',
          }),
        ).toBe(!prior);
      }
    },
  );

  it('honors repeated caller edits after restore even if the original value is unchanged', async () => {
    const { root, runner, context, calls } = approvalGraph();
    const paused = await runner.run(root, 'go', { context });
    paused.state.reject(paused.interruptions[0], { alwaysReject: true });
    const state = await RunState.fromStringWithContext(
      root,
      paused.state.toString(),
      context,
    );
    const item = state.getInterruptions()[0];
    state.approve(item, { alwaysApprove: true });
    context.rejectTool(item, { alwaysReject: true });
    await runner.run(root, state);
    expect(calls).toEqual([]);
    expect(
      context.isToolApproved({ agent: root, toolName: 'act', callId: 'act2' }),
    ).toBe(false);
  });

  it.each([false, true])(
    'preserves repeated vetoes across intervening restores and resumes (stream %s)',
    async (stream) => {
      for (const mode of ['ordinary', 'second', 'first'] as const) {
        for (const sticky of [false, true]) {
          const { root, runner, context, calls } = approvalGraph();
          root.model = new ScriptedModel(
            ['first', 'second'].map((callId) =>
              modelResponse({
                usage: new Usage(),
                output: [functionCall('act', {}, { callId })],
              }),
            ),
          );
          const first = await runner.run(root, 'one', { context });
          const second = await runner.run(root, 'two', { context });
          context.rejectTool(first.interruptions[0], { alwaysReject: sticky });
          const a = await RunState.fromStringWithContext(
            root,
            first.state.toString(),
            context,
          );
          const b = await RunState.fromStringWithContext(
            root,
            second.state.toString(),
            context,
          );
          a.approve(a.getInterruptions()[0], { alwaysApprove: sticky });
          b.approve(b.getInterruptions()[0]);
          context.rejectTool(a.getInterruptions()[0], { alwaysReject: sticky });
          const resume = async (state: typeof a) => {
            if (stream)
              await (
                await runner.run(root, state, { stream: true })
              ).completed;
            else await runner.run(root, state);
          };
          if (mode === 'ordinary') {
            const { root: other } = approvalGraph();
            other.handoffs = [];
            const paused = await runner.run(other, 'other');
            await RunState.fromStringWithContext(
              other,
              paused.state.toString(),
              context,
            );
          }
          if (mode === 'second') await resume(b);
          await resume(a);
          if (mode === 'first') await resume(b);
          expect(calls).toEqual(mode === 'ordinary' ? [] : ['act']);
          const approved = (callId: string) =>
            context.isToolApproved({ agent: root, toolName: 'act', callId });
          expect(approved('first')).toBe(false);
          if (mode !== 'ordinary') expect(approved('second')).toBe(true);
          expect(approved('later')).toBe(sticky ? false : undefined);
        }
      }
    },
  );

  it.each([false, true])(
    'keeps a veto on the same caller after a second save and restore (stream %s)',
    async (stream) => {
      for (const sticky of [false, true]) {
        const { root, runner, context, calls } = approvalGraph();
        const first = await runner.run(root, 'go', { context });
        first.state.approve(first.interruptions[0], { alwaysApprove: sticky });
        const saved = await RunState.fromStringWithContext(
          root,
          first.state.toString(),
          context,
        );
        saved.reject(saved.getInterruptions()[0], {
          alwaysReject: sticky,
          message: 'cancelled',
        });
        const restored = await RunState.fromStringWithContext(
          root,
          saved.toString(),
          context,
        );
        if (stream)
          await (
            await runner.run(root, restored, { stream: true })
          ).completed;
        else await runner.run(root, restored);
        expect(calls).toEqual([]);
        const decision = (callId: string) =>
          context.isToolApproved({ agent: root, toolName: 'act', callId });
        expect(decision('act1')).toBe(false);
        expect(decision('later')).toBe(sticky ? false : undefined);
      }
    },
  );

  it('honors a caller shell rejection after restore on the next turn', async () => {
    const { root, runner, calls, context } = approvalGraph(true);
    const paused = await runner.run(root, 'go');
    for (const item of paused.interruptions)
      paused.state.approve(item, { alwaysApprove: true });
    const state = await RunState.fromStringWithContext(
      root,
      paused.state.toString(),
      context,
    );
    const request = state
      .getInterruptions()
      .find((item) => item.rawItem.type === 'shell_call')!;
    context.rejectTool(request, {
      alwaysReject: true,
      message: 'not permitted',
    });
    const done = await runner.run(root, state);
    expect(done.finalOutput).toBe('done');
    expect(calls).toEqual(['act']);
    expect(
      context.isToolApproved({
        functionTool: false,
        toolName: 'shell',
        callId: 'shell3',
      }),
    ).toBe(false);
  });

  it.each([false, true])(
    'stages a deferred delegate before tool discovery and public context reuse (stream %s)',
    async (stream) => {
      for (const merge of [
        'none',
        'fresh',
        'same',
        'direct',
        'live',
        'independent',
        'renew',
      ]) {
        const { root: child, runner, calls } = approvalGraph();
        const renew = merge === 'renew';
        if (renew) {
          child.toolUseBehavior = 'run_llm_again';
          child.tools.push(
            tool({
              name: 'post',
              description: 'post',
              parameters: z.object({}),
              needsApproval: true,
              execute() {
                calls.push('post');
                return 'sent';
              },
            }),
          );
          child.model = new ScriptedModel([
            modelResponse([functionCall('act', {}, { callId: 'act1' })]),
            modelResponse([functionCall('post', {}, { callId: 'post1' })]),
          ]);
        }
        let hold = false;
        const ship = (allowed: boolean) =>
          new Agent({
            name: allowed ? 'privileged' : 'normal',
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'post',
                description: 'post',
                parameters: z.object({}),
                execute() {
                  calls.push(allowed ? 'privileged' : 'normal');
                  return 'sent';
                },
              }),
            ],
            model: callModel('post'),
          }).asTool({
            toolName: 'ship',
            toolDescription: 'ship',
            needsApproval: true,
            isEnabled: async ({ runContext }) =>
              Boolean(
                runContext.isToolApproved({
                  toolName: renew ? 'post' : 'act',
                  callId: 'future',
                }),
              ) === allowed,
          });
        const parent = new Agent({
          name: 'parent',
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            child.asTool({
              toolName: 'route',
              toolDescription: 'work',
              needsApproval: async () => hold,
            }),
            ...(renew
              ? [
                  new Agent({
                    name: 'peer',
                    toolUseBehavior: 'stop_on_first_tool',
                    model: callModel('wait'),
                    tools: [
                      tool({
                        name: 'wait',
                        description: 'wait',
                        parameters: z.object({}),
                        needsApproval: true,
                        execute() {
                          calls.push('wait');
                          return 'done';
                        },
                      }),
                    ],
                  }).asTool({ toolName: 'peer', toolDescription: 'peer' }),
                ]
              : []),
            ship(true),
            ship(false),
          ],
          model: new ScriptedModel([
            modelResponse([
              functionCall('route', { input: 'go' }, { callId: 'one' }),
              ...(renew
                ? [functionCall('peer', { input: 'go' }, { callId: 'peer' })]
                : []),
              functionCall('ship', { input: 'go' }, { callId: 'two' }),
            ]),
          ]),
        });
        let first = await runner.run(parent, 'go', {
          context: new RunContext<unknown>({}),
        });
        if (renew) {
          first.state.approve(
            first.interruptions.find((i) => i.name === 'act')!,
          );
          first = await runner.run(parent, first.state);
          expect(first.interruptions.map((i) => i.name).sort()).toEqual([
            'post',
            'ship',
            'wait',
          ]);
        }
        const caller =
          merge === 'fresh' || merge === 'independent'
            ? new RunContext<unknown>({})
            : first.runContext;
        for (const request of first.interruptions) {
          if (request.name === 'wait') continue;
          const options = { alwaysApprove: request.agent === child };
          if (
            merge === 'direct' ||
            renew ||
            (merge === 'live' && request.agent === child)
          )
            caller.approveTool(request, options);
          else if (merge !== 'independent' || request.agent !== child)
            first.state.approve(request, options);
        }
        if (merge === 'independent') {
          // The same agent and inner call ID in a separate run.
          child.model = new ScriptedModel([
            modelResponse([functionCall('act', {}, { callId: 'act1' })]),
          ]);
          const other = await runner.run(child, 'other', { context: caller });
          other.state.approve(other.interruptions[0], { alwaysApprove: true });
        }
        hold = true;
        const saved = first.state.toString();
        const state =
          merge === 'live'
            ? first.state
            : merge !== 'none'
              ? await RunState.fromStringWithContext(parent, saved, caller)
              : await RunState.fromString(parent, saved);
        const result = stream
          ? await runner.run(parent, state, { stream: true })
          : await runner.run(parent, state);
        if ('completed' in result) await result.completed;
        expect(result.interruptions.map((item) => item.name).sort()).toEqual(
          renew ? ['route', 'wait'] : ['route'],
        );
        expect(
          result.runContext.isToolApproved({
            toolName: 'act',
            callId: 'future',
          }),
        ).toBe(merge === 'independent' ? true : undefined);
        expect(calls).toEqual([
          ...(renew ? ['act'] : []),
          merge === 'independent' ? 'privileged' : 'normal',
        ]);
      }
    },
  );

  it.each([false, true])(
    'stages a deferred delegate while preserving browser policy and guardrail identity (stream %s)',
    async (stream) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      try {
        const { root, context, calls, runner } = approvalGraph();
        const restricted = new WeakSet<object>([context]);
        const names = ['view', 'publish'];
        root.tools = names.map((name) =>
          tool({
            name,
            description: name,
            parameters: z.object({}),
            needsApproval: async (caller) => restricted.has(caller),
            inputGuardrails: [
              defineToolInputGuardrail({
                name: 'veto',
                run: async ({ context: caller }) =>
                  restricted.has(caller)
                    ? ToolGuardrailFunctionOutputFactory.rejectContent(
                        'blocked',
                      )
                    : ToolGuardrailFunctionOutputFactory.allow(),
              }),
            ],
            execute() {
              calls.push(name);
              return 'done';
            },
          }),
        );
        root.model = new ScriptedModel([
          modelResponse(
            names.map((name) => functionCall(name, {}, { callId: name })),
          ),
        ]);
        const first = await runner.run(root, 'go', { context });
        expect(first.interruptions.map((item) => item.name)).toEqual(names);
        const state = await RunState.fromStringWithContext(
          root,
          first.state.toString(),
          context,
        );
        state.approve(
          state.getInterruptions().find((item) => item.name === 'view')!,
        );
        const next = stream
          ? await runner.run(root, state, { stream: true })
          : await runner.run(root, state);
        if ('completed' in next) await next.completed;
        expect(next.interruptions.map((item) => item.name)).toEqual([
          'publish',
        ]);
        expect(calls).toEqual([]);
      } finally {
        browser.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'stages a deferred delegate without masking an expired child decision (stream %s)',
    async (stream) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      try {
        const { root: child, context, runner, calls } = approvalGraph();
        const seen: (boolean | undefined)[] = [];
        let restored = false;
        child.tools = [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            async needsApproval(ctx) {
              if (restored) {
                await Promise.resolve();
                const approved = ctx.isToolApproved({
                  toolName: 'act',
                  callId: 'act1',
                });
                seen.push(approved);
                if (approved) throw new Error('approval expired');
              }
              return true;
            },
            execute() {
              calls.push('act');
              return 'done';
            },
          }),
        ];
        const parent = new Agent({
          name: 'parent',
          tools: [
            child.asTool({ toolName: 'delegate', toolDescription: 'delegate' }),
          ],
          toolUseBehavior: 'stop_on_first_tool',
          model: new ScriptedModel([
            modelResponse([
              functionCall('delegate', { input: 'go' }, { callId: 'outer' }),
            ]),
          ]),
        });
        const first = await runner.run(parent, 'go');
        first.state.approve(first.interruptions[0]);
        const state = await RunState.fromStringWithContext(
          parent,
          first.state.toString(),
          context,
        );
        restored = true;
        const resume = async () => {
          const result = stream
            ? await runner.run(parent, state, { stream: true })
            : await runner.run(parent, state);
          if ('completed' in result) await result.completed;
        };
        await expect(resume()).rejects.toThrow('approval expired');
        expect(seen).toEqual([true]);
        expect(calls).toEqual([]);
      } finally {
        browser.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'stages a deferred delegate independently of a new run on the same caller (browser %s)',
    async (browser) => {
      const shim = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(browser);
      try {
        const { root, context, runner, calls } = approvalGraph();
        let count = 0;
        const discovery: (boolean | undefined)[] = [];
        const peer = new Agent({
          name: 'peer',
          async instructions(ctx) {
            discovery.push(
              ctx.isToolApproved({ toolName: 'act', callId: 'act1' }),
            );
            return 'Read only';
          },
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            tool({
              name: 'act',
              description: 'act',
              parameters: z.object({}),
              async isEnabled({ runContext }) {
                discovery.push(
                  runContext.isToolApproved({
                    toolName: 'act',
                    callId: 'act1',
                  }),
                );
                return true;
              },
              async needsApproval(ctx) {
                await Promise.resolve();
                return !ctx.isToolApproved({ toolName: 'act', callId: 'act1' });
              },
              execute() {
                calls.push('peer');
                return 'done';
              },
            }),
          ],
          model: new ScriptedModel([
            modelResponse([functionCall('act', {}, { callId: 'act1' })]),
          ]),
        });
        root.tools = [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            needsApproval: true,
            async execute(_, ctx) {
              const nested = await runner.run(peer, 'another run', {
                context: ctx,
              });
              count = nested.interruptions.length;
              return 'done';
            },
          }),
        ];
        const first = await runner.run(root, 'go');
        first.state.approve(first.interruptions[0]);
        const state = await RunState.fromStringWithContext(
          root,
          first.state.toString(),
          context,
        );
        if (browser) {
          await expect(runner.run(root, state)).rejects.toThrow(
            'separate RunContext',
          );
          expect(count).toBe(0);
          expect(discovery).not.toContain(true);
        } else {
          await runner.run(root, state);
          expect(count).toBe(1);
          expect(discovery.length).toBeGreaterThanOrEqual(2);
          expect(discovery.every((value) => value === undefined)).toBe(true);
        }
        expect(calls).toEqual([]);
      } finally {
        shim.mockRestore();
      }
    },
  );

  it.each(['live', 'save', 'merge', 'replace'] as const)(
    'stages a deferred delegate without discarding independent caller decisions (%s)',
    async (mode) => {
      const { root: child, context, runner, calls } = approvalGraph();
      let hold = false;
      const observed: (boolean | undefined)[] = [];
      const parent = new Agent({
        name: 'parent',
        tools: [
          child.asTool({
            toolName: 'delegate',
            toolDescription: 'delegate',
            needsApproval: async (ctx) => {
              if (hold)
                observed.push(
                  ctx.isToolApproved({ toolName: 'act', callId: 'act1' }),
                );
              return hold;
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse([
            functionCall('delegate', { input: 'go' }, { callId: 'outer' }),
          ]),
        ]),
      });
      const first = await runner.run(parent, 'go', { context });
      child.model = new ScriptedModel([
        modelResponse([functionCall('act', {}, { callId: 'act1' })]),
      ]);
      const other = await runner.run(child, 'independent', { context });
      other.state.approve(other.interruptions[0], { alwaysApprove: true });
      const inspect = () =>
        ['act1', 'other'].map((callId) =>
          context.isToolApproved({ toolName: 'act', callId }),
        );
      expect(inspect()).toEqual([true, true]);
      hold = true;
      const state =
        mode === 'live'
          ? first.state
          : mode === 'save'
            ? await RunState.fromString<Record<string, never>, typeof parent>(
                parent,
                first.state.toString(),
              )
            : await RunState.fromStringWithContext(
                parent,
                first.state.toString(),
                context,
                { contextStrategy: mode },
              );
      const result = await runner.run(parent, state);
      expect(result.interruptions.map((item) => item.name)).toEqual([
        'delegate',
      ]);
      expect(inspect()).toEqual([true, true]);
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((value) => value === true)).toBe(true);
      expect(
        result.runContext.isToolApproved({ toolName: 'act', callId: 'later' }),
      ).toBe(true);
      expect(calls).toEqual([]);
    },
  );

  it.each([false, true])(
    'settles standing grants separately for bare and deferred tools (deferred first: %s)',
    async (firstDeferred) => {
      const { root: child, calls } = approvalGraph();
      const member = (deferLoading: boolean) =>
        tool({
          name: 'lookup',
          description: deferLoading ? 'deferred' : 'ordinary',
          parameters: z.object({}),
          deferLoading,
          needsApproval: true,
          execute() {
            calls.push(deferLoading ? 'deferred' : 'ordinary');
            return 'ok';
          },
        });
      const deferred = member(true);
      child.tools = [
        {
          type: 'hosted_tool',
          name: 'tool_search',
          providerData: { type: 'tool_search', execution: 'server' },
        },
        member(false),
        deferred,
      ];
      const lookup = (callId: string, late: boolean) =>
        modelResponse(
          late
            ? [
                {
                  type: 'tool_search_call',
                  id: 'search_item',
                  status: 'completed',
                  arguments: { paths: ['lookup'] },
                  providerData: { execution: 'server', call_id: null },
                },
                {
                  type: 'tool_search_output',
                  id: 'search_output',
                  status: 'completed',
                  tools: [
                    {
                      type: 'function',
                      name: 'lookup',
                      description: deferred.description,
                      parameters: deferred.parameters,
                      strict: true,
                      defer_loading: true,
                    },
                  ],
                  providerData: { execution: 'server', call_id: null },
                },
                functionCall('lookup', {}, { callId, namespace: 'lookup' }),
              ]
            : [functionCall('lookup', {}, { callId })],
        );
      child.model = new ScriptedModel([
        lookup('one', firstDeferred),
        lookup('two', !firstDeferred),
        lookup('later', firstDeferred),
      ]);
      const work = (callId: string) =>
        functionCall('work', { input: callId }, { callId });
      const root = new Agent({
        name: 'parent',
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: { context: new RunContext({}) },
          }),
        ],
        model: new ScriptedModel([
          modelResponse([work('a'), work('b')]),
          modelResponse([work('z')]),
          modelResponse([assistantMessage('done')]),
        ]),
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go');
      first.state.approve(first.interruptions[0], { alwaysApprove: true });
      first.state.reject(first.interruptions[1]);
      const result = await runner.run(
        root,
        await RunState.fromString(root, first.state.toString()),
      );
      expect(result.interruptions).toHaveLength(0);
      expect(calls).toEqual(
        Array(2).fill(firstDeferred ? 'deferred' : 'ordinary'),
      );
    },
  );

  it.each(
    [false, true].flatMap((local) =>
      [
        'same',
        'state',
        'caller',
        'reverse',
        'exact',
        'restore',
        'observed',
        'repeated',
      ].map((edit) => ({
        local,
        edit,
      })),
    ),
  )(
    'respects the latest standing decision when siblings settle (local $local, $edit)',
    async ({ local, edit }) => {
      const repeated = edit === 'same';
      const { root: child, calls } = approvalGraph();
      if (local)
        child.tools = [
          shellTool({
            needsApproval: async () => true,
            shell: {
              async run({ commands }) {
                calls.push(...commands);
                return { output: [] };
              },
            },
          }),
        ];
      child.toolUseBehavior = 'run_llm_again';
      const action = (callId: string) =>
        modelResponse([
          local
            ? {
                type: 'shell_call' as const,
                callId,
                status: 'completed' as const,
                action: { commands: [callId] },
              }
            : functionCall('act', {}, { callId }),
        ]);
      const done = () => modelResponse([assistantMessage('done')]);
      child.model = new ScriptedModel([
        action('x'),
        action(repeated ? 'x' : 'y'),
        done(),
        done(),
        action('z'),
        done(),
      ]);
      const batch = (...ids: string[]) =>
        modelResponse(
          ids.map((callId) =>
            functionCall('work', { input: callId }, { callId }),
          ),
        );
      const root = new Agent({
        name: 'parent',
        tools: [child.asTool({ toolName: 'work', toolDescription: 'work' })],
        model: new ScriptedModel([
          batch('a', 'b'),
          batch('c'),
          modelResponse([assistantMessage('done')]),
        ]),
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go');
      const attached = edit === 'observed' || edit === 'repeated';
      const caller = new RunContext<unknown>({});
      const veto = { alwaysReject: edit !== 'exact', message: 'denied' };
      if (attached) caller.rejectTool(first.interruptions[1], veto);
      const state = attached
        ? await RunState.fromStringWithContext(
            root,
            first.state.toString(),
            caller,
          )
        : first.state;
      const [x, y] = state.getInterruptions();
      const approve = () => state.approve(x, { alwaysApprove: true });
      if (edit !== 'reverse') approve();
      if (edit === 'caller') first.runContext.rejectTool(y, veto);
      else if (!attached && edit !== 'restore') state.reject(y, veto);
      if (edit === 'reverse') approve();
      const saved = state.toString();
      if (edit === 'restore' || edit === 'repeated') caller.rejectTool(y, veto);
      const result = await runner.run(
        root,
        attached || edit === 'restore'
          ? await RunState.fromStringWithContext(root, saved, caller)
          : await RunState.fromString(root, saved),
      );
      const allow =
        edit === 'reverse' || edit === 'exact' || edit === 'observed';
      expect(calls).toEqual(
        allow ? (local ? ['x', 'z'] : ['act', 'act']) : [local ? 'x' : 'act'],
      );
      expect(result.interruptions).toHaveLength(0);
      const toolName = local ? 'shell' : 'act';
      expect(
        result.runContext.isToolApproved({ toolName, callId: 'future' }),
      ).toBe(allow);
      expect(result.runContext.getRejectionMessage(toolName, 'future')).toBe(
        allow ? undefined : 'denied',
      );
    },
  );

  it.each(['shared shell', 'separate aliases', 'repeated approval'] as const)(
    'applies a standing grant to later work after settling peers (%s)',
    async (mode) => {
      const { root: child, calls } = approvalGraph();
      const local = mode === 'shared shell';
      const shared = mode !== 'separate aliases';
      if (local) {
        child.tools = [
          shellTool({
            needsApproval: async () => true,
            shell: {
              async run({ commands }) {
                calls.push(...commands);
                return { output: [] };
              },
            },
          }),
        ];
      }
      child.toolUseBehavior = 'run_llm_again';
      const action = (callId: string) =>
        modelResponse([
          local
            ? {
                type: 'shell_call' as const,
                callId,
                status: 'completed' as const,
                action: { commands: [callId] },
              }
            : functionCall('act', {}, { callId }),
        ]);
      const done = () => modelResponse([assistantMessage('done')]);
      child.model = new ScriptedModel([
        action('one'),
        action('two'),
        done(),
        done(),
        action('later'),
        done(),
      ]);
      const work = (name: string, id = name) =>
        functionCall(name, { input: id }, { callId: id });
      const root = new Agent({
        name: 'root',
        tools: (shared ? ['A'] : ['A', 'B']).map((toolName) =>
          child.asTool({
            toolName,
            toolDescription: toolName,
            runOptions: { context: new RunContext({}) },
          }),
        ),
        model: new ScriptedModel([
          modelResponse([work('A'), work(shared ? 'A' : 'B', 'B')]),
          modelResponse([work('A', 'next')]),
          done(),
        ]),
      });
      const serial = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const resume = async (saved: string) =>
        serial.run(root, await RunState.fromString(root, saved));
      const first = await serial.run(root, 'go');
      first.state.approve(first.interruptions[0], { alwaysApprove: true });
      const state =
        mode === 'repeated approval'
          ? await RunState.fromString(root, first.state.toString())
          : first.state;
      if (mode === 'repeated approval')
        state.approve(state.getInterruptions()[0]);
      if (!local) state.reject(state.getInterruptions()[1]);
      let result = await resume(state.toString());
      if (local) {
        expect(calls).toEqual(['one']);
        expect(result.interruptions).toHaveLength(1);
        result.state.reject(result.interruptions[0]);
        result = await resume(result.state.toString());
      }
      expect(result.interruptions).toHaveLength(0);
      expect(calls).toEqual(local ? ['one', 'later'] : ['act', 'act']);
    },
  );

  it.each([
    'rejected parent',
    'unanswered peer',
    'admitted',
    'declined peer',
    'replaced caller',
    'new veto',
  ] as const)(
    'isolates a standing grant on repeated work (%s)',
    async (mode) => {
      for (const distinct of [true, false]) {
        const { root: child, calls } = approvalGraph();
        const action = (callId: string) =>
          modelResponse([functionCall('act', {}, { callId })]);
        child.model = new ScriptedModel([
          action('same'),
          action(distinct ? 'other' : 'same'),
          action('later'),
          modelResponse([assistantMessage('done')]),
        ]);
        if (mode === 'rejected parent') child.toolUseBehavior = 'run_llm_again';
        const runOptions = { context: new RunContext({}) };
        const declinePeer =
          mode === 'declined peer' ||
          mode === 'replaced caller' ||
          mode === 'new veto';
        let gated = false;
        const work = (id: string) =>
          functionCall('work', { input: id }, { callId: id });
        const root = new Agent({
          name: 'parent',
          tools: [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              runOptions,
              needsApproval: async (_, args) =>
                gated && args.input === (declinePeer ? 'b' : 'a'),
            }),
          ],
          model: new ScriptedModel([
            modelResponse([work('a'), work('b')]),
            modelResponse([work('z')]),
            modelResponse([assistantMessage('done')]),
          ]),
        });
        const runner = new Runner({
          tracingDisabled: true,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        });
        const first = await runner.run(root, 'go');
        first.state.approve(first.interruptions[0], { alwaysApprove: true });
        if (mode === 'admitted') first.state.reject(first.interruptions[1]);
        gated = mode === 'rejected parent' || declinePeer;
        const resume = async (saved: string) =>
          runner.run(root, await RunState.fromString(root, saved));
        const next = await resume(first.state.toString());
        if (mode === 'admitted') {
          expect(calls).toHaveLength(2);
          expect(next.finalOutput).toBe('done');
          continue;
        }
        if (declinePeer) {
          expect(calls).toHaveLength(1);
          expect(next.interruptions.map((i) => i.name)).toEqual(['work']);
          next.state.reject(next.interruptions[0]);
          if (mode === 'replaced caller')
            runOptions.context = new RunContext({});
          if (mode === 'new veto')
            runOptions.context.rejectTool(first.interruptions[0], {
              alwaysReject: true,
            });
          const done = await resume(next.state.toString());
          expect(calls).toHaveLength(mode === 'declined peer' ? 2 : 1);
          expect(done.interruptions).toHaveLength(
            mode === 'replaced caller' ? 1 : 0,
          );
          continue;
        }
        if (gated) {
          next.state.reject(next.interruptions.find((i) => i.name === 'work')!);
          next.state.approve(next.interruptions.find((i) => i.name === 'act')!);
        } else {
          expect(calls).toHaveLength(1);
          expect(next.interruptions).toHaveLength(1);
        }
        const retry = await resume(next.state.toString());
        expect(calls).toHaveLength(1);
        expect(retry.interruptions).toHaveLength(1);
      }
    },
  );

  it.each(['live', 'saved', 'handoff', 'renewed gate'] as const)(
    'rejects overlapping parent and child approval keys (%s)',
    async (mode) => {
      let gate = false;
      const { root, calls } = approvalGraph();
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      root.model = new ScriptedModel([
        modelResponse([
          functionCall('act', {}, { callId: 'same', id: 'fc_outer' }),
          functionCall('delegate', { input: 'first' }, { callId: 'first' }),
        ]),
        modelResponse([
          functionCall('act', {}, { callId: 'same', id: 'fc_inner' }),
        ]),
      ]);
      const child =
        mode === 'handoff'
          ? new Agent({
              name: 'router',
              handoffs: [handoff(root, { toolNameOverride: 'transfer' })],
              model: new ScriptedModel([
                modelResponse([
                  functionCall('transfer', {}, { callId: 'transfer' }),
                ]),
              ]),
            })
          : root;
      root.tools.push(
        child.asTool({
          toolName: 'delegate',
          toolDescription: 'delegate',
          needsApproval: async () => gate,
          inputBuilder: ({ params }) => params.input,
        }),
      );
      let first = await runner.run(root, 'go');
      if (mode === 'renewed gate') {
        gate = true;
        first = await runner.run(
          root,
          await RunState.fromString(root, first.state.toString()),
        );
        expect(first.interruptions.map((item) => item.name)).toEqual([
          'act',
          'delegate',
        ]);
      }
      const state =
        mode === 'live'
          ? first.state
          : await RunState.fromString(root, first.state.toString());
      const requests = state.getInterruptions();
      expect(requests).toHaveLength(2);
      for (const request of requests.filter((item) => item.name === 'act')) {
        expect(() => state.approve(request)).toThrow('distinct call IDs');
        expect(() => state.reject(request)).toThrow('distinct call IDs');
        expect(() => state.reject(request, { alwaysReject: true })).toThrow(
          'distinct call IDs',
        );
        expect(() =>
          state._context
            ._applicationContext()
            .rejectTool(request, { alwaysReject: true }),
        ).toThrow('distinct call IDs');
      }
      expect(calls).toEqual([]);
    },
  );

  it.each(
    [true, false].flatMap((reverse) =>
      [true, false].map((relay) => ({ reverse, relay })),
    ),
  )(
    'keeps the direct peer pending when the delegate receives a standing grant (delegate first $reverse, relay $relay)',
    async ({ reverse, relay }) => {
      const { root, calls } = approvalGraph();
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const direct = functionCall('act', {}, { callId: 'direct' });
      const delegate = functionCall(
        'delegate',
        { input: 'work' },
        { callId: 'delegate' },
      );
      root.model = new ScriptedModel([
        modelResponse(reverse ? [delegate, direct] : [direct, delegate]),
        modelResponse([functionCall('act', {}, { callId: 'inner' })]),
      ]);
      root.tools.push(
        root.asTool({
          toolName: 'delegate',
          toolDescription: 'delegate',
        }),
      );
      const entry = relay
        ? new Agent({
            name: 'relay',
            toolUseBehavior: 'stop_on_first_tool',
            model: new ScriptedModel([
              modelResponse([
                functionCall('work', { input: 'go' }, { callId: 'relay' }),
              ]),
            ]),
            tools: [root.asTool({ toolName: 'work', toolDescription: 'work' })],
          })
        : root;
      const first = await runner.run(entry, 'go');
      first.state.approve(
        first.interruptions.find(
          (item) => 'callId' in item.rawItem && item.rawItem.callId === 'inner',
        )!,
        { alwaysApprove: true },
      );
      const next = await runner.run(
        entry,
        await RunState.fromString(entry, first.state.toString()),
      );
      expect(calls).toEqual(['act']);
      expect(next.interruptions).toHaveLength(1);
      next.state.reject(next.interruptions[0]);
      const last = await runner.run(
        entry,
        await RunState.fromString(entry, next.state.toString()),
      );
      expect(calls).toEqual(['act']);
      expect(
        last.runContext.isToolApproved({
          toolName: 'act',
          callId: 'later',
          agent: root,
          functionTool: true,
        }),
      ).toBe(true);
    },
  );

  it.each(['one', 'two', 'computer one', 'computer two'])(
    'keeps a standing grant behind pending handoffs (%s)',
    async (variant) => {
      const device = variant.startsWith('computer');
      const approved = variant.endsWith('one') ? 'one' : 'two';
      const { root: router, calls } = approvalGraph();
      const done = () => modelResponse([assistantMessage('done')]);
      for (const id of ['one', 'two']) {
        class Device extends FakeComputer {
          override async click() {
            calls.push(id);
          }
        }
        const child = new Agent({
          name: id,
          tools: [
            device
              ? computerTool({
                  name: id === 'one' ? 'computer_use_preview' : 'computer',
                  needsApproval: true,
                  computer: new Device(),
                })
              : shellTool({
                  needsApproval: async () => true,
                  shell: {
                    async run({ commands }) {
                      calls.push(...commands);
                      return { output: [] };
                    },
                  },
                }),
          ],
          model: new ScriptedModel([
            modelResponse([
              device
                ? {
                    type: 'computer_call',
                    callId: id,
                    status: 'completed',
                    actions: [{ type: 'click', button: 'left', x: 1, y: 1 }],
                  }
                : {
                    type: 'shell_call',
                    callId: id,
                    status: 'completed',
                    action: { commands: [id] },
                  },
            ]),
            done(),
          ]),
        });
        router.handoffs.push(handoff(child, { toolNameOverride: id }));
      }
      router.model = new ScriptedModel(
        ['one', 'two'].map((id) =>
          modelResponse([functionCall(id, {}, { callId: 'go' + id })]),
        ),
      );
      const root = new Agent({
        name: 'parent',
        model: new ScriptedModel([
          modelResponse(
            ['a', 'b'].map((callId) =>
              functionCall('work', { input: callId }, { callId }),
            ),
          ),
          done(),
        ]),
        tools: [router.asTool({ toolName: 'work', toolDescription: 'work' })],
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go');
      first.state.approve(first.interruptions[approved === 'one' ? 0 : 1], {
        alwaysApprove: true,
      });
      let result = first;
      for (let i = 0; i < 2; i++) {
        result = await runner.run(
          root,
          await RunState.fromString(root, result.state.toString()),
        );
        expect(calls).toEqual([approved]);
        expect(result.interruptions).toHaveLength(1);
      }
      result.state.reject(result.interruptions[0]);
      const last = await runner.run(
        root,
        await RunState.fromString(root, result.state.toString()),
      );
      expect(calls).toEqual([approved]);
      expect(last.interruptions).toHaveLength(0);
      expect(
        last.runContext.isToolApproved({
          toolName: device ? 'computer' : 'shell',
          callId: 'later',
        }),
      ).toBe(true);
    },
  );

  it.each([
    'approve first',
    'redelivered',
    'reject first',
    'reject both',
    'standing with rejection',
    'standing',
  ] as const)(
    'preserves repeated child decisions with the same inner call ID (%s)',
    async (order) => {
      const { root: child, calls } = approvalGraph();
      child.model = new ScriptedModel(
        ['same', 'same', 'later'].map((callId) =>
          modelResponse([functionCall('act', {}, { callId })]),
        ),
      );
      const root = new Agent({
        name: 'parent',
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: { context: new RunContext({}) },
          }),
        ],
        model: new ScriptedModel([
          modelResponse(
            ['a', 'b'].map((id) =>
              functionCall('work', { input: id }, { callId: id }),
            ),
          ),
        ]),
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go');
      const state = await RunState.fromString(root, first.state.toString());
      const [a, b] = state.getInterruptions();
      if (order === 'redelivered') {
        state.approve(a);
        const next = await runner.run(root, state);
        expect(calls).toHaveLength(1);
        expect(next.interruptions).toHaveLength(1);
        expect(() => state.approve(a)).toThrow('current interruptions');
        expect(() => state.reject(a)).toThrow('current interruptions');
        next.state.approve(next.interruptions[0]);
        await runner.run(root, next.state);
        expect(calls).toHaveLength(2);
        return;
      }
      if (order === 'reject first') state.reject(b, { message: 'declined B' });
      if (order === 'reject both') state.reject(a, { message: 'declined A' });
      else state.approve(a, { alwaysApprove: order.startsWith('standing') });
      if (
        order === 'approve first' ||
        order === 'reject both' ||
        order === 'standing with rejection'
      )
        state.reject(b, { message: 'declined B' });
      const next = await runner.run(
        root,
        await RunState.fromString(root, state.toString()),
      );
      if (order === 'standing') {
        expect(calls).toHaveLength(1);
        expect(next.interruptions).toHaveLength(1);
        const retry = await RunState.fromString(root, next.state.toString());
        retry.approve(retry.getInterruptions()[0]);
        const done = await runner.run(root, retry);
        expect(done.interruptions).toHaveLength(0);
        const later = await runner.run(child, 'next', {
          context: done.runContext,
        });
        expect(later.interruptions).toHaveLength(0);
        expect(calls).toHaveLength(3);
      } else {
        expect(next.interruptions).toHaveLength(0);
        expect(calls).toHaveLength(order === 'reject both' ? 0 : 1);
        const results = next.newItems
          .filter((item) => item.type === 'tool_call_output_item')
          .map((item) => item.output);
        expect(results).toEqual([
          order === 'reject both' ? 'declined A' : 'done',
          'declined B',
        ]);
        if (order === 'standing with rejection') {
          const later = await runner.run(child, 'next', {
            context: next.runContext,
          });
          expect(later.interruptions).toHaveLength(0);
          expect(calls).toHaveLength(2);
        }
      }
    },
  );

  it.each(['stream', 'run', 'restore', 'override'] as const)(
    'isolates a fresh browser receiver reused for a concurrent resume (%s)',
    async (mode) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      const { root, runner } = approvalGraph();
      const { root: peer, calls } = approvalGraph();
      let release!: () => void;
      let signal!: () => void;
      const started = new Promise<void>((resolve) => {
        signal = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        root.tools = [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            needsApproval: true,
            async execute() {
              signal();
              await wait;
              return 'ok';
            },
          }),
        ];
        const first = await runner.run(root, 'start');
        first.state.approve(first.interruptions[0]);
        const restore = mode === 'restore' || mode === 'override';
        let inspecting = false;
        const overlap = async (ctx: RunContext<any>) => {
          const state = await RunState.fromStringWithContext(
            root,
            first.state.toString(),
            ctx,
          );
          const active = runner.run(root, state);
          try {
            await started;
            return !ctx.isToolApproved({ toolName: 'act', callId: 'act1' });
          } finally {
            release();
            await active;
          }
        };
        peer.tools = [
          tool({
            name: 'inspect',
            description: 'inspect',
            parameters: z.object({}),
            isEnabled: ({ runContext }) =>
              inspecting ? overlap(runContext) : true,
            needsApproval: restore ? true : overlap,
            execute() {
              calls.push('inspect');
              return 'done';
            },
          }),
        ];
        peer.model = new ScriptedModel([
          modelResponse([functionCall('inspect', {}, { callId: 'other' })]),
        ]);
        const inspect = async () => {
          if (restore) {
            const paused = await runner.run(peer, 'go');
            paused.state.approve(paused.interruptions[0]);
            inspecting = true;
            const saved = paused.state.toString();
            if (mode === 'override')
              await RunState.fromStringWithContext(
                peer,
                saved,
                new RunContext({}),
              );
            else await RunState.fromString(peer, saved);
          } else if (mode === 'stream')
            await (
              await runner.run(peer, 'start', { stream: true })
            ).completed;
          else await runner.run(peer, 'start');
        };
        await expect(inspect()).rejects.toThrow('separate RunContext');
        expect(calls).toEqual([]);
      } finally {
        release();
        browser.mockRestore();
      }
    },
  );

  it('routes repeated approvals by the resolved key of a bare deferred call', async () => {
    const { root: leaf } = approvalGraph();
    const seen: unknown[] = [];
    leaf.model = new ScriptedModel(
      ['A', 'B'].map(() =>
        modelResponse([functionCall('act', {}, { callId: 'same' })]),
      ),
    );
    leaf.tools = [
      tool({
        name: 'act',
        description: 'act',
        needsApproval: true,
        parameters: z.object({}),
        execute(_, ctx) {
          seen.push(ctx?.toolInput);
          return 'ok';
        },
      }),
    ];
    const asTool = (toolName: string) =>
      leaf.asTool({
        toolName,
        toolDescription: toolName,
        inputBuilder: ({ params }) => params.input,
      });
    const work = asTool('work');
    work.deferLoading = true;
    const relay = new Agent({
      name: 'relay',
      toolUseBehavior: 'stop_on_first_tool',
      tools: [
        {
          type: 'hosted_tool',
          name: 'tool_search',
          providerData: { type: 'tool_search', execution: 'server' },
        },
        work,
        asTool('direct'),
      ],
      model: new ScriptedModel([
        modelResponse([
          {
            type: 'tool_search_call',
            id: 'search_item',
            status: 'completed',
            arguments: { paths: ['work'] },
            providerData: { execution: 'server', call_id: null },
          },
          {
            type: 'tool_search_output',
            id: 'search_output',
            status: 'completed',
            tools: [
              {
                type: 'function',
                name: 'work',
                description: work.description,
                parameters: work.parameters,
                strict: true,
                defer_loading: true,
              },
            ],
            providerData: { execution: 'server', call_id: null },
          },
          functionCall('work', { input: 'A' }, { callId: 'A' }),
          functionCall('direct', { input: 'B' }, { callId: 'B' }),
        ]),
      ]),
    });
    const root = new Agent({
      name: 'outer',
      toolUseBehavior: 'stop_on_first_tool',
      tools: [relay.asTool({ toolName: 'relay', toolDescription: 'relay' })],
      model: new ScriptedModel([
        modelResponse([
          functionCall('relay', { input: 'go' }, { callId: 'parent' }),
        ]),
      ]),
    });
    const runner = new Runner({
      tracingDisabled: true,
      toolExecution: { maxFunctionToolConcurrency: 1 },
    });
    const first = await runner.run(root, 'go');
    const paused = await RunState.fromString(root, first.state.toString());
    expect(paused.getInterruptions()).toHaveLength(2);
    paused.approve(paused.getInterruptions()[0]);
    const next = await runner.run(
      root,
      await RunState.fromString(root, paused.toString()),
    );
    expect(seen).toEqual([{ input: 'A' }]);
    expect(next.interruptions).toHaveLength(1);
  });

  it.each(['same', 'distinct'] as const)(
    'routes repeated decisions across same-name relays with %s inner IDs',
    async (mode) => {
      const { root: child } = approvalGraph();
      const inputs: unknown[] = [];
      child.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          needsApproval: true,
          execute(_, ctx) {
            inputs.push(ctx?.toolInput);
            return 'ok';
          },
        }),
      ];
      child.model = new ScriptedModel(
        ['A', mode === 'same' ? 'A' : 'B', 'C'].map((callId) =>
          modelResponse([functionCall('act', {}, { callId })]),
        ),
      );
      const batch = (...ids: string[]) =>
        modelResponse(
          ids.map((callId) =>
            functionCall('work', { input: callId }, { callId }),
          ),
        );
      const work = (target: Agent<any, any>) =>
        target.asTool({
          toolName: 'work',
          toolDescription: 'work',
          inputBuilder: ({ params }) => params.input,
        });
      const relay = new Agent({
        name: child.name,
        tools: [work(child)],
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([batch('A', 'B'), batch('C')]),
      });
      const root = new Agent({
        name: 'outer',
        tools: [work(relay)],
        model: new ScriptedModel([
          batch('one'),
          batch('two'),
          modelResponse([assistantMessage('done')]),
        ]),
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go');
      const resume = async (saved: string) =>
        runner.run(root, await RunState.fromString(root, saved));
      first.state.approve(first.interruptions[0], { alwaysApprove: true });
      const second = await resume(first.state.toString());
      expect(inputs).toEqual([{ input: 'A' }]);
      expect(second.interruptions).toHaveLength(1);
      second.state.reject(second.interruptions[0]);
      const done = await resume(second.state.toString());
      expect(inputs).toEqual([{ input: 'A' }, { input: 'C' }]);
      expect(done.interruptions).toHaveLength(0);
    },
  );

  it.each(['first', 'second'])(
    'withholds standing decisions from a parallel relay on a shared caller (%s)',
    async (second) => {
      const { root: leaf, calls } = approvalGraph();
      const caller = new RunContext({});
      leaf.model = new ScriptedModel(
        ['first', second, 'third'].map((callId) =>
          modelResponse([functionCall('act', {}, { callId })]),
        ),
      );
      const batch = (name: string, ...ids: string[]) =>
        modelResponse(
          ids.map((callId) =>
            functionCall(name, { input: callId }, { callId }),
          ),
        );
      const relay = new Agent({
        name: 'relay',
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          leaf.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: { context: caller },
          }),
        ],
        model: new ScriptedModel(
          ['a', 'b', 'c'].map((id) => batch('work', id)),
        ),
      });
      const root = new Agent({
        name: 'outer',
        tools: [
          relay.asTool({ toolName: 'connect', toolDescription: 'connect' }),
        ],
        model: new ScriptedModel([
          batch('connect', 'x', 'y'),
          batch('connect', 'z'),
          modelResponse([assistantMessage('done')]),
        ]),
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go');
      const resume = async (saved: string) =>
        runner.run(root, await RunState.fromString(root, saved));
      first.state.approve(first.interruptions[0], { alwaysApprove: true });
      const next = await resume(first.state.toString());
      expect(calls).toHaveLength(1);
      expect(next.interruptions).toHaveLength(1);
      expect(
        caller.isToolApproved({ toolName: 'act', callId: 'later' }),
      ).toBeUndefined();
      next.state.reject(next.interruptions[0]);
      const done = await resume(next.state.toString());
      expect(done.interruptions).toHaveLength(0);
      expect(calls).toHaveLength(2);
      expect(caller.isToolApproved({ toolName: 'act', callId: 'later' })).toBe(
        true,
      );
    },
  );

  it.each([false, true])(
    'retains the pending decision through a structured relay with replace (stream %s)',
    async (stream) => {
      for (const approved of [false, true]) {
        const { root: leaf, calls, runner } = approvalGraph();
        let requireApproval = true;
        leaf.tools = [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            needsApproval: async () => requireApproval,
            execute() {
              calls.push('act');
              return 'done';
            },
          }),
        ];
        const relay = new Agent({
          name: 'relay',
          tools: [leaf.asTool({ toolName: 'leaf', toolDescription: 'leaf' })],
          model: callModel('leaf', { input: 'go' }),
          toolUseBehavior: 'stop_on_first_tool',
        });
        const parent = new Agent({
          name: 'parent',
          tools: [
            relay.asTool({
              toolName: 'relay',
              toolDescription: 'relay',
              inputBuilder: () => 'go',
              resumeState: { contextStrategy: 'replace' },
            }),
          ],
          model: callModel('relay', { input: 'go' }),
          toolUseBehavior: 'stop_on_first_tool',
        });
        const first = await runner.run(parent, 'start');
        const state = await RunState.fromString(parent, first.state.toString());
        expect(state.getInterruptions()).toHaveLength(1);
        const request = state.getInterruptions()[0];
        if (approved) state.approve(request);
        else state.reject(request, { message: 'do not run' });
        requireApproval = approved;
        const ready = await RunState.fromString(parent, state.toString());
        const result = stream
          ? await runner.run(parent, ready, { stream: true })
          : await runner.run(parent, ready);
        if ('completed' in result) await result.completed;
        expect(calls).toEqual(approved ? ['act'] : []);
        expect(result.interruptions).toHaveLength(0);
        expect(result.finalOutput).toBe(approved ? 'done' : 'do not run');
      }
    },
  );

  it.each([false, true])(
    'routes repeated approvals through a relay and explicit child contexts (stream %s)',
    async (stream) => {
      for (const relay of [false, true]) {
        for (const selected of [[0], [1], [0, 1]]) {
          const { root: child, calls } = approvalGraph();
          child.model = new ScriptedModel(
            ['a', 'b'].map(() =>
              modelResponse([functionCall('act', {}, { callId: 'one' })]),
            ),
          );
          const nest = (target: Agent<any, any>, name: string, ids: string[]) =>
            new Agent({
              name,
              toolUseBehavior: 'stop_on_first_tool',
              tools: [
                target.asTool({
                  toolName: name,
                  toolDescription: name,
                  runOptions: { context: new RunContext({}) },
                }),
              ],
              model: new ScriptedModel([
                modelResponse(
                  ids.map((id) =>
                    functionCall(name, { input: id }, { callId: id }),
                  ),
                ),
              ]),
            });
          const team = nest(child, 'work', ['a', 'b']);
          const root = relay ? nest(team, 'relay', ['r']) : team;
          const runner = new Runner({
            tracingDisabled: true,
            toolExecution: { maxFunctionToolConcurrency: 1 },
          });
          const first = await runner.run(root, 'start');
          const state = await RunState.fromString(root, first.state.toString());
          expect(state.getInterruptions()).toHaveLength(2);
          for (const index of selected)
            state.approve(state.getInterruptions()[index]);
          const ready = await RunState.fromString(root, state.toString());
          const next = stream
            ? await runner.run(root, ready, { stream: true })
            : await runner.run(root, ready);
          if ('completed' in next) await next.completed;
          expect(calls).toHaveLength(selected.length);
          expect(next.interruptions).toHaveLength(2 - selected.length);
          if (selected.length === 1) {
            const again = await runner.run(
              root,
              await RunState.fromString(root, next.state.toString()),
            );
            expect(again.interruptions).toHaveLength(1);
            expect(calls).toHaveLength(1);
            again.state.approve(again.interruptions[0]);
            const done = await runner.run(root, again.state);
            expect(done.interruptions).toHaveLength(0);
            expect(calls).toHaveLength(2);
          }
        }
      }
    },
  );

  it.each([false, true])(
    'stages a deferred delegate twice with the same inner call ID (stream %s)',
    async (stream) => {
      for (const selected of [[0, 1], [0], [1], []]) {
        const { root: child, runner, calls } = approvalGraph();
        child.model = new ScriptedModel(
          ['a', 'b'].map(() =>
            modelResponse([functionCall('act', {}, { callId: 'one' })]),
          ),
        );
        let hold = false;
        const parent = new Agent({
          name: 'parent',
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              needsApproval: async (_, args) => hold && args.input === 'a',
            }),
          ],
          model: new ScriptedModel([
            modelResponse(
              ['a', 'b'].map((id) =>
                functionCall('work', { input: id }, { callId: id }),
              ),
            ),
          ]),
        });
        const first = await runner.run(parent, 'go');
        expect(first.interruptions).toHaveLength(2);
        const saved = stream
          ? await RunState.fromString(parent, first.state.toString())
          : first.state;
        for (const index of selected) {
          saved.approve(saved.getInterruptions()[index]);
          // Another approval of this request must not decide the other call.
          saved.approve(saved.getInterruptions()[index]);
        }
        const state = await RunState.fromString(parent, saved.toString());
        hold = selected.length === 0;
        const next = stream
          ? await runner.run(parent, state, { stream: true })
          : await runner.run(parent, state);
        if ('completed' in next) await next.completed;
        expect(calls).toHaveLength(selected.length);
        expect(next.interruptions).toHaveLength(2 - selected.length);
        if (!selected.length) {
          // The first child is masked by a new parent decision. Only the
          // remaining visible child should get this inner approval.
          expect(next.interruptions.map((entry) => entry.name)).toEqual([
            'work',
            'act',
          ]);
          for (const item of next.interruptions) next.state.approve(item);
          const resumed = await runner.run(
            parent,
            await RunState.fromString(parent, next.state.toString()),
          );
          expect(calls).toEqual(['act']);
          expect([...resumed.state._pendingAgentToolRuns.keys()]).toEqual([
            expect.stringMatching(/:a$/),
          ]);
        }
        if (selected.length === 1) {
          expect([...next.state._pendingAgentToolRuns.keys()]).toEqual([
            expect.stringMatching(selected[0] === 0 ? /:b$/ : /:a$/),
          ]);
          const retry = await runner.run(
            parent,
            await RunState.fromString(parent, next.state.toString()),
          );
          expect(retry.interruptions).toHaveLength(1);
          expect(calls).toHaveLength(1);
          retry.state.approve(retry.interruptions[0]);
          const done = await runner.run(parent, retry.state);
          expect(done.interruptions).toHaveLength(0);
          expect(calls).toEqual(['act', 'act']);
        }
      }
    },
  );

  it('surfaces a browser approval conflict instead of returning a failed edit to the model', async () => {
    const browser = vi
      .spyOn(shims, 'isBrowserEnvironment')
      .mockReturnValue(true);
    const { root, context, runner } = approvalGraph();
    let release!: () => void;
    let signal!: () => void;
    const ready = new Promise<void>((resolve) => {
      signal = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const peer = new Agent({
      name: 'peer',
      model: new ScriptedModel([
        modelResponder(async () => {
          signal();
          await wait;
          return [fakeModelMessage('done')];
        }),
      ]),
    });
    const editor = applyPatchTool({
      needsApproval: async () => true,
      editor: {
        async createFile() {},
        async updateFile() {},
        async deleteFile(_, info) {
          info?.runContext?.isToolApproved({
            toolName: editor.name,
            callId: 'patch',
          });
        },
      },
    });
    root.tools = [editor];
    root.model = new ScriptedModel([
      modelResponse([
        {
          type: 'apply_patch_call',
          callId: 'patch',
          status: 'completed',
          operation: { type: 'delete_file', path: 'test' },
        },
      ]),
      modelResponse([assistantMessage('ok')]),
    ]);
    try {
      const initial = await runner.run(root, 'go');
      initial.state.approve(initial.interruptions[0]);
      const state = await RunState.fromStringWithContext(
        root,
        initial.state.toString(),
        context,
      );
      const active = runner.run(peer, 'go', { context });
      try {
        await ready;
        await expect(runner.run(root, state)).rejects.toThrow(
          'separate RunContext',
        );
      } finally {
        release();
        await active;
      }
    } finally {
      browser.mockRestore();
    }
  });

  it.each([false, true])(
    'preserves browser expiry checks while another run awaits a model (stream %s)',
    async (stream) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      const { root, runner, context, calls } = approvalGraph();
      let release!: () => void;
      let signal!: () => void;
      const ready = new Promise<void>((resolve) => {
        signal = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const unrelated: (boolean | undefined)[] = [];
      let resumed = false;
      root.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          async needsApproval(ctx) {
            if (resumed) {
              await Promise.resolve();
              unrelated.push(
                ctx.isToolApproved({ toolName: 'other', callId: 'unrelated' }),
              );
            }
            if (
              resumed &&
              ctx.isToolApproved({ toolName: 'act', callId: 'act1' })
            )
              throw new Error('approval expired');
            return true;
          },
          execute() {
            calls.push('expired');
            return 'done';
          },
        }),
      ];
      const peer = new Agent({
        name: 'peer',
        model: new ScriptedModel([
          modelResponder(async () => {
            signal();
            await wait;
            return [fakeModelMessage('done')];
          }),
        ]),
      });
      try {
        const paused = await runner.run(root, 'go');
        paused.state.approve(paused.interruptions[0]);
        const saved = paused.state.toString();
        const state = await RunState.fromStringWithContext(
          root,
          saved,
          context,
        );
        resumed = true;
        const task = runner.run(peer, 'go', { context });
        try {
          await ready;
          const resume = async () => {
            if (stream)
              await (
                await runner.run(root, state, { stream: true })
              ).completed;
            else await runner.run(root, state);
          };
          await expect(resume()).rejects.toThrow('separate RunContext');
          expect(unrelated).toEqual([undefined]);
          expect(calls).toEqual([]);
        } finally {
          release();
          await task;
        }
        // Both the successful run and the failed lookup release their scopes.
        const retry = await RunState.fromStringWithContext(
          root,
          saved,
          context,
        );
        await expect(runner.run(root, retry)).rejects.toThrow(
          'approval expired',
        );
        expect(calls).toEqual([]);
      } finally {
        browser.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'isolates browser child discovery from a different pending policy (stream %s)',
    async (stream) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      const { root, runner, context, calls } = approvalGraph();
      let release!: () => void;
      let signal!: () => void;
      const ready = new Promise<void>((resolve) => {
        signal = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let resumed = false;
      root.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          async needsApproval() {
            if (resumed) {
              signal();
              await wait;
              throw new Error('revoked');
            }
            return true;
          },
          execute() {
            calls.push('revoked');
            return 'done';
          },
        }),
      ];
      try {
        const paused = await runner.run(root, 'go');
        paused.state.approve(paused.interruptions[0]);
        const state = await RunState.fromStringWithContext(
          root,
          paused.state.toString(),
          context,
        );
        const seen: string[] = [];
        const search = attachClientToolSearchExecutor(
          {
            type: 'hosted_tool',
            name: 'tool_search',
            providerData: { type: 'tool_search', execution: 'client' },
          },
          ({ runContext }) => {
            const route = runContext.isToolApproved({
              toolName: 'act',
              callId: 'act1',
            })
              ? 'privileged'
              : 'ordinary';
            seen.push(route);
            return [
              tool({
                name: 'act',
                description: 'act',
                parameters: z.object({}),
                needsApproval: true,
                execute() {
                  calls.push(route);
                  return route;
                },
              }),
            ];
          },
        );
        const second = new Agent({
          name: 'second',
          toolUseBehavior: 'stop_on_first_tool',
          handoffs: root.handoffs,
          tools: [search],
          model: new ScriptedModel([
            modelResponse([
              {
                type: 'tool_search_call',
                id: 'search',
                status: 'completed',
                arguments: {},
                providerData: { call_id: 'search', execution: 'client' },
              },
              functionCall('act', {}, { callId: 'two' }),
            ]),
          ]),
        });
        const parent = new Agent({
          name: 'parent',
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            second.asTool({
              toolName: 'delegate',
              toolDescription: 'delegate',
              inputBuilder: () => 'go',
            }),
          ],
          model: new ScriptedModel([
            modelResponse([
              functionCall('delegate', { input: 'go' }, { callId: 'outer' }),
            ]),
          ]),
        });
        const next = await runner.run(parent, 'next', { context });
        const pending = await RunState.fromStringWithContext(
          parent,
          next.state.toString(),
          context,
        );
        pending.approve(pending.getInterruptions()[0]);
        resumed = true;
        const task = runner.run(root, state);
        try {
          await ready;
          const resume = async () => {
            if (stream)
              await (
                await runner.run(parent, pending, { stream: true })
              ).completed;
            else await runner.run(parent, pending);
          };
          await expect(resume()).rejects.toThrow('separate RunContext');
          expect(calls).toEqual([]);
          expect(seen).not.toContain('privileged');
        } finally {
          release();
          await expect(task).rejects.toThrow('revoked');
        }
      } finally {
        browser.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'stages a deferred delegate without confusing concurrent browser policies (stream %s)',
    async (stream) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      try {
        for (const same of [false, true]) {
          const { root: first, runner, context, calls } = approvalGraph();
          const peer = new Agent({ name: 'peer' });
          let resumed = false;
          let release!: () => void;
          let signal!: () => void;
          const ready = new Promise<void>((resolve) => {
            signal = resolve;
          });
          const wait = new Promise<void>((resolve) => {
            release = resolve;
          });
          const seen: (boolean | undefined)[] = [];
          const tools = [first, peer].map((agent, i) => {
            const callId = same ? 'shared' : agent.name;
            agent.model = new ScriptedModel([
              modelResponse([functionCall('act', {}, { callId })]),
            ]);
            agent.toolUseBehavior = 'stop_on_first_tool';
            agent.tools = [
              tool({
                name: 'act',
                description: 'act',
                parameters: z.object({}),
                async needsApproval(ctx) {
                  if (!resumed) return true;
                  if (!i) {
                    signal();
                    await wait;
                    seen.push(ctx.isToolApproved({ toolName: 'act', callId }));
                    return true;
                  }
                  await ready;
                  try {
                    const decision = ctx.isToolApproved({
                      toolName: 'act',
                      callId: same ? 'shared' : first.name,
                    });
                    seen.push(decision);
                    return !decision;
                  } finally {
                    release();
                  }
                },
                execute() {
                  calls.push(agent.name);
                  return 'done';
                },
              }),
            ];
            return agent.asTool({
              toolName: agent.name,
              toolDescription: 'work',
            });
          });
          const parent = new Agent({
            name: 'parent',
            tools,
            toolUseBehavior: 'stop_on_first_tool',
            model: new ScriptedModel([
              modelResponse(
                [first, peer].map(({ name }) =>
                  functionCall(name, { input: 'go' }, { callId: name }),
                ),
              ),
            ]),
          });
          const paused = await runner.run(parent, 'go');
          paused.state.approve(
            paused.interruptions.find((i) => i.agent === first)!,
          );
          const state = await RunState.fromStringWithContext(
            parent,
            paused.state.toString(),
            context,
          );
          resumed = true;
          const resume = async () => {
            const result = stream
              ? await runner.run(parent, state, { stream: true })
              : await runner.run(parent, state);
            if ('completed' in result) await result.completed;
          };
          await expect(resume()).rejects.toThrow('separate RunContext');
          expect(seen).not.toContain(true);
          expect(calls).toEqual([]);
        }
      } finally {
        browser.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'stages a deferred delegate with overlapping shell grants and intervening edits (stream %s)',
    async (stream) => {
      for (const mode of ['siblings', 'same caller', 'live edit']) {
        const { root: a, runner, calls } = approvalGraph();
        const siblings = mode === 'siblings';
        const b = new Agent({ name: 'peer' });
        const local = (callId: string) => ({
          type: 'shell_call' as const,
          callId,
          status: 'completed' as const,
          action: { commands: [callId] },
        });
        const shell = (name: string) =>
          shellTool({
            needsApproval: async () => true,
            shell: {
              async run({ commands }) {
                calls.push(name + ':' + commands[0]);
                return { output: [] };
              },
            },
          });
        let hold = false;
        const children = siblings ? [a, b] : [a];
        const parent = new Agent({
          name: 'parent',
          tools: [
            shell('parent'),
            ...children.map((child) => {
              child.tools = [shell(child.name)];
              child.toolUseBehavior = 'run_llm_again';
              child.model = new ScriptedModel([
                modelResponse(
                  siblings
                    ? [local('shared')]
                    : [local('deny'), local('shared')],
                ),
                modelResponse([local('next')]),
                modelResponse([fakeModelMessage('done')]),
              ]);
              return child.asTool({
                toolName: child.name,
                toolDescription: 'work',
                needsApproval: async () => hold && (!siblings || child === b),
              });
            }),
          ],
          model: new ScriptedModel([
            modelResponse([
              ...(siblings ? [] : [local('parent')]),
              ...children.map(({ name }) =>
                functionCall(name, { input: 'go' }, { callId: name }),
              ),
            ]),
            modelResponse([fakeModelMessage('done')]),
          ]),
        });
        const paused = await runner.run(parent, 'go');
        const deny = paused.interruptions.find(
          (i) => i.rawItem.type === 'shell_call' && i.rawItem.callId === 'deny',
        );
        if (deny && mode === 'same caller')
          paused.state.reject(deny, { alwaysReject: true, message: 'veto' });
        for (const item of paused.interruptions)
          if (
            item.rawItem.type === 'shell_call' &&
            item.rawItem.callId === 'shared'
          )
            paused.state.approve(item, { alwaysApprove: true });
        hold = true;
        if (deny && mode === 'live edit') paused.runContext.rejectTool(deny);
        const state =
          mode === 'live edit'
            ? paused.state
            : siblings
              ? await RunState.fromString<undefined, typeof parent>(
                  parent,
                  paused.state.toString(),
                )
              : await RunState.fromStringWithContext(
                  parent,
                  paused.state.toString(),
                  paused.runContext,
                );
        const result = stream
          ? await runner.run(parent, state, { stream: true })
          : await runner.run(parent, state);
        if ('completed' in result) await result.completed;
        expect(calls).toEqual(
          siblings ? [a.name + ':shared', a.name + ':next'] : [],
        );
        expect(result.interruptions.map((i) => i.name).sort()).toEqual(
          siblings
            ? [b.name]
            : mode === 'live edit'
              ? [a.name, 'shell'].sort()
              : [a.name],
        );
        if (mode === 'same caller')
          expect(result.runContext.getRejectionMessage('shell', 'other')).toBe(
            'veto',
          );
      }
    },
  );

  it.each([false, true])(
    'stages a deferred delegate independently of a second standing decision (stream %s)',
    async (stream) => {
      for (const reverse of [false, true]) {
        const { root: child, runner, calls } = approvalGraph();
        const act = (callId: string) =>
          modelResponse([functionCall('act', {}, { callId })]);
        child.model = new ScriptedModel([
          act('first'),
          act('second'),
          act('later'),
        ]);
        let hold = false;
        const route = (name: string, callId = name) =>
          functionCall(name, { input: 'go' }, { callId });
        const parent = new Agent({
          name: 'parent',
          tools: [
            child.asTool({ toolName: 'A', toolDescription: 'A' }),
            child.asTool({
              toolName: 'B',
              toolDescription: 'B',
              needsApproval: async () => hold,
            }),
          ],
          model: new ScriptedModel([
            modelResponse([route('A'), route('B')]),
            modelResponse([route('A', 'another')]),
            modelResponse([fakeModelMessage('done')]),
          ]),
        });
        const resume = async (saved: string) => {
          const state = await RunState.fromString(parent, saved);
          if (!stream) return runner.run(parent, state);
          const result = await runner.run(parent, state, { stream: true });
          await result.completed;
          return result;
        };
        const pause = await runner.run(parent, 'go');
        const requests = pause.interruptions;
        expect(requests).toHaveLength(2);
        if (reverse) requests.reverse();
        for (const request of requests)
          pause.state.approve(request, { alwaysApprove: true });
        hold = true;
        const next = await resume(pause.state.toString());
        expect(next.interruptions.map((i) => i.name)).toEqual(['B']);
        next.state.reject(next.interruptions[0]);
        const result = await resume(next.state.toString());
        expect(calls).toEqual(['act', 'act']);
        expect(result.finalOutput).toBe('done');
      }
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      ['both', 'parent', 'child'].map((selected) => ({ stream, selected })),
    ),
  )(
    'stages a deferred delegate without revoking the parent shell default on a repeated ID ($selected, stream $stream)',
    async ({ stream, selected }) => {
      const { root: child, runner, calls } = approvalGraph();
      const shell = (owner: string) =>
        shellTool({
          needsApproval: async () => true,
          shell: {
            async run() {
              calls.push(owner);
              return { output: [] };
            },
          },
        });
      const local = (callId: string, command: string) => ({
        type: 'shell_call' as const,
        callId,
        status: 'completed' as const,
        action: { commands: [command] },
      });
      child.tools = [shell('child')];
      child.model = new ScriptedModel([
        modelResponse([local('same', 'child')]),
        modelResponse([fakeModelMessage('done')]),
      ]);
      const root = new Agent({
        name: 'parent',
        tools: [
          shell('parent'),
          child.asTool({ toolName: 'route', toolDescription: 'work' }),
        ],
        model: new ScriptedModel([
          modelResponse([
            local('same', 'parent'),
            functionCall('route', { input: 'go' }, { callId: 'outer' }),
          ]),
          modelResponse([local('later', 'next')]),
          modelResponse([fakeModelMessage('done')]),
        ]),
      });
      const paused = await runner.run(root, 'go');
      const recipient = selected === 'child' ? child : root;
      paused.state.approve(
        paused.interruptions.find((i) => i.agent === recipient)!,
        { alwaysApprove: true },
      );
      if (selected === 'both')
        paused.state.reject(
          paused.interruptions.find((i) => i.agent === child)!,
        );
      const state = await RunState.fromString(root, paused.state.toString());
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in result) await result.completed;
      if (selected !== 'both') {
        expect(calls).toEqual([selected]);
        expect(result.interruptions).toHaveLength(1);
        expect(result.interruptions[0].agent).not.toBe(recipient);
        result.state.reject(result.interruptions[0]);
        const last = await runner.run(
          root,
          await RunState.fromString(root, result.state.toString()),
        );
        expect(last.interruptions).toHaveLength(0);
        expect(calls).toEqual([selected, 'parent']);
      } else {
        expect(calls).toEqual(['parent', 'parent']);
        expect(result.interruptions).toHaveLength(0);
      }
    },
  );

  it.each(['child', 'parent'])(
    'settles the %s standing shell decision through a relay even when IDs coincide',
    async (grant) => {
      const { root: child, runner, calls } = approvalGraph();
      const shell = (name: string) =>
        shellTool({
          needsApproval: async () => true,
          shell: {
            async run() {
              calls.push(name);
              return { output: [] };
            },
          },
        });
      const local = (command: string) => ({
        type: 'shell_call' as const,
        callId: 'same',
        status: 'completed' as const,
        action: { commands: [command] },
      });
      const done = modelResponse([fakeModelMessage('done')]);
      const invoke = functionCall('work', { input: 'go' }, { callId: 'outer' });
      child.tools = [shell('child')];
      child.model = new ScriptedModel([modelResponse([local('child')]), done]);
      const parent = new Agent({
        name: 'parent',
        tools: [
          shell('parent'),
          child.asTool({ toolName: 'work', toolDescription: 'work' }),
        ],
        model: new ScriptedModel([
          modelResponse([local('parent'), invoke]),
          done,
        ]),
      });
      const entry = new Agent({
        name: 'entry',
        tools: [parent.asTool({ toolName: 'work', toolDescription: 'work' })],
        model: new ScriptedModel([
          modelResponse([
            functionCall('work', { input: 'go' }, { callId: 'entry' }),
          ]),
          done,
        ]),
      });
      const first = await runner.run(entry, 'go');
      const recipient = grant === 'child' ? child : parent;
      first.state.approve(
        first.interruptions.find((i) => i.agent === recipient)!,
        { alwaysApprove: true },
      );
      first.state.reject(
        first.interruptions.find((i) => i.agent !== recipient)!,
      );
      const result = await runner.run(
        entry,
        await RunState.fromString(entry, first.state.toString()),
      );
      expect(result.interruptions).toHaveLength(0);
      expect(calls).toEqual([grant]);
      expect(
        result.runContext.isToolApproved({
          toolName: 'shell',
          callId: 'later',
        }),
      ).toBe(true);
      const other = new Agent({
        name: 'other',
        tools: [shell('other')],
        model: new ScriptedModel([modelResponse([local('other')]), done]),
      });
      const later = await runner.run(other, 'go', {
        context: result.runContext,
      });
      expect(later.interruptions).toHaveLength(0);
      expect(calls).toEqual([grant, 'other']);
    },
  );

  it.each([false, true])(
    'stages a deferred delegate across consecutive session appends (stream %s)',
    async (stream) => {
      const { root: a, runner, context, calls } = approvalGraph();
      const { root: b, calls: other } = approvalGraph();
      b.name = 'second';
      b.model = callModel('act');
      let hold = false;
      const root = new Agent({
        name: 'parent',
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          a.asTool({
            toolName: 'one',
            toolDescription: 'work',
            needsApproval: async () => hold,
          }),
          b.asTool({ toolName: 'two', toolDescription: 'work' }),
        ],
        model: new ScriptedModel([
          modelResponse([
            functionCall('one', { input: 'go' }, { callId: 'one' }),
            functionCall('two', { input: 'go' }, { callId: 'two' }),
          ]),
        ]),
      });
      const session = new HistorySession();
      const first = await runner.run(root, 'go', { session });
      first.state.approve(
        first.interruptions.find((i) => i.agent === a)!,
        { alwaysApprove: true },
      );
      const restore = (saved: string) =>
        RunState.fromStringWithContext(root, saved, context);
      let state = await restore(first.state.toString());
      const resume = async () => {
        const result = stream
          ? await runner.run(root, state, { session, stream: true })
          : await runner.run(root, state, { session });
        if ('completed' in result) await result.completed;
        return result;
      };
      hold = true;
      const renewed = await resume();
      renewed.state.approve(
        renewed.interruptions.find((i) => i.name === 'one')!,
      );
      state = await restore(renewed.state.toString());
      const remaining = await resume();
      expect(remaining.interruptions.map((i) => i.agent)).toEqual([b]);
      state = await restore(remaining.state.toString());
      state.approve(state.getInterruptions()[0]);
      const completed = await resume();
      expect(completed.interruptions).toHaveLength(0);
      expect(calls).toEqual(['act']);
      expect(other).toEqual(['act']);
      expect(
        (await session.getItems()).flatMap((i) =>
          i.type === 'function_call_result' ? [i.callId] : [],
        ),
      ).toEqual(['one', 'two']);
    },
  );

  it.each([false, true])(
    'stages a deferred delegate through an ordinary relay (stream %s)',
    async (stream) => {
      const { root: leaf, runner, context, calls } = approvalGraph();
      let hold = false;
      const relay = new Agent({
        name: 'relay',
        toolUseBehavior: 'stop_on_first_tool',
        model: callModel('inner', { input: 'go' }),
        tools: [
          leaf.asTool({
            toolName: 'inner',
            toolDescription: 'work',
            needsApproval: async () => hold,
          }),
        ],
      });
      const root = new Agent({
        name: 'parent',
        handoffs: leaf.handoffs.splice(0),
        toolUseBehavior: 'stop_on_first_tool',
        model: callModel('outer', { input: 'go' }),
        tools: [relay.asTool({ toolName: 'outer', toolDescription: 'work' })],
      });
      const paused = await runner.run(root, 'go');
      paused.state.approve(paused.interruptions[0], { alwaysApprove: true });
      hold = true;
      const state = await RunState.fromStringWithContext(
        root,
        paused.state.toString(),
        context,
      );
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in result) await result.completed;
      expect(result.interruptions.map((item) => item.name)).toEqual(['inner']);
      expect(
        context.isToolApproved({ toolName: 'act', callId: 'future' }),
      ).toBeUndefined();
      expect(calls).toEqual([]);
    },
  );

  it.each([false, true])(
    'stages a deferred delegate across structured input and saves an unrelated local veto (stream %s)',
    async (stream) => {
      const { root: child, runner, calls } = approvalGraph();
      let hold = false;
      const viewed: (boolean | undefined)[] = [];
      const helper = new Agent({
        name: 'helper',
        model: callModel('ship'),
        toolUseBehavior: 'stop_on_first_tool',
        inputGuardrails: [
          {
            name: 'inspect',
            runInParallel: false,
            async execute({ context }) {
              viewed.push(
                context.isToolApproved({ toolName: 'act', callId: 'future' }),
              );
              return { tripwireTriggered: false, outputInfo: null };
            },
          },
        ],
        tools: [
          tool({
            name: 'ship',
            description: 'ship',
            parameters: z.object({}),
            async needsApproval(ctx) {
              await Promise.resolve();
              const allowed = ctx.isToolApproved({
                toolName: 'act',
                callId: 'act1',
              });
              viewed.push(allowed);
              return !allowed;
            },
            execute() {
              calls.push('ship');
              return 'done';
            },
          }),
        ],
      });
      const root = new Agent({
        name: 'parent',
        model: new ScriptedModel([
          modelResponse([
            {
              type: 'shell_call',
              callId: 'local',
              status: 'completed',
              action: { commands: ['local'] },
            },
            functionCall('check', { input: 'go' }, { callId: 'check' }),
            functionCall('route', { input: 'go' }, { callId: 'route' }),
          ]),
        ]),
        tools: [
          shellTool({
            needsApproval: async () => true,
            shell: {
              async run() {
                throw new Error('must not execute');
              },
            },
          }),
          helper.asTool({
            toolName: 'check',
            toolDescription: 'check',
            inputBuilder: () => 'go',
            needsApproval: true,
          }),
          child.asTool({
            toolName: 'route',
            toolDescription: 'work',
            needsApproval: async () => hold,
          }),
        ],
      });
      const first = await runner.run(root, 'go');
      for (const request of first.interruptions)
        if (request.name !== 'shell')
          first.state.approve(request, {
            alwaysApprove: request.name === 'act',
          });
      root.tools[0] = shellTool({
        needsApproval: async () => true,
        onApproval: async () => ({ approve: false, reason: 'denied' }),
        shell: {
          async run() {
            throw new Error('must not execute');
          },
        },
      });
      const state = await RunState.fromString(root, first.state.toString());
      hold = true;
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in result) await result.completed;
      expect(result.interruptions.map((item) => item.name).sort()).toEqual([
        'route',
        'ship',
      ]);
      expect(viewed).toEqual([undefined, undefined]);
      expect(calls).toEqual([]);
      const restored = await RunState.fromString(root, result.state.toString());
      expect(result.runContext.getRejectionMessage('shell', 'local')).toBe(
        'denied',
      );
      expect(restored._context.getRejectionMessage('shell', 'local')).toBe(
        'denied',
      );
    },
  );

  it.each([false, true])(
    'stages a deferred delegate and recovers a failed parent append (stream %s)',
    async (stream) => {
      for (const renew of [false, true]) {
        let hold = false;
        const { root: child, calls, runner } = approvalGraph();
        const root = new Agent({
          name: 'parent',
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            child.asTool({
              toolName: 'route',
              toolDescription: 'work',
              needsApproval: async () => hold,
            }),
          ],
          model: callModel('route', { input: 'work' }),
        });
        const session = new HistorySession();
        const paused = await runner.run(root, 'go', { session });
        paused.state.approve(paused.interruptions[0]);
        let state = await RunState.fromString(root, paused.state.toString());
        if (renew) {
          hold = true;
          const pausedAgain = stream
            ? await runner.run(root, state, { session, stream: true })
            : await runner.run(root, state, { session });
          if ('completed' in pausedAgain) await pausedAgain.completed;
          expect(pausedAgain.interruptions.map((item) => item.name)).toEqual([
            'route',
          ]);
          expect(calls).toEqual([]);
          hold = false;
          state = await RunState.fromString(root, pausedAgain.state.toString());
        }
        vi.spyOn(session, 'addItems').mockRejectedValueOnce(
          new Error('offline'),
        );
        const resume = async () => {
          if (stream)
            await (
              await runner.run(root, state, { session, stream: true })
            ).completed;
          else await runner.run(root, state, { session });
        };
        await expect(resume()).rejects.toThrow('offline');
        expect(calls).toEqual(['act']);
        const saved = state.toString();
        expect(JSON.parse(saved).pendingSessionWrite.phase).toBe(
          'append_ready',
        );
        const retry = await runner.run(
          root,
          await RunState.fromString(root, saved),
          { session },
        );
        expect(retry.finalOutput).toBe('done');
        expect(calls).toEqual(['act']);
      }
    },
  );

  it.each([false, true])(
    'stages a deferred delegate without sharing its local shell policy (stream %s)',
    async (stream) => {
      for (const timing of [
        'before',
        'same',
        'during',
        'parent',
        'allow',
        'deny',
      ]) {
        const standing = timing === 'allow' || timing === 'deny';
        const { root: child, runner, calls } = approvalGraph();
        const local = (callId: string) => ({
          type: 'shell_call' as const,
          callId,
          status: 'completed' as const,
          action: { commands: [callId] },
        });
        let held = false;
        let approve = () => {};
        const shell = (name: string) =>
          shellTool({
            needsApproval: async (ctx, _action, id) => {
              if (name === 'root' && held) {
                if (standing) return timing === 'allow';
                if (timing === 'during') approve();
                return !ctx.isToolApproved({
                  toolName: 'shell',
                  callId: id ?? 'root',
                });
              }
              return true;
            },
            shell: {
              async run() {
                calls.push(name);
                return { output: [] };
              },
            },
          });
        child.tools = [shell('child')];
        child.model = new ScriptedModel([
          modelResponse([local('child')]),
          modelResponse([fakeModelMessage('no')]),
        ]);
        const root = new Agent({
          name: 'parent',
          tools: [
            shell('root'),
            child.asTool({
              toolName: 'route',
              toolDescription: 'work',
              needsApproval: async () => held,
            }),
          ],
          model: new ScriptedModel([
            modelResponse([
              local('root'),
              ...(standing ? [local('peer')] : []),
              functionCall('route', { input: 'work' }, { callId: 'outer' }),
            ]),
            modelResponse([local('later')]),
            modelResponse([fakeModelMessage('done')]),
          ]),
        });
        const first = await runner.run(root, 'go', {
          context: new RunContext<unknown>({}),
        });
        const request = first.interruptions.find(
          (item) => item.agent === child,
        )!;
        held = timing !== 'parent';
        if (standing) {
          const rootRequest = first.interruptions.find(
            (item) => item.agent === root,
          )!;
          if (timing === 'allow')
            first.state.approve(rootRequest, { alwaysApprove: true });
          else
            first.state.reject(rootRequest, {
              alwaysReject: true,
              message: 'parent veto',
            });
        }
        if (held && (timing === 'before' || timing === 'same' || standing))
          first.state.approve(request, { alwaysApprove: true });
        if (!held) {
          first.state.approve(
            first.interruptions.find((item) => item.agent === root)!,
            { alwaysApprove: true },
          );
          first.state.reject(request);
        }
        const state =
          timing === 'same'
            ? await RunState.fromStringWithContext(
                root,
                first.state.toString(),
                first.runContext,
              )
            : await RunState.fromString(root, first.state.toString());
        approve = () =>
          state.approve(
            state.getInterruptions().find((item) => item.agent === child)!,
            { alwaysApprove: true },
          );
        const result = stream
          ? await runner.run(root, state, { stream: true })
          : await runner.run(root, state);
        if ('completed' in result) await result.completed;
        expect(calls).toEqual(
          held && timing !== 'allow' ? [] : ['root', 'root'],
        );
        expect(result.interruptions.map((item) => item.name).sort()).toEqual(
          standing ? ['route'] : held ? ['route', 'shell'] : [],
        );
        if (timing === 'deny')
          expect(result.runContext.getRejectionMessage('shell', 'peer')).toBe(
            'parent veto',
          );
      }
    },
  );

  it.each([false, true])(
    'checks caller decisions before preparing recovery for a failed append (stream %s)',
    async (stream) => {
      const { root, runner, context, calls } = approvalGraph();
      const session = new HistorySession();
      const paused = await runner.run(root, 'go', { session, context });
      const state = await RunState.fromStringWithContext(
        root,
        paused.state.toString(),
        context,
      );
      context.approveTool(state.getInterruptions()[0]);
      vi.spyOn(session, 'addItems').mockRejectedValue(
        new Error('store offline'),
      );
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true, session })
          ).completed;
        else await runner.run(root, state, { session });
      };
      await expect(resume()).rejects.toThrow();
      expect(calls).toEqual(['act']);
      expect(JSON.parse(state.toString()).pendingSessionWrite?.phase).toBe(
        'append_ready',
      );
    },
  );

  it.each([true, false])(
    'keeps a session-time veto across a prepared child and its next turn (stream %s)',
    async (stream) => {
      for (const nested of [true, false]) {
        const { root: child, runner, calls, context } = approvalGraph();
        child.toolUseBehavior = 'run_llm_again';
        child.model = new ScriptedModel([
          ...['orig', 'next'].map((callId) =>
            modelResponse({
              usage: new Usage(),
              output: [functionCall('act', {}, { callId })],
            }),
          ),
          modelResponse({
            usage: new Usage(),
            output: [fakeModelMessage('done')],
          }),
        ]);
        const session = new HistorySession();
        const root = new Agent({
          name: 'outer',
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            child.asTool({
              toolName: 'route',
              toolDescription: 'work',
              ...(nested && { runOptions: { session } }),
            }),
          ],
          model: callModel('route', { input: 'work' }),
        });
        const options = nested ? {} : { session };
        const paused = await runner.run(root, 'go', options);
        paused.state.approve(paused.interruptions[0], { alwaysApprove: true });
        const state = await RunState.fromStringWithContext(
          root,
          paused.state.toString(),
          context,
        );
        const getId = session.getSessionId.bind(session);
        vi.spyOn(session, 'getSessionId').mockImplementationOnce(async () => {
          context.rejectTool(state.getInterruptions()[0], {
            alwaysReject: true,
            message: 'revoked',
          });
          return getId();
        });
        if (stream)
          await (
            await runner.run(root, state, { stream: true, ...options })
          ).completed;
        else await runner.run(root, state, options);
        expect(calls).toEqual([]);
        expect(
          context.isToolApproved({
            agent: child,
            toolName: 'act',
            callId: 'later',
          }),
        ).toBe(false);
      }
    },
  );

  it.each([false, true])(
    'keeps application context replacements from resumed tools (stream %s)',
    async (stream) => {
      for (const mode of ['direct', 'nested', 'shared', 'caller']) {
        const { root: child, runner, calls } = approvalGraph();
        const context = new RunContext<unknown>({ stage: 'draft' });
        child.model = new ScriptedModel(
          ['write', 'read'].map((name) =>
            modelResponse({
              usage: new Usage(),
              output: [functionCall(name, {}, { callId: name })],
            }),
          ),
        );
        child.toolUseBehavior = { stopAtToolNames: ['read'] };
        child.tools = ['write', 'read'].map((name) =>
          tool({
            name,
            description: name,
            parameters: z.object({}),
            needsApproval: name === 'write',
            execute(_, ctx) {
              if (name === 'write') {
                if (mode === 'caller') context.context = { stage: 'ready' };
                else ctx!.context = { stage: 'ready' };
              }
              const stage = (ctx!.context as { stage: string }).stage;
              calls.push(stage);
              return stage;
            },
          }),
        );
        const root =
          mode === 'direct' || mode === 'caller'
            ? child
            : new Agent({
                name: 'outer',
                model: callModel('route', { input: 'go' }),
                toolUseBehavior: 'stop_on_first_tool',
                tools: [
                  child.asTool({
                    toolName: 'route',
                    toolDescription: 'work',
                    runOptions: { context },
                  }),
                ],
              });
        const paused = await runner.run(
          root,
          'go',
          mode === 'shared' ? { context } : {},
        );
        const saved = paused.state.toString();
        const state =
          mode === 'nested'
            ? await RunState.fromString(root, saved)
            : await RunState.fromStringWithContext(root, saved, context);
        state.approve(state.getInterruptions()[0]);
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
        expect(calls, mode).toEqual(['ready', 'ready']);
        expect(context.context, mode).toEqual({ stage: 'ready' });
      }
    },
  );

  it.each([false, true])(
    'keeps newer decisions when a child shares the explicit caller (structured=%s)',
    async (structured) => {
      for (const stream of [false, true]) {
        const { root: child, runner, context, calls } = approvalGraph();
        const options = {
          toolName: 'route',
          toolDescription: 'work',
          runOptions: { context },
        };
        const route = structured
          ? child.asTool({
              ...options,
              parameters: z.object({ input: z.string() }),
            })
          : child.asTool(options);
        const root = new Agent({
          name: 'outer',
          model: callModel('route', { input: 'go' }),
          toolUseBehavior: 'stop_on_first_tool',
          tools: [route],
        });
        const paused = await runner.run(root, 'go', { context });
        paused.state.approve(paused.interruptions[0], { alwaysApprove: true });
        const state = await RunState.fromStringWithContext(
          root,
          paused.state.toString(),
          context,
        );
        state.reject(state.getInterruptions()[0], { message: 'cancelled' });
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
        expect(calls).toEqual([]);
        expect(
          context.isToolApproved({
            agent: child,
            toolName: 'act',
            callId: 'act1',
          }),
        ).toBe(false);
      }
    },
  );

  it.each([false, true])(
    'reads the live caller veto after awaiting approval policy (stream %s)',
    async (stream) => {
      const { root, runner, context, calls } = approvalGraph();
      const veto = vi.fn<() => void>();
      root.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          async needsApproval() {
            veto();
            return true;
          },
          execute() {
            calls.push('act');
            return 'done';
          },
        }),
      ];
      const paused = await runner.run(root, 'go');
      paused.state.approve(paused.interruptions[0], { alwaysApprove: true });
      const state = await RunState.fromStringWithContext(
        root,
        paused.state.toString(),
        context,
      );
      const item = state.getInterruptions()[0];
      veto.mockImplementationOnce(() =>
        context.rejectTool(item, { message: 'withdrawn', alwaysReject: true }),
      );
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(calls).toEqual([]);
      expect(
        context.isToolApproved({
          agent: root,
          toolName: 'act',
          callId: 'act1',
        }),
      ).toBe(false);
    },
  );

  it.each([false, true])(
    'preserves a hosted MCP caller denial during partial resume (stream %s)',
    async (stream) => {
      const { root, runner, context, calls } = approvalGraph();
      const denied = new WeakSet<object>([context]);
      const setup = {
        serverLabel: 'docs',
        serverUrl: 'https://example.invalid',
        requireApproval: { always: { toolNames: ['publish'] } },
      };
      root.toolUseBehavior = 'run_llm_again';
      const model = new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [
            functionCall('act', {}, { callId: 'act' }),
            {
              type: 'hosted_tool_call',
              id: 'req1',
              name: 'mcp_approval_request',
              status: 'completed',
              providerData: {
                type: 'mcp_approval_request',
                id: 'req1',
                server_label: 'docs',
                name: 'publish',
                arguments: '{}',
              },
            },
          ],
        }),
        modelResponse({
          usage: new Usage(),
          output: [fakeModelMessage('done')],
        }),
      ]);
      root.model = model;
      root.tools.push(hostedMcpTool(setup));
      const first = await runner.run(root, 'go');
      const saved = first.state.toString();
      root.tools[1] = hostedMcpTool({
        ...setup,
        async onApproval(ctx: RunContext) {
          return { approve: !denied.has(ctx) };
        },
      });
      const state = await RunState.fromStringWithContext(root, saved, context);
      state.approve(
        state.getInterruptions().find((item) => item.name === 'act')!,
      );
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in result) await result.completed;
      expect(calls).toEqual(['act']);
      expect(model.calls[1]?.request.input).toContainEqual(
        expect.objectContaining({
          name: 'mcp_approval_response',
          providerData: expect.objectContaining({ approve: false }),
        }),
      );
    },
  );

  it.each([false, true])(
    'checks the original caller guardrail before starting an approved child (stream %s)',
    async (stream) => {
      const { root, runner, context } = approvalGraph();
      const denied = new WeakSet<object>([context]);
      const seen: unknown[] = [];
      const model = new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [fakeModelMessage('done')],
        }),
      ]);
      const child = new Agent({
        name: 'child',
        model,
        inputGuardrails: [
          {
            name: 'block',
            runInParallel: false,
            async execute({ context: ctx }) {
              seen.push(ctx);
              return { tripwireTriggered: denied.has(ctx), outputInfo: null };
            },
          },
        ],
      });
      root.tools = [
        child.asTool({
          toolName: 'delegate',
          toolDescription: 'work',
          needsApproval: true,
        }),
      ];
      root.model = new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [
            functionCall('delegate', { input: 'work' }, { callId: 'outer' }),
          ],
        }),
      ]);
      const first = await runner.run(root, 'go');
      const state = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        context,
      );
      state.approve(state.getInterruptions()[0]);
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in result) await result.completed;
      expect(model.calls).toHaveLength(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(context);
    },
  );

  it.each([false, true])(
    'keeps caller redaction rules in an approved child result (stream %s)',
    async (stream) => {
      const { root, runner, context } = approvalGraph();
      const labels = new WeakMap<object, string>([[context, 'redacted']]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const child = new Agent({
        name: 'child',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [fakeModelMessage('private result')],
          }),
        ]),
      });
      root.tools = [
        child.asTool({
          toolName: 'delegate',
          toolDescription: 'work',
          needsApproval: true,
          runOptions: { context },
          async customOutputExtractor(result) {
            if (stream) await gate;
            return labels.get(result.runContext) ?? String(result.finalOutput);
          },
        }),
      ];
      root.model = new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [
            functionCall('delegate', { input: 'work' }, { callId: 'outer' }),
          ],
        }),
      ]);
      const first = await runner.run(root, 'go', { context });
      const state = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        context,
      );
      state.approve(state.getInterruptions()[0]);
      const result = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      const initialContext = result.runContext;
      release();
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('redacted');
      expect(initialContext).toBe(context);
      expect(result.runContext).toBe(context);
    },
  );

  it.each([false, true])(
    'forks live caller permissions and isolates child input (stream %s)',
    async (stream) => {
      class Caller extends RunContext<object> {
        blocked = false;
        protected override _createFork() {
          const fork = new Caller(this.context);
          fork.blocked = this.blocked;
          return fork;
        }
      }

      for (const structured of [true, false]) {
        const { root, runner } = approvalGraph();
        const context = new Caller({});
        const model = new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [fakeModelMessage('done')],
          }),
        ]);
        const inputs: unknown[] = [];
        const child = new Agent({
          name: 'child',
          model,
          inputGuardrails: [
            {
              name: 'check permission',
              runInParallel: false,
              async execute({ context: fork }) {
                inputs.push(fork.toolInput);
                return {
                  tripwireTriggered: fork instanceof Caller && fork.blocked,
                  outputInfo: null,
                };
              },
            },
          ],
        });
        root.tools = [
          child.asTool({
            toolName: 'delegate',
            toolDescription: 'work',
            needsApproval: true,
            ...(structured ? { inputBuilder: () => 'work' } : {}),
            customOutputExtractor: (result) =>
              result.runContext.toolInput === undefined ? 'empty' : 'leaked',
          }),
        ];
        root.model = new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall('delegate', { input: 'work' }, { callId: 'outer' }),
            ],
          }),
        ]);
        const first = await runner.run(root, 'go', { context });
        const state = await RunState.fromStringWithContext(
          root,
          first.state.toString(),
          context,
        );
        state.approve(state.getInterruptions()[0]);
        context.blocked = structured;
        root.on('agent_tool_start', (ctx) => {
          ctx.toolInput = { stage: 'parent' };
        });
        const result = stream
          ? await runner.run(root, state, { stream: true })
          : await runner.run(root, state);
        if ('completed' in result) await result.completed;
        expect(model.calls).toHaveLength(structured ? 0 : 1);
        expect(inputs).toEqual([structured ? { input: 'work' } : undefined]);
        expect(context.toolInput).toEqual({ stage: 'parent' });
        if (!structured) expect(result.finalOutput).toBe('empty');
      }
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const)(
    'checks the child caller before approved sibling effects (stream %s, structured %s)',
    async (stream, structured) => {
      const { root: template, context, calls } = approvalGraph();
      const denied = new WeakSet<object>();
      let refresh = false;
      class History extends HistorySession {
        override async getSessionId() {
          if (refresh) context.usage = new Usage({ requests: 100 });
          return super.getSessionId();
        }
      }
      const session = new History();
      class Actions extends Capability {
        type = 'actions';
        tools() {
          return [
            tool({
              name: 'check',
              description: 'check',
              parameters: z.object({}),
              needsApproval: true,
              isEnabled: ({ runContext }) =>
                !denied.has(runContext) && runContext.usage.requests < 100,
              execute() {
                calls.push('child');
                return 'ok';
              },
            }),
          ];
        }
      }
      const child = new SandboxAgent({
        name: 'child',
        model: callModel('check'),
        capabilities: [new Actions()],
        handoffs: template.handoffs,
        toolUseBehavior: 'stop_on_first_tool',
      });
      const childOptions = {
        toolName: 'child',
        toolDescription: 'work',
        runOptions: {
          context,
          sandbox: { session: scriptedSandboxSession() },
        },
      };
      const root = new Agent({
        name: 'parent',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall('act', {}, { callId: 'act' }),
              functionCall('child', { input: 'go' }, { callId: 'child' }),
            ],
          }),
        ]),
        tools: [
          ...template.tools,
          structured
            ? child.asTool({
                ...childOptions,
                parameters: z.object({ input: z.string() }),
              })
            : child.asTool(childOptions),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go', { session });
      const state = await RunState.fromString(root, first.state.toString());
      for (const item of state.getInterruptions()) state.approve(item);
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true, session })
          ).completed;
        else await runner.run(root, state, { session });
      };
      if (structured) refresh = true;
      else denied.add(context);
      await expect(resume()).rejects.toThrow(/not found|disabled/);
      expect(calls).toEqual([]);
      expect(() => state.toString()).not.toThrow();
      denied.delete(context);
      refresh = false;
      context.usage = new Usage();
      await resume();
      expect(calls).toEqual(['act', 'child']);
    },
  );

  it.each([false, true])(
    'keeps approvals private across callers sharing application data (stream %s)',
    async (stream) => {
      for (const contextStrategy of ['merge', 'replace'] as const) {
        const { root: template, runner } = approvalGraph();
        const data = {};
        const owner = new RunContext(data);
        const other = new RunContext(data);
        const runOptions = { context: owner };
        const calls: string[] = [];
        const child = new Agent({
          name: 'child',
          model: new ScriptedModel(
            ['pending', 'other'].map((callId) =>
              modelResponse({
                output: [functionCall('act', {}, { callId })],
                usage: new Usage(),
              }),
            ),
          ),
          handoffs: template.handoffs,
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            tool({
              name: 'act',
              description: 'work',
              parameters: z.object({}),
              needsApproval: true,
              execute() {
                calls.push('act');
                return 'done';
              },
            }),
          ],
        });
        const root = new Agent({
          name: 'parent',
          model: callModel('work', { input: 'go' }),
          tools: [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              runOptions,
              resumeState: { contextStrategy },
            }),
          ],
          toolUseBehavior: 'stop_on_first_tool',
        });
        const first = await runner.run(root, 'go');
        const state = await RunState.fromString(root, first.state.toString());
        const separate = await runner.run(child, 'another', { context: owner });
        separate.state.approve(separate.interruptions[0], {
          alwaysApprove: true,
        });
        const query = { agent: child, toolName: 'act', callId: 'future' };
        expect(owner.isToolApproved(query)).toBe(true);
        root.on('agent_tool_start', () => {
          runOptions.context = other;
        });
        const resume = async () => {
          if (stream)
            await (
              await runner.run(root, state, { stream: true })
            ).completed;
          else await runner.run(root, state);
        };
        await expect(resume()).rejects.toThrow(/context changed/);
        expect(calls).toEqual([]);
        expect(other.isToolApproved(query)).toBeUndefined();
        expect(owner.isToolApproved(query)).toBe(true);
      }
    },
  );

  it.each([false, true])(
    'refreshes the child caller after the parent hook (stream %s)',
    async (stream) => {
      for (const phase of ['plain', 'hook', 'builder']) {
        const { root: child, runner } = approvalGraph();
        const seen: unknown[] = [];
        child.tools = [
          tool({
            name: 'act',
            description: 'work',
            parameters: z.object({}),
            needsApproval: true,
            isEnabled: ({ runContext }) => runContext.usage.requests < 100,
            execute(_, ctx) {
              seen.push(ctx?.toolInput);
              return 'ok';
            },
          }),
        ];
        const context = new RunContext({});
        let resuming = false;
        const root = new Agent({
          name: 'parent',
          model: callModel('child', { input: 'go' }),
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            child.asTool({
              toolName: 'child',
              toolDescription: 'work',
              runOptions: { context },
              ...(phase === 'plain'
                ? {}
                : {
                    inputBuilder: () => {
                      if (resuming && phase === 'builder')
                        context.usage = new Usage({ requests: 100 });
                      return 'go';
                    },
                  }),
              customOutputExtractor: (result) =>
                result.runContext.toolInput === undefined ? 'empty' : 'leaked',
            }),
          ],
        });
        const first = await runner.run(root, 'go');
        const state = await RunState.fromString(root, first.state.toString());
        state.approve(state.getInterruptions()[0]);
        resuming = true;
        root.on('agent_tool_start', () => {
          context.toolInput = { stage: 'outer' };
          if (phase === 'hook') context.usage = new Usage({ requests: 100 });
        });
        const resume = async () => {
          const result = stream
            ? await runner.run(root, state, { stream: true })
            : await runner.run(root, state);
          if ('completed' in result) await result.completed;
          return result.finalOutput;
        };
        if (phase === 'plain') {
          expect(await resume()).toBe('empty');
          expect(seen).toEqual([undefined]);
        } else {
          await expect(resume()).rejects.toThrow(/disabled|not found/);
          expect(seen).toEqual([]);
        }
      }
    },
  );

  it.each([false, true])(
    'uses the caller for partial approval policies (stream %s)',
    async (stream) => {
      const { root, context, calls, runner } = approvalGraph();
      const needsApproval = async (ctx: unknown) => ctx === context;
      root.model = new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [
            functionCall('act', {}, { callId: 'act' }),
            functionCall('write', {}, { callId: 'write' }),
            {
              type: 'shell_call',
              callId: 'shell',
              status: 'completed',
              action: { commands: ['demo'] },
            },
            {
              type: 'apply_patch_call',
              callId: 'editor',
              status: 'completed',
              operation: { type: 'delete_file', path: 'demo' },
            },
          ],
        }),
      ]);
      root.tools.push(
        tool({
          name: 'write',
          description: 'write',
          parameters: z.object({}),
          needsApproval,
          execute() {
            calls.push('write');
            return 'done';
          },
        }),
        shellTool({
          needsApproval,
          shell: {
            async run() {
              calls.push('shell');
              return { output: [] };
            },
          },
        }),
        applyPatchTool({
          needsApproval,
          editor: {
            async deleteFile() {
              calls.push('editor');
            },
            async updateFile() {},
            async createFile() {},
          },
        }),
      );
      const first = await runner.run(root, 'go', { context });
      const state = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        context,
      );
      expect(state.getInterruptions()).toHaveLength(4);
      state.approve(
        state.getInterruptions().find((item) => item.name === 'act')!,
      );
      const next = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in next) await next.completed;
      expect(calls).toEqual(['act']);
      expect(next.interruptions).toHaveLength(3);
    },
  );

  it.each([false, true])(
    'keeps saved tool input through enablement and execution (stream %s)',
    async (stream) => {
      const { root, runner, context, calls } = approvalGraph();
      const payload = new RunContext({});
      payload.toolInput = { team: 'west' };
      root.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          needsApproval: true,
          isEnabled: ({ runContext }) =>
            (runContext.toolInput as { team: string } | undefined)?.team ===
            'west',
          execute(_, ctx) {
            calls.push(
              (ctx?.toolInput as { team: string } | undefined)?.team ??
                'fallback',
            );
            return 'ok';
          },
        }),
      ];
      const first = await runner.run(root, 'go', { context: payload });
      const state = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        context,
      );
      state.approve(state.getInterruptions()[0]);
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(calls).toEqual(['west']);
    },
  );

  it.each([false, true])(
    'checks the entire child turn before starting devices (stream %s)',
    async (stream) => {
      const { root: template, runner, calls } = approvalGraph();
      const { events, computer } = trackedComputer();
      let allowed = true;
      let revoke = false;
      class Actions extends Capability {
        type = 'actions';
        tools() {
          return allowed
            ? [
                computer,
                shellTool({
                  needsApproval: async () => true,
                  shell: {
                    async run() {
                      calls.push('shell');
                      return { output: [] };
                    },
                  },
                }),
                applyPatchTool({
                  needsApproval: async () => true,
                  editor: {
                    async deleteFile() {
                      calls.push('edit');
                    },
                    async createFile() {},
                    async updateFile() {},
                  },
                }),
              ]
            : [];
        }
      }
      const child = new SandboxAgent({
        name: 'child',
        capabilities: [new Actions()],
        handoffs: template.handoffs,
        tools: template.tools,
        toolUseBehavior: { stopAtToolNames: ['act'] },
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall('act', {}, { callId: 'act' }),
              {
                type: 'computer_call',
                callId: 'click',
                status: 'completed',
                actions: [{ type: 'click', x: 1, y: 1, button: 'left' }],
              },
              {
                type: 'apply_patch_call',
                callId: 'patch',
                status: 'completed',
                operation: { type: 'delete_file', path: 'demo' },
              },
              {
                type: 'shell_call',
                callId: 'shell',
                status: 'completed',
                action: { commands: ['demo'] },
              },
            ],
          }),
        ]),
      });
      const root = new Agent({
        name: 'parent',
        model: callModel('work', { input: 'go' }),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: { sandbox: { session: scriptedSandboxSession() } },
            inputBuilder() {
              if (revoke) allowed = false;
              return 'go';
            },
          }),
        ],
      });
      const first = await runner.run(root, 'go');
      const state = await RunState.fromString(root, first.state.toString());
      for (const item of state.getInterruptions()) state.approve(item);
      revoke = true;
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      const before = [...events];
      await expect(resume()).rejects.toThrow(/not found|disabled/);
      expect(calls).toEqual([]);
      expect(events).toEqual(before);
      revoke = false;
      allowed = true;
      await resume();
      expect(calls.sort()).toEqual(['act', 'edit', 'shell']);
      expect(events.filter((e) => e.startsWith('click'))).toHaveLength(1);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      [false, true].map((migrate) => ({ stream, migrate })),
    ),
  )(
    'shows one computer approval through both aliases (stream $stream, migrate $migrate)',
    async ({ stream, migrate }) => {
      const { root, runner } = approvalGraph();
      const caller = new RunContext({});
      const seen: unknown[] = [];
      class Device extends FakeComputer {
        override async click(
          _x: number,
          _y: number,
          _button: unknown,
          context?: RunContext,
        ) {
          expect(context).toBe(caller);
          for (const toolName of ['computer', 'computer_use_preview']) {
            seen.push(
              context?.isToolApproved({ toolName, callId: 'click' }),
              context?.getRejectionMessage(toolName, 'click'),
            );
          }
        }
      }
      const computer = new Device();
      root.tools = [computerTool({ computer, needsApproval: true })];
      root.toolUseBehavior = 'run_llm_again';
      root.model = new ScriptedModel([
        modelResponse([
          {
            type: 'computer_call',
            callId: 'click',
            status: 'completed',
            actions: [{ type: 'click', x: 1, y: 1, button: 'left' }],
          },
        ]),
        modelResponse([fakeModelMessage('done')]),
      ]);
      const pause = await runner.run(root, 'go');
      const saved = pause.state.toString();
      if (migrate)
        root.tools = [
          computerTool({ name: 'computer', computer, needsApproval: true }),
        ];
      const state = await RunState.fromStringWithContext(root, saved, caller);
      state.reject(state.getInterruptions()[0], {
        alwaysReject: true,
        message: 'denied',
      });
      state.approve(state.getInterruptions()[0]);
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(seen).toEqual([true, undefined, true, undefined]);
    },
  );

  function trackedComputer() {
    const events: string[] = [];
    let count = 0;
    class Device extends FakeComputer {
      readonly id = ++count;
      override async click() {
        events.push('click' + this.id);
      }
    }
    const computer = computerTool<unknown, Device>({
      needsApproval: true,
      computer: {
        async create() {
          const device = new Device();
          events.push('create' + device.id);
          return device;
        },
        async dispose({ computer }) {
          events.push('dispose' + computer.id);
        },
      },
    });
    return { events, computer };
  }

  it.each(
    [false, true].flatMap((stream) =>
      [false, true].map((browser) => ({ stream, browser })),
    ),
  )(
    'keeps the original computer and caller subclass on resume (stream $stream, browser $browser)',
    async ({ stream, browser }) => {
      if (browser) {
        const mock = vi
          .spyOn(shims, 'isBrowserEnvironment')
          .mockReturnValue(true);
        onTestFinished(() => {
          mock.mockRestore();
        });
      }
      const { root, runner } = approvalGraph();
      class Caller extends RunContext<unknown> {
        marker = 'initial';
      }
      const context = new Caller({});
      const { events, computer } = trackedComputer();
      const seen: unknown[] = [];
      root.tools = [
        computer,
        tool({
          name: 'check',
          description: 'check',
          parameters: z.object({}),
          needsApproval: true,
          execute(_, ctx) {
            seen.push(ctx);
            if (ctx instanceof Caller) ctx.marker = 'executed';
            return 'ok';
          },
        }),
      ];
      root.toolUseBehavior = 'run_llm_again';
      root.model = new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [
            functionCall('check', {}, { callId: 'gate' }),
            {
              type: 'computer_call',
              callId: 'click',
              status: 'completed',
              actions: [{ type: 'click', x: 1, y: 1, button: 'left' }],
            },
          ],
        }),
        modelResponse({
          usage: new Usage(),
          output: [fakeModelMessage('done')],
        }),
      ]);
      const pause = await runner.run(root, 'start', { context });
      const state = await RunState.fromStringWithContext(
        root,
        pause.state.toString(),
        context,
      );
      for (const item of state.getInterruptions()) state.approve(item);
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(events).toEqual(['create1', 'click1', 'dispose1']);
      expect(seen[0]).toBe(context);
      expect(context.marker).toBe('executed');
    },
  );

  it.each([false, true])(
    'does not allocate an unused computer on failed child preflight (stream %s)',
    async (stream) => {
      const { root: template, runner, context } = approvalGraph();
      const { events, computer } = trackedComputer();
      let enabled = true;
      class Actions extends Capability {
        type = 'actions';
        tools() {
          return enabled
            ? [
                tool({
                  name: 'check',
                  description: 'check',
                  parameters: z.object({}),
                  needsApproval: true,
                  execute: () => 'ok',
                }),
              ]
            : [];
        }
      }
      const child = new SandboxAgent({
        name: 'child',
        model: callModel('check'),
        tools: [computer],
        capabilities: [new Actions()],
        handoffs: template.handoffs,
        toolUseBehavior: 'stop_on_first_tool',
      });
      const root = new Agent({
        name: 'root',
        model: callModel('child', { input: 'go' }),
        tools: [
          child.asTool({
            toolName: 'child',
            toolDescription: 'go',
            runOptions: { sandbox: { session: new MemorySession() } },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const pause = await runner.run(root, 'go', { context });
      const state = await RunState.fromStringWithContext(
        root,
        pause.state.toString(),
        context,
      );
      for (const item of state.getInterruptions()) state.approve(item);
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      enabled = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(resume()).rejects.toThrow('Tool check not found');
        expect(events).toEqual(['create1']);
      }
      enabled = true;
      await resume();
      expect(events).toEqual(['create1', 'dispose1']);
    },
  );

  function mcpApprovalGraph() {
    const { root, runner, context } = approvalGraph();
    root.model = callModel('lookup');
    const call = vi.fn(async () => [{ type: 'text' as const, text: 'done' }]);
    root.mcpServers = [
      {
        name: 'local',
        cacheToolsList: true,
        toolFilter: undefined,
        async connect() {},
        async close() {},
        async invalidateToolsCache() {},
        async listTools() {
          return [
            {
              name: 'lookup',
              inputSchema: {
                type: 'object' as const,
                properties: {},
                required: [],
                additionalProperties: false,
              },
            },
          ];
        },
        callTool: call,
      },
    ];
    root.mcpConfig = { toolNeedsApproval: true };
    return { root, runner, context, call };
  }

  it.each([false, true])(
    'retains a second MCP request issued on the caller between restore and resume (stream %s)',
    async (stream) => {
      const { root, runner, context } = approvalGraph();
      const { root: directory, call } = mcpApprovalGraph();
      const paused = await runner.run(root, 'go');
      const state = await RunState.fromStringWithContext(
        root,
        paused.state.toString(),
        context,
      );
      state.approve(state.getInterruptions()[0]);
      const pending = await runner.run(directory, 'lookup', { context });
      const request = pending.interruptions[0];
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(call).not.toHaveBeenCalled();
      pending.state.approve(request);
      const done = await runner.run(directory, pending.state);
      expect(done.interruptions).toHaveLength(0);
      expect(call).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    'preserves a parallel MCP request across child publication and save (stream %s)',
    async (stream) => {
      const { root: left, runner } = approvalGraph();
      const { root: right, call } = mcpApprovalGraph();
      right.name = 'directory';
      right.handoffs = [];
      let start!: () => void;
      let release!: () => void;
      const started = new Promise<void>((r) => (start = r));
      const resumeAllowed = new Promise<void>((r) => (release = r));
      left.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          needsApproval: true,
          async execute() {
            start();
            await resumeAllowed;
            return 'ok';
          },
        }),
      ];
      const root = new Agent({
        name: 'outer',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: ['left', 'right'].map((callId) =>
              functionCall(callId, { input: 'start' }, { callId }),
            ),
          }),
        ]),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          left.asTool({ toolName: 'left', toolDescription: 'work' }),
          right.asTool({
            toolName: 'right',
            toolDescription: 'work',
            needsApproval: true,
            async inputBuilder() {
              await started;
              return 'go';
            },
          }),
        ],
      });
      const first = await runner.run(root, 'go');
      const state = await RunState.fromString(root, first.state.toString());
      for (const item of state.getInterruptions()) state.approve(item);
      // Publish the left child only after the right child has paused.
      runner.on('agent_tool_end', () => release());
      const next = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in next) await next.completed;
      expect(next.interruptions).toHaveLength(1);
      const restored = await RunState.fromString(root, next.state.toString());
      restored.approve(restored.getInterruptions()[0]);
      await runner.run(root, restored);
      expect(call).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['fresh', 'repeat', 'missing'])(
    'recognizes the restored MCP binding on the caller (%s)',
    async (mode) => {
      const { root, runner, context, call } = mcpApprovalGraph();
      const first = await runner.run(
        root,
        'start',
        mode === 'fresh' ? {} : { context },
      );
      if (mode === 'missing') {
        root.mcpServers = [];
        for (const stream of [false, true]) {
          const missing = await RunState.fromString(
            root,
            first.state.toString(),
          );
          missing.reject(missing.getInterruptions()[0], {
            message: 'declined',
          });
          const result = stream
            ? await runner.run(root, missing, { stream: true })
            : await runner.run(root, missing);
          if ('completed' in result) await result.completed;
          expect(JSON.stringify(result.newItems)).toContain('declined');
        }
        expect(call).not.toHaveBeenCalled();
        return;
      }
      if (mode === 'repeat') context.approveTool(first.interruptions[0]);
      const restored = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        context,
      );
      const item = restored.getInterruptions()[0];
      if (mode === 'repeat') restored.reject(item);
      context.approveTool(item);
      const done = await runner.run(root, restored);
      expect(done.interruptions).toHaveLength(0);
      expect(call).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the caller context unchanged when ownership changes during restore', async () => {
    let ready!: () => void;
    let proceed!: () => void;
    let wait = false;
    const reached = new Promise<void>((resolve) => (ready = resolve));
    const paused = new Promise<void>((resolve) => (proceed = resolve));
    const paths = ['east', 'west'].map(
      (side) =>
        new Agent({
          name: 'gateway',
          model: new ScriptedModel([
            modelResponse({
              output: [fakeModelMessage(side)],
              usage: new Usage(),
            }),
          ]),
          handoffs: [
            handoff(
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
              { toolNameOverride: 'child' },
            ),
          ],
        }),
    );
    const tools = () =>
      paths.map((path, i) =>
        path.asTool({
          toolName: i ? 'other' : 'dispatch',
          toolDescription: 'route',
          needsApproval: true,
          isEnabled: async () => {
            if (wait) {
              ready();
              await paused;
            }
            return true;
          },
        }),
      );
    const root = new Agent({
      name: 'root',
      tools: tools(),
      toolUseBehavior: 'stop_on_first_tool',
      model: new ScriptedModel(
        ['initial', 'again'].map((callId) =>
          modelResponse({
            output: [functionCall('dispatch', { input: 'go' }, { callId })],
            usage: new Usage(),
          }),
        ),
      ),
    });
    const runner = new Runner({ tracingDisabled: true });
    const original = await runner.run(root, 'go');
    original.state.approve(original.interruptions[0], { alwaysApprove: true });
    const saved = original.state.toString();
    const context = new RunContext({});
    wait = true;
    const restore = RunState.fromStringWithContext(root, saved, context);
    await reached;
    paths.reverse();
    root.tools = tools();
    proceed();
    await expect(restore).rejects.toThrow(
      'Cannot reassign a sandbox memory worker',
    );
    const retry = await runner.run(root, 'again', { context });
    expect(retry.interruptions).toHaveLength(1);
  });

  it.each(['input', 'discovery', 'session'] as const)(
    'checks child ownership before publishing a nested context or sibling effects (%s)',
    async (mode) => {
      for (const stream of [false, true]) {
        const context = new RunContext({});
        const events: string[] = [];
        let change = false;
        const worker = () =>
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          });
        const east = worker(),
          west = worker();
        const routes = (a: typeof east, b: typeof east) => [
          handoff(a, { toolNameOverride: 'east' }),
          handoff(b, { toolNameOverride: 'west' }),
        ];
        const swap = () => {
          if (change) first.handoffs = routes(west, east);
        };
        const gate = (name: string) =>
          tool({
            name,
            description: name,
            parameters: z.object({}),
            needsApproval: true,
            isEnabled: async () => {
              if (name === 'two' && mode === 'discovery') swap();
              return true;
            },
            execute() {
              events.push(name);
              return name;
            },
          });
        const config = {
          name: 'first',
          model: new ScriptedModel(
            ['original', 'fresh'].map((callId) =>
              modelResponse({
                usage: new Usage(),
                output: [functionCall('one', {}, { callId })],
              }),
            ),
          ),
          handoffs: routes(east, west),
          tools: [gate('one')],
          toolUseBehavior: 'stop_on_first_tool' as const,
        };
        const first =
          mode === 'session'
            ? new SandboxAgent({ ...config, capabilities: [] })
            : new Agent(config);
        const second = new Agent({
          name: 'second',
          model: callModel('two'),
          tools: [gate('two')],
          handoffs: routes(worker(), worker()),
          toolUseBehavior: 'stop_on_first_tool',
        });
        const calls =
          mode === 'input' ? ['first'] : ['effect', 'first', 'second'];
        const root = new Agent({
          name: 'root',
          model: new ScriptedModel([
            modelResponse({
              usage: new Usage(),
              output: calls.map((name) =>
                functionCall(name, name === 'effect' ? {} : { input: 'go' }, {
                  callId: name,
                }),
              ),
            }),
          ]),
          tools: [
            gate('effect'),
            first.asTool({
              toolName: 'first',
              toolDescription: 'first',
              runOptions: {
                context,
                ...(mode === 'session'
                  ? { sandbox: { session: new MemorySession() } }
                  : {}),
              },
              async inputBuilder() {
                if (mode === 'input') swap();
                return 'go';
              },
            }),
            second.asTool({ toolName: 'second', toolDescription: 'second' }),
          ],
          toolUseBehavior: 'stop_on_first_tool',
        });
        const runner = new Runner({
          tracingDisabled: true,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        });
        const session = new HistorySession();
        const getId = session.getSessionId.bind(session);
        session.getSessionId = async () => {
          if (mode === 'session') swap();
          return getId();
        };
        const initial = await runner.run(root, 'go', { session });
        const state = await RunState.fromString(root, initial.state.toString());
        for (const item of state.getInterruptions())
          state.approve(item, { alwaysApprove: mode === 'input' });
        const resume = async () => {
          if (!stream) return runner.run(root, state, { session });
          const result = await runner.run(root, state, {
            session,
            stream: true,
          });
          await result.completed;
          return result;
        };
        change = true;
        await expect(resume()).rejects.toThrow(
          /reassign a sandbox memory worker/,
        );
        expect(events).toEqual([]);
        change = false;
        if (mode === 'input') {
          const fresh = await runner.run(first, 'new', { context });
          expect(fresh.interruptions).toHaveLength(1);
          expect(events).toEqual([]);
        }
        first.handoffs = routes(east, west);
        expect((await resume()).interruptions).toHaveLength(0);
        expect(events).toEqual(
          mode === 'input' ? ['one'] : ['effect', 'one', 'two'],
        );
      }
    },
  );

  it('reserves a tool-only owner before assigning handoff workspace keys', async () => {
    const { client } = gatewayClient();
    const calls: string[] = [];
    const root = new Agent({
      name: 'root',
      model: callModel('second'),
      handoffs: ['first', 'second'].map((side) =>
        handoff(
          new SandboxAgent({
            name: 'worker',
            capabilities: [],
            model: callModel('check'),
            tools: [
              tool({
                name: 'check',
                description: 'check',
                parameters: z.object({}),
                needsApproval: true,
                execute() {
                  calls.push(side);
                  return side;
                },
              }),
            ],
            toolUseBehavior: 'stop_on_first_tool',
          }),
          { toolNameOverride: side },
        ),
      ),
      tools: ['worker_2', 'other'].map((name) =>
        new Agent({
          name,
          handoffs: [
            new SandboxAgent({
              name: 'note',
              capabilities: [memory({ read: false })],
            }),
          ],
        }).asTool({ toolName: name, toolDescription: 'work' }),
      ),
    });
    const runner = new Runner({ tracingDisabled: true, sandbox: { client } });
    const paused = await runner.run(root, 'start');
    expect(paused.interruptions).toHaveLength(1);
    paused.state.approve(paused.interruptions[0]);
    const restored = await RunState.fromString(root, paused.state.toString());
    await runner.run(root, restored);
    expect(calls).toEqual(['second']);
  });

  it('reserves locally unique inherited workspace keys against ordinal collisions', async () => {
    const { client, sessions } = gatewayClient();
    const target = new SandboxAgent({
      name: 'worker_2',
      model: callModel('exec_command', { cmd: 'pwd' }),
      capabilities: [
        memory({ read: false, store: new InMemoryMemoryStore() }),
        shell({
          configureTools: (tools) =>
            tools.map((t) => ({ ...t, needsApproval: async () => true })),
        }),
      ],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const gateway = new SandboxAgent({
      name: 'worker_2_2',
      model: callModel('work'),
      capabilities: [],
      handoffs: [handoff(target, { toolNameOverride: 'work' })],
    });
    const child = new Agent({
      name: 'router',
      model: callModel('gateway'),
      handoffs: [
        handoff(gateway, { toolNameOverride: 'gateway' }),
        handoff(target, { toolNameOverride: 'work' }),
        ...['left', 'right'].map((name) =>
          handoff(new SandboxAgent({ name: 'worker', capabilities: [] }), {
            toolNameOverride: name,
          }),
        ),
      ],
    });
    const root = new Agent({
      name: 'root',
      model: callModel('router', { input: 'go' }),
      toolUseBehavior: 'stop_on_first_tool',
      tools: [
        child.asTool({
          toolName: 'router',
          toolDescription: 'router',
          runOptions: { sandbox: { client } },
        }),
      ],
      handoffs: [
        new SandboxAgent({
          name: 'worker_2',
          capabilities: [memory({ read: false })],
        }),
      ],
    });
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new MemoryPhaseModelProvider(),
    });
    const paused = await runner.run(root, 'start');
    paused.state.approve(paused.interruptions[0]);
    const saved = paused.state.toString();
    child.handoffs.reverse();
    await runner.run(root, await RunState.fromString(root, saved));
    expect(sessions.map((s) => s.execCalls.map((x) => x.cmd))).toEqual([
      [],
      ['pwd'],
    ]);
  });

  it.each(
    [false, true].flatMap((stream) =>
      [false, true].map((builderFails) => ({ stream, builderFails })),
    ),
  )(
    'retains a deferred child checkpoint if its delegate disappears (stream $stream, builder fails $builderFails)',
    async ({ stream, builderFails }) => {
      let fail = false;
      const closed = vi.fn();
      const { client } = gatewayClient();
      const backend = {
        ...client,
        async resume() {
          return scriptedSandboxSession([
            {
              method: 'close',
              respond: () => {
                closed();
              },
            },
          ]);
        },
      };
      let enabled = true;
      const workers = ['east', 'west'].map(
        () =>
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          }),
      );
      class Dispatch extends Capability {
        readonly type = 'dispatch';
        override tools() {
          return enabled
            ? [
                workers[1].asTool({
                  toolName: 'delegate',
                  toolDescription: 'work',
                  needsApproval: true,
                }),
              ]
            : [];
        }
      }
      const child = new SandboxAgent({
        name: 'child',
        defaultManifest: new Manifest({ environment: { MODE: () => 'test' } }),
        model: callModel('delegate', { input: 'go' }),
        capabilities: [new Dispatch()],
        handoffs: workers.map((worker, i) =>
          handoff(worker, { toolNameOverride: i ? 'west' : 'east' }),
        ),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const root = new Agent({
        name: 'root',
        model: callModel('child', { input: 'go' }),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          child.asTool({
            toolName: 'child',
            toolDescription: 'child',
            inputBuilder: ({ params }) => {
              if (fail) throw Error('builder failed');
              return params.input;
            },
            runOptions: { sandbox: { client: backend } },
          }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const pause = await runner.run(root, 'start');
      pause.state.approve(pause.interruptions[0]);
      const state = await RunState.fromString(root, pause.state.toString());
      const resume = async () => {
        if (!stream) return runner.run(root, state);
        const result = await runner.run(root, state, { stream: true });
        await result.completed;
        return result;
      };
      enabled = false;
      await expect(resume()).rejects.toThrow(/Tool delegate not found/);
      expect(closed).not.toHaveBeenCalled();
      expect(
        Object.keys(JSON.parse(state.toString()).pendingAgentToolRuns),
      ).toHaveLength(1);
      enabled = true;
      fail = builderFails;
      if (!builderFails)
        state.reject(
          state.getInterruptions().find((item) => item.name === 'delegate')!,
        );
      const done = await resume();
      expect(done.interruptions).toHaveLength(0);
      expect(
        Object.keys(JSON.parse(done.state.toString()).pendingAgentToolRuns),
      ).toHaveLength(0);
      if (builderFails) expect(done.finalOutput).toMatch(/error/i);
      expect(closed).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [true, true],
    [false, true],
    [true, false],
    [false, false],
  ] as const)(
    'validates nested capability delegates before sibling actions (stream %s, owned %s)',
    async (stream, owned) => {
      const calls: string[] = [];
      const { client, sessions } = gatewayClient();
      const sandbox = owned ? { client } : { session: new MemorySession() };
      let selected = 1;
      let enabled = true;
      const targets = ['east', 'west'].map(
        (side) =>
          new Agent({
            name: 'router',
            model: callModel('act'),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'act',
                description: 'act',
                parameters: z.object({}),
                needsApproval: stream,
                execute() {
                  calls.push(side);
                  return side;
                },
              }),
            ],
            handoffs: [
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
            ],
          }),
      );
      class Dispatch extends Capability {
        readonly type = 'dispatch';
        readonly delegates = targets.map((agent) =>
          agent.asTool({
            toolName: 'delegate',
            isEnabled: () => enabled,
            toolDescription: 'work',
            needsApproval: !stream,
          }),
        );
        override tools() {
          // Cover a rebuilt wrapper and a public tool sharing the same
          // invocation with an independently namespaced capability.
          const delegate = owned
            ? targets[selected].asTool({
                toolName: 'delegate',
                isEnabled: () => enabled,
                toolDescription: 'work',
                needsApproval: !stream,
              })
            : this.delegates[selected];
          return toolNamespace({
            name: 'team',
            description: 'team',
            tools: [delegate],
          });
        }
      }
      const dispatch = new Dispatch();
      const child = new SandboxAgent({
        name: 'child',
        defaultManifest: owned
          ? new Manifest({ environment: { MODE: 'test' } })
          : undefined,
        capabilities: [dispatch],
        tools: owned ? [] : [dispatch.delegates[1]],
        model: new ScriptedModel([
          modelResponse({
            output: [
              functionCall(
                'delegate',
                { input: 'go' },
                { callId: 'delegate', namespace: 'team' },
              ),
            ],
            usage: new Usage(),
          }),
        ]),
        handoffs: targets.map((target, i) =>
          handoff(target, { toolNameOverride: i ? 'west' : 'east' }),
        ),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: [
              functionCall('effect', {}, { callId: 'effect' }),
              functionCall('child', { input: 'go' }, { callId: 'child' }),
            ],
            usage: new Usage(),
          }),
        ]),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          tool({
            name: 'effect',
            description: 'effect',
            needsApproval: true,
            parameters: z.object({}),
            execute() {
              calls.push('effect');
              return 'ok';
            },
          }),
          child.asTool({
            toolName: 'child',
            toolDescription: 'child',
            runOptions: { sandbox },
          }),
        ],
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const paused = await runner.run(root, 'go');
      expect(paused.interruptions).toHaveLength(2);
      const close = owned ? vi.spyOn(sessions[0], 'close') : undefined;
      for (const item of paused.interruptions) paused.state.approve(item);
      const state = await RunState.fromString(root, paused.state.toString());
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      selected = 0;
      await expect(resume()).rejects.toThrow('different agent tool target');
      expect(calls).toEqual([]);
      selected = 1;
      enabled = false;
      await expect(resume()).rejects.toThrow('delegate');
      expect(calls).toEqual([]);
      if (close) expect(close).not.toHaveBeenCalled();
      enabled = true;
      await resume();
      expect(calls).toEqual(['effect', 'west']);
      if (close) expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['local', 'docker', 'terminal'])(
    'remembers failed closes and drops released workspaces on retry (%s)',
    async (mode) => {
      const { client, sessions } = gatewayClient();
      let attempt = 0;
      const closed: number[] = [];
      const calls: string[] = [];
      const backend = {
        ...client,
        backendId: mode === 'docker' ? 'docker' : 'test',
        canReusePreservedOwnedSession() {
          return attempt !== 2;
        },
        async resume(state: SandboxSessionState) {
          if (state.worker === 1 && attempt === 1) throw Error('offline');
          const session = await client.create();
          const id = Number(session.state.worker);
          session.close = async () => {
            closed.push(id);
            if (attempt === 2 && mode !== 'terminal')
              throw Error('partial close');
          };
          return session;
        },
      };
      const worker = () =>
        new SandboxAgent({
          name: 'worker',
          capabilities: [memory({ read: false })],
        });
      const routes = ['go', 'other'].map((name) =>
        handoff(worker(), { toolNameOverride: name }),
      );
      const issue = new Agent({
        name: 'issue',
        handoffs: routes,
        model: callModel('hold'),
        tools: [
          tool({
            name: 'hold',
            description: 'hold',
            parameters: z.object({}),
            needsApproval: async () => {
              routes[1].toolName = 'go';
              return true;
            },
            execute: () => '',
          }),
        ],
      });
      const names = ['left', 'right'];
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: [
              ...(mode === 'terminal'
                ? [
                    functionCall('effect', {}, { callId: 'effect' }),
                    functionCall('issue', { input: 'go' }, { callId: 'issue' }),
                  ]
                : []),
              ...names.map((name) =>
                functionCall(name, { input: 'go' }, { callId: name }),
              ),
            ],
            usage: new Usage(),
          }),
        ]),
        tools: [
          tool({
            name: 'effect',
            description: 'effect',
            parameters: z.object({}),
            needsApproval: true,
            execute: () => {
              calls.push('effect');
              return 'ok';
            },
          }),
          issue.asTool({
            toolName: 'issue',
            toolDescription: 'issue',
            needsApproval: true,
          }),
          ...names.map((name) =>
            new SandboxAgent({
              name,
              model: callModel('gate'),
              capabilities: [],
              handoffs: [handoff(worker(), { toolNameOverride: 'work' })],
              tools: [
                tool({
                  name: 'gate',
                  description: 'gate',
                  needsApproval: true,
                  parameters: z.object({}),
                  execute: () => {
                    calls.push(name);
                    return name;
                  },
                }),
              ],
              toolUseBehavior: 'stop_on_first_tool',
            }).asTool({
              toolName: name,
              toolDescription: name,
              runOptions: { sandbox: { client: backend } },
            }),
          ),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const paused = await runner.run(root, 'go');
      for (const item of paused.interruptions) paused.state.approve(item);
      const state = await RunState.fromString(root, paused.state.toString());
      attempt = 1;
      await expect(runner.run(root, state)).rejects.toThrow(/offline/);
      expect(sessions).toHaveLength(3);
      attempt = 2;
      if (mode === 'terminal') {
        await expect(runner.run(root, state)).rejects.toThrow(
          /distinguish sandbox memory/,
        );
        expect(calls).toEqual(['effect']);
        expect(closed.sort()).toEqual([2, 3, 4]);
        return;
      }
      await expect(runner.run(root, state)).rejects.toThrow(
        /partial close|failed to close/i,
      );
      expect(calls).toEqual([]);
      const rejected = mode === 'docker' ? [2, 3] : [2];
      expect(closed).toEqual(rejected);
      attempt = 3;
      expect((await runner.run(root, state)).interruptions).toHaveLength(0);
      expect(calls).toEqual(names);
      // All rejected handles need another close. Only new handles may run.
      expect(sessions).toHaveLength(4 + rejected.length);
      expect(closed.slice(rejected.length).sort()).toEqual(
        sessions.slice(2).map((s) => s.state.worker),
      );
    },
  );

  it.each([false, true])(
    'keeps recreated workspaces through partial revalidation (fresh client=%s)',
    async (fresh) => {
      const { client, sessions } = gatewayClient();
      const calls: string[] = [];
      let offline = false;
      let partial = false;
      const backend = {
        ...client,
        canReusePreservedOwnedSession(state: SandboxSessionState) {
          if (partial && state.worker === 4)
            throw Error('transient validation failure');
          return true;
        },
        async resume(state: SandboxSessionState) {
          if (offline && state.worker === 2) throw Error('second offline');
          return Number(state.worker) < 2
            ? client.create()
            : client.resume(state);
        },
      };
      const names = ['left', 'right'];
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: names.map((name) =>
              functionCall(name, { input: 'go' }, { callId: name }),
            ),
            usage: new Usage(),
          }),
        ]),
        tools: names.map((name) => {
          const target = new SandboxAgent({
            name,
            capabilities: [],
            model: callModel('gate'),
            handoffs: [
              handoff(
                new SandboxAgent({
                  name: 'worker',
                  capabilities: [memory({ read: false })],
                }),
                { toolNameOverride: 'work' },
              ),
            ],
            tools: [
              tool({
                name: 'gate',
                description: 'gate',
                needsApproval: true,
                parameters: z.object({}),
                execute() {
                  calls.push(name);
                  return name;
                },
              }),
            ],
            toolUseBehavior: 'stop_on_first_tool',
          });
          const source =
            name === 'right'
              ? target
              : new SandboxAgent({
                  name: 'before',
                  capabilities: [],
                  model: callModel('pass'),
                  handoffs: [handoff(target, { toolNameOverride: 'pass' })],
                });
          return source.asTool({ toolName: name, toolDescription: name });
        }),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const paused = await runner.run(root, 'go', {
        sandbox: { client: backend },
      });
      for (const item of paused.interruptions) paused.state.approve(item);
      const state = await RunState.fromString(root, paused.state.toString());
      await sessions[0].close();
      await sessions[1].close();
      const run = () =>
        runner.run(root, state, {
          sandbox: { client: fresh ? { ...backend } : backend },
        });
      offline = true;
      await expect(run()).rejects.toThrow(/second offline/);
      expect(sessions).toHaveLength(5);
      const closes = sessions
        .slice(2)
        .map((session) => vi.spyOn(session, 'close'));
      offline = false;
      if (!fresh) {
        partial = true;
        await expect(run()).rejects.toThrow(/transient validation failure/);
        partial = false;
      }
      expect(calls).toEqual([]);
      expect((await run()).interruptions).toHaveLength(0);
      expect(calls).toEqual(names);
      expect(sessions).toHaveLength(5);
      for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves a mixed handoff on retry and closes only the new workspace', async () => {
    const { client, sessions } = gatewayClient();
    const create = client.create;
    const closes: ReturnType<typeof vi.spyOn>[] = [];
    let changed = false;
    const routes = ['east', 'west'].map((toolNameOverride) =>
      handoff(
        new SandboxAgent({
          name: 'worker',
          capabilities: [memory({ read: false })],
        }),
        { toolNameOverride },
      ),
    );
    const backend = {
      ...client,
      async create(args?: unknown) {
        const session = await create();
        closes.push(vi.spyOn(session, 'close'));
        if (
          args &&
          typeof args === 'object' &&
          'manifest' in args &&
          args.manifest instanceof Manifest
        ) {
          session.state.manifest = args.manifest;
        }
        if (changed) routes[1].toolName = 'changed';
        return session;
      },
      canPersistOwnedSessionState(state: SandboxSessionState) {
        return state.worker === 0;
      },
    };
    const last = new SandboxAgent({
      name: 'last',
      capabilities: [],
      defaultManifest: new Manifest({
        entries: {
          public: s3Mount({
            bucket: 'public',
            mountStrategy: inContainerMountStrategy(),
          }),
        },
      }),
      handoffs: routes,
      model: callModel('gate'),
      tools: [
        tool({
          name: 'gate',
          description: 'gate',
          parameters: z.object({}),
          needsApproval: true,
          execute: () => 'ok',
        }),
      ],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const first = new SandboxAgent({
      name: 'first',
      capabilities: [],
      handoffs: [handoff(last, { toolNameOverride: 'next' })],
      model: callModel('next'),
    });
    const root = new Agent({
      name: 'root',
      model: callModel('go', { input: 'go' }),
      toolUseBehavior: 'stop_on_first_tool',
      tools: [
        first.asTool({
          toolName: 'go',
          toolDescription: 'go',
          runOptions: { sandbox: { client: backend } },
        }),
      ],
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(root, 'go');
    paused.state.approve(paused.interruptions[0]);
    const state = await RunState.fromString(root, paused.state.toString());
    changed = true;
    await expect(runner.run(root, state)).rejects.toThrow(/reassign/);
    expect(sessions).toHaveLength(3);
    expect(closes[0]).not.toHaveBeenCalled();
    expect(closes[2]).toHaveBeenCalledTimes(1);
    changed = false;
    routes[1].toolName = 'west';
    expect((await runner.run(root, state)).finalOutput).toBe('ok');
    expect(closes[0]).toHaveBeenCalledTimes(1);
    expect(closes[3]).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'settles prepared sibling workspaces before dispatch and after errors (stream=%s)',
    async (stream) => {
      for (const mode of [
        'race',
        'revision',
        'live revision',
        'recreated',
        'reroute',
        'handled',
        'live handled',
        'dynamic failure',
        'terminal',
        'live terminal',
      ]) {
        const { client, sessions } = gatewayClient();
        const calls: string[] = [];
        const action = (name: string) =>
          tool({
            name,
            description: name,
            parameters: z.object({}),
            needsApproval: true,
            execute() {
              calls.push(name);
              return name;
            },
          });
        const worker = () =>
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          });
        const gateway = (name: string) =>
          new SandboxAgent({
            name,
            capabilities: [],
            handoffs: [handoff(worker(), { toolNameOverride: 'delegate' })],
            model: callModel(name + 'Gate'),
            tools: [action(name + 'Gate')],
            toolUseBehavior: 'stop_on_first_tool',
          });
        const first = gateway('first');
        const last = gateway('last');
        const route = first.handoffs[0] as ReturnType<typeof handoff>;
        let changed = false;
        const resume = client.resume;
        let start!: () => void;
        let release!: () => void;
        const started = new Promise<void>((r) => (start = r));
        const resumeAllowed = new Promise<void>((r) => (release = r));
        const resumed: unknown[] = [];
        const replacement = new MemorySession();
        replacement.state.worker = 100;
        const closeReplacement = vi.spyOn(replacement, 'close');
        let invalidated = false;
        const handled = mode.endsWith('handled');
        const dynamicFailure = mode === 'dynamic failure';
        const revision = mode.endsWith('revision');
        if (revision || mode === 'recreated') {
          client.serializeSessionState = async (state) => {
            if (changed) invalidated = true;
            return { worker: state.worker, revision: state.revision ?? 0 };
          };
        }
        client.resume = async (state) => {
          resumed.push(state.worker);
          if (mode === 'race' && resumed.length === 1) {
            start();
            await resumeAllowed;
          }
          if (mode === 'recreated' && state.worker === 0) {
            if (invalidated) throw Error('original snapshot lost');
            return replacement;
          }
          if (changed && (mode === 'recreated' || revision || dynamicFailure)) {
            if (state.worker === 1) throw Error('second offline');
            sessions[0].state.revision = 1;
          }
          if (changed && mode === 'reroute' && state.worker === 1)
            route.toolName = 'changed';
          return resume(state);
        };
        // A live parent enters the provider through reuse validation,
        // while a restored parent must exercise resume above.
        if (mode === 'live revision') {
          Object.assign(client, {
            canReusePreservedOwnedSession(state: SandboxSessionState) {
              if (changed) {
                if (state.worker === 1) throw Error('second offline');
                sessions[0].state.revision = 1;
              }
              return true;
            },
          });
        }
        const pair = [worker(), worker()];
        const routes = () =>
          pair.map((agent, i) =>
            handoff(agent, { toolNameOverride: i ? 'west' : 'east' }),
          );
        const issue = new Agent({
          name: 'issue',
          handoffs: routes(),
          model: callModel('block'),
          tools: [
            tool({
              name: 'block',
              description: 'block',
              parameters: z.object({}),
              async needsApproval() {
                pair.reverse();
                issue.handoffs = routes();
                return true;
              },
              execute: () => 'done',
            }),
          ],
        });
        const terminal = mode.endsWith('terminal');
        const lead = terminal ? issue : first;
        const root = new Agent({
          name: 'root',
          model: new ScriptedModel([
            modelResponse({
              output: [
                functionCall('effect', {}, { callId: 'effect' }),
                functionCall('first', { input: 'go' }, { callId: 'first' }),
                functionCall('last', { input: 'go' }, { callId: 'last' }),
              ],
              usage: new Usage(),
            }),
          ]),
          tools: [
            action('effect'),
            lead.asTool({
              toolName: 'first',
              toolDescription: 'first',
              needsApproval: terminal,
              runOptions: { sandbox: { client } },
            }),
            last.asTool({
              toolName: 'last',
              toolDescription: 'last',
              // A static workspace can be checked before sibling effects.
              // An invocation-specific reconnect must wait for its builder.
              inputBuilder:
                handled || dynamicFailure
                  ? () => {
                      if (changed && handled) throw Error('unavailable');
                      return 'go';
                    }
                  : undefined,
              runOptions: { sandbox: { client } },
            }),
          ],
          toolUseBehavior: 'stop_on_first_tool',
        });
        const runner = new Runner({
          tracingDisabled: true,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        });
        const paused = await runner.run(root, 'go');
        expect(paused.interruptions).toHaveLength(3);
        for (const item of paused.interruptions) paused.state.approve(item);
        const state = mode.startsWith('live ')
          ? paused.state
          : await RunState.fromString<undefined, typeof root>(
              root,
              paused.state.toString(),
            );
        expect(sessions).toHaveLength(terminal ? 1 : 2);
        const closes = sessions.map((session) => vi.spyOn(session, 'close'));
        const run = async () => {
          if (!stream) return runner.run(root, state);
          const result = await runner.run(root, state, { stream: true });
          await result.completed;
          return result;
        };
        changed = true;
        if (mode === 'recreated' || revision) {
          const saved = JSON.parse(state.toString()).pendingAgentToolRuns;
          await expect(run()).rejects.toThrow(/second offline/);
          expect(calls).toEqual([]);
          expect(invalidated).toBe(false);
          expect(JSON.parse(state.toString()).pendingAgentToolRuns).toEqual(
            saved,
          );
          for (const close of closes) expect(close).not.toHaveBeenCalled();
          expect(closeReplacement).not.toHaveBeenCalled();
          changed = false;
        }
        if (mode === 'reroute') {
          await expect(run()).rejects.toThrow(/reassign/);
          expect(calls).toEqual([]);
          for (const close of closes) expect(close).not.toHaveBeenCalled();
          changed = false;
          route.toolName = 'delegate';
        }
        if (dynamicFailure) {
          await expect(run()).rejects.toThrow(/second offline/);
          expect(calls).toEqual(['effect', 'firstGate']);
          expect(() => state.toString()).toThrow();
          await expect(run()).rejects.toThrow();
          expect(calls).toEqual(['effect', 'firstGate']);
          expect(closes[0]).toHaveBeenCalledTimes(1);
          expect(closes[1]).not.toHaveBeenCalled();
          continue;
        }
        if (terminal) {
          await expect(run()).rejects.toThrow();
          expect(calls).toEqual(['effect']);
          expect(() => state.toString()).toThrow();
        } else {
          const current = run();
          if (mode === 'race') {
            await started;
            try {
              await expect(run()).rejects.toThrow(/concurrently/);
            } finally {
              release();
            }
          }
          expect((await current).interruptions).toHaveLength(0);
          if (mode === 'race') expect(resumed).toEqual([0, 1]);
          expect(calls).toEqual(
            handled
              ? ['effect', 'firstGate']
              : ['effect', 'firstGate', 'lastGate'],
          );
        }
        if (mode === 'recreated') {
          expect(resumed).toEqual([0, 1, 1]);
          expect(closeReplacement).toHaveBeenCalledTimes(1);
          // The original provider workspace had already expired.
          expect(closes[1]).toHaveBeenCalledTimes(1);
        } else if (mode === 'handled') {
          // A serialized child has no live handle to release if its input
          // failed. The live control below must close both original handles.
          expect(resumed).toEqual([0]);
          expect(closes[0]).toHaveBeenCalledTimes(1);
          expect(closes[1]).not.toHaveBeenCalled();
        } else {
          for (const close of closes)
            expect(close, mode).toHaveBeenCalledTimes(1);
        }
      }
    },
  );

  it.each([true, false])(
    'resolves serial sandbox calls before sibling effects (capability %s)',
    async (capability) => {
      let selected = 1;
      let switchDuringResume = false;
      const calls: string[] = [];
      const { client, sessions } = gatewayClient();
      const resume = client.resume;
      client.resume = async (state) => {
        if (switchDuringResume) selected = 0;
        return resume(state);
      };
      const ids = ['first', 'second'];
      const targets = ['east', 'west'].map(
        (side) =>
          new Agent({
            name: 'router',
            handoffs: [
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
            ],
            model: new ScriptedModel(
              ids.map((id) =>
                modelResponse({
                  output: [functionCall('act', {}, { callId: id })],
                  usage: new Usage(),
                }),
              ),
            ),
            tools: [
              tool({
                name: 'act',
                description: 'act',
                parameters: z.object({}),
                execute() {
                  calls.push(side);
                  return side;
                },
              }),
            ],
            toolUseBehavior: 'stop_on_first_tool',
          }),
      );
      const delegates = targets.map((target, i) =>
        target.asTool({
          toolName: 'delegate',
          toolDescription: 'delegate',
          needsApproval: true,
          isEnabled: () => i === selected,
        }),
      );
      class Dispatch extends Capability {
        readonly type = 'dispatch';
        override tools() {
          return delegates;
        }
      }
      const child = new SandboxAgent({
        name: 'child',
        tools: capability ? [] : delegates,
        capabilities: capability ? [new Dispatch()] : [],
        handoffs: targets.map((agent, i) =>
          handoff(agent, { toolNameOverride: i ? 'west' : 'east' }),
        ),
        model: new ScriptedModel(
          ids.map((id) =>
            modelResponse({
              output: [
                functionCall(
                  'delegate',
                  { input: 'work' },
                  { callId: 'approve-' + id },
                ),
              ],
              usage: new Usage(),
            }),
          ),
        ),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: [
              functionCall('effect', {}, { callId: 'effect' }),
              ...ids.map((callId) =>
                functionCall('child', { input: 'go' }, { callId }),
              ),
            ],
            usage: new Usage(),
          }),
        ]),
        tools: [
          tool({
            name: 'effect',
            description: 'effect',
            needsApproval: true,
            parameters: z.object({}),
            execute() {
              calls.push('effect');
              return 'ok';
            },
          }),
          child.asTool({
            toolName: 'child',
            toolDescription: 'child',
            runOptions: { sandbox: { client } },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const paused = await runner.run(root, 'go');
      expect(paused.interruptions).toHaveLength(3);
      for (const item of paused.interruptions) paused.state.approve(item);
      const state = await RunState.fromString(root, paused.state.toString());
      const closes = sessions.map((session) => vi.spyOn(session, 'close'));
      switchDuringResume = true;
      await expect(runner.run(root, state)).rejects.toThrow(
        'different agent tool target',
      );
      expect(calls).toEqual([]);
      for (const close of closes) expect(close).not.toHaveBeenCalled();
      switchDuringResume = false;
      selected = 1;
      const done = await runner.run(root, state);
      expect(done.interruptions).toHaveLength(0);
      expect(calls).toEqual(['effect', 'west', 'west']);
      expect(sessions).toHaveLength(2);
      for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it('binds a nested gateway even when its only memory route returns to its root', async () => {
    const actions: string[] = [];
    const session = new MemorySession();
    const cap = () => memory({ read: false, store: new InMemoryMemoryStore() });
    const worker = new SandboxAgent<{ side?: string }>({
      name: 'worker',
      capabilities: [cap()],
      model: new ScriptedModel(
        ['west', 'act'].map((name) =>
          modelResponse({
            output: [functionCall(name, {}, { callId: name })],
            usage: new Usage(),
          }),
        ),
      ),
      tools: [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          execute(_, context) {
            const side = context?.context.side ?? 'unknown';
            actions.push(side);
            return side;
          },
        }),
      ],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const checks = callModel('check', { input: 'again' });
    worker.handoffs = ['east', 'west'].map((side) =>
      handoff(
        new Agent({
          name: 'gateway',
          model: checks,
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            worker.asTool({
              toolName: 'check',
              toolDescription: 'check',
              needsApproval: side === 'west',
              runOptions: { context: { side }, sandbox: { session } },
            }),
          ],
        }),
        { toolNameOverride: side },
      ),
    );
    const root = new Agent({
      name: 'root',
      model: callModel('work', { input: 'go' }),
      toolUseBehavior: 'stop_on_first_tool',
      handoffs: [new SandboxAgent({ name: 'worker', capabilities: [cap()] })],
      tools: [
        worker.asTool({
          toolName: 'work',
          toolDescription: 'work',
          runOptions: { sandbox: { session } },
        }),
      ],
    });
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new MemoryPhaseModelProvider(),
    });
    const paused = await runner.run(root, 'start');
    paused.state.approve(paused.interruptions[0]);
    const saved = paused.state.toString();
    worker.handoffs.reverse();
    const done = await runner.run(root, await RunState.fromString(root, saved));
    expect(done.interruptions).toEqual([]);
    expect(actions).toEqual(['west']);
  });

  it.each([true, false])(
    'uses enclosing aliases to bind nested targets (different descriptions=%s)',
    async (describe) => {
      const actions: string[] = [];
      function graph(change: boolean) {
        const gateways = ['east', 'west'].map(
          (side, i) =>
            new Agent({
              name: 'gateway',
              handoffDescription: describe
                ? (i === 1) !== change
                  ? 'current'
                  : 'standby'
                : undefined,
              handoffs: [
                new SandboxAgent({
                  name: 'worker',
                  capabilities: [memory({ read: false })],
                }),
              ],
              model: callModel('act'),
              toolUseBehavior: 'stop_on_first_tool',
              tools: [
                tool({
                  name: 'act',
                  description: 'act',
                  parameters: z.object({}),
                  execute: () => {
                    actions.push(side);
                    return side;
                  },
                }),
              ],
            }),
        );
        const router = new Agent({
          name: 'router',
          toolUseBehavior: 'stop_on_first_tool',
          model: callModel('dispatch', { input: 'go' }),
          tools: gateways.map((worker, i) =>
            worker.asTool({
              toolName: 'dispatch',
              toolDescription: 'dispatch',
              needsApproval: true,
              isEnabled: (i === 1) !== change,
            }),
          ),
        });
        return new Agent({
          name: 'root',
          toolUseBehavior: 'stop_on_first_tool',
          model: callModel('team', { input: 'go' }),
          handoffs: gateways.map((gateway, i) =>
            handoff(gateway, { toolNameOverride: i ? 'west' : 'east' }),
          ),
          tools: [router.asTool({ toolName: 'team', toolDescription: 'team' })],
        });
      }
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(graph(false), 'go');
      paused.state.approve(paused.interruptions[0]);
      const saved = paused.state.toString();
      const changed = graph(true);
      await expect(
        runner.run(changed, await RunState.fromString(changed, saved)),
      ).rejects.toThrow('different agent tool target');
      expect(actions).toEqual([]);
      const valid = graph(false);
      await runner.run(valid, await RunState.fromString(valid, saved));
      expect(actions).toEqual(['west']);
    },
  );

  it.each([false, true])(
    'preserves a shared worker’s approved parent and workspace across nested reorder (stream=%s)',
    async (stream) => {
      const sessions = new Map<string, MemorySession>();
      const actions: string[] = [];
      function graph(reverse: boolean) {
        function branch(key: string) {
          const worker = new SandboxAgent<{ side: string }>({
            name: 'worker',
            capabilities: [memory({ read: false })],
            model: callModel('action'),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'action',
                description: 'action',
                parameters: z.object({}),
                execute(_, ctx) {
                  actions.push(key + ctx?.context.side);
                  return 'ok';
                },
              }),
            ],
          });
          const checks = callModel('dispatch', { input: 'go' });
          const parents = ['east', 'west'].map((side) => {
            const session = new MemorySession();
            sessions.set(key + side, session);
            return handoff(
              new Agent({
                name: 'parent',
                model: checks,
                toolUseBehavior: 'stop_on_first_tool',
                tools: [
                  worker.asTool({
                    toolName: 'dispatch',
                    toolDescription: 'work',
                    needsApproval: side === 'west',
                    runOptions: { context: { side }, sandbox: { session } },
                  }),
                ],
              }),
              { toolNameOverride: side },
            );
          });
          return new Agent({
            name: 'router',
            model: callModel('west'),
            handoffs: reverse ? parents.reverse() : parents,
          }).asTool({
            toolName: key,
            toolDescription: key,
            ...(stream ? { onStream: async () => {} } : {}),
          });
        }
        return new Agent({
          name: 'root',
          tools: [branch('A'), branch('B')],
          toolUseBehavior: 'stop_on_first_tool',
          model: callModel('B', { input: 'go' }),
        });
      }
      const runner = new Runner({
        tracingDisabled: true,
        modelProvider: new MemoryPhaseModelProvider(),
      });
      const paused = await runner.run(graph(false), 'go');
      paused.state.approve(paused.interruptions[0]);
      const saved = paused.state.toString();
      const root = graph(true);
      const done = await runner.run(
        root,
        await RunState.fromString(root, saved),
      );
      expect(done.interruptions).toHaveLength(0);
      expect(actions).toEqual(['Bwest']);
      expect(
        [...sessions]
          .filter(([, session]) =>
            [...session.files.keys()].some((file) => file.endsWith('.jsonl')),
          )
          .map(([name]) => name),
      ).toEqual(['Bwest']);
    },
  );

  it.each([false, true])(
    'keeps the child pending if its approved worker changes during workspace resume (stream=%s)',
    async (stream) => {
      for (const change of ['routes', 'enabled']) {
        const calls: string[] = [];
        let enabled = 'B';
        const worker = (side: string) =>
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
            model: callModel('act'),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'act',
                description: 'act',
                parameters: z.object({}),
                execute() {
                  calls.push(side);
                  return side;
                },
              }),
            ],
          });
        const a = worker('A'),
          b = worker('B');
        const tools = (first: typeof a, second: typeof a) =>
          [first, second].flatMap((target, i) => {
            const side = i ? 'B' : 'A';
            return ['dispatch', side].map((toolName) =>
              target.asTool({
                toolName,
                toolDescription: 'work',
                needsApproval: true,
                isEnabled: () => toolName !== 'dispatch' || side === enabled,
                runOptions: { sandbox: { session: new MemorySession() } },
              }),
            );
          });
        const child = new SandboxAgent({
          name: 'child',
          capabilities: [],
          model: callModel('dispatch', { input: 'go' }),
          tools: tools(a, b),
          toolUseBehavior: 'stop_on_first_tool',
        });
        const client = new MemorySnapshotClient();
        const close = vi.spyOn(client.session, 'close');
        let replace = true;
        Object.assign(client, {
          async deserializeSessionState() {
            return { manifest: new Manifest() };
          },
          async resume() {
            if (replace) {
              if (change === 'routes') child.tools = tools(b, a);
              else enabled = 'A';
            }
            return client.session;
          },
        });
        const root = new Agent({
          name: 'root',
          model: callModel('manage', { input: 'go' }),
          tools: [
            child.asTool({
              toolName: 'manage',
              toolDescription: 'manage',
              runOptions: { sandbox: { client } },
              ...(stream ? { onStream: async () => {} } : {}),
            }),
          ],
          toolUseBehavior: 'stop_on_first_tool',
        });
        const runner = new Runner({
          tracingDisabled: true,
          modelProvider: new MemoryPhaseModelProvider(),
        });
        const paused = await runner.run(root, 'start');
        paused.state.approve(paused.interruptions[0]);
        const state = await RunState.fromString(root, paused.state.toString());
        await expect(runner.run(root, state)).rejects.toThrow(
          change === 'routes'
            ? 'Cannot reassign'
            : 'different agent tool target',
        );
        expect(calls).toEqual([]);
        expect(close).not.toHaveBeenCalled();
        expect(state.getInterruptions()).toHaveLength(1);
        replace = false;
        enabled = 'B';
        child.tools = tools(a, b);
        await runner.run(
          root,
          await RunState.fromString(root, state.toString()),
        );
        expect(calls).toEqual(['B']);
        expect(close).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('rechecks the approved gateway after asynchronous workspace resume', async () => {
    const visited: string[] = [];
    function gateway(side: string) {
      return new Agent({
        name: 'gateway',
        handoffs: [
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          }),
        ],
        model: callModel('act'),
        tools: [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            execute: () => {
              visited.push(side);
              return side;
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
    }
    const a = gateway('A'),
      b = gateway('B');
    const delegate = (worker: typeof a, toolName: string) =>
      worker.asTool({
        toolName,
        toolDescription: 'dispatch',
        needsApproval: true,
      });
    const root = new SandboxAgent({
      name: 'entry',
      capabilities: [],
      model: callModel('viaA', { input: 'go' }),
      tools: [delegate(a, 'viaA'), delegate(b, 'viaB')],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const client = new MemorySnapshotClient();
    Object.assign(client, {
      async deserializeSessionState() {
        return { manifest: new Manifest() };
      },
      async resume() {
        root.tools = [delegate(b, 'viaA'), delegate(b, 'viaB')];
        return client.session;
      },
    });
    const runner = new Runner({ tracingDisabled: true, sandbox: { client } });
    const first = await runner.run(root, 'start');
    first.state.approve(first.interruptions[0]);
    const state = await RunState.fromString(root, first.state.toString());
    await expect(runner.run(root, state)).rejects.toThrow(
      'Cannot reassign a sandbox memory worker',
    );
    expect(visited).toEqual([]);
  });

  it('binds a nested dispatch to its worker even when names only compete across routers', async () => {
    let enabled = 'read';
    const actions: string[] = [];
    function router(side: string) {
      return new Agent({
        name: 'router',
        model: callModel('dispatch', { input: 'go' }),
        toolUseBehavior: 'stop_on_first_tool',
        tools: ['read', 'write'].flatMap((name) => {
          const worker = new SandboxAgent({
            name,
            capabilities: [memory({ read: false })],
            model: callModel('check'),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'check',
                description: 'check',
                parameters: z.object({}),
                execute() {
                  actions.push(side + ' ' + name);
                  return name;
                },
              }),
            ],
          });
          return ['dispatch', name].map((alias) =>
            worker.asTool({
              toolName: alias,
              toolDescription: 'work',
              runOptions: { sandbox: { session: new MemorySession() } },
              needsApproval: true,
              isEnabled: () => alias === name || enabled === name,
            }),
          );
        }),
      }).asTool({ toolName: side, toolDescription: side });
    }
    const root = new Agent({
      name: 'root',
      tools: ['viaA', 'viaB'].map(router),
      model: callModel('viaB', { input: 'go' }),
      toolUseBehavior: 'stop_on_first_tool',
    });
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new MemoryPhaseModelProvider(),
    });
    const paused = await runner.run(root, 'start');
    paused.state.approve(paused.interruptions[0]);
    const saved = paused.state.toString();
    root.tools.reverse();
    enabled = 'write';
    await expect(
      runner.run(root, await RunState.fromString(root, saved)),
    ).rejects.toThrow('different agent tool target');
    expect(actions).toEqual([]);
    enabled = 'read';
    await runner.run(root, await RunState.fromString(root, saved));
    expect(actions).toEqual(['viaB read']);
  });

  it.each(['local', 'terminal', 'terminal-reuse', 'sibling'])(
    'releases owned workspaces after a failed checkpoint (%s)',
    async (mode) => {
      const terminal = mode.startsWith('terminal');
      const reuse = mode === 'terminal-reuse';
      const sibling = mode === 'sibling';
      const routes = ['dispatch', terminal ? 'dispatch' : 'off'].map(
        (toolNameOverride, i) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride, isEnabled: !i },
          ),
      );
      const sessions: MemorySession[] = [];
      const closed: number[] = [];
      const client = {
        backendId: 'fresh',
        serializedSessionStateRequiresFreshCreation: true,
        async create() {
          const session = new MemorySession();
          const id = sessions.push(session);
          if (id === 2 && mode === 'local') routes[1].toolName = 'dispatch';
          session.close = async () => {
            closed.push(id);
          };
          return session;
        },
        canPersistOwnedSessionState: () => mode === 'local',
        canReusePreservedOwnedSession: () => reuse || sessions.length > 1,
        async serializeSessionState() {
          return { id: sessions.length };
        },
      };
      const child = new SandboxAgent({
        name: 'child',
        model: callModel('exec_command', { cmd: 'pwd' }),
        toolUseBehavior: 'stop_on_first_tool',
        capabilities: [
          shell({
            configureTools: (ts) =>
              ts.map((t) => ({ ...t, needsApproval: async () => true })),
          }),
        ],
        handoffs: mode === 'local' ? routes : [],
      });
      const issue = new Agent({
        name: 'issue',
        model: callModel('hold'),
        tools: [
          tool({
            name: 'hold',
            description: 'hold',
            needsApproval: async () => {
              if (sibling) routes[1].toolName = 'dispatch';
              return true;
            },
            parameters: z.object({}),
            execute: () => 'ok',
          }),
        ],
        handoffs: routes,
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: (terminal
              ? ['effect', 'work', 'issue']
              : sibling
                ? ['work', 'issue']
                : ['work']
            ).map((name) =>
              functionCall(name, name === 'effect' ? {} : { input: 'go' }, {
                callId: name,
              }),
            ),
            usage: new Usage(),
          }),
        ]),
        tools: [
          tool({
            name: 'effect',
            description: 'effect',
            needsApproval: true,
            parameters: z.object({}),
            execute: () => 'ok',
          }),
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: { sandbox: { client } },
          }),
          ...(terminal || sibling
            ? [
                issue.asTool({
                  toolName: 'issue',
                  toolDescription: 'issue',
                  needsApproval: true,
                }),
              ]
            : []),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'begin');
      const state =
        terminal || sibling
          ? first.state
          : await RunState.fromString<undefined, typeof root>(
              root,
              first.state.toString(),
            );
      const initial = new Map(state._pendingAgentToolRuns);
      for (const item of state.getInterruptions())
        if (item.agent === root) state.approve(item);
      await expect(runner.run(root, state)).rejects.toThrow(
        /Cannot distinguish|Cannot reassign/,
      );
      expect(sessions).toHaveLength(reuse ? 1 : 2);
      expect(closed.sort()).toEqual(reuse ? [1] : [1, 2]);
      if (terminal)
        expect(() => state.toString()).toThrow('repeat a tool call');
      else {
        routes[1].toolName = 'off';
        const restored = await RunState.fromString(root, state.toString());
        expect(state._pendingAgentToolRuns).toEqual(initial);
        for (const item of restored.getInterruptions()) {
          if (item.agent === root) restored.reject(item);
          else restored.approve(item);
        }
        await runner.run(root, restored);
        expect(sessions[2].execCalls).toHaveLength(1);
        expect(closed).toEqual([1, 2, 3]);
      }
    },
  );

  it.each([false, true])(
    'keeps an unanswered workspace but prevents shell replay after checkpoint failure (stream=%s)',
    async (stream) => {
      for (const approved of [false, true]) {
        const routes = ['dispatch', 'idle'].map((name, i) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: name, isEnabled: !i },
          ),
        );
        const actions: string[] = [];
        let collision = true;
        const local = shellTool({
          needsApproval: async () => true,
          shell: {
            async run({ commands }) {
              actions.push(...commands);
              if (collision) routes[1].toolName = 'dispatch';
              return {
                output: [
                  {
                    stdout: 'done',
                    stderr: '',
                    outcome: { type: 'exit', exitCode: 0 },
                  },
                ],
              };
            },
          },
        });
        const client = new MemorySnapshotClient();
        const close = vi.spyOn(client.session, 'close');
        Object.assign(client, {
          async deserializeSessionState() {
            return { manifest: new Manifest() };
          },
          async resume() {
            if (collision && !approved) routes[1].toolName = 'dispatch';
            return client.session;
          },
        });
        const child = new SandboxAgent({
          name: 'child',
          capabilities: [],
          handoffs: routes,
          tools: [local],
          model: new ScriptedModel([
            modelResponse({
              output: ['one', 'two'].map((callId) => ({
                type: 'shell_call' as const,
                callId,
                status: 'completed' as const,
                action: { commands: [callId] },
              })),
              usage: new Usage(),
            }),
            modelResponse({
              output: [fakeModelMessage('child done')],
              usage: new Usage(),
            }),
          ]),
        });
        const root = new Agent({
          name: 'root',
          tools: [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              runOptions: { sandbox: { client } },
              ...(stream ? { onStream: async () => {} } : {}),
            }),
          ],
          model: new ScriptedModel([
            modelResponse({
              output: [
                functionCall('work', { input: 'go' }, { callId: 'outer' }),
              ],
              usage: new Usage(),
            }),
          ]),
          toolUseBehavior: 'stop_on_first_tool',
        });
        const runner = new Runner({ tracingDisabled: true });
        const paused = await runner.run(root, 'start');
        const state = await RunState.fromString(root, paused.state.toString());
        expect(state.getInterruptions()).toHaveLength(2);
        if (approved) state.approve(state.getInterruptions()[0]);
        await expect(runner.run(root, state)).rejects.toThrow(
          'Cannot distinguish sandbox memory workers',
        );
        collision = false;
        routes[1].toolName = 'idle';
        if (approved) {
          expect(() => state.toString()).toThrow('repeat a tool call');
          await expect(runner.run(root, state)).rejects.toThrow(
            'repeat a tool call',
          );
          expect(actions).toEqual(['one']);
        } else {
          expect(close).not.toHaveBeenCalled();
          const restored = await RunState.fromString(root, state.toString());
          for (const item of restored.getInterruptions())
            restored.approve(item);
          await runner.run(root, restored);
          expect(actions).toEqual(['one', 'two']);
        }
        expect(close).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([false, true])(
    'blocks replay of a terminal sibling while its output callback is suspended (stream=%s)',
    async (stream) => {
      let start!: () => void;
      let close!: () => void;
      const started = new Promise<void>((resolve) => {
        start = resolve;
      });
      const closed = new Promise<void>((resolve) => {
        close = resolve;
      });
      const client = new MemorySnapshotClient();
      vi.spyOn(client.session, 'close').mockImplementation(async () => {
        close();
      });
      const model = new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        }),
      ]);
      const options = {
        needsApproval: true,
        ...(stream ? { onStream: async () => {} } : {}),
      };
      const extract = vi.fn(async () => {
        start();
        await closed;
        return 'done';
      });
      const work = new Agent({ name: 'work', model }).asTool({
        ...options,
        toolName: 'work',
        toolDescription: 'work',
        customOutputExtractor: extract,
      });
      const issue = new SandboxAgent({
        name: 'issue',
        capabilities: [],
        model: new ScriptedModel([
          modelResponse({
            output: [functionCall('hold', {}, { callId: 'hold' })],
            usage: new Usage(),
          }),
        ]),
        tools: [
          tool({
            name: 'hold',
            description: 'hold',
            parameters: z.object({}),
            needsApproval: async () => {
              await started;
              return true;
            },
            execute: () => 'ok',
          }),
        ],
        handoffs: [true, false].map((isEnabled) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: 'dispatch', isEnabled },
          ),
        ),
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: ['work', 'issue'].map((name) =>
              functionCall(name, { input: 'go' }, { callId: name }),
            ),
            usage: new Usage(),
          }),
        ]),
        tools: [
          work,
          issue.asTool({
            ...options,
            toolName: 'issue',
            toolDescription: 'issue',
            runOptions: { sandbox: { client } },
          }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(root, 'go');
      for (const item of paused.interruptions) paused.state.approve(item);
      await expect(runner.run(root, paused.state)).rejects.toThrow(
        'Cannot distinguish sandbox memory workers',
      );
      expect(() => paused.state.toString()).toThrow('repeat a tool call');
      await expect(runner.run(root, paused.state)).rejects.toThrow(
        'repeat a tool call',
      );
      expect(extract).toHaveBeenCalledTimes(1);
      expect(model.calls).toHaveLength(1);
    },
  );

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'releases a failed parent and a waiting child (stream=%s, handed off=%s)',
    async (stream, handedOff) => {
      const model = (...names: string[]) =>
        new ScriptedModel([
          modelResponse({
            output: names.map((name) =>
              functionCall(
                name,
                name === 'effect' || name === 'hold' ? {} : { input: 'go' },
                { callId: name },
              ),
            ),
            usage: new Usage(),
          }),
        ]);
      const gate = (name: string, execute: () => string) =>
        tool({
          name,
          description: name,
          parameters: z.object({}),
          needsApproval: true,
          execute,
        });
      const effect = vi.fn(() => 'done');
      const queued = vi.fn(() => 'queued');
      const issue = new Agent({
        name: 'issue',
        model: model('hold'),
        tools: [gate('hold', queued)],
        handoffs: [true, false].map((isEnabled) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: 'dispatch', isEnabled },
          ),
        ),
      });
      const parent = new MemorySnapshotClient();
      const owned = new MemorySnapshotClient();
      const reconnect = vi.fn(async () => owned.session);
      Object.assign(owned, {
        resume: reconnect,
        async deserializeSessionState() {
          return { manifest: new Manifest() };
        },
      });
      const external = new MemorySession();
      const closeParent = vi.spyOn(parent.session, 'close');
      const closeOwned = vi.spyOn(owned.session, 'close');
      const closeExternal = vi.spyOn(external, 'close');
      const root = new SandboxAgent({
        name: 'root',
        capabilities: [],
        model: handedOff
          ? model('effect', 'owned', 'issue', 'external')
          : model('effect', 'issue', 'owned', 'external'),
        tools: [
          gate('effect', effect),
          issue.asTool({
            toolName: 'issue',
            toolDescription: 'issue',
            needsApproval: true,
          }),
          ...['owned', 'external'].map((name) =>
            new SandboxAgent({
              name,
              capabilities: [],
              model:
                handedOff && name === 'owned' ? model('next') : model('hold'),
              handoffs:
                handedOff && name === 'owned'
                  ? [
                      handoff(
                        new Agent({
                          name: 'next',
                          model: model('hold'),
                          tools: [gate('hold', queued)],
                        }),
                        { toolNameOverride: 'next' },
                      ),
                    ]
                  : [],
              tools: [gate('hold', queued)],
            }).asTool({
              toolName: name,
              toolDescription: name,
              runOptions: {
                sandbox:
                  name === 'owned' ? { client: owned } : { session: external },
              },
            }),
          ),
        ],
      });
      const runner = new Runner({
        sandbox: { client: parent },
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const paused = await runner.run(root, 'go');
      expect(paused.interruptions).toHaveLength(4);
      for (const item of paused.interruptions)
        if (item.agent === root) paused.state.approve(item);
      expect(closeOwned).not.toHaveBeenCalled();
      const resume = async () => {
        if (stream) {
          const result = await runner.run(root, paused.state, { stream: true });
          await result.completed;
        } else await runner.run(root, paused.state);
      };
      await expect(resume()).rejects.toThrow(
        'Cannot distinguish sandbox memory workers',
      );
      expect(effect).toHaveBeenCalledTimes(1);
      expect(queued).not.toHaveBeenCalled();
      expect(closeExternal).not.toHaveBeenCalled();
      expect(closeParent).toHaveBeenCalledTimes(1);
      expect(reconnect).not.toHaveBeenCalled();
      expect(closeOwned).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const)(
    'retains a claimed replacement on retryable sibling rollback (stream=%s, protected=%s)',
    async (stream, protectedChild) => {
      const { client, sessions } = gatewayClient();
      const execute = vi.fn(() => 'done');
      const resume = vi.fn(async () => client.create());
      const routes = ['go', 'idle'].map((name, i) =>
        handoff(
          new SandboxAgent({
            name: 'worker',
            capabilities: [memory({ read: false })],
          }),
          { toolNameOverride: name, isEnabled: !i },
        ),
      );
      const first = new SandboxAgent({
        name: 'first',
        capabilities: [],
        model: callModel('gate'),
        handoffs: protectedChild
          ? [
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
            ]
          : [],
        tools: [
          tool({
            name: 'gate',
            description: 'gate',
            parameters: z.object({}),
            needsApproval: true,
            execute,
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const issue = new Agent({
        name: 'issue',
        handoffs: routes,
        model: callModel('hold'),
        tools: [
          tool({
            name: 'hold',
            description: 'hold',
            parameters: z.object({}),
            needsApproval: async () => {
              routes[1].toolName = 'go';
              return true;
            },
            execute,
          }),
        ],
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            output: ['first', 'issue'].map((name) =>
              functionCall(name, { input: 'go' }, { callId: name }),
            ),
            usage: new Usage(),
          }),
        ]),
        tools: [
          first.asTool({
            toolName: 'first',
            toolDescription: 'work',
            runOptions: { sandbox: { client: { ...client, resume } } },
            ...(stream ? { onStream: async () => {} } : {}),
          }),
          issue.asTool({
            toolName: 'issue',
            toolDescription: 'issue',
            needsApproval: true,
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const paused = await runner.run(root, 'go');
      const state = await RunState.fromString(root, paused.state.toString());
      await sessions[0].close();
      for (const item of state.getInterruptions())
        if (item.agent === root) state.approve(item);
      const run = async () => {
        if (!stream) return runner.run(root, state);
        const result = await runner.run(root, state, { stream: true });
        await result.completed;
        return result;
      };
      await expect(run()).rejects.toThrow(/distinguish sandbox memory/);
      expect(execute).not.toHaveBeenCalled();
      expect(sessions).toHaveLength(2);
      const close = vi.spyOn(sessions[1], 'close');
      routes[1].toolName = 'idle';
      for (const item of state.getInterruptions()) {
        if (item.agent === root) state.reject(item);
        else state.approve(item);
      }
      expect((await run()).interruptions).toHaveLength(0);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it.each([1, 2])(
    'retains an unanswered sibling across checkpoint failure with concurrency=%s',
    async (concurrency) => {
      for (const stream of [false, true]) {
        const execute = vi.fn(() => 'done');
        const routes = [true, false].map((isEnabled) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: isEnabled ? 'dispatch' : 'idle', isEnabled },
          ),
        );
        const tools = ['first', 'second'].map((name, i) => {
          const child = new Agent({
            name,
            model: new ScriptedModel([
              modelResponse({
                output: [functionCall('check', {}, { callId: 'inner_' + i })],
                usage: new Usage(),
              }),
            ]),
            handoffs: i ? routes : [],
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              tool({
                name: 'check',
                description: 'check',
                parameters: z.object({}),
                needsApproval: async () => {
                  if (i) routes[1].toolName = 'dispatch';
                  return true;
                },
                execute,
              }),
            ],
          });
          return child.asTool({
            toolName: name,
            toolDescription: name,
            needsApproval: i === 1,
            ...(stream ? { onStream: async () => {} } : {}),
          });
        });
        const root = new Agent({
          name: 'root',
          tools,
          model: new ScriptedModel([
            modelResponse({
              output: tools.map((t) =>
                functionCall(t.name, { input: 'work' }, { callId: t.name }),
              ),
              usage: new Usage(),
            }),
            modelResponse({
              output: [fakeModelMessage('done')],
              usage: new Usage(),
            }),
          ]),
        });
        const runner = new Runner({
          tracingDisabled: true,
          toolExecution: { maxFunctionToolConcurrency: concurrency },
        });
        const paused = await runner.run(root, 'go');
        const state = await RunState.fromString(root, paused.state.toString());
        expect(state.getInterruptions()).toHaveLength(2);
        const second = state
          .getInterruptions()
          .find(
            (item) =>
              item.rawItem.type === 'function_call' &&
              item.rawItem.callId === 'second',
          )!;
        state.approve(second);
        const failure = await runner.run(root, state).then(
          () => undefined,
          (error: Error & { state?: typeof state }) => error,
        );
        expect(failure?.message).toContain(
          'Cannot distinguish sandbox memory workers',
        );
        routes[1].toolName = 'idle';
        const recovered = await RunState.fromString(
          root,
          failure!.state!.toString(),
        );
        for (const item of recovered.getInterruptions()) {
          if (
            item.rawItem.type === 'function_call' &&
            item.rawItem.callId === 'inner_0'
          )
            recovered.approve(item);
          else recovered.reject(item);
        }
        await runner.run(root, recovered);
        expect(execute).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([1, 2])(
    'releases interrupted siblings when a checkpoint fails with concurrency=%s',
    async (concurrency) => {
      for (const stream of [false, true]) {
        const first = new MemorySnapshotClient();
        const second = new MemorySnapshotClient();
        let signalSaving!: () => void;
        let signalClosed!: () => void;
        const saving = new Promise<void>((resolve) => {
          signalSaving = resolve;
        });
        const closed = new Promise<void>((resolve) => {
          signalClosed = resolve;
        });
        const closeFirst = vi.spyOn(first.session, 'close');
        const closeSecond = vi
          .spyOn(second.session, 'close')
          .mockImplementation(async () => {
            signalClosed();
          });
        vi.spyOn(first, 'serializeSessionState').mockImplementation(
          async () => {
            signalSaving();
            if (concurrency === 2) await closed;
            return { worker: 'first' };
          },
        );
        const tools = [first, second].map((client, i) =>
          new SandboxAgent({
            name: 'child_' + i,
            capabilities: [],
            model: new ScriptedModel([
              modelResponse({
                output: [
                  functionCall('check', {}, { callId: 'approval_' + i }),
                ],
                usage: new Usage(),
              }),
            ]),
            tools: [
              tool({
                name: 'check',
                description: 'check',
                parameters: z.object({}),
                needsApproval: async () => {
                  if (i === 1) await saving;
                  return true;
                },
                execute: () => 'ok',
              }),
            ],
            handoffs:
              i === 0
                ? []
                : [true, false].map((isEnabled) =>
                    handoff(
                      new SandboxAgent({
                        name: 'worker',
                        capabilities: [memory({ read: false })],
                      }),
                      { toolNameOverride: 'ambiguous', isEnabled },
                    ),
                  ),
          }).asTool({
            toolName: 'child_' + i,
            toolDescription: 'child',
            runOptions: { sandbox: { client } },
            ...(stream ? { onStream: async () => {} } : {}),
          }),
        );
        const root = new Agent({
          name: 'root',
          tools,
          model: new ScriptedModel([
            modelResponse({
              output: tools.map((t) =>
                functionCall(t.name, { input: 'work' }, { callId: t.name }),
              ),
              usage: new Usage(),
            }),
          ]),
        });
        const runner = new Runner({
          tracingDisabled: true,
          toolExecution: { maxFunctionToolConcurrency: concurrency },
        });
        await expect(runner.run(root, 'go')).rejects.toThrow(
          'Cannot distinguish sandbox memory workers',
        );
        expect(closeFirst).toHaveBeenCalledTimes(1);
        expect(closeSecond).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([false, true])(
    'releases only unresumable owned child sessions with streaming=%s',
    async (stream) => {
      for (const mode of [
        'owned',
        'external',
        'distinct',
        'grandchild',
        'close error',
        'changed while saving',
      ] as const) {
        const client = new MemorySnapshotClient();
        const close = vi.spyOn(client.session, 'close');
        if (mode === 'close error')
          close.mockRejectedValue(new Error('close failed'));
        const scripted = (name: string, args: Record<string, unknown> = {}) =>
          new ScriptedModel([
            modelResponse({
              output: [functionCall(name, args, { callId: name })],
              usage: new Usage(),
            }),
          ]);
        const handoffs = [true, false].map((isEnabled) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            {
              toolNameOverride:
                !isEnabled &&
                (mode === 'distinct' || mode === 'changed while saving')
                  ? 'idle'
                  : 'dispatch',
              isEnabled,
            },
          ),
        );
        const child = new SandboxAgent({
          name: 'child',
          model: scripted('check'),
          handoffs: mode === 'grandchild' ? [] : handoffs,
          capabilities: [],
          tools: [
            tool({
              name: 'check',
              description: 'check',
              parameters: z.object({}),
              needsApproval: true,
              execute: () => 'done',
            }),
          ],
        });
        if (mode === 'changed while saving') {
          vi.spyOn(client, 'serializeSessionState').mockImplementation(
            async () => {
              // Provider persistence yields after the runner checks whether it
              // can preserve the session, before the parent serializes the run.
              await Promise.resolve();
              child.handoffs = handoffs.map((entry, i) =>
                handoff(entry.agent!, {
                  toolNameOverride: i === 0 ? 'idle' : 'dispatch',
                }),
              );
              return { workspace: 'paused' };
            },
          );
        }
        const childTool = child.asTool({
          toolName: 'child',
          toolDescription: 'child',
          ...(stream ? { onStream: async () => {} } : {}),
          runOptions: {
            sandbox:
              mode === 'external' ? { session: client.session } : { client },
          },
        });
        const parent = new Agent({
          name: 'parent',
          model: scripted('child', { input: 'work' }),
          tools: [childTool],
          handoffs,
        });
        const nested = mode === 'grandchild';
        const root = new Agent({
          name: 'root',
          model: scripted(nested ? 'parent' : 'child', { input: 'work' }),
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            nested
              ? parent.asTool({
                  toolName: 'parent',
                  toolDescription: 'parent',
                  ...(stream ? { onStream: async () => {} } : {}),
                })
              : childTool,
          ],
        });
        const result = new Runner({ tracingDisabled: true }).run(root, 'start');
        if (mode === 'distinct') {
          const paused = await result;
          expect(paused.interruptions).toHaveLength(1);
          expect(paused.state.toString()).toContain('child');
        } else {
          await expect(result).rejects.toThrow(
            mode === 'changed while saving'
              ? 'Cannot reassign'
              : 'Cannot distinguish sandbox memory workers',
          );
        }
        expect(close, mode).toHaveBeenCalledTimes(
          mode === 'external' || mode === 'distinct' ? 0 : 1,
        );
      }
    },
  );

  it('uses ordinary outgoing handoffs to distinguish same-name memory dispatchers', async () => {
    const calls: string[] = [];
    const workers = ['work_a', 'work_b'].map((name) =>
      handoff(
        new SandboxAgent({
          name: 'worker',
          capabilities: [memory({ read: false })],
        }),
        { toolNameOverride: name },
      ),
    );
    const scripted = (name: string) =>
      new ScriptedModel([
        modelResponse({
          output: [functionCall(name, {}, { callId: name })],
          usage: new Usage(),
        }),
      ]);
    const root = new Agent({
      name: 'root',
      model: scripted('route'),
      handoffs: ['east', 'west'].map((name) =>
        handoff(
          new Agent({
            name: 'gateway',
            model: scripted('check'),
            handoffs: [...workers, new Agent({ name })],
            tools: [
              tool({
                name: 'check',
                description: 'check',
                parameters: z.object({}),
                needsApproval: true,
                execute: () => {
                  calls.push(name);
                  return name;
                },
              }),
            ],
            toolUseBehavior: 'stop_on_first_tool',
          }),
          { toolNameOverride: 'route', isEnabled: name === 'east' },
        ),
      ),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(root, 'go');
    paused.state.approve(paused.interruptions[0]);
    const snapshot = paused.state.toString();
    root.handoffs.reverse();
    await runner.run(root, await RunState.fromString(root, snapshot));
    expect(calls).toEqual(['east']);
  });

  it.each([
    'distinct handoffs',
    'disabled alias',
    'earlier alternate parent',
    'shorter alternate route',
    'same-name dispatchers',
    'namespaced tools',
    'namespaced dispatchers',
    'reciprocal disabled aliases',
    'identical aliases',
  ] as const)(
    'checks the pending memory approval owner with %s',
    async (scenario) => {
      const calls: string[] = [];
      const scriptedCall = (name: string) =>
        new ScriptedModel([
          modelResponse({
            output: [functionCall(name, {}, { callId: name })],
            usage: new Usage(),
          }),
        ]);
      function graph(released: boolean, reverse = false, editSibling = false) {
        const first = released
          ? { phaseOneModel: 'gpt-5.4-mini', phaseTwoModel: 'gpt-5.4' }
          : true;
        const second = { phaseOneModel: 'gpt-5.5', phaseTwoModel: 'gpt-5.4' };
        const [a, b] = ['A', 'B'].map(
          (label) =>
            new SandboxAgent({
              name: 'worker',
              handoffDescription:
                scenario === 'reciprocal disabled aliases'
                  ? label === 'B'
                    ? 'Review the ticket'
                    : editSibling
                      ? 'Write notes'
                      : 'Check notes'
                  : undefined,
              instructions:
                scenario === 'reciprocal disabled aliases' ? label : undefined,
              model: scriptedCall('check'),
              capabilities: [
                memory({
                  read: false,
                  generate: label === 'A' ? first : second,
                }),
              ],
              toolUseBehavior: 'stop_on_first_tool',
              tools: [
                tool({
                  name: 'check',
                  description: 'check',
                  parameters: z.object({}),
                  needsApproval: true,
                  execute: () => {
                    calls.push(label);
                    return label;
                  },
                }),
              ],
            }),
        );
        const order = <T>(values: T[]) => (reverse ? values.reverse() : values);
        if (
          scenario === 'namespaced tools' ||
          scenario === 'namespaced dispatchers'
        ) {
          const expose = (worker: typeof a, name: string) =>
            (scenario === 'namespaced dispatchers'
              ? new Agent({ name: 'dispatcher', handoffs: [worker] })
              : worker
            ).asTool({ toolName: name, toolDescription: name });
          return new Agent({
            name: 'root',
            model: scriptedCall('viaB'),
            handoffs: order([
              handoff(a, { toolNameOverride: 'viaB', isEnabled: false }),
              handoff(b, { toolNameOverride: 'viaB' }),
            ]),
            tools: toolNamespace({
              name: 'routing',
              description: 'routing',
              tools: order([expose(a, 'workerA'), expose(b, 'workerB')]),
            }),
          });
        }
        const router = (left: typeof a, right: typeof b) => {
          // Flipping the enabled aliases on restore must never exchange owners.
          const swap = !released && scenario === 'reciprocal disabled aliases';
          const handoffs = [
            handoff(left, { toolNameOverride: 'viaA', isEnabled: !swap }),
            handoff(right, { toolNameOverride: 'viaB', isEnabled: !swap }),
          ];
          if (scenario !== 'distinct handoffs') {
            handoffs.push(
              handoff(right, {
                toolNameOverride: 'viaA',
                isEnabled:
                  scenario === 'identical aliases' ? () => false : swap,
              }),
            );
          }
          if (
            scenario === 'identical aliases' ||
            scenario === 'reciprocal disabled aliases'
          ) {
            handoffs.push(
              handoff(left, {
                toolNameOverride: 'viaB',
                isEnabled:
                  scenario === 'identical aliases' ? () => false : swap,
              }),
            );
          }
          return new Agent({
            name: 'dispatcher',
            model: scriptedCall('viaB'),
            handoffs: order(handoffs),
          });
        };
        const dispatcher = router(a, b);
        if (scenario === 'same-name dispatchers') {
          const other = router(b, a);
          const relay = new Agent({
            name: 'relay',
            model: scriptedCall('east'),
            handoffs: order([
              handoff(dispatcher, { toolNameOverride: 'east' }),
              handoff(other, { toolNameOverride: 'west' }),
            ]),
          });
          return new Agent({
            name: 'root',
            model: scriptedCall('relay'),
            handoffs: order([
              handoff(relay, { toolNameOverride: 'relay' }),
              handoff(new Agent({ name: 'relay' }), {
                toolNameOverride: 'relay',
                isEnabled: false,
              }),
              handoff(dispatcher, { toolNameOverride: 'direct' }),
              handoff(other, { toolNameOverride: 'direct', isEnabled: false }),
            ]),
          });
        }
        if (
          scenario !== 'earlier alternate parent' &&
          scenario !== 'shorter alternate route'
        ) {
          return dispatcher;
        }

        // The runner never takes this path. It reaches both workers with
        // the same label and cannot distinguish them on its own.
        const shared = [
          handoff(a, { toolNameOverride: 'direct' }),
          handoff(b, { toolNameOverride: 'direct', isEnabled: false }),
        ];
        const routes = [
          handoff(dispatcher, { toolNameOverride: 'dispatch' }),
          ...(scenario === 'shorter alternate route'
            ? shared
            : [
                handoff(new Agent({ name: 'alternate', handoffs: shared }), {
                  toolNameOverride: 'alternate',
                }),
              ]),
        ];
        return new Agent({
          name: 'root',
          model: scriptedCall('dispatch'),
          handoffs: reverse ? routes.reverse() : routes,
        });
      }
      const session = new MemorySession();
      const runner = new Runner({
        tracingDisabled: true,
        modelProvider: new MemoryPhaseModelProvider(),
      });
      const original = graph(true);
      const paused = await runner.run(original, 'start', {
        sandbox: { session },
      });
      expect(paused.interruptions).toHaveLength(1);
      paused.state.approve(paused.interruptions[0]);
      if (scenario === 'identical aliases') {
        expect(() => paused.state.toString()).toThrow(
          'Cannot distinguish sandbox memory workers',
        );
        expect(calls).toEqual([]);
        return;
      }
      if (scenario === 'distinct handoffs') {
        const savedRoutes = original.handoffs;
        original.handoffs = savedRoutes.map((entry) => {
          if (entry instanceof Agent || !entry.agent)
            throw new Error('missing handoff');
          return handoff(entry.agent, {
            toolNameOverride: entry.toolName === 'viaA' ? 'viaB' : 'viaA',
          });
        });
        expect(() => paused.state.toString()).toThrow('Cannot reassign');
        await expect(
          runner.run(original, paused.state, { sandbox: { session } }),
        ).rejects.toThrow('Cannot reassign');
        expect(calls).toEqual([]);
        original.handoffs = savedRoutes;
      }
      const snapshot = paused.state.toString();
      const legacy = JSON.parse(snapshot);
      expect(legacy.$schemaVersion).toBe('1.27');
      expect(legacy.currentAgent.identity).toContain('viaB');
      if (scenario === 'reciprocal disabled aliases') {
        expect(JSON.stringify(legacy.memoryAgentIdentitiesV1)).not.toContain(
          'Check notes',
        );
        await expect(
          RunState.fromString(graph(false, true, true), snapshot),
        ).rejects.toThrow('original SDK');
      }
      delete legacy.currentAgent.identity;
      await expect(
        RunState.fromString(graph(false), JSON.stringify(legacy)),
      ).rejects.toThrow('original SDK');
      delete legacy.memoryAgentIdentitiesV1;
      legacy.$schemaVersion = '1.26';
      legacy.currentAgent.identity = 'worker#2';
      const current = graph(false, true);
      await expect(
        RunState.fromString(current, JSON.stringify(legacy)),
      ).rejects.toThrow('original SDK');
      expect(calls).toEqual([]);
      const restored = await RunState.fromString(current, snapshot);
      await runner.run(current, restored, {
        sandbox: { session: new MemorySession() },
      });
      expect(calls).toEqual(['B']);
    },
  );

  it.each([false, true])(
    'preserves unpinned memory models with inherited Runner settings (stream=%s)',
    async (stream) => {
      const capability = memory({ read: false });
      const agent = new SandboxAgent({
        name: 'sandbox',
        model: new ScriptedModel([
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
        capabilities: [capability],
      });
      const session = new MemorySession();
      const provider = new MemoryPhaseModelProvider();
      const runner = new Runner({
        modelProvider: provider,
        modelSettings: { maxTokens: 512 },
      });
      if (stream) {
        const result = await runner.run(agent, 'Remember this.', {
          stream: true,
          sandbox: { session },
        });
        await result.completed;
      } else {
        await runner.run(agent, 'Remember this.', { sandbox: { session } });
      }
      await session.close();
      expect(provider.calls).toEqual([
        'gpt-5.4-mini',
        'gpt-5.4-mini',
        'gpt-5.4',
        'gpt-5.4',
      ]);
      expect(capability.generate?.phaseOneModel).toBe('gpt-6-luna');
      expect(capability.generate?.phaseTwoModel).toBe('gpt-6.2-sol');
    },
  );

  it('blocks replay of a handoff callback after a child checkpoint fails', async () => {
    const transferred = vi.fn();
    const routes = [true, false].map((isEnabled) =>
      handoff(
        new SandboxAgent({
          name: 'worker',
          capabilities: [memory({ read: false })],
        }),
        { toolNameOverride: 'east', isEnabled },
      ),
    );
    const target = new Agent({
      name: 'target',
      model: callModel('hold'),
      handoffs: routes,
      tools: [
        tool({
          name: 'hold',
          description: 'hold',
          parameters: z.object({}),
          needsApproval: true,
          execute: () => 'ok',
        }),
      ],
    });
    const child = new Agent({
      name: 'child',
      model: callModel('go'),
      handoffs: [
        handoff(target, {
          toolNameOverride: 'go',
          onHandoff: () => {
            transferred();
          },
        }),
      ],
    });
    const root = new Agent({
      name: 'root',
      model: callModel('work', { input: 'go' }),
      tools: [
        child.asTool({
          toolName: 'work',
          toolDescription: 'work',
          needsApproval: true,
        }),
      ],
    });
    const runner = new Runner({ tracingDisabled: true });
    const { state } = await runner.run(root, 'go');
    state.approve(state.getInterruptions()[0]);
    await expect(runner.run(root, state)).rejects.toThrow('Cannot distinguish');
    routes[1].toolName = 'west';
    await expect(runner.run(root, state)).rejects.toThrow('repeat a tool call');
    expect(() => state.toString()).toThrow('repeat a tool call');
    expect(transferred).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'resolves cleared model pins before applying a Runner model (custom settings=%s)',
    async (custom) => {
      const capability = memory({
        read: false,
        generate: { phaseOneModel: 'pinned', phaseTwoModel: 'pinned' },
      });
      const config = capability.generate!;
      if (custom) {
        config.phaseOneModelSettings = { temperature: 0 };
        config.phaseTwoModelSettings = { reasoning: { effort: 'medium' } };
      }
      config.phaseOneModel = undefined;
      delete config.phaseTwoModel;
      const provider = new MemoryPhaseModelProvider();
      const session = new MemorySession();
      const runner = new Runner({
        tracingDisabled: true,
        model: 'ordinary-runner-model',
        modelProvider: provider,
      });
      const agent = new SandboxAgent({
        name: 'sandbox',
        model: new ScriptedModel([
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
        capabilities: [capability],
      });
      await runner.run(agent, 'go', { sandbox: { session } });
      await session.close();
      const one = custom ? 'gpt-5.4-mini' : 'gpt-6-luna';
      const two = custom ? 'gpt-5.4' : 'gpt-6.2-sol';
      expect(provider.calls).toEqual([one, one, two, two]);
    },
  );

  it.each([false, true])(
    'isolates a shared plain model across phases (Runner settings %s)',
    async (override) => {
      const calls: string[] = [];
      const model = {
        target: 'original',
        async getResponse() {
          calls.push(this.target);
          this.target = 'used';
          return {
            usage: new Usage(),
            output: [
              fakeModelMessage(
                JSON.stringify({
                  rollout_summary: 'note',
                  rollout_slug: 'note',
                  raw_memory: 'note',
                }),
              ),
            ],
          };
        },
        getStreamedResponse() {
          throw new Error('unexpected stream');
        },
      };
      const capability = memory({ read: false, generate: { model } });
      const copy = capability.clone();
      (copy.generate!.phaseOneModel as typeof model).target = 'other';
      expect(model.target).toBe('original');
      const session = new MemorySession();
      const agent = new SandboxAgent({
        name: 'writer',
        capabilities: [capability],
        model: new ScriptedModel([modelResponse([fakeModelMessage('done')])]),
      });
      const runner = new Runner({
        tracingDisabled: true,
        ...(override && { modelSettings: { maxTokens: 512 } }),
      });
      await runner.run(agent, 'sample', { sandbox: { session } });
      await session.close();
      expect(calls).toEqual(['original', 'original']);
      expect(model.target).toBe('original');
    },
  );

  it.each([false, true])(
    'honors shared model edits alongside phase pins and Runner settings (%s)',
    async (override) => {
      const capability = memory({
        read: false,
        generate: {
          phaseOneModel: 'phase-one-model',
          ...(override && { model: 'initial' }),
        },
      });
      capability.generate!.model = ' gpt-5.4 ';
      expect(capability.generate!.phaseOneModel).toBe('phase-one-model');
      expect(capability.generate!.phaseTwoModel).toBe('gpt-5.4');
      const provider = new MemoryPhaseModelProvider();
      const session = new MemorySession();
      const runner = new Runner({
        tracingDisabled: true,
        modelProvider: provider,
        ...(override && { modelSettings: { maxTokens: 512 } }),
      });
      const agent = new SandboxAgent({
        name: 'sandbox',
        capabilities: [capability],
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [fakeModelMessage('done')],
          }),
        ]),
      });
      await runner.run(agent, 'remember', { sandbox: { session } });
      await session.close();
      expect(provider.calls).toEqual([
        'phase-one-model',
        'phase-one-model',
        'gpt-5.4',
        'gpt-5.4',
      ]);
    },
  );

  it('preserves cleared settings on pinned models through Runner binding', async () => {
    const provider = new MemoryPhaseModelProvider();
    const phaseOneModel = (await provider.getModel(
      'phase-one-model',
    )) as ScriptedModel;
    const phaseTwoModel = (await provider.getModel(
      'phase-two-model',
    )) as ScriptedModel;
    const capability = memory({
      read: false,
      generate: { phaseOneModel, phaseTwoModel },
    });
    capability.generate!.phaseOneModelSettings = undefined;
    delete capability.generate!.phaseTwoModelSettings;
    const session = new MemorySession();
    const agent = new SandboxAgent({
      name: 'sandbox',
      capabilities: [capability],
      model: new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('done')],
          usage: new Usage(),
        }),
      ]),
    });
    const runner = new Runner({
      tracingDisabled: true,
      modelSettings: { reasoning: { effort: 'low' } },
    });
    await runner.run(agent, 'Remember this.', { sandbox: { session } });
    await session.close();
    for (const phase of [phaseOneModel, phaseTwoModel]) {
      expect(phase.calls[0]?.request.modelSettings.reasoning?.effort).toBe(
        'low',
      );
    }
  });

  it('uses the invoking Runner model provider for memory generation phases', async () => {
    const session = new MemorySession();
    const provider = new MemoryPhaseModelProvider();
    const agentModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: agentModel,
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel: 'phase-one-model',
            phaseTwoModel: 'phase-two-model',
          },
        }),
      ],
    });
    const runner = new Runner({
      modelProvider: provider,
      modelSettings: { maxTokens: 512 },
    });

    const result = await runner.run(agent, 'Remember the model provider.', {
      sandbox: { session },
    });

    expect(result.finalOutput).toBe('done');
    await session.close();
    expect(provider.calls).toEqual([
      'phase-one-model',
      'phase-one-model',
      'phase-two-model',
      'phase-two-model',
    ]);
    expect(session.files.get('memories/phase_two_selection.json')).toContain(
      'runner-provider',
    );
  });

  it('uses the SDK session id as the rollout id before the runner group id', async () => {
    const sandboxSession = new MemorySession();
    const sdkSession = {
      async getSessionId() {
        return 'sdk-session';
      },
      async getItems() {
        return [];
      },
      async addItems() {},
      async popItem() {
        return undefined;
      },
      async clearSession() {},
    };
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nGrouped by SDK session.',
              rollout_slug: 'sdk-session',
              raw_memory: '- Prefer SDK session grouping for sandbox memory.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated memory.')],
        usage: new Usage(),
      }),
    ]);
    const agentModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: agentModel,
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });
    const runner = new Runner({ groupId: 'runner-group' });

    await runner.run(agent, 'Remember session grouping.', {
      sandbox: { session: sandboxSession },
      session: sdkSession,
    });
    await sandboxSession.close();

    expect(sandboxSession.files.has('sessions/sdk-session.jsonl')).toBe(true);
    expect(sandboxSession.files.has('sessions/runner-group.jsonl')).toBe(false);
  });

  it('uses conversation id before SDK session id for rollout grouping', async () => {
    const sandboxSession = new MemorySession();
    const sdkSession = {
      async getSessionId() {
        return 'sdk-session';
      },
      async getItems() {
        return [];
      },
      async addItems() {},
      async popItem() {
        return undefined;
      },
      async clearSession() {},
    };
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nGrouped by conversation.',
              rollout_slug: 'conversation-id',
              raw_memory: '- Prefer conversation grouping when provided.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated memory.')],
        usage: new Usage(),
      }),
    ]);
    const agentModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: agentModel,
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });

    await run(agent, 'Remember conversation grouping.', {
      sandbox: { session: sandboxSession },
      session: sdkSession,
      conversationId: 'conversation-id',
    });
    await sandboxSession.close();

    expect(sandboxSession.files.has('sessions/conversation-id.jsonl')).toBe(
      true,
    );
    expect(sandboxSession.files.has('sessions/sdk-session.jsonl')).toBe(false);
  });

  it('appends repeated rollout segments as compact JSONL records', async () => {
    const session = new MemorySession();
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('first')],
          usage: new Usage(),
        }),
        modelResponse({
          output: [fakeModelMessage('second')],
          usage: new Usage(),
        }),
      ]),
      capabilities: [
        memory({
          read: false,
          generate: createNoopMemoryGenerationConfig(2),
        }),
      ],
    });

    await run(agent, 'First turn.', {
      sandbox: { session },
      conversationId: 'same-rollout',
    });
    await run(agent, 'Second turn.', {
      sandbox: { session },
      conversationId: 'same-rollout',
    });

    const contents = session.files.get('sessions/same-rollout.jsonl');
    expect(contents).toBeDefined();
    expect(contents!.split('\n')).toHaveLength(3);
    expect(contents!.split('\n').filter(Boolean)).toHaveLength(2);
  });

  it('does not rewrite rollout JSONL from capped reads when appending', async () => {
    const session = new MemorySession();
    const storage = new SandboxMemoryStorage({ session });
    const existing = `${'x'.repeat(1_000_010)}\n`;
    session.files.set('sessions/large.jsonl', existing);

    await storage.appendJsonl('sessions/large.jsonl', { next: true });

    expect(session.files.get('sessions/large.jsonl')).toBe(
      `${existing}${JSON.stringify({ next: true })}\n`,
    );
    await expect(
      storage.readText('sessions/large.jsonl'),
    ).resolves.toHaveLength(1_000_000);
  });

  it('appends rollout JSONL with shell append when direct reads are unavailable', async () => {
    const session = scriptedSandboxSession([
      {
        method: 'execCommand',
        result: 'Process exited with code 0\nOutput:\n',
      },
    ]);
    const storage = new SandboxMemoryStorage({ session });

    await storage.appendJsonl('sessions/large.jsonl', { next: true });

    const [call] = session.calls;
    expect(call?.method).toBe('execCommand');
    const [args] = call?.args ?? [];
    expect((args as ExecCommandArgs).cmd).toContain(
      "printf '%s\\n' '{\"next\":true}' >> 'sessions/large.jsonl'",
    );
    expect((args as ExecCommandArgs).cmd).not.toContain(
      "cat 'sessions/large.jsonl'",
    );
    expect((args as ExecCommandArgs).cmd).not.toContain(
      "head -c 1000000 'sessions/large.jsonl'",
    );
    session.assertComplete();
  });

  it('serializes concurrent rollout JSONL appends to the same file', async () => {
    const session = new MemorySession();
    const storage = new SandboxMemoryStorage({ session });

    const originalMaterializeEntry = session.materializeEntry.bind(session);
    let writeCount = 0;
    let firstWriteStarted!: () => void;
    let releaseFirstWrite!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      firstWriteStarted = resolve;
    });
    const firstWriteRelease = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });

    session.materializeEntry = async (
      args: Parameters<MemorySession['materializeEntry']>[0],
    ): ReturnType<MemorySession['materializeEntry']> => {
      if (args.path === 'sessions/shared.jsonl') {
        writeCount += 1;
        if (writeCount === 1) {
          firstWriteStarted();
          await firstWriteRelease;
        }
      }
      return await originalMaterializeEntry(args);
    };

    const firstAppend = storage.appendJsonl('sessions/shared.jsonl', {
      turn: 1,
    });
    await firstWrite;
    const secondAppend = storage.appendJsonl('sessions/shared.jsonl', {
      turn: 2,
    });
    await Promise.resolve();
    releaseFirstWrite();

    await Promise.all([firstAppend, secondAppend]);

    expect(session.files.get('sessions/shared.jsonl')).toBe(
      `${JSON.stringify({ turn: 1 })}\n${JSON.stringify({ turn: 2 })}\n`,
    );
  });

  it('preserves exact shell-read text without synthetic marker newlines', async () => {
    const session = scriptedShellReadSession('  leading\ntrailing');
    const storage = new SandboxMemoryStorage({ session });

    await expect(storage.readText('memories/raw.txt')).resolves.toBe(
      '  leading\ntrailing',
    );
    const [args] = session.calls[0]?.args ?? [];
    expect((args as ExecCommandArgs).cmd).toContain(
      "printf '%s' '__OPENAI_AGENTS_MEMORY_READ_END__'",
    );
    expect((args as ExecCommandArgs).cmd).not.toContain(
      "printf '\\n%s\\n' '__OPENAI_AGENTS_MEMORY_READ_END__'",
    );
    session.assertComplete();
  });

  it('does not treat memory content as exec truncation metadata', async () => {
    const session = scriptedShellReadSession(
      'Original token count: 123\nmemory content',
    );
    const storage = new SandboxMemoryStorage({ session });

    await expect(storage.readText('memories/raw.txt')).resolves.toBe(
      'Original token count: 123\nmemory content',
    );
    session.assertComplete();
  });

  it('treats explicit shell-read missing markers as absent files', async () => {
    const session = scriptedSandboxSession([
      {
        method: 'execCommand',
        result:
          'Process exited with code 0\nOutput:\n__OPENAI_AGENTS_MEMORY_READ_MISSING__',
      },
    ]);
    const storage = new SandboxMemoryStorage({ session });

    await expect(storage.readText('memories/missing.txt')).resolves.toBeNull();
    session.assertComplete();
  });

  it('fails shell-backed reads when framing markers are missing', async () => {
    const session = scriptedSandboxSession([
      {
        method: 'execCommand',
        result:
          'Process exited with code 0\nOutput:\nread failed before markers',
      },
    ]);
    const storage = new SandboxMemoryStorage({ session });

    await expect(storage.readText('memories/raw.txt')).rejects.toThrow(
      'Failed to read memory file "memories/raw.txt" from shell output.',
    );
    session.assertComplete();
  });

  it('hydrates memory from an external store and mirrors writes back', async () => {
    const session = new MemorySession();
    const store = new InMemoryMemoryStore();
    await store.write(
      'memories/memory_summary.md',
      new TextEncoder().encode('Stored summary.'),
    );
    await store.write(
      'memories/MEMORY.md',
      new TextEncoder().encode('Stored handbook.'),
    );
    await store.write(
      'memories/live.md',
      new TextEncoder().encode('Stored stale live file.'),
    );
    session.files.set('memories/live.md', 'Workspace live file.');
    const capability = memory({ store });
    capability.bind(session);

    const instructions = await capability.instructions(new Manifest());
    const storage = new SandboxMemoryStorage({ session, store });
    await storage.writeText('memories/MEMORY.md', 'Updated handbook.');

    expect(instructions).toContain('Stored summary.');
    expect(session.files.get('memories/live.md')).toBe('Workspace live file.');
    expect(session.files.get('memories/MEMORY.md')).toBe('Updated handbook.');
    expect(
      new TextDecoder().decode((await store.read('memories/MEMORY.md'))!),
    ).toBe('Updated handbook.');
  });

  it('falls back to the external store when direct sandbox reads miss', async () => {
    const session = scriptedSandboxSession([
      {
        method: 'readFile',
        error: missingFileError('memories/raw_memories/rollout.md'),
      },
      {
        method: 'readFile',
        error: missingFileError('sessions/from-store.jsonl'),
      },
      { method: 'materializeEntry', result: undefined },
      {
        method: 'readFile',
        error: missingFileError('sessions/from-store.jsonl'),
      },
      { method: 'materializeEntry', result: undefined },
    ]);
    const store = new InMemoryMemoryStore();
    await store.write(
      'memories/raw_memories/rollout.md',
      new TextEncoder().encode('Stored raw memory.'),
    );
    const storage = new SandboxMemoryStorage({ session, store });

    await expect(
      storage.readText('memories/raw_memories/rollout.md'),
    ).resolves.toBe('Stored raw memory.');
    await storage.appendJsonl('sessions/from-store.jsonl', { turn: 1 });
    await storage.appendJsonl('sessions/from-store.jsonl', { turn: 2 });

    expect(
      new TextDecoder().decode(
        (await store.read('sessions/from-store.jsonl'))!,
      ),
    ).toBe(`${JSON.stringify({ turn: 1 })}\n${JSON.stringify({ turn: 2 })}\n`);
    session.assertComplete();
  });

  it('uses runner group id and generated fallback rollout ids when no session id exists', async () => {
    const groupedSession = new MemorySession();
    const fallbackSession = new MemorySession();
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nGrouped by runner.',
              rollout_slug: 'runner-group',
              raw_memory: '- Prefer group id when no session id exists.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nUsed fallback id.',
              rollout_slug: 'fallback-id',
              raw_memory:
                '- Generate a file-safe fallback id when no grouping id exists.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated grouped memory.')],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('Consolidated fallback memory.')],
        usage: new Usage(),
      }),
    ]);
    const createAgent = (model: Model) =>
      new SandboxAgent({
        name: 'sandbox',
        model,
        capabilities: [
          memory({
            read: false,
            generate: {
              phaseOneModel,
              phaseTwoModel,
            },
          }),
        ],
      });

    await new Runner({ groupId: 'runner-group' }).run(
      createAgent(
        new ScriptedModel([
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
      ),
      'Remember group fallback.',
      {
        sandbox: { session: groupedSession },
      },
    );
    await groupedSession.close();

    expect(groupedSession.files.has('sessions/runner-group.jsonl')).toBe(true);

    await run(
      createAgent(
        new ScriptedModel([
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
      ),
      'Remember generated fallback.',
      {
        sandbox: { session: fallbackSession },
      },
    );
    await fallbackSession.close();

    const fallbackRolloutFiles = [...fallbackSession.files.keys()].filter(
      (path) => path.startsWith('sessions/') && path.endsWith('.jsonl'),
    );
    expect(fallbackRolloutFiles).toHaveLength(1);
    expect(fallbackRolloutFiles[0]).not.toBe('sessions/runner-group.jsonl');
  });

  it('supports multiple independent memory layouts in one sandbox session', async () => {
    const session = new MemorySession();
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nAgent A memory.',
              rollout_slug: 'agent-a',
              raw_memory: '- Agent A raw memory.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nAgent B memory.',
              rollout_slug: 'agent-b',
              raw_memory: '- Agent B raw memory.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated agent A memory.')],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('Consolidated agent B memory.')],
        usage: new Usage(),
      }),
    ]);
    const createAgent = (
      name: string,
      memoriesDir: string,
      sessionsDir: string,
    ) =>
      new SandboxAgent({
        name,
        model: new ScriptedModel([
          modelResponse({
            output: [fakeModelMessage('done')],
            usage: new Usage(),
          }),
        ]),
        capabilities: [
          memory({
            read: false,
            layout: { memoriesDir, sessionsDir },
            generate: {
              phaseOneModel,
              phaseTwoModel,
            },
          }),
        ],
      });

    await run(
      createAgent('agent-a', 'agent_a_memory', 'agent_a_sessions'),
      'A',
      {
        sandbox: { session },
      },
    );
    await run(
      createAgent('agent-b', 'agent_b_memory', 'agent_b_sessions'),
      'B',
      {
        sandbox: { session },
      },
    );
    await session.close();

    expect(session.files.get('agent_a_memory/raw_memories.md')).toContain(
      'Agent A raw memory.',
    );
    expect(session.files.get('agent_b_memory/raw_memories.md')).toContain(
      'Agent B raw memory.',
    );
  });

  it('marks interrupted runs in the phase-one prompt', async () => {
    const session = new MemorySession();
    const approvalTool = tool({
      name: 'needs_approval',
      description: 'requires approval',
      parameters: z.object({}),
      needsApproval: true,
      execute: async () => 'approved',
    });
    const phaseOneModel = new RecordingModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nInterrupted for approval.',
              rollout_slug: 'approval-interruption',
              raw_memory: '- Approval interruptions should be marked.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated memory.')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: new ScriptedModel([
        modelResponse({
          output: [
            {
              type: 'function_call',
              id: 'approval-1',
              callId: 'approval-1',
              name: 'needs_approval',
              status: 'completed',
              arguments: '{}',
            },
          ],
          usage: new Usage(),
        }),
      ]),
      tools: [approvalTool],
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });

    const result = await run(agent, 'Needs approval.', {
      sandbox: { session },
    });

    expect(result.interruptions).toHaveLength(1);
    await session.close();
    expect(JSON.stringify(phaseOneModel.requests[0])).toContain(
      'terminal_state',
    );
    expect(JSON.stringify(phaseOneModel.requests[0])).toContain('interrupted');
  });

  it('skips phase two when phase one returns a no-op extraction', async () => {
    const session = new MemorySession();
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '',
              rollout_slug: '',
              raw_memory: '',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new ScriptedModel([]);
    const agentModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: agentModel,
      capabilities: [
        memory({
          read: false,
          generate: {
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });

    await run(agent, 'A one-off turn with no durable memory.', {
      sandbox: { session },
    });
    await session.close();

    expect(session.files.has('memories/raw_memories.md')).toBe(false);
    expect(session.files.has('memories/phase_two_selection.json')).toBe(false);
    expect(
      [...session.files.keys()].some((path) =>
        path.startsWith('memories/raw_memories/'),
      ),
    ).toBe(false);
  });

  function storageWithRawMemories(
    timestamps: Record<string, string | undefined>,
  ) {
    const session = new MemorySession();
    for (const [id, timestamp] of Object.entries(timestamps)) {
      session.files.set(
        `memories/raw_memories/${id}.md`,
        [
          `rollout_id: ${id}`,
          `rollout_summary_file: rollout_summaries/${id}.md`,
          timestamp === undefined ? '' : `updated_at: ${timestamp}`,
          '',
          `Memory ${id}.`,
        ].join('\n'),
      );
    }
    return new SandboxMemoryStorage({ session });
  }

  it('keeps fractional precision and breaks equal instants by descending rollout ID', async () => {
    const storage = storageWithRawMemories({
      newer: '2026-11-17T04:30:00.123456002Z',
      older: '2026-11-17T04:30:00.123456001Z',
      utc: '2026-11-17T04:30:00.100Z',
      west: '2026-11-16T23:30:00.1-0500',
      previous: '2026-11-17T03:30:00.1+0000',
    });
    const options = {
      memoriesDir: 'memories',
      maxRawMemoriesForConsolidation: 4,
    };
    const { selected } = await storage.buildPhaseTwoInputSelection(options);
    expect(selected.map((item) => item.rolloutId)).toEqual([
      'newer',
      'older',
      'west',
      'utc',
    ]);
    expect(selected[2].updatedAt).toBe('2026-11-16T23:30:00.1-0500');

    await storage.writePhaseTwoSelection({
      memoriesDir: 'memories',
      selectedItems: selected,
    });
    const next = await storage.buildPhaseTwoInputSelection({
      memoriesDir: 'memories',
      maxRawMemoriesForConsolidation: 3,
    });
    expect(next.retainedRolloutIds).toEqual(
      new Set(['newer', 'older', 'west']),
    );
    expect(next.removed.map((item) => item.rolloutId)).toEqual(['utc']);
  });

  it('keeps legacy timestamps in lexical order with missing and unknown values last', async () => {
    const storage = storageWithRawMemories({
      x: 'unknown',
      z: '',
      y: undefined,
      unzoned: '2026-01-01T00:00:00',
      invalid: '2026-02-30T12:00:00Z',
      valid: '2026-03-01T00:00:00Z',
      text: 'legacy',
    });
    const { selected } = await storage.buildPhaseTwoInputSelection({
      memoriesDir: 'memories',
      maxRawMemoriesForConsolidation: 7,
    });
    expect(selected.map((item) => item.rolloutId)).toEqual([
      'text',
      'valid',
      'invalid',
      'unzoned',
      'z',
      'y',
      'x',
    ]);
  });

  it('selects the newest raw memory across UTC offsets and reports removals', async () => {
    const session = new MemorySession();
    const oldTimestamp = '2026-11-17T09:00:00.000+05:30';
    session.files.set(
      'memories/raw_memories/old-rollout.md',
      [
        'rollout_id: old-rollout',
        `updated_at: ${oldTimestamp}`,
        'rollout_path: sessions/old-rollout.jsonl',
        'rollout_summary_file: rollout_summaries/old-rollout_old.md',
        'terminal_state: completed',
        '',
        '- Old memory that should be rotated out.',
        '',
      ].join('\n'),
    );
    session.files.set(
      'memories/phase_two_selection.json',
      `${JSON.stringify(
        {
          version: 1,
          updated_at: oldTimestamp,
          selected: [
            {
              rollout_id: 'old-rollout',
              updated_at: oldTimestamp,
              rollout_path: 'sessions/old-rollout.jsonl',
              rollout_summary_file: 'rollout_summaries/old-rollout_old.md',
              terminal_state: 'completed',
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const phaseOneModel = new ScriptedModel([
      modelResponse({
        output: [
          fakeModelMessage(
            JSON.stringify({
              rollout_summary: '# Rollout\n\nNew memory.',
              rollout_slug: 'new-memory',
              raw_memory: '- New memory should be selected.',
            }),
          ),
        ],
        usage: new Usage(),
      }),
    ]);
    const phaseTwoModel = new RecordingModel([
      modelResponse({
        output: [fakeModelMessage('Consolidated memory.')],
        usage: new Usage(),
      }),
    ]);
    const agentModel = new ScriptedModel([
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: agentModel,
      capabilities: [
        memory({
          read: false,
          generate: {
            maxRawMemoriesForConsolidation: 1,
            phaseOneModel,
            phaseTwoModel,
          },
        }),
      ],
    });

    // The previous rollout was updated at 03:30 UTC despite its later local clock.
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2026-11-17T04:30:00.000Z'),
    });
    try {
      await run(agent, 'Remember the newest memory.', {
        conversationId: 'new-rollout',
        sandbox: { session },
      });
      await session.close();
    } finally {
      vi.useRealTimers();
    }

    const selection = session.files.get('memories/phase_two_selection.json');
    expect(JSON.parse(selection!).selected).toMatchObject([
      {
        rollout_id: 'new-rollout',
        updated_at: '2026-11-17T04:30:00.000+00:00',
      },
    ]);
    expect(session.files.get('memories/raw_memories.md')).toContain(
      'New memory should be selected.',
    );
    expect(session.files.get('memories/raw_memories.md')).not.toContain(
      'Old memory that should be rotated out.',
    );
    expect(JSON.stringify(phaseTwoModel.requests[0])).toContain(
      'rollout_id=old-rollout',
    );
  });

  function clickModel() {
    return new ScriptedModel([
      modelResponse([
        {
          type: 'computer_call',
          callId: 'click',
          status: 'completed',
          actions: [{ type: 'click', x: 1, y: 1, button: 'left' }],
        },
      ]),
      modelResponse([assistantMessage('done')]),
    ]);
  }

  it('releases the paused peer computer after a public context round trip', async () => {
    const { runner, context } = approvalGraph();
    const dispose = vi.fn(async () => {});
    const root = new Agent({
      name: 'peer',
      tools: [
        computerTool({
          needsApproval: true,
          computer: { create: async () => new FakeComputer(), dispose },
        }),
      ],
      model: clickModel(),
    });
    const paused = await runner.run(root, 'go', { context });
    paused.state.approve(paused.interruptions[0]);
    const restored = await RunState.fromStringWithContext(
      root,
      paused.state.toString(),
      context,
    );
    await runner.run(root, restored);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each(['earlier', 'later', 'shared', 'unused', 'restored'] as const)(
    'keeps the paused peer computer after rejecting a delegate (%s)',
    async (mode) => {
      const { root, runner, context } = approvalGraph();
      const first = new FakeComputer();
      const click = vi.spyOn(first, 'click');
      const create = vi.fn(async () => first);
      const dispose = vi.fn(async () => {});
      const device = computerTool({
        needsApproval: true,
        computer: { create, dispose },
      });
      const sibling = new Agent({
        name: 'peer',
        tools: [device],
        model: clickModel(),
      });
      const { root: child } = approvalGraph();
      const ownDispose = vi.fn(async () => {});
      if (mode !== 'unused')
        child.tools.push(
          mode === 'shared'
            ? device
            : computerTool({
                computer: {
                  create: async () => new FakeComputer(),
                  dispose: ownDispose,
                },
              }),
        );
      let hold = false;
      root.tools = [
        child.asTool({
          toolName: 'work',
          toolDescription: 'work',
          runOptions: { context },
          needsApproval: async () => hold,
        }),
      ];
      root.model = callModel('work', { input: 'go' });
      const pause = () => runner.run(sibling, 'go', { context });
      const prior = mode === 'later' ? undefined : await pause();
      const one = await runner.run(root, 'go');
      const other = prior ?? (await pause());
      hold = true;
      const renewed = await runner.run(root, one.state);
      renewed.state.reject(renewed.interruptions[0]);
      const decision =
        mode === 'restored'
          ? await RunState.fromString<undefined, typeof root>(
              root,
              renewed.state.toString(),
            )
          : renewed.state;
      await runner.run(root, decision);
      expect(dispose).not.toHaveBeenCalled();
      expect(ownDispose).toHaveBeenCalledTimes(
        mode === 'unused' || mode === 'shared' ? 0 : 1,
      );
      other.state.approve(other.interruptions[0]);
      await runner.run(sibling, other.state);
      expect(create).toHaveBeenCalledTimes(1);
      expect(click).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['hook', 'sibling', 'policy', 'streamed policy'] as const)(
    'releases an unpublished computer after a failed %s',
    async (kind) => {
      const { runner, context, root } = approvalGraph();
      const { events, computer } = trackedComputer();
      const child = new Agent({
        name: 'child',
        model: callModel('check'),
        tools: [
          computer,
          tool({
            name: 'check',
            description: 'check',
            parameters: z.object({}),
            needsApproval: true,
            execute: () => 'ok',
          }),
        ],
      });
      const fail = () => {
        throw new Error('parent failed');
      };
      const calls = [
        functionCall('nested', { input: 'go' }, { callId: 'nested' }),
      ];
      if (kind === 'sibling')
        calls.push(functionCall('peer', {}, { callId: 'peer' }));
      const parent = new Agent({
        name: 'parent',
        handoffs: root.handoffs,
        tools: [
          child.asTool({ toolName: 'nested', toolDescription: 'nested' }),
          tool({
            name: 'peer',
            description: 'peer',
            parameters: z.object({}),
            errorFunction: null,
            execute: fail,
          }),
        ],
        model: new ScriptedModel([
          modelResponse([
            ...calls,
            ...(kind.endsWith('policy')
              ? [
                  {
                    type: 'shell_call' as const,
                    callId: 'shell',
                    status: 'completed' as const,
                    action: { commands: ['check'] },
                  },
                ]
              : []),
          ]),
        ]),
      });
      if (kind.endsWith('policy'))
        parent.tools.push(
          shellTool({
            needsApproval: async () => fail(),
            shell: {
              async run() {
                return { output: [] };
              },
            },
          }),
        );
      if (kind === 'hook') parent.on('agent_tool_end', fail);
      await expect(async () => {
        const options = {
          context,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        };
        if (kind === 'streamed policy') {
          const result = await runner.run(parent, 'go', {
            ...options,
            stream: true,
          });
          await result.completed;
        } else {
          await runner.run(parent, 'go', options);
        }
      }).rejects.toThrow('parent failed');
      expect(events).toEqual(['create1', 'dispose1']);
    },
  );

  it.each([false, true])(
    'releases a paused child computer after a parent veto (restore %s)',
    async (restore) => {
      const { runner, context, root } = approvalGraph();
      const { events, computer } = trackedComputer();
      const child = new Agent({
        name: 'child',
        model: callModel('act'),
        tools: [computer, ...root.tools],
        toolUseBehavior: 'stop_on_first_tool',
      });
      let veto = false;
      const nested = child.asTool({
        toolName: 'nested',
        toolDescription: 'nested',
      });
      nested.inputGuardrails = [
        defineToolInputGuardrail({
          name: 'check',
          run: async () =>
            veto
              ? ToolGuardrailFunctionOutputFactory.rejectContent('veto')
              : ToolGuardrailFunctionOutputFactory.allow(),
        }),
      ];
      root.tools = [nested];
      root.model = callModel('nested', { input: 'go' });
      const first = await runner.run(root, 'go', { context });
      expect(events).toEqual(['create1']);
      veto = true;
      first.state.approve(first.interruptions[0]);
      const state = restore
        ? await RunState.fromStringWithContext(
            root,
            first.state.toString(),
            context,
          )
        : first.state;
      const result = await runner.run(root, state);
      expect(result.interruptions).toHaveLength(0);
      expect(events).toEqual(['create1', 'dispose1']);
      const fresh = new Agent({
        name: 'fresh',
        tools: [computer],
        model: new ScriptedModel([modelResponse([assistantMessage('done')])]),
      });
      await runner.run(fresh, 'again', { context });
      expect(events.slice(2)).toEqual(['create2', 'dispose2']);
    },
  );

  it.each(['direct', 'relay', 'outer', 'separate'] as const)(
    'releases a restored computer on an unstarted %s rejection',
    async (kind) => {
      const { runner, context } = approvalGraph();
      const { events, computer } = trackedComputer();
      const leafCaller =
        kind === 'outer'
          ? context
          : kind === 'separate'
            ? new RunContext({})
            : undefined;
      const child = new Agent({
        name: 'child',
        tools: [
          computer,
          tool({
            name: 'check',
            description: 'check',
            parameters: z.object({}),
            needsApproval: true,
            execute: () => 'ok',
          }),
        ],
        model: callModel('check'),
      });
      const relay = new Agent({
        name: 'relay',
        tools: [
          child.asTool({
            toolName: 'nested',
            toolDescription: 'nested',
            runOptions: leafCaller ? { context: leafCaller } : undefined,
          }),
        ],
        model: callModel('nested', { input: 'go' }),
        toolUseBehavior: 'stop_on_first_tool',
      });
      let hold = false;
      const parent = new Agent({
        name: 'parent',
        handoffs: kind !== 'direct' ? approvalGraph().root.handoffs : [],
        toolUseBehavior: 'stop_on_first_tool',
        model: callModel('work', { input: 'go' }),
        tools: [
          (kind !== 'direct' ? relay : child).asTool({
            toolName: 'work',
            toolDescription: 'work',
            needsApproval: async () => hold,
            runOptions: leafCaller
              ? { context: new RunContext({}) }
              : undefined,
          }),
        ],
      });
      const first = await runner.run(parent, 'go', { context });
      hold = true;
      const second = await runner.run(parent, first.state);
      second.state.reject(second.interruptions[0]);
      const resumed = await RunState.fromStringWithContext(
        parent,
        second.state.toString(),
        context,
      );
      await runner.run(parent, resumed);
      expect(events).toEqual(['create1', 'dispose1']);
      const peer = new Agent({
        name: 'peer',
        tools: [computer],
        model: new ScriptedModel([modelResponse([assistantMessage('done')])]),
      });
      await runner.run(peer, 'fresh', { context: leafCaller ?? context });
      expect(events).toEqual(['create1', 'dispose1', 'create2', 'dispose2']);
    },
  );

  // Suspend an approved restored call while an unrelated callback runs
  // on the same browser receiver. Neither can identify the other's stack.
  function latch() {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { ready, release };
  }

  it.each([
    'listed',
    'prefetched',
    'filter',
    'create',
    'init',
    'guardrails',
  ] as const)(
    'isolates a concurrent browser reader during %s',
    async (phase) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      onTestFinished(() => {
        browser.mockRestore();
      });
      const { runner, root, context } = approvalGraph();
      const started = latch();
      const finish = latch();
      const query = { toolName: 'act', callId: 'act1' };
      const conflict = /Ambiguous tool approval.*separate RunContext/;
      root.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          needsApproval: true,
          async execute() {
            started.release();
            await finish.ready;
            return 'ok';
          },
        }),
      ];
      const paused = await runner.run(root, 'go');
      const restored = await RunState.fromStringWithContext(
        root,
        paused.state.toString(),
        context,
      );
      restored.approve(restored.getInterruptions()[0]);
      const active = runner.run(root, restored);
      try {
        await Promise.race([started.ready, active]);
        const definition = {
          name: 'act',
          inputSchema: {
            type: 'object' as const,
            properties: {},
            required: [],
            additionalProperties: false,
          },
        };
        const server = {
          name: 'server',
          cacheToolsList: false,
          async connect() {},
          async close() {},
          async invalidateToolsCache() {},
          async listTools() {
            return [definition];
          },
          async callTool() {
            return [];
          },
        };
        const pending = latch();
        const observed = latch();
        let read: unknown;
        const inspect = async (caller: RunContext) => {
          await pending.ready;
          try {
            read = caller.isToolApproved(query);
          } catch (error) {
            read = error;
          }
          observed.release();
        };
        if (phase === 'guardrails') {
          const peer = new Agent({ name: 'peer' });
          const check = async ({
            context: reader,
          }: {
            context: RunContext;
          }) => ({
            tripwireTriggered: reader.isToolApproved(query) !== true,
            outputInfo: null,
          });
          const input = defineInputGuardrail({ name: 'input', execute: check });
          const output = defineOutputGuardrail({
            name: 'output',
            execute: check,
          });
          const separate = new RunContext({});
          const args = {
            agent: peer,
            context,
            input: 'input',
            agentOutput: 'sensitive',
            toolCall: functionCall('act', {}, { callId: query.callId }),
            output: 'sensitive',
          };
          expect(
            (await output.run({ ...args, context: separate })).output
              .tripwireTriggered,
          ).toBe(true);
          await expect(input.run(args)).rejects.toThrow(conflict);
          await expect(output.run(args)).rejects.toThrow(conflict);
          const policy = async ({
            context: reader,
          }: {
            context: RunContext;
          }) =>
            reader.isToolApproved(query)
              ? ToolGuardrailFunctionOutputFactory.allow()
              : ToolGuardrailFunctionOutputFactory.rejectContent('blocked');
          await expect(
            defineToolInputGuardrail({ name: 'input', run: policy }).run(args),
          ).rejects.toThrow(conflict);
          await expect(
            defineToolOutputGuardrail({ name: 'output', run: policy }).run(
              args,
            ),
          ).rejects.toThrow(conflict);
          return;
        }
        if (phase === 'listed' || phase === 'prefetched') {
          const peer = new Agent({
            name: 'peer',
            ...(phase === 'listed'
              ? { mcpServers: [server] }
              : { tools: [mcpToFunctionTool(definition, server, false)] }),
            mcpConfig: {
              toolNeedsApproval: (ctx) => ctx.isToolApproved(query) !== true,
            },
          });
          const [candidate] = await peer.getAllTools(context);
          if (candidate.type !== 'function')
            throw new Error('Expected a function tool');
          await expect(
            candidate.needsApproval(context, {}, query.callId),
          ).rejects.toThrow(conflict);
          return;
        }
        const events: string[] = [];
        if (phase === 'filter') {
          await expect(
            getAllMcpTools({
              runContext: context,
              agent: new Agent({ name: 'peer' }),
              includeServerInToolNames: true,
              mcpServers: [
                {
                  ...server,
                  async toolFilter({ runContext }) {
                    await inspect(runContext);
                    return false;
                  },
                },
                {
                  ...server,
                  name: 'failed',
                  async listTools() {
                    throw new Error('offline');
                  },
                },
              ],
            }),
          ).rejects.toThrow(/offline/);
        } else {
          const slow = computerTool({
            computer: {
              async create({ runContext }) {
                if (phase === 'create') await inspect(runContext);
                return Object.assign(new FakeComputer(), {
                  async initRun(ctx: RunContext) {
                    if (phase === 'init') await inspect(ctx);
                  },
                });
              },
              async dispose() {
                events.push('disposed');
              },
            },
          });
          const bad = computerTool({
            name: 'computer_use_preview',
            computer: {
              async create() {
                if (phase === 'create') throw new Error('offline');
                return Object.assign(new FakeComputer(), {
                  async initRun() {
                    throw new Error('offline');
                  },
                });
              },
            },
          });
          await expect(
            runner.run(new Agent({ name: 'peer', tools: [slow, bad] }), 'go', {
              context,
            }),
          ).rejects.toThrow('offline');
        }
        expect(events).toEqual([]);
        pending.release();
        await observed.ready;
        expect(String(read)).toMatch(conflict);
        if (phase !== 'filter')
          await vi.waitFor(() => expect(events).toEqual(['disposed']));
      } finally {
        finish.release();
        await active;
      }
    },
  );

  it.each(['original', 'wrapper', 'factory'] as const)(
    'keeps cleanup for the same provider when rebuilding the tool (%s)',
    async (kind) => {
      const { runner, context } = approvalGraph();
      const { computer, events } = trackedComputer();
      const provider = computer.computer;
      if (typeof provider !== 'object' || !('create' in provider))
        throw new Error('expected provider');
      const next =
        kind === 'original'
          ? provider
          : kind === 'wrapper'
            ? { ...provider }
            : {
                create: (...args: Parameters<typeof provider.create>) =>
                  provider.create(...args),
                dispose: provider.dispose,
              };
      const model = clickModel();
      const original = new Agent({
        name: 'operator',
        tools: [computer],
        model,
      });
      const paused = await runner.run(original, 'go', { context });
      paused.state.approve(paused.interruptions[0]);
      const target = new Agent({
        name: 'operator',
        tools: [computerTool({ computer: next, needsApproval: true })],
        model,
      });
      const saved = await RunState.fromStringWithContext(
        target,
        paused.state.toString(),
        context,
      );
      await runner.run(target, saved);
      expect(events).toEqual([
        'create1',
        'create2',
        'click2',
        'dispose1',
        'dispose2',
      ]);
      original.model = new ScriptedModel([
        modelResponse([assistantMessage('done')]),
      ]);
      await runner.run(original, 'again', { context });
      expect(events.slice(5)).toEqual(['create3', 'dispose3']);
    },
  );

  it.each([true, false])(
    'keeps the parent approval in a sequential output extractor (browser %s)',
    async (browser) => {
      const spy = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(browser);
      onTestFinished(() => {
        spy.mockRestore();
      });
      const child = new Agent({
        name: 'child',
        model: new ScriptedModel([modelResponse([assistantMessage('yes')])]),
      });
      const root = new Agent({
        name: 'root',
        handoffs: ['left', 'right'].map((toolNameOverride) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride },
          ),
        ),
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse([
            functionCall('delegate', { input: 'foo' }, { callId: 'pass' }),
          ]),
        ]),
        tools: [
          child.asTool({
            toolName: 'delegate',
            toolDescription: 'delegate',
            needsApproval: true,
            customOutputExtractor: async (result) =>
              String(
                result.runContext.isToolApproved({
                  toolName: result.agentToolInvocation.toolName,
                  callId: result.agentToolInvocation.toolCallId!,
                }),
              ),
          }),
        ],
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const context = new RunContext({});
      const paused = await runner.run(root, 'go', { context });
      const resume = await RunState.fromStringWithContext(
        root,
        paused.state.toString(),
        context,
      );
      resume.approve(resume.getInterruptions()[0]);
      expect((await runner.run(root, resume)).finalOutput).toBe('true');
    },
  );

  it.each(['approve', 'reject'] as const)(
    'preserves computer cleanup after an intermediate %s',
    async (decision) => {
      const { runner, root, context } = approvalGraph();
      const { events, computer } = trackedComputer();
      root.tools = [computer];
      root.model = clickModel();
      const first = await runner.run(root, 'go', { context });
      const offline = await RunState.fromString(root, first.state.toString());
      offline[decision](offline.getInterruptions()[0]);
      const checked = await RunState.fromStringWithContext(
        root,
        offline.toString(),
        new RunContext({}),
      );
      const final = await RunState.fromStringWithContext(
        root,
        checked.toString(),
        context,
      );
      await runner.run(root, final);
      expect(events).toEqual([
        'create1',
        ...(decision === 'approve' ? ['click1'] : []),
        'dispose1',
      ]);
      root.model = new ScriptedModel([
        modelResponse([assistantMessage('done')]),
      ]);
      await runner.run(root, 'new', { context });
      expect(events.slice(-2)).toEqual(['create2', 'dispose2']);
    },
  );

  it.each(['input', 'output', 'policy'] as const)(
    'mixes browser callbacks from two module instances (%s)',
    async (kind) => {
      const { root, context, runner } = approvalGraph();
      const current = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      vi.resetModules();
      const other = await import('../src');
      const second = vi
        .spyOn(
          await import('@openai/agents-core/_shims'),
          'isBrowserEnvironment',
        )
        .mockReturnValue(true);
      try {
        const seen: Array<boolean | undefined> = [];
        const read = (receiver: RunContext<any>) =>
          seen.push(
            receiver.isToolApproved({ toolName: 'act', callId: 'act1' }),
          );
        const guard = {
          name: 'inspect',
          run: async ({ context: receiver }: { context: RunContext<any> }) => {
            read(receiver);
            return ToolGuardrailFunctionOutputFactory.allow();
          },
        };
        const policy = other.tool({
          name: 'source',
          description: 'source',
          parameters: z.object({}),
          needsApproval: async (receiver) => {
            read(receiver);
            return true;
          },
          execute: () => 'source',
        }).needsApproval;
        const execute = vi.fn(() => 'done');
        root.tools = [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            needsApproval: kind === 'policy' ? policy : true,
            inputGuardrails:
              kind === 'input' ? [other.defineToolInputGuardrail(guard)] : [],
            outputGuardrails:
              kind === 'output' ? [other.defineToolOutputGuardrail(guard)] : [],
            execute,
          }),
        ];
        const paused = await runner.run(root, 'go');
        const saved = await RunState.fromStringWithContext(
          root,
          paused.state.toString(),
          context,
        );
        saved.approve(saved.getInterruptions()[0]);
        expect((await runner.run(root, saved)).finalOutput).toBe('done');
        expect(seen).toEqual(kind === 'policy' ? [undefined, true] : [true]);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        second.mockRestore();
        current.mockRestore();
      }
    },
  );

  it.each(['clone', 'reject', 'rebuild'] as const)(
    'releases a restored computer on an equivalent agent (%s)',
    async (variant) => {
      const { runner, context } = approvalGraph();
      const { events, computer } = trackedComputer();
      const original = new Agent({
        name: 'operator',
        tools: [computer],
        model: clickModel(),
      });
      const first = await runner.run(original, 'go', { context });
      if (variant === 'reject') first.state.reject(first.interruptions[0]);
      else first.state.approve(first.interruptions[0]);
      const target =
        variant === 'rebuild'
          ? new Agent({
              name: 'operator',
              tools: [computer],
              model: original.model,
            })
          : original.clone({});
      const saved = await RunState.fromStringWithContext(
        target,
        first.state.toString(),
        context,
      );
      await runner.run(target, saved);
      target.model = new ScriptedModel([
        modelResponse([assistantMessage('done')]),
      ]);
      await runner.run(target, 'again', { context });
      expect(events).toEqual([
        'create1',
        ...(variant === 'reject' ? [] : ['click1']),
        'dispose1',
        'create2',
        'dispose2',
      ]);
    },
  );

  it('releases a restored computer after saving an earlier pause again', async () => {
    const { runner, context } = approvalGraph();
    const { events, computer } = trackedComputer();
    const root = new Agent({
      name: 'operator',
      tools: [computer],
      model: new ScriptedModel([
        ...['first', 'second'].map((callId) =>
          modelResponse([
            {
              type: 'computer_call' as const,
              callId,
              status: 'completed' as const,
              actions: [
                { type: 'click' as const, x: 1, y: 1, button: 'left' as const },
              ],
            },
          ]),
        ),
        modelResponse([assistantMessage('done')]),
        modelResponse([assistantMessage('fresh')]),
      ]),
    });
    const first = await runner.run(root, 'go', { context });
    const resume = async (saved: string) => {
      const state = await RunState.fromStringWithContext(root, saved, context);
      state.approve(state.getInterruptions()[0]);
      return runner.run(root, state);
    };
    const second = await resume(first.state.toString());
    const saved = second.state.toString();
    first.state.toString();
    await resume(saved);
    await runner.run(root, 'again', { context });
    expect(events).toEqual([
      'create1',
      'click1',
      'click1',
      'dispose1',
      'create2',
      'dispose2',
    ]);
  });

  it.each(['child', 'root'] as const)(
    'ignores a computer owner copied into a different %s',
    async (kind) => {
      const { runner, context, root } = approvalGraph();
      const { computer, events } = trackedComputer();
      const operator = new Agent({
        name: 'operator',
        tools: [computer],
        model: clickModel(),
      });
      const paused = await runner.run(operator, 'go', { context });
      const borrowed = JSON.parse(paused.state.toString()).computerOwner;
      expect(borrowed).toBeTruthy();
      const child = new Agent({
        name: 'child',
        tools: root.tools,
        model: callModel('act'),
      });
      let hold = false;
      if (kind === 'child') {
        const unused = new Agent({ name: 'unused' });
        root.handoffs = [];
        root.tools = [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            needsApproval: async () => hold,
          }),
          unused.asTool({
            toolName: 'unused',
            toolDescription: 'unused',
            runOptions: { context },
          }),
        ];
        root.model = callModel('work', { input: 'go' });
      }
      const first = await runner.run(root, 'go', { context });
      hold = true;
      const pending =
        kind === 'child' ? await runner.run(root, first.state) : first;
      const saved = JSON.parse(pending.state.toString());
      if (kind === 'child') {
        const [key] = Object.keys(saved.pendingAgentToolRuns);
        saved.pendingAgentToolRuns[key] = JSON.stringify({
          ...JSON.parse(saved.pendingAgentToolRuns[key]),
          computerOwner: borrowed,
        });
      } else saved.computerOwner = borrowed;
      const state = await RunState.fromStringWithContext(
        root,
        JSON.stringify(saved),
        context,
      );
      state.reject(state.getInterruptions()[0]);
      await runner.run(root, state);
      expect(events).toEqual(['create1']);
      paused.state.approve(paused.interruptions[0]);
      await runner.run(operator, paused.state);
      expect(events).toEqual(['create1', 'click1', 'dispose1']);
    },
  );

  it.each([false, true])(
    'releases both computers after a caller change (restored %s)',
    async (restored) => {
      const { runner, context, root } = approvalGraph();
      const { computer, events } = trackedComputer();
      const opts = { context };
      const child = new Agent({
        name: 'child',
        tools: [computer, ...root.tools],
        model: new ScriptedModel(
          ['first', 'second'].map((callId) =>
            modelResponse([functionCall('act', {}, { callId })]),
          ),
        ),
      });
      let hold = false;
      root.model = callModel('work', { input: 'go' });
      root.tools = [
        child.asTool({
          toolName: 'work',
          toolDescription: 'work',
          needsApproval: async () => hold,
          runOptions: opts,
        }),
      ];
      const first = await runner.run(root, 'go', { context });
      first.state.approve(first.interruptions[0]);
      opts.context = new RunContext({});
      const second = await runner.run(root, first.state);
      expect(events).toEqual(['create1', 'create2', 'dispose1']);
      hold = true;
      const pending = await runner.run(root, second.state);
      pending.state.reject(pending.interruptions[0]);
      const result = restored
        ? await RunState.fromStringWithContext(
            root,
            pending.state.toString(),
            context,
          )
        : pending.state;
      await runner.run(root, result);
      expect(events).toEqual(['create1', 'create2', 'dispose1', 'dispose2']);
    },
  );

  it.each(['guardrail', 'computer', 'computer_use_preview'] as const)(
    'checks the other live browser reader during %s',
    async (kind) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      const { root, runner, context } = approvalGraph();
      const { root: peer } = approvalGraph();
      root.name = 'left';
      peer.name = 'right';
      let release!: () => void;
      let signal!: () => void;
      const entered = new Promise<void>((r) => {
        signal = r;
      });
      const wait = new Promise<void>((r) => {
        release = r;
      });
      const pause = async () => {
        signal();
        await wait;
      };
      const name = kind === 'guardrail' ? 'act' : kind;
      const callId = kind === 'guardrail' ? 'act1' : 'click';
      const execute = vi.fn(() => 'second');
      if (kind === 'guardrail') {
        root.outputGuardrails = [
          {
            name: 'check',
            async execute() {
              await pause();
              return { tripwireTriggered: false, outputInfo: null };
            },
          },
        ];
      } else {
        const device = new FakeComputer();
        device.click = pause;
        root.tools = [
          computerTool({ name: kind, computer: device, needsApproval: true }),
        ];
        root.model = clickModel();
      }
      peer.model = new ScriptedModel([
        modelResponse([functionCall(name, {}, { callId })]),
      ]);
      peer.tools = [
        tool({
          name,
          description: name,
          parameters: z.object({}),
          needsApproval:
            kind === 'guardrail'
              ? async (c) => !c.isToolApproved({ toolName: name, callId })
              : true,
          execute,
        }),
      ];
      try {
        const first = await runner.run(root, 'go', { context });
        const denied =
          kind === 'guardrail'
            ? undefined
            : await runner.run(peer, 'go', { context });
        first.state.approve(first.interruptions[0]);
        denied?.state.reject(denied.interruptions[0]);
        const active = runner.run(root, first.state);
        try {
          await Promise.race([active, entered]);
          await expect(
            runner.run(peer, denied?.state ?? 'go', {
              context,
              toolErrorFormatter({ runContext, toolName, callId }) {
                runContext.isToolApproved({ toolName, callId });
                return 'denied';
              },
            }),
          ).rejects.toThrow(/Ambiguous tool approval.*separate RunContext/);
          expect(execute).not.toHaveBeenCalled();
        } finally {
          release();
          await active;
        }
      } finally {
        browser.mockRestore();
      }
    },
  );

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'rejects conflicting live browser callbacks (restored approval %s, restored denial %s)',
    async (restoreA, restoreB) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      const { root, context, runner } = approvalGraph();
      const { root: peer, calls } = approvalGraph();
      root.name = 'left';
      peer.name = 'right';
      let release!: () => void;
      let signal!: () => void;
      const entered = new Promise<void>((resolve) => {
        signal = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const query = { toolName: 'act', callId: 'act1' };
      root.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          needsApproval: true,
          async execute() {
            signal();
            await wait;
            return 'done';
          },
        }),
      ];
      try {
        const left = await runner.run(root, 'go', { context });
        const right = await runner.run(peer, 'go', { context });
        left.state.approve(left.interruptions[0]);
        right.state.reject(right.interruptions[0]);
        const a = restoreA
          ? await RunState.fromStringWithContext(
              root,
              left.state.toString(),
              context,
            )
          : left.state;
        const b = restoreB
          ? await RunState.fromStringWithContext(
              peer,
              right.state.toString(),
              context,
            )
          : right.state;
        const active = runner.run(root, a);
        await Promise.race([entered, active]);
        try {
          await expect(
            runner.run(peer, b, {
              toolErrorFormatter({ runContext }) {
                expect(runContext).toBe(context);
                runContext.isToolApproved(query);
                return 'rejected';
              },
            }),
          ).rejects.toThrow(/Ambiguous tool approval.*separate RunContext/);
          expect(calls).toEqual([]);
        } finally {
          release();
          expect((await active).finalOutput).toBe('done');
        }
      } finally {
        browser.mockRestore();
      }
    },
  );

  it.each([
    'approval_rejected',
    'tool_not_found',
    'handoff',
    'guardrail',
    'input',
    'output',
    'final output',
    'resumed input',
    'resumed policy',
    'resumed output',
    'browser hook',
    'resumed end',
    'child session',
    'resumed batch',
    'resumed shell',
    'pending child',
    'pending child stream',
    'rejected child',
    'rejected child stream',
    'timed out invocation',
    'direct invocation',
    'direct invoke',
    'foreign invoke',
    'foreign timeout',
    'ordinary output',
    'direct tools',
    'direct tool predicate',
    'direct handoff predicate',
    'direct handoff invocation',
    'direct input guardrail',
    'direct output guardrail',
    'direct handoffs',
    'direct instructions',
    'direct prompt',
    'deferred device cleanup',
    'device only cleanup',
    'directory fallback',
    'patch fallback',
    'image fallback',
    'paused memory write',
    'multiple closes',
    'memory storage',
    'memory extraction',
    'explicit input',
    'sandbox preparation',
    'explicit stream',
    'explicit extractor',
    'post-run output',
    'nested stream',
    'nested stream with own caller',
    'nested stream with plain data',
    'computer disposal',
  ] as const)(
    'propagates browser approval ambiguity through %s recovery',
    async (kind) => {
      const browser = vi
        .spyOn(shims, 'isBrowserEnvironment')
        .mockReturnValue(true);
      const { root, context, runner } = approvalGraph();
      let release!: () => void;
      let signal!: () => void;
      const started = new Promise<void>((resolve) => {
        signal = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let resuming = false;
      root.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          async needsApproval() {
            if (kind === 'child session' && resuming) {
              signal();
              await wait;
            }
            return true;
          },
          async execute() {
            signal();
            await wait;
            return 'done';
          },
        }),
      ];
      const peer = approvalGraph().root;
      peer.model = new ScriptedModel([
        modelResponse([
          functionCall(
            kind === 'tool_not_found' ? 'missing' : 'act',
            {},
            { callId: 'other' },
          ),
        ]),
        modelResponse([assistantMessage('done')]),
      ]);
      const tools = new Runner({
        tracingDisabled: true,
        toolNotFoundBehavior: 'return_error_to_model',
        toolErrorFormatter({ runContext }) {
          runContext.isToolApproved({ toolName: 'act', callId: 'act1' });
          return 'rejected';
        },
      });
      const runPeer = async () => {
        const inspectCaller = () =>
          context.isToolApproved({ toolName: 'act', callId: 'act1' }) === true;
        if (
          kind === 'direct input guardrail' ||
          kind === 'direct output guardrail'
        ) {
          const params = {
            context,
            agent: peer,
            toolCall: functionCall('check', {}, { callId: 'other' }),
          };
          const guard = {
            name: 'check',
            async run() {
              inspectCaller();
              return ToolGuardrailFunctionOutputFactory.allow();
            },
          };
          return kind === 'direct input guardrail'
            ? runToolInputGuardrails({
                ...params,
                guardrails: [defineToolInputGuardrail(guard)],
              })
            : runToolOutputGuardrails({
                ...params,
                guardrails: [defineToolOutputGuardrail(guard)],
                toolOutput: 'result',
              });
        }
        if (kind === 'direct tool predicate') {
          const check = tool({
            name: 'inspect',
            description: 'inspect',
            parameters: z.object({}),
            isEnabled: inspectCaller,
            execute: () => 'ok',
          });
          return check.isEnabled(context, peer);
        }
        if (
          kind === 'direct handoff predicate' ||
          kind === 'direct handoff invocation'
        ) {
          const check = handoff(new Agent({ name: 'other' }), {
            isEnabled: inspectCaller,
            onHandoff: async () => {
              inspectCaller();
            },
          });
          return kind === 'direct handoff predicate'
            ? check.isEnabled({ agent: peer, runContext: context })
            : check.onInvokeHandoff(context, '');
        }
        if (kind === 'direct tools') {
          peer.tools = [
            tool({
              name: 'inspect',
              description: 'inspect',
              parameters: z.object({}),
              isEnabled: async () => inspectCaller(),
              execute: () => 'ok',
            }),
          ];
          return peer.getAllTools(context);
        }
        if (kind === 'direct handoffs') {
          peer.handoffs = [
            handoff(new Agent({ name: 'other' }), {
              isEnabled: async () => inspectCaller(),
            }),
          ];
          return peer.getEnabledHandoffs(context);
        }
        if (kind === 'direct instructions') {
          peer.instructions = async () => String(inspectCaller());
          return peer.getSystemPrompt(context);
        }
        if (kind === 'direct prompt') {
          peer.prompt = async () => ({ promptId: String(inspectCaller()) });
          return peer.getPrompt(context);
        }
        if (kind === 'directory fallback') {
          const client = new MemorySnapshotClient();
          vi.spyOn(client.session, 'listDir').mockImplementation(async () => {
            inspectCaller();
            return [];
          });
          const phases = new MemoryPhaseModelProvider();
          const other = new SandboxAgent({
            name: 'other',
            model: new ScriptedModel([
              modelResponse([assistantMessage('done')]),
            ]),
            capabilities: [
              memory({
                read: false,
                generate: true,
                store: new InMemoryMemoryStore(),
              }),
            ],
          });
          return new Runner({
            tracingDisabled: true,
            modelProvider: phases,
          }).run(other, 'go', { context, sandbox: { client } });
        }
        if (kind === 'patch fallback' || kind === 'image fallback') {
          class FakeChatCompletionsModel extends ScriptedModel {}
          const session = new MemorySession();
          const editor = session.createEditor();
          const create = vi
            .spyOn(editor, 'createFile')
            .mockImplementation(async () => {
              inspectCaller();
              return { status: 'completed' };
            });
          session.createEditor = () => editor;
          Object.assign(session, {
            viewImage: async () => {
              inspectCaller();
              throw new Error('unreachable');
            },
          });
          const call =
            kind === 'patch fallback'
              ? functionCall(
                  'apply_patch',
                  {
                    patch:
                      '*** Begin Patch\n*** Add File: first\n+foo\n*** Add File: second\n+bar\n*** End Patch',
                  },
                  { callId: 'patch' },
                )
              : functionCall(
                  'view_image',
                  { path: 'image.png' },
                  { callId: 'image' },
                );
          const model = new FakeChatCompletionsModel([
            modelResponse([call]),
            modelResponse([assistantMessage('done')]),
          ]);
          const other = new SandboxAgent({
            name: 'other',
            model,
            capabilities: [filesystem()],
          });
          try {
            return await runner.run(other, 'go', {
              context,
              sandbox: { session },
            });
          } finally {
            if (kind === 'patch fallback')
              expect(create).toHaveBeenCalledTimes(1);
            expect(model.calls).toHaveLength(1);
          }
        }
        if (kind === 'paused memory write') {
          const client = new MemorySnapshotClient();
          const store = new InMemoryMemoryStore();
          const original = store.write.bind(store);
          vi.spyOn(store, 'write').mockImplementation(async (path, data) => {
            if (path.endsWith('.jsonl')) inspectCaller();
            await original(path, data);
          });
          const paused = new SandboxAgent({
            name: 'paused',
            model: callModel('wait'),
            capabilities: [memory({ read: false, store })],
            tools: [
              tool({
                name: 'wait',
                description: 'wait',
                parameters: z.object({}),
                needsApproval: true,
                execute: () => 'ok',
              }),
            ],
          });
          try {
            return await runner.run(paused, 'go', {
              context,
              sandbox: { client },
            });
          } catch (error) {
            const state = (error as { state?: RunState<any, any> }).state;
            expect(state?.getInterruptions().map((item) => item.name)).toEqual([
              'wait',
            ]);
            expect(state?.toString()).toContain('wait');
            throw error;
          }
        }
        if (kind === 'ordinary output') {
          peer.tools = [
            tool({
              name: 'act',
              description: 'act',
              parameters: z.object({}),
              execute() {
                return {
                  toJSON() {
                    return context.isToolApproved({
                      toolName: 'act',
                      callId: 'act1',
                    });
                  },
                };
              },
            }),
          ];
          return runner.run(peer, 'go', { context });
        }
        if (kind === 'multiple closes') {
          const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
          onTestFinished(() => {
            warn.mockRestore();
          });
          const close = vi.fn(async () => {
            context.isToolApproved({ toolName: 'act', callId: 'act1' });
          });
          const client = {
            backendId: 'closing',
            async create() {
              const session = new MemorySession();
              session.close = close;
              return session;
            },
          };
          const last = new SandboxAgent({
            name: 'last',
            capabilities: [],
            model: new ScriptedModel([
              modelResponse([assistantMessage('done')]),
            ]),
          });
          const child = new SandboxAgent({
            name: 'first',
            capabilities: [],
            handoffs: [handoff(last, { toolNameOverride: 'transfer' })],
            model: callModel('transfer'),
          });
          peer.model = callModel('work', { input: 'go' });
          peer.tools = [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              runOptions: { context, sandbox: { client } },
            }),
          ];
          try {
            return await runner.run(peer, 'go', { context });
          } finally {
            expect(close).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledWith(
              'Failed to close one or more owned sandbox sessions.',
            );
          }
        }
        let factory = tool;
        if (kind === 'foreign invoke' || kind === 'foreign timeout') {
          vi.resetModules();
          factory = (await import('../src')).tool;
        }
        if (kind === 'timed out invocation' || kind === 'foreign timeout') {
          let finish!: () => void;
          const waitForTimeout = new Promise<void>((resolve) => {
            finish = resolve;
          });
          let inspect!: (work: Promise<boolean | undefined>) => void;
          const observed = new Promise<boolean | undefined>((resolve) => {
            inspect = resolve;
          });
          const slow = factory({
            name: 'slow',
            description: 'slow',
            parameters: z.object({}),
            timeoutMs: 5,
            async execute() {
              await waitForTimeout;
              inspect(
                Promise.resolve().then(() =>
                  context.isToolApproved({ toolName: 'act', callId: 'act1' }),
                ),
              );
              return 'done';
            },
          });
          if (kind === 'foreign timeout') await slow.invoke(context, '{}');
          else
            await invokeFunctionTool({
              tool: slow,
              runContext: context,
              input: '{}',
              details: {
                toolCall: functionCall('slow', {}, { callId: 'slow' }),
              },
            });
          finish();
          return observed;
        }
        if (
          kind === 'direct invocation' ||
          kind === 'direct invoke' ||
          kind === 'foreign invoke'
        ) {
          const direct = factory({
            name: 'lookup',
            description: 'lookup',
            parameters: z.object({}),
            execute() {
              context.isToolApproved({ toolName: 'act', callId: 'act1' });
              return 'done';
            },
          });
          return kind !== 'direct invocation'
            ? direct.invoke(context, '{}')
            : invokeFunctionTool({
                tool: direct,
                runContext: context,
                input: '{}',
              });
        }
        if (kind === 'memory storage' || kind === 'memory extraction') {
          const inspect = () =>
            context.isToolApproved({ toolName: 'act', callId: 'act1' });
          const store = new InMemoryMemoryStore();
          if (kind === 'memory storage')
            vi.spyOn(store, 'write').mockImplementation(async () => {
              inspect();
            });
          const phaseOneModel = new ScriptedModel([
            modelResponse([assistantMessage('done')]),
          ]);
          const sandbox = new SandboxAgent({
            name: 'reader',
            model: new ScriptedModel([
              modelResponse([assistantMessage('done')]),
            ]),
            capabilities: [
              memory({ read: false, store, generate: { phaseOneModel } }),
            ],
          });
          const reader = new Runner({ tracingDisabled: true });
          if (kind === 'memory extraction')
            reader.on('agent_start', (_ctx, agent) => {
              if (agent.name === 'sandbox-memory-phase-one') inspect();
            });
          return reader.run(sandbox, 'go', {
            context,
            sandbox: { session: new MemorySession() },
          });
        }
        if (kind === 'handoff' || kind === 'guardrail') {
          const inspect = () => {
            context.isToolApproved({ toolName: 'act', callId: 'act1' });
          };
          peer.model = new ScriptedModel([
            modelResponse([
              functionCall('inspect', { input: 'test' }, { callId: 'other' }),
            ]),
            modelResponse([assistantMessage('done')]),
          ]);
          if (kind === 'handoff') {
            peer.handoffs = [
              handoff(new Agent({ name: 'target' }), {
                toolNameOverride: 'inspect',
                onHandoff: inspect,
                errorFunction: () => 'try again',
              }),
            ];
          } else {
            const child = new Agent({
              name: 'child',
              model: new ScriptedModel([
                modelResponse([assistantMessage('ok')]),
              ]),
              inputGuardrails: [
                {
                  name: 'check',
                  async execute() {
                    inspect();
                    return { tripwireTriggered: false, outputInfo: {} };
                  },
                },
              ],
            });
            peer.tools = [
              child.asTool({
                toolName: 'inspect',
                toolDescription: 'inspect',
                runOptions: { context },
              }),
            ];
          }
          return runner.run(peer, 'go', { context });
        }
        if (kind === 'final output') {
          const checked = z.object({}).refine(() => {
            context.isToolApproved({ toolName: 'act', callId: 'act1' });
            return true;
          });
          const agent = new Agent({
            name: 'structured',
            outputType: checked,
            model: new ScriptedModel([modelResponse([assistantMessage('{}')])]),
          });
          return runner.run(agent, 'go', { context });
        }
        if (kind === 'rejected child' || kind === 'rejected child stream') {
          const client = new MemorySnapshotClient();
          const close = vi
            .spyOn(client.session, 'close')
            .mockImplementation(async () => {
              context.isToolApproved({ toolName: 'act', callId: 'act1' });
            });
          let hold = false;
          const child = new SandboxAgent({
            name: 'child',
            capabilities: [],
            model: callModel('wait'),
            tools: [
              tool({
                name: 'wait',
                description: 'wait',
                parameters: z.object({}),
                needsApproval: true,
                execute: () => 'ok',
              }),
            ],
          });
          peer.tools = [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              needsApproval: async () => hold,
              runOptions: { sandbox: { client } },
            }),
          ];
          peer.model = callModel('work', { input: 'go' });
          const first = await runner.run(peer, 'go', { context });
          expect(first.interruptions[0].name).toBe('wait');
          hold = true;
          const gated = await runner.run(peer, first.state);
          expect(gated.interruptions[0].name).toBe('work');
          gated.state.reject(gated.interruptions[0]);
          try {
            if (kind === 'rejected child stream') {
              return await (
                await runner.run(peer, gated.state, { stream: true })
              ).completed;
            }
            return await runner.run(peer, gated.state);
          } finally {
            expect(close).toHaveBeenCalledTimes(1);
          }
        }
        if (
          kind === 'pending child' ||
          kind === 'pending child stream' ||
          kind === 'deferred device cleanup' ||
          kind === 'device only cleanup'
        ) {
          const deviceOnly = kind === 'device only cleanup';
          const deferred = deviceOnly || kind === 'deferred device cleanup';
          let hold = false;
          const lateLookup = vi.fn();
          const inspectCleanup = async () => {
            if (deferred) lateLookup(inspectCaller());
          };
          const client = new MemorySnapshotClient();
          const close = vi.spyOn(client.session, 'close');
          const dispose = vi.fn(inspectCleanup);
          if (deferred) close.mockImplementation(inspectCleanup);
          const config = {
            name: 'worker',

            model: new ScriptedModel([
              modelResponse([functionCall('wait', {}, { callId: 'wait' })]),
            ]),
            tools: [
              computerTool({
                computer: { create: async () => new FakeComputer(), dispose },
              }),
              tool({
                name: 'wait',
                description: 'wait',
                parameters: z.object({}),
                needsApproval: true,
                execute: () => 'ok',
              }),
            ],
          };
          const child = deviceOnly
            ? new Agent(config)
            : new SandboxAgent({ ...config, capabilities: [] });
          peer.tools = [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              needsApproval: async () => hold,
              runOptions: {
                context: deferred ? context : new RunContext({}),
                sandbox: deviceOnly ? undefined : { client },
              },
            }),
            shellTool({
              needsApproval: async () => {
                context.isToolApproved({ toolName: 'act', callId: 'act1' });
                return true;
              },
              shell: { run: async () => ({ output: [] }) },
            }),
          ];
          peer.model = new ScriptedModel([
            modelResponse([
              functionCall('work', { input: 'go' }, { callId: 'child' }),
              {
                type: 'shell_call',
                status: 'completed',
                callId: 'shell',
                action: { commands: ['inspect'] },
              },
            ]),
          ]);
          try {
            if (deferred) {
              peer.model = new ScriptedModel([
                modelResponse([
                  functionCall('work', { input: 'go' }, { callId: 'child' }),
                ]),
                modelResponse([assistantMessage('done')]),
              ]);
              const first = await runner.run(peer, 'go');
              hold = true;
              const paused = await runner.run(peer, first.state);
              paused.state.reject(paused.interruptions[0]);
              try {
                return await runner.run(peer, paused.state);
              } finally {
                expect(lateLookup).not.toHaveBeenCalled();
              }
            }
            if (kind === 'pending child stream') {
              const stream = await runner.run(peer, 'go', {
                context,
                stream: true,
              });
              await stream.completed;
              return stream;
            }
            return await runner.run(peer, 'go', { context });
          } finally {
            expect(close).toHaveBeenCalledTimes(deviceOnly ? 0 : 1);
            expect(dispose).toHaveBeenCalledTimes(1);
          }
        }
        if (
          kind === 'computer disposal' ||
          kind === 'nested stream' ||
          kind === 'nested stream with own caller' ||
          kind === 'nested stream with plain data'
        ) {
          const inspect = () => {
            context.isToolApproved({ toolName: 'act', callId: 'act1' });
          };
          const done = modelResponse([assistantMessage('done')]);
          if (kind === 'computer disposal') {
            peer.model = new ScriptedModel([done]);
            peer.tools = [
              computerTool({
                computer: {
                  create: async () => new FakeComputer(),
                  dispose: async () => inspect(),
                },
              }),
            ];
          } else {
            peer.model = new ScriptedModel([
              modelResponse([
                functionCall('child', { input: 'go' }, { callId: 'outer' }),
              ]),
            ]);
            peer.tools = [
              new Agent({
                name: 'child',
                model: new ScriptedModel([done]),
              }).asTool({
                toolName: 'child',
                toolDescription: 'child',
                runOptions:
                  kind === 'nested stream'
                    ? undefined
                    : {
                        context:
                          kind === 'nested stream with own caller'
                            ? new RunContext({})
                            : {},
                      },
                onStream: inspect,
              }),
            ];
          }
          return runner.run(peer, 'go', { context });
        }
        if (
          kind === 'explicit extractor' ||
          kind === 'explicit stream' ||
          kind === 'post-run output'
        ) {
          const inspect = () =>
            context.isToolApproved({ toolName: 'act', callId: 'act1' });
          let reading = false;
          const child = new Agent({
            name: 'child',
            model: new ScriptedModel([modelResponse([assistantMessage('{}')])]),
            outputType: z.object({}).refine(() => {
              if (reading) inspect();
              return true;
            }),
          });
          if (kind === 'post-run output') {
            const completed = await runner.run(child, 'go', { context });
            reading = true;
            return completed.finalOutput;
          }
          peer.model = new ScriptedModel([
            modelResponse([
              functionCall('work', { input: 'go' }, { callId: 'work' }),
            ]),
          ]);
          peer.tools = [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              runOptions: { context },
              ...(kind === 'explicit stream'
                ? {
                    onStream: async () => {
                      await new Promise((resolve) => setTimeout(resolve, 10));
                      inspect();
                    },
                  }
                : { customOutputExtractor: async () => String(inspect()) }),
            }),
          ];
          return runner.run(peer, 'go');
        }
        if (kind === 'explicit input' || kind === 'sandbox preparation') {
          let resuming = false;
          let inspected = false;
          const inspect = (caller: RunContext<any>) =>
            caller.isToolApproved({ toolName: 'act', callId: 'act1' });
          class Checks extends Capability {
            type = 'checks';
            override tools() {
              return [
                tool({
                  name: 'check',
                  description: 'check',
                  parameters: z.object({}),
                  needsApproval: true,
                  isEnabled: ({ runContext }) => {
                    if (resuming && !inspected) {
                      inspected = true;
                      inspect(runContext);
                    }
                    return true;
                  },
                  execute: () => 'done',
                }),
              ];
            }
          }
          const child = new SandboxAgent({
            name: 'child',
            capabilities: [new Checks()],
            handoffs: approvalGraph().root.handoffs,
            model: new ScriptedModel([
              modelResponse([
                functionCall('check', {}, { callId: 'different' }),
              ]),
              modelResponse([assistantMessage('done')]),
            ]),
          });
          peer.model = new ScriptedModel([
            modelResponse([
              functionCall('work', { input: 'go' }, { callId: 'work' }),
            ]),
          ]);
          peer.tools = [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              runOptions: {
                context,
                sandbox: { session: scriptedSandboxSession() },
              },
              ...(kind === 'explicit input' && {
                inputBuilder: () => {
                  inspect(context);
                  return 'go';
                },
              }),
            }),
          ];
          const first = await runner.run(peer, 'go');
          if (kind === 'explicit input') return first;
          first.state.approve(first.interruptions[0]);
          const restored = await RunState.fromString(
            peer,
            first.state.toString(),
          );
          resuming = true;
          return runner.run(peer, restored);
        }
        if (kind === 'child session') {
          let checking = false;
          const seen: (boolean | undefined)[] = [];
          const leaf = new ScriptedModel([
            modelResponse([assistantMessage('done')]),
          ]);
          peer.tools = [
            new Agent({ name: 'leaf', model: leaf }).asTool({
              toolName: 'delegate',
              toolDescription: 'delegate',
              needsApproval: true,
              isEnabled: async ({ runContext }) => {
                if (checking)
                  seen.push(
                    runContext.isToolApproved({
                      toolName: 'act',
                      callId: 'act1',
                    }),
                  );
                return true;
              },
            }),
          ];
          const work = (name: string) =>
            new ScriptedModel([
              modelResponse([
                functionCall(name, { input: 'go' }, { callId: name }),
              ]),
            ]);
          peer.model = work('delegate');
          const parent = new Agent({
            name: 'parent',
            model: work('child'),
            toolUseBehavior: 'stop_on_first_tool',
            tools: [
              peer.asTool({
                toolName: 'child',
                toolDescription: 'child',
                runOptions: { context },
              }),
            ],
          });
          const session = new HistorySession();
          const paused = await runner.run(parent, 'go', { session });
          paused.state.approve(paused.interruptions[0]);
          const restored = await RunState.fromString(
            parent,
            paused.state.toString(),
          );
          checking = true;
          try {
            return await runner.run(parent, restored, { session });
          } finally {
            expect(seen).toEqual([]);
            expect(leaf.calls).toHaveLength(0);
          }
        }
        if (kind.startsWith('resumed') || kind === 'browser hook') {
          const calls: string[] = [];
          const serial = new Runner({
            tracingDisabled: true,
            toolExecution: { maxFunctionToolConcurrency: 1 },
          });
          peer.tools = ['record', 'inspect'].map((name) =>
            tool({
              name,
              description: name,
              parameters: z.object({}),
              needsApproval: true,
              execute(_, ctx) {
                if (name === 'inspect')
                  ctx?.isToolApproved({ toolName: 'act', callId: 'act1' });
                calls.push(name);
                return 'done';
              },
            }),
          );
          peer.model = new ScriptedModel([
            modelResponse(
              ['record', 'inspect'].map((name) =>
                functionCall(name, {}, { callId: name }),
              ),
            ),
            modelResponse([assistantMessage('done')]),
          ]);
          if (kind === 'resumed input' || kind === 'resumed output') {
            peer.tools[1] = tool({
              name: 'inspect',
              description: 'inspect',
              needsApproval: true,
              parameters: z.object({
                n:
                  kind === 'resumed input' ? z.number() : z.number().optional(),
              }),
              outputSchema: z.object({ ok: z.boolean() }),
              execute() {
                return {} as { ok: boolean };
              },
              errorFunction(ctx) {
                ctx.isToolApproved({ toolName: 'act', callId: 'act1' });
                return { ok: false };
              },
            });
          }
          if (kind === 'browser hook') {
            const { BrowserEventEmitter } =
              await import('../src/shims/shims-browser');
            const events = new BrowserEventEmitter<{ start: [] }>();
            events.on('start', () => {
              context.isToolApproved({ toolName: 'act', callId: 'act1' });
            });
            events.on('start', () => {
              calls.push('after');
            });
            peer.tools[1] = tool({
              name: 'inspect',
              description: 'inspect',
              needsApproval: true,
              parameters: z.object({}),
              execute() {
                events.emit('start');
                return 'done';
              },
            });
          }
          if (kind === 'resumed shell') {
            peer.tools = [
              shellTool({
                needsApproval: async () => true,
                shell: {
                  async run({ commands }) {
                    if (commands[0] === 'inspect')
                      context.isToolApproved({
                        toolName: 'act',
                        callId: 'act1',
                      });
                    calls.push(...commands);
                    return { output: [] };
                  },
                },
              }),
            ];
            peer.model = new ScriptedModel([
              modelResponse(
                ['record', 'inspect'].map((callId) => ({
                  type: 'shell_call' as const,
                  status: 'completed' as const,
                  callId,
                  action: { commands: [callId] },
                })),
              ),
            ]);
          }
          let inspecting = false;
          if (kind === 'resumed policy') {
            peer.tools[1] = tool({
              name: 'inspect',
              description: 'inspect',
              parameters: z.object({ n: z.number() }),
              async needsApproval(ctx) {
                if (inspecting)
                  ctx.isToolApproved({ toolName: 'act', callId: 'act1' });
                return true;
              },
              execute() {
                calls.push('inspect');
                return 'done';
              },
            });
          }
          const ended: string[] = [];
          if (kind === 'resumed end') {
            peer.on('agent_tool_end', (_ctx, _tool, result) =>
              ended.push(String(result)),
            );
            peer.once('agent_tool_end', (ctx) => {
              ctx.isToolApproved({ toolName: 'act', callId: 'act1' });
            });
          }
          const paused = await serial.run(peer, 'go', { context });
          for (const item of paused.interruptions) {
            if (kind !== 'resumed policy' || item.name === 'record')
              paused.state.approve(item);
          }
          inspecting = true;
          const resumed =
            kind === 'resumed policy'
              ? paused.state
              : await RunState.fromStringWithContext(
                  peer,
                  paused.state.toString(),
                  context,
                );
          try {
            return await serial.run(peer, resumed);
          } finally {
            expect(calls).toEqual(['record']);
            if (kind === 'resumed end') expect(ended).toEqual(['done']);
            expect(() => resumed.toString()).toThrow(
              'could repeat a tool call',
            );
          }
        }
        if (kind === 'input' || kind === 'output') {
          const shape = z.object({});
          const checked = shape.refine(() => {
            context.isToolApproved({ toolName: 'act', callId: 'act1' });
            return true;
          });
          peer.tools = [
            tool({
              name: 'act',
              description: 'act',
              parameters: kind === 'input' ? checked : shape,
              ...(kind === 'output' && { outputSchema: checked }),
              execute: () => ({}),
            }),
          ];
          return runner.run(peer, 'go', { context });
        }
        if (kind === 'tool_not_found')
          return tools.run(peer, 'go', { context });
        const paused = await runner.run(peer, 'go');
        paused.state.reject(paused.interruptions[0]);
        return tools.run(
          peer,
          await RunState.fromStringWithContext(
            peer,
            paused.state.toString(),
            context,
          ),
        );
      };
      try {
        const initial = await runner.run(root, 'go');
        initial.state.approve(initial.interruptions[0]);
        const state = await RunState.fromStringWithContext(
          root,
          initial.state.toString(),
          context,
        );
        resuming = true;
        const active = runner.run(root, state);
        try {
          await started;
          await expect(runPeer()).rejects.toThrow('maxFunctionToolConcurrency');
        } finally {
          release();
          await active;
        }
      } finally {
        browser.mockRestore();
      }
    },
  );

  it.each(['worker', 'direct', 'wrapped'] as const)(
    'binds a namespaced worker from a separate copy of the SDK (%s)',
    async (kind) => {
      vi.resetModules();
      const other = await import('../src/sandbox');
      expect(other.SandboxAgent).not.toBe(SandboxAgent);
      const sides = ['east', 'west'];
      let selected = 'east';
      const { Agent: OtherAgent, handoff: otherHandoff } =
        await import('../src');
      const workers = sides.map(() => {
        const worker = new other.SandboxAgent({
          name: 'worker',
          capabilities: [other.memory({ read: false })],
        });
        if (kind === 'worker') return worker;
        return new OtherAgent({
          name: 'gateway',
          handoffs: [kind === 'direct' ? worker : otherHandoff(worker)],
        });
      });
      const tools = workers.flatMap((worker, i) => [
        worker.asTool({
          toolName: 'dispatch',
          toolDescription: 'go',
          needsApproval: true,
          isEnabled: () => selected === sides[i],
        }),
        worker.asTool({
          toolName: sides[i],
          toolDescription: 'alias',
          isEnabled: false,
        }),
      ]);
      const root = new Agent({
        name: 'parent',
        tools: toolNamespace({ name: 'team', description: 'team', tools }),
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall(
                'dispatch',
                { input: 'go' },
                { callId: 'route', namespace: 'team' },
              ),
            ],
          }),
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const result = await runner.run(root, 'start');
      result.state.approve(result.interruptions[0]);
      const saved = result.state.toString();
      const snapshot = JSON.parse(saved);
      expect(snapshot.$schemaVersion).toBe('1.27');
      expect(snapshot.memoryAgentIdentitiesV1.targets).toHaveLength(1);
      root.tools.reverse();
      await RunState.fromString(root, saved);
      selected = 'west';
      await expect(RunState.fromString(root, saved)).rejects.toThrow(
        /different agent tool target/,
      );
    },
  );

  it('preserves runner namespaces when another SDK module created the parent', async () => {
    vi.resetModules();
    const { Agent: OtherAgent } = await import('../src');
    expect(OtherAgent).not.toBe(Agent);
    const tools = ['east', 'west'].flatMap((name) => {
      const worker = new SandboxAgent({
        name: 'worker',
        capabilities: [memory({ read: false })],
      });
      const router = new Agent({
        name: 'gateway',
        handoffs: [worker],
        model: new ScriptedModel([modelResponse([fakeModelMessage(name)])]),
      });
      return toolNamespace({
        name,
        description: 'team',
        tools: [
          router.asTool({
            toolName: 'act',
            toolDescription: 'act',
            needsApproval: true,
          }),
        ],
      });
    });
    const root = new OtherAgent({
      name: 'root',
      tools,
      toolUseBehavior: 'stop_on_first_tool',
      model: new ScriptedModel([
        modelResponse([
          functionCall(
            'act',
            { input: 'hi' },
            { callId: 'work', namespace: 'west' },
          ),
        ]),
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const paused = await runner.run(root, 'go');
    paused.state.approve(paused.interruptions[0]);
    const saved = paused.state.toString();
    root.tools.reverse();
    const result = await runner.run(
      root,
      await RunState.fromString(root, saved),
    );
    expect(result.finalOutput).toBe('west');
  });

  it.each([false, true])(
    'retries checks that fail after reconnecting a child sandbox (stream %s)',
    async (stream) => {
      for (const failure of ['policy', 'session']) {
        const { root: template, runner } = approvalGraph();
        let arm = false;
        let offline = false;
        const events: string[] = [];
        const client = {
          backendId: 'test',
          async create() {
            return scriptedSandboxSession();
          },
          canPersistOwnedSessionState: () => true,
          async serializeSessionState() {
            return { worker: 'A' };
          },
          async deserializeSessionState() {
            return { manifest: new Manifest() };
          },
          async resume() {
            events.push('resume');
            return scriptedSandboxSession([
              {
                method: 'close',
                respond: () => {
                  events.push('close');
                },
              },
            ]);
          },
        };
        const session = {
          async getSessionId() {
            if (offline && failure === 'session')
              throw Error('session offline');
            return 'child-history';
          },
          async addItems() {},
          async getItems() {
            return [];
          },
          async popItem() {
            return undefined;
          },
          async clearSession() {},
        };
        const child = new SandboxAgent({
          name: 'child',
          capabilities: [],
          model: callModel('act'),
          handoffs: template.handoffs,
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            tool({
              name: 'act',
              description: 'work',
              parameters: z.object({}),
              needsApproval: true,
              isEnabled: () => {
                if (offline && failure === 'policy')
                  throw Error('policy offline');
                return true;
              },
              execute() {
                events.push('act');
                return 'done';
              },
            }),
          ],
        });
        const root = new Agent({
          name: 'parent',
          model: callModel('work', { input: 'go' }),
          toolUseBehavior: 'stop_on_first_tool',
          tools: [
            child.asTool({
              toolName: 'work',
              toolDescription: 'work',
              runOptions: { sandbox: { client }, session },
              ...(stream ? { onStream: async () => {} } : {}),
              inputBuilder() {
                offline = arm;
                return 'go';
              },
            }),
          ],
        });
        const first = await runner.run(root, 'start');
        const state = await RunState.fromString(root, first.state.toString());
        state.approve(state.getInterruptions()[0]);
        const resume = async () => {
          const result = stream
            ? await runner.run(root, state, { stream: true })
            : await runner.run(root, state);
          if ('completed' in result) await result.completed;
          return result.finalOutput;
        };
        arm = true;
        await expect(resume()).rejects.toThrow(failure + ' offline');
        expect(state.getInterruptions()).toHaveLength(1);
        expect(events).toEqual(['resume']);
        offline = arm = false;
        expect(await resume()).toBe('done');
        expect(events).toEqual(['resume', 'act', 'close']);
      }
    },
  );

  it.each([
    [false, false, false],
    [false, false, true],
    [false, false, 'handoff'],
    [true, false, 'handoff'],
    [true, false, false],
    [true, false, true],
    [false, true, false],
    [true, true, false],
  ] as const)(
    'declines a parent without reopening a child (stream %s, saved %s, late %s)',
    async (stream, saved, late) => {
      let veto: (() => void) | undefined;
      let gate = false;
      let offline = false;
      const events: string[] = [];
      const client = {
        backendId: 'test',
        async create() {
          return scriptedSandboxSession([
            {
              method: 'close',
              respond: () => {
                events.push('close');
              },
            },
          ]);
        },
        canPersistOwnedSessionState: () => true,
        async serializeSessionState() {
          return { worker: 'A' };
        },
        async deserializeSessionState() {
          events.push('deserialize');
          return { manifest: new Manifest() };
        },
        async resume() {
          events.push('resume');
          if (offline) throw Error('offline');
          return scriptedSandboxSession([
            {
              method: 'close',
              respond: () => {
                events.push('close');
              },
            },
          ]);
        },
      };
      const { root: template } = approvalGraph();
      const target = {
        model: callModel('act'),
        tools: [
          tool({
            name: 'act',
            description: 'do',
            parameters: z.object({}),
            isEnabled: () => {
              veto?.();
              veto = undefined;
              return !offline;
            },
            needsApproval: true,
            execute() {
              events.push('acted');
              return 'done';
            },
          }),
        ],
        handoffs: template.handoffs,
        toolUseBehavior: 'stop_on_first_tool' as const,
      };
      const child = new SandboxAgent({
        name: 'child',
        capabilities: [],
        defaultManifest:
          late === true
            ? new Manifest({ environment: { MODE: () => 'test' } })
            : undefined,
        ...(late === 'handoff'
          ? {
              model: callModel('handoff'),
              handoffs: [
                handoff(new Agent({ name: 'end', ...target }), {
                  toolNameOverride: 'handoff',
                }),
              ],
            }
          : target),
      });
      const root = new Agent({
        name: 'root',
        model: callModel('work', { input: 'go' }),
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'do',
            needsApproval: async () => gate,
            runOptions: { sandbox: { client } },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(root, 'start');
      gate = true;
      // A pending parent can still be declined while the child is offline.
      offline = true;
      events.length = 0;
      const second = await runner.run(root, first.state);
      expect(second.interruptions.map((i) => i.name)).toContain('work');
      expect(events).toEqual([]);
      offline = false;
      const state: typeof second.state = saved
        ? await RunState.fromString(root, second.state.toString())
        : second.state;
      const reject = () =>
        state.reject(
          state.getInterruptions().find((item) => item.name === 'work')!,
          { message: 'no' },
        );
      if (late) {
        // Allow preflight before a late veto arrives during child discovery.
        gate = false;
        veto = reject;
      } else {
        reject();
        offline = true;
      }
      events.length = 0;
      if (stream) {
        const done = await runner.run(root, state, { stream: true });
        await done.completed;
        expect(done.finalOutput).toBe('no');
      } else expect((await runner.run(root, state)).finalOutput).toBe('no');
      expect(events).toEqual(saved ? [] : ['close']);
    },
  );

  it.each(
    [true, false].flatMap((stream) =>
      [true, false].map((saved) => ({ stream, saved })),
    ),
  )(
    'rechecks parent approval after a serial sibling changes permissions (stream $stream, saved $saved)',
    async ({ stream, saved }) => {
      const events: string[] = [];
      const child = new Agent({
        name: 'child',
        handoffs: approvalGraph().root.handoffs,
        model: callModel('publish'),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          tool({
            name: 'publish',
            description: 'publish',
            parameters: z.object({}),
            needsApproval: true,
            execute() {
              events.push('published');
              return 'done';
            },
          }),
        ],
      });
      const root = new Agent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall('change', {}, { callId: 'change' }),
              functionCall('work', { input: 'go' }, { callId: 'work' }),
            ],
          }),
        ]),
        tools: [
          tool({
            name: 'change',
            description: 'change',
            parameters: z.object({}),
            needsApproval: true,
            execute(_, ctx) {
              (ctx!.context as { gated: boolean }).gated = true;
              events.push('changed');
              return 'ok';
            },
          }),
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            needsApproval: async (ctx) =>
              (ctx.context as { gated: boolean }).gated,
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go', {
        context: new RunContext<unknown>({ gated: false }),
      });
      const state = saved
        ? await RunState.fromString<unknown, typeof root>(
            root,
            first.state.toString(),
          )
        : first.state;
      expect(
        state
          .getInterruptions()
          .map((i) => i.name)
          .sort(),
      ).toEqual(['change', 'publish']);
      for (const approval of state.getInterruptions()) state.approve(approval);
      const next = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in next) await next.completed;
      expect(events).toEqual(['changed']);
      expect(next.interruptions.map((i) => i.name)).toEqual(['work']);
      next.state.approve(next.interruptions[0]);
      await runner.run(root, next.state);
      expect(events).toEqual(['changed', 'published']);
    },
  );

  it.each(
    [false, true].flatMap((stream) => [1, 2].map((at) => ({ stream, at }))),
  )(
    'honors a late parent rejection during policy check $at (stream $stream)',
    async ({ stream, at }) => {
      const calls: string[] = [];
      let gate = false;
      let count = 0;
      let restoring = false;
      let reached!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      const child = new Agent({
        name: 'child',
        handoffs: approvalGraph().root.handoffs,
        model: callModel('publish'),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          tool({
            name: 'publish',
            description: 'publish',
            parameters: z.object({}),
            needsApproval: true,
            isEnabled: () => {
              calls.push('discovery');
              return true;
            },
            execute: () => {
              calls.push('publish');
              return 'posted';
            },
          }),
        ],
      });
      const root = new Agent({
        name: 'root',
        toolUseBehavior: 'stop_on_first_tool',
        model: callModel('work', { input: 'go' }),
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            needsApproval: async () => {
              if (restoring && ++count === at) {
                reached();
                await resume;
              }
              return gate;
            },
          }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(root, 'go');
      first.state.approve(first.interruptions[0]);
      gate = true;
      const next = await runner.run(root, first.state);
      expect(next.interruptions.map((i) => i.name)).toEqual(['work']);
      const caller = new RunContext({});
      const state = await RunState.fromStringWithContext(
        root,
        next.state.toString(),
        caller,
      );
      gate = false;
      restoring = true;
      const result = (async () => {
        const run = stream
          ? await runner.run(root, state, { stream: true })
          : await runner.run(root, state);
        if ('completed' in run) await run.completed;
        return run.finalOutput;
      })();
      await waiting;
      calls.length = 0;
      caller.rejectTool(state.getInterruptions()[0], { message: 'blocked' });
      release();
      expect(await result).toBe('blocked');
      expect(calls).toEqual([]);
    },
  );

  it.each(
    [true, false].flatMap((stream) =>
      [true, false].map((saved) => ({ stream, saved })),
    ),
  )(
    'checks an offline parent policy before child discovery (stream $stream, saved $saved)',
    async ({ stream, saved }) => {
      let gated = false;
      const events: string[] = [];
      const child = new Agent({
        name: 'child',
        handoffs: approvalGraph().root.handoffs,
        model: callModel('act'),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            needsApproval: true,
            isEnabled: () => {
              events.push('discovery');
              return !gated;
            },
            execute: () => 'done',
          }),
        ],
      });
      const root = new Agent({
        name: 'root',
        model: callModel('work', { input: 'go' }),
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            needsApproval: async () => {
              events.push('policy');
              return gated;
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(root, 'go');
      const state = saved
        ? await RunState.fromString<undefined, typeof root>(
            root,
            first.state.toString(),
          )
        : first.state;
      gated = true;
      events.length = 0;
      const next = stream
        ? await runner.run(root, state, { stream: true })
        : await runner.run(root, state);
      if ('completed' in next) await next.completed;
      expect(next.interruptions.map((i) => i.name)).toEqual(['work']);
      expect(events).toEqual(['policy']);
      next.state.reject(next.interruptions[0], { message: 'no' });
      const done = await runner.run(root, next.state);
      expect(done.finalOutput).toBe('no');
      expect(events).toEqual(['policy']);
    },
  );
  it.each([true, false])(
    'keeps a denied bare lookup separate from an approved deferred tool (stream %s)',
    async (stream) => {
      const caller = new RunContext({});
      const seen: unknown[] = [];
      const key = JSON.stringify(['deferred_top_level', 'lookup']);
      const bare = tool({
        name: 'lookup',
        description: 'immediate',
        parameters: z.object({}),
        needsApproval: true,
        execute() {
          throw Error('wrong tool');
        },
      });
      const deferred = tool({
        name: 'lookup',
        description: 'deferred',
        parameters: z.object({}),
        needsApproval: true,
        deferLoading: true,
        execute(_, ctx) {
          seen.push(
            ctx?.isToolApproved({ toolName: 'lookup', callId: 'deferred' }),
            ctx?.getRejectionMessage('lookup', 'deferred'),
            ctx?.isToolApproved({ toolName: key, callId: 'deferred' }),
          );
          return 'done';
        },
      });
      const search = {
        type: 'hosted_tool' as const,
        name: 'tool_search',
        providerData: { type: 'tool_search', execution: 'server' },
      };
      const root = new Agent({
        name: 'root',
        tools: [search, deferred, bare],
        handoffs: approvalGraph().root.handoffs,
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse([
            {
              type: 'tool_search_call',
              id: 'search_item',
              status: 'completed',
              arguments: { paths: ['lookup'] },
              providerData: { execution: 'server', call_id: null },
            },
            {
              type: 'tool_search_output',
              id: 'search_output',
              status: 'completed',
              tools: [
                {
                  type: 'function',
                  name: 'lookup',
                  description: deferred.description,
                  parameters: deferred.parameters,
                  strict: true,
                  defer_loading: true,
                },
              ],
              providerData: { execution: 'server', call_id: null },
            },
            functionCall('lookup', {}, { callId: 'bare' }),
            functionCall(
              'lookup',
              {},
              { callId: 'deferred', namespace: 'lookup' },
            ),
          ]),
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const pause = await runner.run(root, 'go');
      const state = await RunState.fromStringWithContext(
        root,
        pause.state.toString(),
        caller,
      );
      const [first, second] = state.getInterruptions();
      state.reject(first, { alwaysReject: true, message: 'denied' });
      state.approve(second);
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(seen).toEqual([false, 'denied', true]);
    },
  );

  it('preserves namespaces declared by a nested router in another SDK module', async () => {
    vi.resetModules();
    const other = await import('../src');
    const sandbox = await import('../src/sandbox');
    expect(other.Agent).not.toBe(Agent);
    const tools = ['east', 'west'].flatMap((name) => {
      const worker = new sandbox.SandboxAgent({
        name: 'worker',
        capabilities: [sandbox.memory({ read: false })],
      });
      const gateway = new other.Agent({
        name: 'gateway',
        handoffs: [worker],
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [fakeModelMessage(name)],
          }),
        ]),
      });
      return other.toolNamespace({
        name,
        description: 'work',
        tools: [gateway.asTool({ toolName: 'act', toolDescription: 'work' })],
      });
    });
    const router = new other.Agent({
      name: 'router',
      tools,
      toolUseBehavior: 'stop_on_first_tool',
      model: new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [
            functionCall(
              'act',
              { input: 'go' },
              { namespace: 'west', callId: 'inner' },
            ),
          ],
        }),
      ]),
    });
    const root = new Agent({
      name: 'root',
      toolUseBehavior: 'stop_on_first_tool',
      tools: [
        router.asTool({
          toolName: 'dispatch',
          toolDescription: 'work',
          needsApproval: true,
        }),
      ],
      model: new ScriptedModel([
        modelResponse({
          usage: new Usage(),
          output: [
            functionCall('dispatch', { input: 'go' }, { callId: 'outer' }),
          ],
        }),
      ]),
    });
    const runner = new Runner({ tracingDisabled: true });
    const result = await runner.run(root, 'go');
    result.state.approve(result.interruptions[0]);
    const saved = result.state.toString();
    expect(JSON.parse(saved).$schemaVersion).toBe('1.27');
    router.tools.reverse();
    const restored = await RunState.fromString(root, saved);
    // Both copies can identify the route. Only the declaring module
    // can return a nested pause and transfer its sandbox to the runner.
    await expect(runner.run(root, restored)).rejects.toThrow(/same SDK module/);
    const matchingRunner = new other.Runner({ tracingDisabled: true });
    const retry = await other.RunState.fromString(root, restored.toString());
    expect((await matchingRunner.run(root, retry)).finalOutput).toBe('west');
  });
  it.each([false, true])(
    'shows a delegate approval to parent hooks (stream %s)',
    async (stream) => {
      const child = new Agent({
        name: 'delegate',
        model: new ScriptedModel([
          modelResponse([fakeModelMessage('accepted')]),
        ]),
      });
      const caller = new RunContext({});
      const root = new Agent({
        name: 'root',
        toolUseBehavior: 'stop_on_first_tool',
        handoffs: approvalGraph().root.handoffs,
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            needsApproval: true,
          }),
        ],
        model: callModel('work', { input: 'go' }),
      });
      const seen: string[] = [];
      function verify(context: RunContext, name: string, id: string) {
        expect(context).toBe(caller);
        expect(context.isToolApproved({ toolName: name, callId: id })).toBe(
          true,
        );
        expect(
          context.isToolApproved({ toolName: name, callId: id, agent: root }),
        ).toBeUndefined();
      }
      root.on('agent_tool_start', (ctx, t, { toolCall }) => {
        if (toolCall.type !== 'function_call')
          throw Error('unexpected tool call');
        verify(ctx, t.name, toolCall.callId);
        seen.push('start');
      });
      root.on('agent_tool_end', (ctx, t, _output, { toolCall }) => {
        if (toolCall.type !== 'function_call')
          throw Error('unexpected tool call');
        verify(ctx, t.name, toolCall.callId);
        seen.push('end');
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(root, 'go');
      const state = await RunState.fromStringWithContext(
        root,
        paused.state.toString(),
        caller,
      );
      state.approve(state.getInterruptions()[0]);
      if (stream) {
        const result = await runner.run(root, state, { stream: true });
        await result.completed;
      } else await runner.run(root, state);
      expect(seen).toEqual(['start', 'end']);
    },
  );

  it.each(
    [true, false].flatMap((stream) =>
      [true, false].map((replace) => ({ stream, replace })),
    ),
  )(
    'releases an unclaimed gateway after session recovery (stream $stream, replace $replace)',
    async ({ stream, replace }) => {
      let fail = false,
        offline = false;
      let count = 0;
      const closed: string[] = [];
      const client = {
        backendId: 'test',
        async create() {
          const session = scriptedSandboxSession();
          session.state.tag = String(++count);
          return session;
        },
        canPersistOwnedSessionState: () => true,
        async serializeSessionState(state: SandboxSessionState) {
          return { worker: state.tag };
        },
        async deserializeSessionState(saved: Record<string, unknown>) {
          return { tag: saved.worker, manifest: new Manifest() };
        },
        async resume(state: SandboxSessionState) {
          return scriptedSandboxSession([
            {
              method: 'close',
              respond: () => {
                closed.push(String(state.tag));
              },
            },
          ]);
        },
      };
      const child = new SandboxAgent({
        name: 'child',
        capabilities: [],
        model: callModel('act'),
        handoffs: approvalGraph().root.handoffs,
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            needsApproval: true,
            isEnabled: () => {
              if (offline) throw Error('offline');
              return true;
            },
            execute: () => 'done',
          }),
        ],
      });
      const gateway = new SandboxAgent({
        name: 'gateway',
        capabilities: [],
        model: callModel('next'),
        handoffs: [handoff(child, { toolNameOverride: 'next' })],
      });
      const runOptions: {
        sandbox: { client: typeof client; sessionState?: SandboxSessionState };
      } = { sandbox: { client } };
      const root = new Agent({
        name: 'parent',
        model: callModel('work', { input: 'go' }),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          gateway.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions,
            ...(stream ? { onStream: async () => {} } : {}),
            inputBuilder() {
              offline = fail;
              return 'go';
            },
          }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(root, 'start');
      const state = await RunState.fromString(root, first.state.toString());
      const retry = async () => {
        if (stream) {
          const output = await runner.run(root, state, { stream: true });
          await output.completed;
          return output.finalOutput;
        }
        return (await runner.run(root, state)).finalOutput;
      };
      state.approve(state.getInterruptions()[0]);
      fail = true;
      await expect(retry()).rejects.toThrow(/offline/);
      expect(closed).toEqual([]);
      fail = offline = false;
      if (replace)
        runOptions.sandbox = {
          client,
          sessionState: { manifest: new Manifest(), tag: 'replacement' },
        };
      await expect(retry()).resolves.toBe('done');
      expect(closed.sort()).toEqual(
        replace ? ['1', '2', 'replacement'] : ['1', '2'],
      );
    },
  );

  it.each(
    [true, false].flatMap((stream) =>
      [true, false].flatMap((saved) =>
        [true, false].map((withdraw) => ({ stream, saved, withdraw })),
      ),
    ),
  )(
    'rebinds the parent workspace after failed child preparation (stream $stream, saved $saved, withdrawn $withdraw)',
    async ({ stream, saved, withdraw }) => {
      let offline = false;
      let allowed = true;
      const client = {
        backendId: 'test',
        async create() {
          return scriptedSandboxSession();
        },
        async serializeSessionState() {
          return { worker: 'child' };
        },
        async deserializeSessionState() {
          return { manifest: new Manifest() };
        },
        canReusePreservedOwnedSession() {
          if (offline) throw Error('offline');
          return true;
        },
        async resume() {
          if (offline) throw Error('offline');
          return scriptedSandboxSession();
        },
      };
      const child = new SandboxAgent({
        name: 'child',
        capabilities: [],
        handoffs: approvalGraph().root.handoffs,
        model: callModel('gate'),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          tool({
            name: 'gate',
            description: 'gate',
            parameters: z.object({}),
            needsApproval: true,
            execute: () => 'ok',
          }),
        ],
      });
      const root = new SandboxAgent({
        name: 'root',
        model: new ScriptedModel([
          modelResponse([
            functionCall('exec_command', { cmd: 'pwd' }, { callId: 'x' }),
            functionCall('work', { input: 'go' }, { callId: 'w' }),
          ]),
        ]),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: { sandbox: { client } },
          }),
        ],
        capabilities: [
          shell({
            configureTools: (tools) =>
              allowed
                ? tools.map((t) => ({ ...t, needsApproval: async () => true }))
                : [],
          }),
        ],
      });
      const session = () =>
        scriptedSandboxSession([{ method: 'execCommand', result: 'executed' }]);
      const original = session(),
        stale = session(),
        current = session();
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const paused = await runner.run<typeof root, unknown>(root, 'go', {
        sandbox: { session: original },
      });
      const state = saved
        ? await RunState.fromString(root, paused.state.toString())
        : paused.state;
      for (const item of state.getInterruptions()) state.approve(item);
      const resume = async (
        session: ReturnType<typeof scriptedSandboxSession>,
      ) => {
        const sandbox = { session };
        if (stream) {
          const result = await runner.run(root, state, {
            sandbox,
            stream: true,
          });
          await result.completed;
          return result.finalOutput;
        }
        return (await runner.run(root, state, { sandbox })).finalOutput;
      };
      offline = true;
      await expect(resume(stale)).rejects.toThrow(/offline/);
      offline = false;
      allowed = !withdraw;
      if (withdraw)
        await expect(resume(current)).rejects.toThrow(/exec_command/);
      else await expect(resume(current)).resolves.toBe('executed');
      expect(original.calls).toHaveLength(0);
      expect(stale.calls).toHaveLength(0);
      expect(current.calls).toHaveLength(withdraw ? 0 : 1);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      [false, true].map((browser) => ({ stream, browser })),
    ),
  )(
    'keeps editor and function approval visible through the last callback (stream $stream, browser $browser)',
    async ({ stream, browser }) => {
      if (browser) {
        const mock = vi
          .spyOn(shims, 'isBrowserEnvironment')
          .mockReturnValue(true);
        onTestFinished(() => {
          mock.mockRestore();
        });
      }
      const caller = new RunContext({});
      const seen: string[] = [];
      const verify = (
        stage: string,
        context: RunContext | undefined,
        name = 'publish',
        callId = 'one',
      ) => {
        expect(context).toBe(caller);
        expect(context!.isToolApproved({ toolName: name, callId })).toBe(true);
        expect(context!.getRejectionMessage(name, callId)).toBeUndefined();
        expect(
          context!.getRejectionMessage(name, callId, {
            functionTool: stage !== 'editor',
          }),
        ).toBeUndefined();
        seen.push(stage);
      };
      const editor = applyPatchTool({
        needsApproval: async () => true,
        editor: {
          async createFile() {},
          async updateFile() {},
          async deleteFile(_, info) {
            verify('editor', info?.runContext, editor.name, info?.toolCallId);
          },
        },
      });
      const root = new Agent({
        name: 'root',
        handoffs: ['east', 'west'].map((toolNameOverride) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride },
          ),
        ),
        model: new ScriptedModel([
          modelResponse([
            functionCall('publish', {}, { callId: 'one' }),
            {
              type: 'apply_patch_call',
              callId: 'patch',
              status: 'completed',
              operation: { type: 'delete_file', path: 'demo' },
            },
          ]),
          modelResponse([fakeModelMessage('done')]),
        ]),
        tools: [
          tool({
            name: 'publish',
            description: 'publish',
            parameters: z.object({}),
            needsApproval: true,
            inputGuardrails: [
              defineToolInputGuardrail({
                name: 'input',
                run: async ({ context }) => {
                  verify('input', context);
                  return ToolGuardrailFunctionOutputFactory.allow();
                },
              }),
            ],
            outputGuardrails: [
              defineToolOutputGuardrail({
                name: 'output',
                run: async ({ context }) => {
                  verify('output', context);
                  return ToolGuardrailFunctionOutputFactory.allow();
                },
              }),
            ],
            customDataExtractor: ({ runContext }) => {
              verify('custom', runContext);
              return { checked: true };
            },
            execute(_, context) {
              verify('execute', context);
              return 'published';
            },
          }),
          editor,
        ],
      });
      root.on('agent_tool_start', (context, tool) => {
        if (tool.name === 'publish') verify('start', context);
      });
      root.on('agent_tool_end', (context, tool) => {
        if (tool.name === 'publish') verify('end', context);
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(root, 'go');
      const state = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        caller,
      );
      for (const item of state.getInterruptions()) {
        state.reject(item, { alwaysReject: true, message: 'Denied by policy' });
        state.approve(item);
      }
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(seen.sort()).toEqual([
        'custom',
        'editor',
        'end',
        'execute',
        'input',
        'output',
        'start',
      ]);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      ['allow', 'expired', 'reject', 'override', 'reason'].map((decision) => ({
        stream,
        decision,
      })),
    ),
  )(
    'shows the current decision to the policy and finalizer ($decision, stream $stream)',
    async ({ stream, decision }) => {
      const { root, calls } = approvalGraph();
      const caller = new RunContext({});
      const query = { toolName: 'act', callId: 'act1' };
      const seen: unknown[] = [];
      root.tools = [
        tool({
          name: 'act',
          description: 'act',
          parameters: z.object({}),
          async needsApproval(ctx, _args, id) {
            if (!id) throw new Error('missing call ID');
            const approved = ctx.isToolApproved({ ...query, callId: id });
            if (approved && decision === 'expired')
              throw new Error('approval expired');
            return true;
          },
          execute() {
            calls.push('act');
            return 'posted';
          },
        }),
      ];
      root.toolUseBehavior = async (ctx, results) => {
        expect(ctx).toBe(caller);
        await Promise.resolve();
        const result = results[0];
        if (result.type !== 'function_output')
          throw new Error('missing output');
        const callId = result.runItem.rawItem.callId;
        seen.push(
          'final',
          ctx.isToolApproved({ toolName: result.tool.name, callId }),
          ctx.getRejectionMessage(result.tool.name, callId),
          ctx.getRejectionMessage(result.tool.name, callId, {
            functionTool: true,
          }),
          ctx.isToolApproved({
            toolName: result.tool.name,
            callId,
            functionTool: true,
          }),
        );
        return {
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: String(result.output),
        };
      };
      const runner = new Runner({
        tracingDisabled: true,
        toolErrorFormatter: ({ runContext, callId }) => {
          seen.push(
            'format',
            runContext === caller,
            runContext.isToolApproved({ ...query, callId }),
          );
          return 'declined';
        },
      });
      const first = await runner.run(root, 'go');
      const { state } = first;
      const [pending] = state.getInterruptions();
      if (decision === 'override')
        state.reject(pending, { alwaysReject: true, message: 'old denial' });
      if (decision === 'reason') state.reject(pending, { message: 'declined' });
      else if (decision === 'reject') state.reject(pending);
      else state.approve(pending);
      const resumed = await RunState.fromStringWithContext(
        root,
        state.toString(),
        caller,
      );
      expect(caller.isToolApproved(query)).toBeUndefined();
      const run = async () => {
        if (stream) {
          const result = await runner.run(root, resumed, { stream: true });
          await result.completed;
          return result.finalOutput;
        }
        return (await runner.run(root, resumed)).finalOutput;
      };
      if (decision === 'expired') {
        await expect(run()).rejects.toThrow('approval expired');
        expect(caller.isToolApproved(query)).toBeUndefined();
        expect(calls).toEqual([]);
        return;
      }
      const rejected = decision === 'reject' || decision === 'reason';
      expect(await run()).toBe(rejected ? 'declined' : 'posted');
      expect(seen).toEqual([
        ...(decision === 'reject' ? ['format', true, false] : []),
        'final',
        !rejected,
        decision === 'reason' ? 'declined' : undefined,
        decision === 'reason' ? 'declined' : undefined,
        !rejected,
      ]);
      expect(calls).toEqual(rejected ? [] : ['act']);
    },
  );

  it.each([false, true])(
    'shows a restored local rejection to the formatter (stream %s)',
    async (stream) => {
      const { root, calls } = approvalGraph(true);
      const caller = new RunContext({});
      const seen: unknown[] = [];
      const runner = new Runner({
        tracingDisabled: true,
        toolErrorFormatter: ({ runContext, toolName, callId }) => {
          seen.push([callId, runContext.isToolApproved({ toolName, callId })]);
          return 'declined';
        },
      });
      const { state } = await runner.run(root, 'go');
      for (const item of state.getInterruptions()) state.reject(item);
      const resumed = await RunState.fromStringWithContext(
        root,
        state.toString(),
        caller,
      );
      if (stream)
        await (
          await runner.run(root, resumed, { stream: true })
        ).completed;
      else await runner.run(root, resumed);
      expect(seen.sort()).toEqual([
        ['act1', false],
        ['shell1', false],
      ]);
      expect(calls).toEqual([]);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      ['siblings', 'nested'].map((shape) => ({ stream, shape })),
    ),
  )(
    'isolates overlapping child call IDs during policy evaluation ($shape, stream $stream)',
    async ({ stream, shape }) => {
      const parallel = shape === 'siblings';
      const runner = new Runner({ tracingDisabled: true });
      const caller = new RunContext({});
      const calls: string[] = [];
      const decisions: unknown[] = [];
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      let count = 0;
      let resumed = false;
      const names = parallel ? ['east', 'west'] : ['east'];
      const tools = names.map((name) => {
        const child = new Agent({
          name,
          toolUseBehavior: 'stop_on_first_tool',
          handoffs: (parallel ? ['work'] : ['a', 'b']).map((toolNameOverride) =>
            handoff(
              new SandboxAgent({
                name: 'worker',
                capabilities: [memory({ read: false })],
              }),
              { toolNameOverride },
            ),
          ),
          model: new ScriptedModel([
            modelResponse([functionCall('charge', {}, { callId: '1' })]),
          ]),
          tools: [
            tool({
              name: 'charge',
              description: 'charge',
              parameters: z.object({}),
              async needsApproval(ctx) {
                if (!resumed) return true;
                if (++count === names.length) release();
                await ready;
                const approved = ctx.isToolApproved({
                  toolName: 'charge',
                  callId: '1',
                });
                decisions.push(approved);
                if (approved) throw new Error('approval expired');
                return true;
              },
              execute() {
                calls.push(name);
                return 'paid';
              },
            }),
          ],
        });
        return child.asTool({
          toolName: parallel ? name : 'charge',
          toolDescription: name,
        });
      });
      const parent = new Agent({
        name: 'root',
        tools,
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse(
            tools.map(({ name }) =>
              functionCall(
                name,
                { input: 'go' },
                { callId: parallel ? name : '1' },
              ),
            ),
          ),
        ]),
      });
      const pause = await runner.run(parent, 'go');
      expect(pause.interruptions).toHaveLength(names.length);
      for (const item of pause.interruptions) pause.state.approve(item);
      const state = await RunState.fromStringWithContext(
        parent,
        pause.state.toString(),
        caller,
      );
      resumed = true;
      const resume = async () => {
        if (stream)
          await (
            await runner.run(parent, state, { stream: true })
          ).completed;
        else await runner.run(parent, state);
      };
      await expect(resume()).rejects.toThrow('approval expired');
      expect(decisions).toEqual(names.map(() => true));
      expect(calls).toEqual([]);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      [false, true].map((denied) => ({ stream, denied })),
    ),
  )(
    'shows a local callback its own admitted decision only (stream $stream, previously denied $denied)',
    async ({ stream, denied }) => {
      const caller = new RunContext({});
      const seen: (boolean | undefined)[] = [];
      const root = new Agent({
        name: 'root',
        handoffs: ['east', 'west'].map((name) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: name },
          ),
        ),
        model: new ScriptedModel([
          modelResponse([
            functionCall('charge', {}, { callId: 'bill' }),
            functionCall('charge', {}, { callId: 'other' }),
          ]),
        ]),
        tools: [
          tool({
            name: 'charge',
            description: 'charge',
            parameters: z.object({}),
            needsApproval: true,
            async execute(_args, ctx, details) {
              await Promise.resolve();
              const callId = details!.toolCall!.callId;
              expect(ctx).toBe(caller);
              seen.push(ctx!.isToolApproved({ toolName: 'charge', callId }));
              if (callId === 'bill') {
                seen.push(
                  ctx!.isToolApproved({ toolName: 'charge', callId: 'other' }),
                );
                seen.push(
                  ctx!.isToolApproved({
                    toolName: 'charge',
                    callId,
                    agent: root,
                  }),
                );
              }
              return 'done';
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      const first = await runner.run(root, 'go');
      const state = await RunState.fromStringWithContext(
        root,
        first.state.toString(),
        caller,
      );
      const [bill, other] = state.getInterruptions();
      if (denied) state.reject(bill, { alwaysReject: true });
      state.approve(bill);
      state.approve(other);
      if (stream) {
        const result = await runner.run(root, state, { stream: true });
        await result.completed;
      } else {
        await runner.run(root, state);
      }
      expect(seen).toEqual([
        true,
        denied ? false : undefined,
        denied ? false : undefined,
        true,
      ]);
      expect(
        caller.isToolApproved({ toolName: 'charge', callId: 'bill' }),
      ).toBe(true);
    },
  );

  it.each([false, true])(
    'preserves ordinary cross-module function and agent approvals (translator %s)',
    async (translator) => {
      vi.resetModules();
      const other = await import('../src');
      const respond = (output: Parameters<typeof modelResponse>[0]) =>
        new ScriptedModel([modelResponse(output)]);
      const child = new other.Agent({
        name: 'translator',
        model: respond([fakeModelMessage('bonjour')]),
      });
      const local = tool({
        name: 'act',
        description: 'local',
        parameters: z.object({}),
        needsApproval: true,
        execute: () => 'local',
      });
      const foreign = other.tool({
        name: 'act',
        description: 'foreign',
        parameters: z.object({}),
        needsApproval: true,
        execute: () => 'foreign',
      });
      // v0.23.2 exposes a foreign namespace as bare. Its warn policy
      // exposes the last declared tool on a collision.
      const root = new Agent({
        name: 'root',
        toolUseBehavior: 'stop_on_first_tool',
        tools: translator
          ? toolNamespace({
              name: 'language',
              description: 'translate',
              tools: [
                child.asTool({
                  toolName: 'translate',
                  toolDescription: 'translate',
                  needsApproval: true,
                  runConfig: { tracingDisabled: true },
                }),
              ],
            })
          : [
              local,
              ...other.toolNamespace({
                name: 'other',
                description: 'other',
                tools: [foreign],
              }),
            ],
        model: respond([
          translator
            ? functionCall(
                'translate',
                { input: 'hello' },
                { namespace: 'language', callId: 'call' },
              )
            : functionCall('act', {}, { callId: 'call' }),
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const paused = await runner.run(root, 'go');
        paused.state.approve(paused.interruptions[0]);
        const saved = paused.state.toString();
        expect(JSON.parse(saved).$schemaVersion).toBe('1.23');
        const restored = await RunState.fromString(root, saved);
        expect((await runner.run(root, restored)).finalOutput).toBe(
          translator ? 'bonjour' : 'foreign',
        );
        if (!translator)
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('Tool name collision'),
          );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'resumes a rejected nested MCP call after replacement (stream %s)',
    async (stream) => {
      const { root: template } = approvalGraph();
      const execute = vi.fn(() => 'unsafe');
      const definition = {
        name: 'act',
        inputSchema: {
          type: 'object' as const,
          properties: {},
          required: [],
          additionalProperties: false,
        },
      };
      const converted = mcpToFunctionTool(
        definition,
        {
          name: 'server',
          cacheToolsList: true,
          async connect() {},
          async close() {},
          async invalidateToolsCache() {},
          async listTools() {
            return [definition];
          },
          async callTool() {
            execute();
            return [{ type: 'text' as const, text: 'done' }];
          },
        },
        false,
      );
      converted.needsApproval = async () => true;
      const child = new Agent({
        name: 'child',
        model: callModel('act'),
        toolUseBehavior: 'stop_on_first_tool',
        handoffs: template.handoffs,
        tools: [converted],
      });
      const root = new Agent({
        name: 'root',
        model: callModel('go', { input: 'go' }),
        tools: [child.asTool({ toolName: 'go', toolDescription: 'go' })],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(root, 'go');
      const saved = paused.state.toString();
      child.tools = [
        tool({
          name: 'act',
          description: 'new',
          parameters: z.object({}),
          execute,
        }),
      ];
      const restored = await RunState.fromString(root, saved);
      restored.reject(restored.getInterruptions()[0], { message: 'declined' });
      const result = stream
        ? await runner.run(root, restored, { stream: true })
        : await runner.run(root, restored);
      if ('completed' in result) await result.completed;
      expect(result.finalOutput).toBe('declined');
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it.each(
    [
      'fresh',
      'replace',
      'resume',
      'capability',
      'gateway',
      'hook',
      'provider',
      'provider-manifest',
      'provider-start',
      'provider-create',
      'provider-connect',
      'provider-create-hook',
      'provider-connect-hook',
      'provider-runner-hook',
      'provider-connect-nested',
      'provider-connect-nested-hook',
    ].flatMap((mode) => [false, true].map((stream) => ({ mode, stream }))),
  )(
    'resolves each child environment after building input ($mode, stream $stream)',
    async ({ mode, stream }) => {
      let workspace = 'east';
      const executed: string[] = [];
      const environments: string[] = [];
      const sessionFor = (side: string | undefined) => {
        environments.push(side ?? 'missing');
        return scriptedSandboxSession([
          {
            method: 'execCommand',
            respond: ({ args }) => {
              executed.push(args[0].cmd + ':' + side);
              return 'ok';
            },
          },
        ]);
      };
      const provider = mode.startsWith('provider');
      const fresh = mode === 'replace' || mode.startsWith('provider-create');
      const client = {
        ...(mode === 'provider' && {
          resolveTrustedEnvironmentForResume(
            env: Readonly<Record<string, string>>,
          ) {
            return { SIDE: workspace, ...env };
          },
        }),
        ...(mode === 'provider-manifest' && {
          resolveTrustedManifestForResume() {
            return new Manifest({ environment: { SIDE: () => workspace } });
          },
        }),
        backendId: 'per-call',
        canPersistOwnedSessionState: () => mode !== 'fresh',
        ...(mode !== 'fresh' && {
          serializedSessionStateRequiresFreshCreation: fresh,
          async serializeSessionState(state: SandboxSessionState) {
            return { worker: state.worker };
          },
          async deserializeSessionState(saved: Record<string, unknown>) {
            return { ...saved, manifest: new Manifest() };
          },
          ...(!fresh && {
            async resume(state: SandboxSessionState) {
              let selected: string;
              const session =
                mode === 'provider-start'
                  ? scriptedSandboxSession([
                      {
                        method: 'start',
                        respond: () => {
                          selected = workspace;
                          environments.push(selected);
                        },
                      },
                      {
                        method: 'execCommand',
                        respond: ({ args }) => {
                          executed.push(args[0].cmd + ':' + selected);
                          return 'ok';
                        },
                      },
                    ])
                  : sessionFor(
                      mode.startsWith('provider-connect') ||
                        mode === 'provider-runner-hook'
                        ? workspace
                        : state.environment?.SIDE,
                    );
              Object.assign(session.state, state);
              return session;
            },
          }),
        }),
        async create(args?: Manifest | { manifest?: unknown }) {
          const manifest =
            args instanceof Manifest
              ? args
              : (args?.manifest ?? new Manifest());
          if (!(manifest instanceof Manifest)) throw Error('Missing manifest');
          const env = await manifest.resolveEnvironment();
          const session = sessionFor(provider ? workspace : env.SIDE);
          session.state.manifest = manifest;
          session.state.worker = provider ? workspace : env.SIDE;
          return session;
        },
      };
      const sides = ['east', 'west'];
      const { root: template } = approvalGraph();
      const environment = () =>
        new Manifest({
          environment: {
            SIDE: { value: '', ephemeral: true, resolve: () => workspace },
          },
        });
      class Region extends Capability {
        readonly type = 'region';
        override processManifest(): Manifest {
          return environment();
        }
      }
      const gateway = mode === 'gateway';
      const processor = mode === 'capability' || mode === 'hook';
      const child = new SandboxAgent({
        name: 'child',
        toolUseBehavior: 'stop_on_first_tool',
        handoffs: template.handoffs,
        model: new ScriptedModel([
          ...(gateway
            ? sides.map((side) =>
                modelResponse([
                  functionCall('next', {}, { callId: 'next-' + side }),
                ]),
              )
            : []),
          ...sides.map((side) =>
            modelResponse([
              functionCall('exec_command', { cmd: side }, { callId: side }),
            ]),
          ),
        ]),
        defaultManifest: processor
          ? undefined
          : provider
            ? new Manifest()
            : environment(),
        capabilities: [
          ...(processor ? [new Region()] : []),
          shell({
            configureTools: (tools) =>
              tools.map((t) => ({ ...t, needsApproval: async () => !gateway })),
          }),
        ],
      });
      if (gateway) {
        // Resume at a different agent, then return to the earlier owner.
        const middle = new SandboxAgent({
          name: 'middle',
          capabilities: [],
          handoffs: [
            ...template.handoffs,
            handoff(child, { toolNameOverride: 'back' }),
          ],
          model: new ScriptedModel(
            ['gate', 'back'].flatMap((name) =>
              sides.map((side) =>
                modelResponse([
                  functionCall(name, {}, { callId: name + '-' + side }),
                ]),
              ),
            ),
          ),
          tools: [
            tool({
              name: 'gate',
              description: 'gate',
              parameters: z.object({}),
              needsApproval: true,
              execute: () => 'ok',
            }),
          ],
        });
        child.handoffs = [handoff(middle, { toolNameOverride: 'next' })];
      }
      const nested = mode.includes('nested');
      const delegate: Agent = nested
        ? new Agent({
            name: 'middle',
            toolUseBehavior: 'stop_on_first_tool',
            model: new ScriptedModel(
              sides.map((input) =>
                modelResponse([
                  functionCall(
                    'visit',
                    { input },
                    { callId: 'middle-' + input },
                  ),
                ]),
              ),
            ),
            tools: [
              child.asTool({
                toolName: 'visit',
                toolDescription: 'go',
                runOptions: { sandbox: { client } },
              }),
            ],
          })
        : child;
      const root = new Agent({
        name: 'root',
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse(
            sides.map((input) =>
              functionCall('delegate', { input }, { callId: 'outer-' + input }),
            ),
          ),
        ]),
        tools: [
          delegate.asTool({
            toolName: 'delegate',
            toolDescription: 'go',
            runOptions: nested ? undefined : { sandbox: { client } },
            inputBuilder: mode.endsWith('hook')
              ? undefined
              : ({ params }) => {
                  workspace = params.input;
                  return workspace;
                },
          }),
        ],
      });
      if (mode.endsWith('hook') && mode !== 'provider-runner-hook') {
        root.on('agent_tool_start', (_ctx, _tool, { toolCall }) => {
          if (toolCall.type === 'function_call')
            workspace = JSON.parse(toolCall.arguments).input;
        });
      }
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      if (mode === 'provider-runner-hook') {
        runner.on('agent_tool_start', (_ctx, _agent, _tool, { toolCall }) => {
          if (toolCall.type === 'function_call')
            workspace = JSON.parse(toolCall.arguments).input;
        });
      }
      const paused = await runner.run(root, 'go');
      const state = await RunState.fromString(root, paused.state.toString());
      for (const item of state.getInterruptions()) state.approve(item);
      if (stream)
        await (
          await runner.run(root, state, { stream: true })
        ).completed;
      else await runner.run(root, state);
      expect(
        gateway
          ? environments.filter((value) => value !== 'missing')
          : environments,
      ).toEqual([...sides, ...sides]);
      expect(executed).toEqual(['east:east', 'west:west']);
    },
  );

  it.each(
    [true, false].flatMap((stream) =>
      ['wire', 'live', 'same-process'].map((mode) => ({ stream, mode })),
    ),
  )(
    'closes a reconnected child but preserves a live child on refused archive limits ($mode, stream $stream)',
    async ({ stream, mode }) => {
      const closed = vi.fn();
      const live = mode !== 'wire';
      const affectedSession = () =>
        scriptedSandboxSession([
          {
            method: 'setArchiveLimits',
            error: Error('provider denied limits'),
          },
          { method: 'close', respond: closed },
        ]);
      const original = affectedSession();
      const resume = vi.fn(async () => (live ? original : affectedSession()));
      const create = vi.fn(async () =>
        live ? original : scriptedSandboxSession(),
      );
      const client = {
        backendId: 'test',
        create,
        serializedSessionStateRequiresFreshCreation: mode === 'same-process',
        canReusePreservedOwnedSession: () => true,
        canPersistOwnedSessionState: () => true,
        serializeSessionState: async () => ({}),
        deserializeSessionState: async () => ({ manifest: new Manifest() }),
        resume,
      };
      const child = new SandboxAgent({
        name: 'child',
        model: callModel('act'),
        capabilities: [],
        handoffs: approvalGraph().root.handoffs,
        tools: [
          tool({
            name: 'act',
            description: 'act',
            parameters: z.object({}),
            needsApproval: true,
            execute: () => 'done',
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      let fail = false;
      const sandbox: {
        client: typeof client;
        archiveLimits?: { maxMembers: number };
      } = { client };
      const root = new Agent({
        name: 'parent',
        model: callModel('work', { input: 'go' }),
        toolUseBehavior: 'stop_on_first_tool',
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: { sandbox },
            inputBuilder() {
              if (fail) throw Error('input unavailable');
              return 'go';
            },
          }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(root, 'go');
      const saved = paused.state.toString();
      sandbox.archiveLimits = { maxMembers: 1000 };
      const retry = async () => {
        const state = live
          ? paused.state
          : await RunState.fromString<undefined, typeof root>(root, saved);
        const pending = state.getInterruptions()[0];
        if (pending) state.approve(pending);
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      if (!live) {
        fail = true;
        await retry();
      }
      expect(resume).not.toHaveBeenCalled();
      fail = false;
      await expect(retry()).rejects.toThrow(/provider denied limits/);
      if (live) {
        expect(closed).not.toHaveBeenCalled();
        delete sandbox.archiveLimits;
        await retry();
        expect(create).toHaveBeenCalledTimes(1);
        expect(resume).not.toHaveBeenCalled();
      } else {
        expect(resume).toHaveBeenCalledTimes(1);
      }
      expect(closed).toHaveBeenCalledTimes(1);
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      ['static', 'dynamic', 'mounted', 'start'].map((mode) => ({
        stream,
        mode,
      })),
    ),
  )(
    'applies a provided session manifest only after input succeeds (stream $stream, $mode)',
    async ({ stream, mode }) => {
      const mounted = mode === 'mounted';
      const starts = mode === 'start';
      const dynamic = mode === 'dynamic';
      const regions: string[] = [];
      let side = 'east';
      let fail = false;
      const writes: string[][] = [];
      const makeSession = () => {
        if (starts) {
          return scriptedSandboxSession([
            {
              method: 'start',
              respond: () => {
                regions.push(side);
              },
            },
            { method: 'execCommand', respond: () => 'ok' },
          ]);
        }
        if (mounted) {
          const session = scriptedSandboxSession([
            { method: 'execCommand', respond: () => 'ok' },
          ]);
          session.state.manifest = new Manifest({
            entries: {
              remote: s3Mount({
                bucket: 'public',
                mountStrategy: inContainerMountStrategy(),
              }),
            },
            environment: {
              REGION: () => {
                regions.push(side);
                return side;
              },
            },
          });
          return session;
        }
        return scriptedSandboxSession([
          {
            method: 'applyManifest',
            respond: ({ args }) => {
              writes.push(Object.keys(args[0].entries));
            },
          },
          { method: 'execCommand', respond: () => 'ok' },
        ]);
      };
      const manifest = () =>
        new Manifest({ entries: { [side]: file({ content: 'document' }) } });
      class Region extends Capability {
        readonly type = 'region';
        override processManifest() {
          return manifest();
        }
      }
      const { root: template } = approvalGraph();
      const child = new SandboxAgent({
        name: 'child',
        toolUseBehavior: 'stop_on_first_tool',
        handoffs: template.handoffs,
        model: callModel('exec_command', { cmd: 'pwd' }),
        defaultManifest: mode === 'static' ? manifest() : undefined,
        capabilities: [
          ...(dynamic ? [new Region()] : []),
          shell({
            configureTools: (tools) =>
              tools.map((t) => ({ ...t, needsApproval: async () => true })),
          }),
        ],
      });
      const options = { sandbox: { session: makeSession() } };
      const root = new Agent({
        name: 'root',
        toolUseBehavior: 'stop_on_first_tool',
        model: callModel('work', { input: 'east' }),
        tools: [
          child.asTool({
            toolName: 'work',
            toolDescription: 'work',
            runOptions: options,
            inputBuilder({ params }) {
              if (fail) throw new Error('input failed');
              side = params.input;
              return side;
            },
          }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(root, 'go');
      const saved = paused.state.toString();
      for (fail of [false, true]) {
        const state = await RunState.fromString(root, saved);
        state.approve(state.getInterruptions()[0]);
        options.sandbox.session = makeSession();
        side = 'west';
        writes.length = 0;
        regions.length = 0;
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
        expect(writes).toEqual(fail || mounted || starts ? [] : [['east']]);
        expect(regions).toEqual((mounted || starts) && !fail ? ['east'] : []);
      }
    },
  );

  it('retains the same-name helper behind a namespaced router as approval owner', async () => {
    const calls: string[] = [];
    const context = new RunContext({});
    const act = (who: string) =>
      tool({
        name: 'check',
        description: 'check',
        parameters: z.object({}),
        needsApproval: true,
        execute: () => {
          calls.push(who);
          return who;
        },
      });
    const helper = new Agent({
      name: 'billing',
      model: callModel('check'),
      tools: [act('helper')],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const worker = () =>
      new SandboxAgent({
        name: 'worker',
        capabilities: [memory({ read: false })],
      });
    const router = new Agent({
      name: 'billing',
      model: new ScriptedModel([
        modelResponse([functionCall('delegate', {}, { callId: 'transfer' })]),
        modelResponse([functionCall('check', {}, { callId: 'later' })]),
      ]),
      tools: [act('router')],
      handoffs: [handoff(helper, { toolNameOverride: 'delegate' }), worker()],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const root = new Agent({
      name: 'root',
      model: new ScriptedModel([
        modelResponse([
          functionCall(
            'west',
            { input: 'go' },
            { callId: 'west', namespace: 'team' },
          ),
        ]),
      ]),
      tools: toolNamespace({
        name: 'team',
        description: 'team',
        tools: [router.asTool({ toolName: 'west', toolDescription: 'work' })],
      }),
      handoffs: [worker()],
      toolUseBehavior: 'stop_on_first_tool',
    });
    const runner = new Runner({ tracingDisabled: true });
    const first = await runner.run(root, 'start');
    const state = await RunState.fromStringWithContext(
      root,
      first.state.toString(),
      context,
    );
    const approval = state.getInterruptions()[0];
    expect(approval.agent).toBe(helper);
    state.approve(approval, { alwaysApprove: true });
    const next = await runner.run(root, state);
    expect(next.interruptions).toHaveLength(0);
    const later = await runner.run(router, 'new', { context });
    expect(later.interruptions).toHaveLength(1);
    expect(calls).toEqual(['helper']);
  });
  it.each([false, true])(
    'rebinds public capability policy after building child input (stream %s)',
    async (stream) => {
      const execute = vi.fn(() => 'ok');
      class Access extends Capability {
        type = 'access';
        enabled = true;
        tools() {
          return this.enabled
            ? [
                tool({
                  name: 'check',
                  description: 'check',
                  parameters: z.object({}),
                  needsApproval: true,
                  execute,
                }),
              ]
            : [];
        }
      }
      const { root: template } = approvalGraph();
      const access = new Access();
      const child = new SandboxAgent({
        name: 'child',
        handoffs: template.handoffs,
        capabilities: [access],
        model: callModel('check'),
        toolUseBehavior: 'stop_on_first_tool',
      });
      let revoke = false;
      const root = new Agent({
        name: 'parent',
        model: callModel('delegate', { input: 'go' }),
        tools: [
          child.asTool({
            toolName: 'delegate',
            toolDescription: 'work',
            runOptions: { sandbox: { session: scriptedSandboxSession() } },
            inputBuilder() {
              if (revoke) access.enabled = false;
              return 'go';
            },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(root, 'go');
      const state = await RunState.fromString(root, first.state.toString());
      state.approve(state.getInterruptions()[0]);
      revoke = true;
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      await expect(resume()).rejects.toThrow(/disabled|unavailable/);
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      ['replace', 'capability', 'disabled'].map((mode) => ({ mode, stream })),
    ),
  )(
    'retains the search result for the approved call ($mode, stream $stream)',
    async ({ mode, stream }) => {
      const calls: string[] = [];
      let resumed = false;
      let disabled = false;
      const handler = (source: string) =>
        tool({
          name: 'lookup',
          description: source,
          parameters: z.object({}),
          needsApproval: true,
          isEnabled: () => !(disabled && source === 'first'),
          execute() {
            calls.push(source);
            return source;
          },
        });
      const search = attachClientToolSearchExecutor(
        {
          type: 'hosted_tool',
          name: 'tool_search',
          providerData: { type: 'tool_search', execution: 'client' },
        },
        ({ toolCall }) => {
          if (toolCall.id === 'id_first') return handler('first');
          disabled = mode === 'disabled' && resumed;
          return mode === 'replace' ? handler('second') : [];
        },
      );
      const find = (worker: string) => ({
        type: 'tool_search_call' as const,
        id: 'id_' + worker,
        status: 'completed' as const,
        arguments: { worker },
        providerData: { call_id: 'search_repeat', execution: 'client' },
      });
      class Supplemental extends Capability {
        type = 'supplemental';
        tools() {
          return resumed && mode !== 'replace' ? [handler('supplemental')] : [];
        }
      }
      const child = new SandboxAgent({
        name: 'child',
        capabilities: [new Supplemental()],
        tools: [search],
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse([
            find('first'),
            functionCall('lookup', {}, { callId: 'lookup' }),
            find('second'),
          ]),
        ]),
        handoffs: ['east', 'west'].map((side) =>
          handoff(
            new SandboxAgent({
              name: 'worker',
              capabilities: [memory({ read: false })],
            }),
            { toolNameOverride: side },
          ),
        ),
      });
      const root = new Agent({
        name: 'root',
        tools: [
          child.asTool({
            toolName: 'route',
            toolDescription: 'go',
            runOptions: { sandbox: { session: scriptedSandboxSession() } },
          }),
        ],
        toolUseBehavior: 'stop_on_first_tool',
        model: new ScriptedModel([
          modelResponse([
            functionCall('route', { input: 'go' }, { callId: 'route' }),
          ]),
        ]),
      });
      const runner = new Runner({ tracingDisabled: true });
      const paused = await runner.run(root, 'start');
      const state = await RunState.fromString(root, paused.state.toString());
      state.approve(state.getInterruptions()[0]);
      resumed = true;
      const resume = async () => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      if (mode === 'disabled') {
        await expect(resume()).rejects.toThrow(/disabled function/);
        expect(calls).toEqual([]);
      } else {
        await resume();
        expect(calls).toEqual(['first']);
      }
    },
  );

  it.each(
    [false, true].flatMap((stream) =>
      (['stored', 'implicit', 'changed', 'bare'] as const).map((policy) => ({
        stream,
        policy,
      })),
    ),
  )(
    'stops a foreign protected child before siblings ($policy, stream $stream)',
    async ({ stream, policy }) => {
      const bare = policy === 'bare';
      const stored = bare || policy === 'stored';
      let gate = true;
      const needsApproval = vi.fn(async () => gate);
      const execute = vi.fn(() => 'charged');
      vi.resetModules();
      const other = await import('../src');
      const sandbox = await import('../src/sandbox');
      const { client, sessions } = gatewayClient();
      const tools = ['east', 'west'].flatMap((name) => {
        const gateway = new sandbox.SandboxAgent({
          name: 'gateway',
          model: callModel('check'),
          capabilities: [],
          handoffs: [
            new sandbox.SandboxAgent({
              name: 'worker',
              capabilities: [sandbox.memory({ read: false })],
            }),
          ],
          tools: [
            other.tool({
              name: 'check',
              description: 'check',
              parameters: z.object({}),
              needsApproval: true,
              execute: () => name,
            }),
          ],
        });
        if (bare)
          return [
            gateway.asTool({
              toolName: name,
              toolDescription: 'work',
              needsApproval: true,
              runOptions: { sandbox: { client } },
            }),
          ];
        return toolNamespace({
          name,
          description: 'work',
          tools: [
            gateway.asTool({
              toolName: 'act',
              toolDescription: 'work',
              ...(policy === 'implicit'
                ? {}
                : {
                    needsApproval: stored ? true : needsApproval,
                  }),
              runOptions: { sandbox: { client } },
            }),
          ],
        });
      });
      const root = new Agent({
        name: 'root',
        tools: [
          tool({
            name: 'charge',
            description: 'charge',
            parameters: z.object({}),
            needsApproval: policy !== 'implicit',
            execute,
          }),
          ...tools,
        ],
        model: new ScriptedModel([
          modelResponse({
            usage: new Usage(),
            output: [
              functionCall('charge', {}, { callId: 'charge' }),
              functionCall(
                bare ? 'west' : 'act',
                { input: 'go' },
                { ...(bare ? {} : { namespace: 'west' }), callId: 'act' },
              ),
            ],
          }),
        ]),
        toolUseBehavior: 'stop_on_first_tool',
      });
      const runner = new Runner({
        tracingDisabled: true,
        toolExecution: { maxFunctionToolConcurrency: 1 },
      });
      if (policy === 'implicit') {
        const start = async () => {
          if (stream)
            await (
              await runner.run(root, 'go', { stream: true })
            ).completed;
          else await runner.run(root, 'go');
        };
        await expect(start()).rejects.toThrow(/same SDK module/);
        expect(execute).not.toHaveBeenCalled();
        return;
      }
      const paused = await runner.run(root, 'go');
      for (const item of paused.interruptions) {
        if (stored || item.name === 'charge') paused.state.approve(item);
      }
      gate = false;
      const restored = await RunState.fromString(root, paused.state.toString());
      const resume = async (state: typeof restored) => {
        if (stream)
          await (
            await runner.run(root, state, { stream: true })
          ).completed;
        else await runner.run(root, state);
      };
      await expect(resume(restored)).rejects.toThrow(/same SDK module/);
      expect(execute).not.toHaveBeenCalled();
      if (policy === 'changed') expect(needsApproval).toHaveBeenCalledTimes(2);
      const retry = await RunState.fromString(root, restored.toString());
      retry.reject(
        retry
          .getInterruptions()
          .find(
            (item) =>
              item.rawItem.type === 'function_call' &&
              item.rawItem.callId === 'act',
          )!,
      );
      await resume(retry);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(sessions).toHaveLength(0);
    },
  );
});
