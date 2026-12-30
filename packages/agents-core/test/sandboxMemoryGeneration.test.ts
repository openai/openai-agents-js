import { createHash } from 'node:crypto';
import { z } from 'zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
import { setDefaultModelProvider } from '../src';
import { tool, type HostedTool } from '../src/tool';
import type { Model, ModelProvider } from '../src/model';
import {
  Manifest,
  InMemoryMemoryStore,
  filesystem,
  shell,
  memory,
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
import { ScriptedModelProvider, fakeModelMessage } from './stubs';
import {
  functionCall,
  ScriptedModel,
  modelResponder,
  modelResponse,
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
    if (modelName === 'phase-one-model') {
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
    if (modelName === 'phase-two-model') {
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

  it('keeps complete UTF-8 characters at both memory summary cuts', () => {
    // Each 30,000-byte half of the budget ends inside a multibyte character.
    const head = 'a'.repeat(29_999);
    const tail = 'b'.repeat(29_999);
    const rendered = renderMemoryReadPrompt({
      memoryDir: 'memories',
      memorySummary: `${head}🚀x界${tail}`,
      liveUpdate: false,
    });

    expect(rendered).toContain(`${head}...2 tokens truncated...${tail}`);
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

  it.each([false, true])(
    'finishes overlapping memory runs on a provided session (first streamed=%s)',
    async (stream) => {
      let started!: () => void;
      const extracting = new Promise<void>((resolve) => {
        started = resolve;
      });
      let resume!: () => void;
      const secondFinalizing = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const extract = (id: string) => [
        fakeModelMessage(
          JSON.stringify({
            rollout_summary: id,
            rollout_slug: id,
            raw_memory: 'Remember ' + id,
          }),
        ),
      ];
      const phaseOneModel = new ScriptedModel([
        modelResponder(async () => {
          started();
          await secondFinalizing;
          return extract('first');
        }),
        extract('second'),
        extract('third'),
      ]);
      const phaseTwoModel = new ScriptedModel(
        Array.from({ length: 3 }, () => [fakeModelMessage('Consolidated.')]),
      );
      const session = new MemorySession();
      let answered = false;
      const conversation = {
        // Pause the second run while resolving its transcript ID during cleanup.
        async getSessionId() {
          if (answered) {
            resume();
            if (stream) await first;
          }
          return 'second';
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
      const chat = async (id: string) => {
        const agent = new SandboxAgent({
          name: 'sandbox',
          model: new ScriptedModel([
            modelResponder(() => {
              if (id === 'second') answered = true;
              return [fakeModelMessage('done')];
            }),
          ]),
          capabilities: [
            memory({ read: false, generate: { phaseOneModel, phaseTwoModel } }),
          ],
        });
        const options = {
          sandbox: { session },
          ...(id === 'second'
            ? { session: conversation }
            : { conversationId: id }),
        };
        if (stream && id === 'first') {
          const result = await run(agent, id, { ...options, stream: true });
          await result.completed;
          return result.finalOutput;
        }
        return (await run(agent, id, options)).finalOutput;
      };
      const first = chat('first');
      await extracting;
      expect(await Promise.all([first, chat('second')])).toEqual([
        'done',
        'done',
      ]);
      expect(session.files.get('memories/raw_memories.md')).toContain(
        'Remember first',
      );
      expect(session.files.get('memories/raw_memories.md')).toContain(
        'Remember second',
      );
      expect(await chat('third')).toBe('done');
      for (const id of ['first', 'second', 'third']) {
        expect(session.files.get(`memories/raw_memories/${id}.md`)).toContain(
          'Remember ' + id,
        );
      }
      expect(phaseTwoModel.calls).toHaveLength(3);
    },
  );

  it('continues generation after a provided session flush fails', async () => {
    const session = new MemorySession();
    const preStop = vi.fn(async () => {});
    Object.assign(session, { preStop });
    const failure = new Error('Failed to prepare memory files');
    const write = vi
      .spyOn(session, 'materializeEntry')
      .mockRejectedValue(failure);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const generate = createNoopMemoryGenerationConfig();
    const agent = new SandboxAgent({
      name: 'sandbox',
      model: new ScriptedModel([
        [fakeModelMessage('first')],
        [fakeModelMessage('second')],
      ]),
      capabilities: [memory({ read: false, generate })],
    });
    const sandbox = { session };
    try {
      await expect(
        run(agent, 'First', { sandbox, conversationId: 'first' }),
      ).rejects.toBe(failure);
      expect(warn).toHaveBeenCalledWith(
        'Failed to enqueue sandbox memory generation:',
        expect.anything(),
      );
    } finally {
      write.mockRestore();
      warn.mockRestore();
    }
    expect(preStop).toHaveBeenCalledOnce();
    const result = await run(agent, 'Second', {
      sandbox,
      conversationId: 'second',
    });
    expect(result.finalOutput).toBe('second');
    expect(generate.phaseOneModel.calls).toHaveLength(1);
  });

  it('flushes and continues recording memory on a reused provided session', async () => {
    const session = new MemorySession();
    const providerHook = vi.fn(async () => {});
    session.runPreStopHooks = providerHook;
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
    await session.close();
    expect(providerHook).toHaveBeenCalledOnce();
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

  it.each(['local', 'remote', 'store failure', 'unsafe listing'])(
    'persists consolidated files before recording selection (%s)',
    async (scenario) => {
      const fail =
        scenario === 'store failure' || scenario === 'unsafe listing';
      const store = new InMemoryMemoryStore();
      const session = new MemorySession();
      const runner = new Runner({ tracingDisabled: true });
      const skill = 'memories/skills/review/SKILL.md';
      const layout = {
        summaryFile:
          scenario === 'remote' ? 'overview.md' : 'memory_summary.md',
      };
      if (scenario === 'store failure') {
        const write = store.write.bind(store);
        let unavailable = true;
        vi.spyOn(store, 'write').mockImplementation(async (path, data) => {
          if (path === skill && unavailable) {
            unavailable = false;
            throw new Error('Storage unavailable.');
          }
          await write(path, data);
        });
      }
      if (scenario === 'remote' || scenario === 'unsafe listing') {
        // Remote providers expose execCommand and readFile without listDir.
        Object.defineProperty(session, 'listDir', { value: undefined });
      }
      session.execCommand = async ({ cmd }) => {
        if (cmd.includes('base64 --')) {
          const path = [...session.files.keys()].find((key) =>
            cmd.includes(`'${key}'`),
          );
          const payload = path
            ? Buffer.from(session.files.get(path)!).toString('base64') + '.'
            : 'missing';
          return `Process exited with code 0\nOutput:\n${payload}`;
        }
        if (cmd.startsWith('{ find ')) {
          const path =
            scenario === 'unsafe listing'
              ? 'memories/skills/../scratch.txt'
              : skill;
          const listing = session.files.has(skill) ? `./${path}\0` : '';
          return `Process exited with code 0\nOutput:\n${listing}.`;
        }
        session.files.set('memories/MEMORY.md', 'See skills/review.');
        session.files.set(
          `memories/${layout.summaryFile}`,
          'Prefer small patches.',
        );
        session.dirs.add('memories/skills/review');
        session.files.set(skill, 'Start with tests.');
        if (scenario === 'store failure')
          session.files.set(
            'memories/skills/review/tips.md',
            'Check coverage.',
          );
        session.files.set('memories/scratch.txt', 'Unrelated notes.');
        return 'ok';
      };
      const extraction = () => [
        fakeModelMessage(
          JSON.stringify({
            rollout_summary: 'Review preferences.',
            rollout_slug: 'review',
            raw_memory: 'Prefer small patches.',
          }),
        ),
      ];
      const generate = {
        phaseOneModel: new ScriptedModel([extraction(), extraction()]),
        phaseTwoModel: new ScriptedModel([
          [
            functionCall(
              'exec_command',
              { cmd: 'consolidate' },
              { callId: 'edit' },
            ),
          ],
          [fakeModelMessage('Done.')],
          [fakeModelMessage('No further changes.')],
        ]),
      };
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await runner.run(
          new SandboxAgent({
            name: 'Writer',
            model: new ScriptedModel([[fakeModelMessage('Noted.')]]),
            capabilities: [memory({ read: false, store, generate, layout })],
          }),
          'Remember my review preferences.',
          { sandbox: { session } },
        );
        expect(warn).toHaveBeenCalledTimes(fail ? 1 : 0);
        if (fail)
          expect(warn.mock.calls[0]?.[0]).toBe(
            'Sandbox memory phase 2 failed:',
          );
      } finally {
        warn.mockRestore();
      }

      const prompt = JSON.stringify(
        generate.phaseTwoModel.calls[0]?.request.input,
      );
      expect(prompt).toContain(layout.summaryFile);
      if (scenario === 'remote')
        expect(prompt).not.toContain('memory_summary.md');
      if (fail) {
        expect(session.files.get(skill)).toBe('Start with tests.');
        expect(await store.read('memories/scratch.txt')).toBeNull();
        expect(
          await store.read('memories/phase_two_selection.json'),
        ).toBeNull();
        expect(session.files.has('memories/phase_two_selection.json')).toBe(
          false,
        );
        if (scenario === 'unsafe listing') return;

        expect(await store.read(skill)).toBeNull();
        // Simulate a newer write to an output that already saved successfully.
        await store.write(
          'memories/MEMORY.md',
          new TextEncoder().encode('Updated handbook.'),
        );
        await runner.run(
          new SandboxAgent({
            name: 'Retry',
            model: new ScriptedModel([[fakeModelMessage('Noted.')]]),
            capabilities: [memory({ read: false, store, generate, layout })],
          }),
          'Keep these preferences.',
          { sandbox: { session } },
        );
        expect(generate.phaseTwoModel.calls).toHaveLength(3);
        expect(
          await store.read('memories/phase_two_selection.json'),
        ).not.toBeNull();
      }
      const fresh = new MemorySession();
      const model = new ScriptedModel([[fakeModelMessage('OK.')]]);
      await runner.run(
        new SandboxAgent({
          name: 'Reader',
          model,
          capabilities: [
            shell(),
            memory({
              store,
              layout,
              generate: false,
              read: { liveUpdate: false },
            }),
          ],
        }),
        'Review this.',
        { sandbox: { session: fresh } },
      );
      expect(model.calls[0]?.request.systemInstructions).toContain(
        'Prefer small patches.',
      );
      expect(fresh.files.get('memories/MEMORY.md')).toBe(
        scenario === 'store failure'
          ? 'Updated handbook.'
          : 'See skills/review.',
      );
      if (scenario === 'store failure')
        expect(fresh.files.get('memories/skills/review/tips.md')).toBe(
          'Check coverage.',
        );
      expect(fresh.files.get(skill)).toBe('Start with tests.');
      expect(fresh.files.has('memories/scratch.txt')).toBe(false);
      expect(fresh.files.has('memories/phase_two_selection.json')).toBe(true);
    },
  );

  it.each(['direct', 'approved', 'cancelled'])(
    'persists live edits without generation (%s)',
    async (mode) => {
      const controller = new AbortController();
      // A plain, stateful key-value store shares its data across runs and
      // supports the two configured files without a directory listing.
      const store =
        mode === 'direct'
          ? {
              files: new Map<string, Uint8Array>(),
              async read(path: string) {
                return this.files.get(path) ?? null;
              },
              async write(path: string, bytes: Uint8Array) {
                this.files.set(path, bytes);
              },
            }
          : new InMemoryMemoryStore();
      const summary = 'notes/summary.md';
      const handbook = 'notes/MEMORY.md';
      const encode = (text: string) => new TextEncoder().encode(text);
      await store.write(summary, encode('Old preference.'));
      await store.write(handbook, encode('Old details.'));
      const session = new MemorySession();
      if (mode === 'direct') {
        // The session signals missing files via ENOENT on direct reads.
        Object.defineProperty(session, 'pathExists', { value: undefined });
      }
      session.execCommand = async () => {
        session.files.set(summary, 'Use small patches.');
        session.files.set(handbook, 'Review the tests first.');
        if (mode === 'cancelled')
          controller.abort(new Error('Cancelled during edit'));
        return 'ok';
      };
      const model = new ScriptedModel([
        [functionCall('exec_command', { cmd: 'update' }, { callId: 'edit' })],
        [fakeModelMessage('Updated.')],
        modelResponder(async () => {
          await store.write(summary, encode('Newer preference.'));
          return [fakeModelMessage('OK.')];
        }),
      ]);
      const agent = new SandboxAgent({
        name: 'Reviewer',
        model,
        capabilities: [
          filesystem(),
          shell({
            configureTools: (tools) =>
              tools.map((t) =>
                mode === 'approved' && t.type === 'function'
                  ? { ...t, needsApproval: async () => true }
                  : t,
              ),
          }),
          memory({
            store,
            generate: false,
            layout: { memoriesDir: 'notes', summaryFile: 'summary.md' },
          }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const run = runner.run(agent, 'Change preferences.', {
        sandbox: { session },
        cooperativeCancellation: true,
        signal: controller.signal,
      });
      if (mode === 'cancelled') {
        await expect(run).rejects.toThrow('Cancelled during edit');
        expect(session.files.get(summary)).toBe('Use small patches.');
        expect(await store.read(summary)).toEqual(encode('Old preference.'));
        return;
      }
      const first = await run;
      if (mode === 'approved') {
        expect(first.interruptions).toHaveLength(1);
        first.state.approve(first.interruptions[0]!);
        await runner.run(agent, first.state, { sandbox: { session } });
      }
      expect(model.calls[1]?.request.systemInstructions).toContain(
        'Use small patches.',
      );
      const fresh = new MemorySession();
      await runner.run(agent, 'Review this.', { sandbox: { session: fresh } });
      expect(model.calls[2]?.request.systemInstructions).toContain(
        'Use small patches.',
      );
      expect(fresh.files.get(summary)).toBe('Use small patches.');
      expect(fresh.files.get(handbook)).toBe('Review the tests first.');
      expect(await store.read(summary)).toEqual(encode('Newer preference.'));
    },
  );

  it('does not publish hydration as an edit when the store advances', async () => {
    const store = new InMemoryMemoryStore();
    const path = 'memories/memory_summary.md';
    const encode = (value: string) => new TextEncoder().encode(value);
    await store.write(path, encode('Before hydration.'));
    const list = store.list.bind(store);
    vi.spyOn(store, 'list').mockImplementationOnce(async (prefix) => {
      await store.write(path, encode('Hydrated.'));
      return list(prefix);
    });
    const model = new ScriptedModel([
      modelResponder(async () => {
        await store.write(path, encode('Newer preference.'));
        return [fakeModelMessage('OK.')];
      }),
    ]);
    const agent = new SandboxAgent({
      name: 'Reader',
      model,
      capabilities: [filesystem(), shell(), memory({ store, generate: false })],
    });
    await new Runner({ tracingDisabled: true }).run(agent, 'Review.', {
      sandbox: { session: new MemorySession() },
    });
    expect(model.calls[0]?.request.systemInstructions).toContain('Hydrated.');
    expect(await store.read(path)).toEqual(encode('Newer preference.'));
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
});
