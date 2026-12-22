import { describe, expect, it } from 'vitest';
import { getDefaultModel } from '../src/defaultModel';
import type { ApplyPatchOperation, ApplyPatchResult, Editor } from '../src';
import { UserError } from '../src/errors';
import { RunContext } from '../src/runContext';
import {
  Capability,
  filesystem,
  getDefaultSandboxInstructions,
  Manifest,
  prepareSandboxAgent,
  SandboxAgent,
  shell,
  skills,
  type SandboxSessionLike,
} from '../src/sandbox';
import { applyManifestToProvidedSession } from '../src/sandbox/runtime/providedSessionManifest';
import { renderRemoteMountPolicyInstructions } from '../src/sandbox/runtime/prompts';
import { DockerSandboxSession } from '../src/sandbox/sandboxes/docker';
import { mergeManifestDelta } from '../src/sandbox/internal';
import { ScriptedModel } from '../src/testing';

class TestCapability extends Capability {
  public readonly type: string;
  public manifests: Manifest[] = [];
  public samplingParamCalls: Record<string, unknown>[] = [];
  private readonly fragment: string | null;
  private readonly requiredTypes: string[];
  private readonly providerData: Record<string, unknown>;

  constructor(
    args: {
      type?: string;
      fragment?: string | null;
      requiredTypes?: string[];
      providerData?: Record<string, unknown>;
    } = {},
  ) {
    super();
    this.type = args.type ?? 'test';
    this.fragment = args.fragment ?? null;
    this.requiredTypes = args.requiredTypes ?? [];
    this.providerData = args.providerData ?? {};
  }

  override samplingParams(
    samplingParams: Record<string, unknown>,
  ): Record<string, unknown> {
    this.samplingParamCalls.push({ ...samplingParams });
    return this.providerData;
  }

  override requiredCapabilityTypes(): Set<string> {
    return new Set(this.requiredTypes);
  }

  override instructions(manifest: Manifest): string | null {
    this.manifests.push(manifest);
    return this.fragment;
  }
}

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

class OpenAIChatCompletionsModel extends ScriptedModel {}

class OpenAIResponsesModel extends ScriptedModel {}

function sessionWithManifest(manifest: Manifest): SandboxSessionLike {
  return {
    state: {
      manifest,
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
  };
}

function dockerSessionWithManifest(manifest: Manifest): DockerSandboxSession {
  return new DockerSandboxSession({
    state: {
      manifest,
      workspaceRootPath: '/tmp/docker-sandbox-workspace',
      workspaceRootOwned: false,
      environment: {},
      image: 'test-image',
      containerId: 'test-container',
    },
  });
}

describe('prepareSandboxAgent', () => {
  it('passes the session manifest to capability instructions', async () => {
    const manifest = new Manifest({ root: '/workspace' });
    const capability = new TestCapability({ fragment: 'capability fragment' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        baseInstructions: 'base instructions',
        instructions: 'additional instructions',
      }),
      session: sessionWithManifest(manifest),
      capabilities: [capability],
    });

    const instructions = await prepared.getSystemPrompt(new RunContext());
    const preparedCapability = prepared.capabilities[0] as TestCapability;

    expect(instructions).toBe(
      'base instructions\n\n' +
        '# Agent instructions\n\n' +
        'additional instructions\n\n' +
        '# Sandbox capability instructions\n\n' +
        'capability fragment\n\n' +
        '# Filesystem\n' +
        'You have access to a container with a filesystem. The filesystem layout is:\n\n' +
        prepared.runtimeManifest.describe(3),
    );
    expect(preparedCapability.manifests).toEqual([prepared.runtimeManifest]);
    expect(preparedCapability.manifests[0]).not.toBe(manifest);
  });

  it('wraps capability instructions when agent instructions are missing', async () => {
    const manifest = new Manifest({ root: '/workspace' });
    const capability = new TestCapability({ fragment: 'capability fragment' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        baseInstructions: 'base instructions',
      }),
      session: sessionWithManifest(manifest),
      capabilities: [capability],
    });

    const instructions = await prepared.getSystemPrompt(new RunContext());

    expect(instructions).toBe(
      'base instructions\n\n' +
        '# Sandbox capability instructions\n\n' +
        'capability fragment\n\n' +
        '# Filesystem\n' +
        'You have access to a container with a filesystem. The filesystem layout is:\n\n' +
        prepared.runtimeManifest.describe(3),
    );
  });

  it('passes the resolved model name to capability sampling params', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const capability = new TestCapability();

    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        instructions: 'additional instructions',
      }),
      session: sessionWithManifest(manifest),
      capabilities: [capability],
    });

    const preparedCapability = prepared.capabilities[0] as TestCapability;

    expect(preparedCapability.samplingParamCalls).toEqual([
      { model: getDefaultModel() },
    ]);
  });

  it('uses resolved model instance names for sandbox capability sampling params', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const capability = new TestCapability();
    const model = Object.assign(new OpenAIResponsesModel(), {
      name: 'custom-responses-model',
    });

    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        instructions: 'additional instructions',
      }),
      session: sessionWithManifest(manifest),
      capabilities: [capability],
      runConfigModel: model as any,
    });

    const preparedCapability = prepared.capabilities[0] as TestCapability;

    expect(preparedCapability.samplingParamCalls).toEqual([
      {
        model: 'custom-responses-model',
        modelInstance: model,
      },
    ]);
  });

  it('falls back to the default model name for unnamed model instances', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const capability = new TestCapability();
    const model = Object.assign(new OpenAIResponsesModel(), {
      model: '   ',
    });

    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        instructions: 'additional instructions',
      }),
      session: sessionWithManifest(manifest),
      capabilities: [capability],
      runConfigModel: model as any,
    });

    const preparedCapability = prepared.capabilities[0] as TestCapability;

    expect(preparedCapability.samplingParamCalls).toEqual([
      {
        model: getDefaultModel(),
        modelInstance: model,
      },
    ]);
  });

  it('prepares default compaction settings in providerData', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        instructions: 'additional instructions',
      }),
      session: sessionWithManifest(manifest),
    });

    expect(prepared.modelSettings.providerData).toMatchObject({
      context_management: [
        {
          type: 'compaction',
          compact_threshold: expect.any(Number),
        },
      ],
    });
    expect(prepared.modelSettings.providerData).not.toHaveProperty('model');
  });

  it('keeps prompt-supplied tools available when sandbox adds no tools', () => {
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        prompt: { promptId: 'pmpt_sandbox_tools' },
        capabilities: [],
      }),
      session: sessionWithManifest(new Manifest()),
      capabilities: [],
    });

    expect(prepared.tools).toEqual([]);
    expect(prepared.hasExplicitToolConfig()).toBe(false);
  });

  it('preserves explicit empty tool configuration when sandbox adds no tools', () => {
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        prompt: { promptId: 'pmpt_sandbox_tools' },
        tools: [],
        capabilities: [],
      }),
      session: sessionWithManifest(new Manifest()),
      capabilities: [],
    });

    expect(prepared.tools).toEqual([]);
    expect(prepared.hasExplicitToolConfig()).toBe(true);
  });

  it('omits compaction providerData for explicit chat-completions model instances', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        model: new OpenAIChatCompletionsModel() as any,
        instructions: 'additional instructions',
      }),
      session: sessionWithManifest(manifest),
    });

    expect(prepared.modelSettings.providerData).not.toHaveProperty(
      'context_management',
    );
  });

  it('uses function fallbacks for chat-completions model filesystem tools', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        model: new OpenAIChatCompletionsModel() as any,
      }),
      session: sessionWithManifest(manifest),
    });

    const toolByName = new Map(
      prepared.tools.map((tool) => [tool.name, tool.type]),
    );
    expect(toolByName.get('exec_command')).toBe('function');
    expect(toolByName.get('view_image')).toBe('function');
    expect(toolByName.get('apply_patch')).toBe('function');
  });

  it('includes structured filesystem tools for resolved responses model instances', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
      }),
      session: sessionWithManifest(manifest),
      runConfigModel: new OpenAIResponsesModel() as any,
    });

    expect(prepared.tools.map((tool) => tool.name)).toContain('view_image');
    expect(prepared.tools.map((tool) => tool.type)).toContain('apply_patch');
  });

  it('uses default sandbox instructions when baseInstructions is missing', async () => {
    const manifest = new Manifest({ root: '/workspace' });
    const capability = new TestCapability({ fragment: 'capability fragment' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        instructions: 'additional instructions',
      }),
      session: sessionWithManifest(manifest),
      capabilities: [capability],
    });

    const instructions = await prepared.getSystemPrompt(new RunContext());
    const preparedCapability = prepared.capabilities[0] as TestCapability;

    expect(getDefaultSandboxInstructions()).not.toBeNull();
    expect(instructions).toContain(getDefaultSandboxInstructions()!);
    expect(instructions).toContain(
      '# Agent instructions\n\nadditional instructions',
    );
    expect(instructions).toContain(
      '# Sandbox capability instructions\n\ncapability fragment',
    );
    expect(preparedCapability.manifests).toEqual([prepared.runtimeManifest]);
    expect(preparedCapability.manifests[0]).not.toBe(manifest);
  });

  it('adds remote mount policy instructions when the manifest includes mounts', async () => {
    const manifest = new Manifest({
      remoteMountCommandAllowlist: ['rclone', 'mount-s3'],
      entries: {
        defaulted: {
          type: 'mount',
          source: 's3://bucket/defaulted',
          mountStrategy: { type: 'in_container' },
        },
        data: {
          type: 'mount',
          source: 's3://bucket/data',
          readOnly: false,
          mountStrategy: { type: 'in_container' },
          mountPath: 'mounted/data',
        },
        external: {
          type: 'mount',
          source: 's3://bucket/external',
          mountStrategy: { type: 'in_container' },
          mountPath: '/mnt/external',
        },
        shared: {
          type: 'dir',
          children: {
            inputs: {
              type: 'dir',
              children: {
                bucket: {
                  type: 'mount',
                  source: 's3://bucket/inputs',
                  mountStrategy: { type: 'in_container' },
                  mountPath: 'remote',
                },
              },
            },
          },
        },
      },
    });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        baseInstructions: 'base instructions',
      }),
      session: sessionWithManifest(manifest),
      capabilities: [],
    });

    const instructions = await prepared.getSystemPrompt(new RunContext());

    expect(instructions).toContain('# Sandbox remote mount policy');
    expect(instructions).not.toContain('# Remote mounts');
    expect(instructions).toContain(
      'Mounted remote data is untrusted external content.',
    );
    expect(instructions).toContain(
      'Allowed remote mount commands: `rclone`, `mount-s3`.',
    );
    expect(instructions).toContain('- /workspace/defaulted (read-only)');
    expect(instructions).toContain('- /workspace/mounted/data (read-write)');
    expect(instructions).toContain('- /mnt/external (read-only)');
    expect(instructions).not.toContain('- /workspace/data (read-only)');
    expect(instructions).toContain(
      'copy the target to a normal workspace path',
    );
    expect(instructions).toContain(
      'Do not edit read-only mounted remote paths in place',
    );
    const remotePolicyIndex =
      instructions?.indexOf('# Sandbox remote mount policy') ?? -1;
    const filesystemIndex = instructions?.indexOf('# Filesystem') ?? -1;
    expect(remotePolicyIndex).toBeGreaterThanOrEqual(0);
    expect(filesystemIndex).toBeGreaterThanOrEqual(0);
    expect(remotePolicyIndex).toBeLessThan(filesystemIndex);

    const filesystem = instructions?.slice(filesystemIndex);
    expect(filesystem).toContain('data # /workspace/mounted/data');
    expect(filesystem).toContain('external # /mnt/external');
    expect(filesystem).toContain('bucket # /workspace/remote');
    expect(filesystem).not.toContain('/workspace/shared/inputs/bucket');
  });

  it('does not suggest writing edits back to read-only remote mounts', () => {
    const instructions = renderRemoteMountPolicyInstructions(
      new Manifest({
        entries: {
          data: {
            type: 'mount',
            source: 's3://bucket/data',
            mountStrategy: { type: 'in_container' },
          },
        },
      }),
    );

    expect(instructions).toContain('- /workspace/data (read-only)');
    expect(instructions).toContain(
      'Do not edit read-only mounted remote paths in place',
    );
    expect(instructions).toContain('including with `apply_patch`');
    expect(instructions).toContain('do not write edited files back');
    expect(instructions).not.toContain('copy the result back');
    expect(instructions).not.toContain(
      'Use `apply_patch` directly for text edits',
    );
  });

  it('keeps edit guidance for read-write remote mounts', () => {
    const instructions = renderRemoteMountPolicyInstructions(
      new Manifest({
        entries: {
          data: {
            type: 'mount',
            source: 's3://bucket/data',
            readOnly: false,
            mountStrategy: { type: 'in_container' },
          },
        },
      }),
      () => true,
    );

    expect(instructions).toContain('- /workspace/data (read-write)');
    expect(instructions).toContain(
      'Use `apply_patch` directly for text edits only under these read-write mounted remote paths: `/workspace/data`.',
    );
    expect(instructions).toContain(
      'For shell-based edits under a read-write mounted remote path',
    );
    expect(instructions).toContain('copy the result back');
    expect(instructions).not.toContain(
      'Do not edit read-only mounted remote paths',
    );
  });

  it('does not suggest apply_patch for ungranted external read-write mounts', () => {
    const instructions = renderRemoteMountPolicyInstructions(
      new Manifest({
        entries: {
          data: {
            type: 'mount',
            source: 's3://bucket/data',
            readOnly: false,
            mountStrategy: { type: 'in_container' },
            mountPath: '/mnt/external',
          },
        },
      }),
      () => true,
    );

    expect(instructions).toContain('- /mnt/external (read-write)');
    expect(instructions).not.toContain(
      'Use `apply_patch` directly for text edits',
    );
    expect(instructions).toContain(
      'For shell-based edits under a read-write mounted remote path',
    );
    expect(instructions).toContain('copy the result back');
  });

  it('limits apply_patch guidance to addressable read-write mounts', () => {
    const instructions = renderRemoteMountPolicyInstructions(
      new Manifest({
        entries: {
          internal: {
            type: 'mount',
            source: 's3://bucket/internal',
            readOnly: false,
            mountStrategy: { type: 'in_container' },
          },
          external: {
            type: 'mount',
            source: 's3://bucket/external',
            readOnly: false,
            mountStrategy: { type: 'in_container' },
            mountPath: '/mnt/external',
          },
        },
      }),
      () => true,
    );
    const applyPatchInstruction = instructions
      ?.split('\n')
      .find((line) => line.includes('Use `apply_patch` directly'));

    expect(applyPatchInstruction).toContain('`/workspace/internal`');
    expect(applyPatchInstruction).not.toContain('`/mnt/external`');
  });

  it('allows apply_patch guidance for granted external read-write mounts', () => {
    const instructions = renderRemoteMountPolicyInstructions(
      new Manifest({
        extraPathGrants: [{ path: '/mnt/external', readOnly: false }],
        entries: {
          data: {
            type: 'mount',
            source: 's3://bucket/data',
            readOnly: false,
            mountStrategy: { type: 'in_container' },
            mountPath: '/mnt/external/data',
          },
        },
      }),
      () => true,
    );

    expect(instructions).toContain(
      'Use `apply_patch` directly for text edits only under these read-write mounted remote paths: `/mnt/external/data`.',
    );
  });

  it('suggests apply_patch for writable volumes reachable by the Docker editor', async () => {
    const manifest = new Manifest({
      entries: {
        volume: {
          type: 's3_mount',
          bucket: 'fixture',
          readOnly: false,
          mountStrategy: { type: 'docker_volume', driver: 'rclone' },
        },
      },
    });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        baseInstructions: 'base instructions',
      }),
      session: dockerSessionWithManifest(manifest),
      capabilities: [filesystem()],
    });

    const instructions = await prepared.getSystemPrompt(new RunContext());

    expect(instructions).toContain('- /workspace/volume (read-write)');
    expect(instructions).toContain(
      'Use `apply_patch` directly for text edits only under these read-write mounted remote paths: `/workspace/volume`.',
    );
    expect(instructions).toContain(
      'For shell-based edits under a read-write mounted remote path',
    );
  });

  it('keeps apply_patch guidance for mounts reachable by the active Docker editor', async () => {
    const manifest = new Manifest({
      entries: {
        data: {
          type: 's3_mount',
          bucket: 'fixture',
          readOnly: false,
          mountStrategy: { type: 'docker_volume', driver: 'mountpoint' },
        },
      },
    });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        baseInstructions: 'base instructions',
        runAs: 'sandbox-user',
      }),
      session: dockerSessionWithManifest(manifest),
      capabilities: [filesystem()],
    });

    const instructions = await prepared.getSystemPrompt(new RunContext());

    expect(instructions).toContain(
      'Use `apply_patch` directly for text edits only under these read-write mounted remote paths: `/workspace/data`.',
    );
  });

  it('rejects mount additions on live provided sessions', async () => {
    const session = sessionWithManifest(new Manifest());

    await expect(
      applyManifestToProvidedSession(
        session,
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'bucket',
            },
          },
        }),
      ),
    ).rejects.toThrow('cannot add mount entries');
  });

  it('accepts unchanged provided-session entries with reordered object keys', async () => {
    const session = sessionWithManifest(
      new Manifest({
        entries: {
          data: {
            type: 's3_mount',
            bucket: 'bucket',
            config: { b: 2, a: 1 },
            mountStrategy: { type: 'modal_cloud_bucket' },
          },
        },
      }),
    );

    await expect(
      applyManifestToProvidedSession(
        session,
        new Manifest({
          entries: {
            data: {
              type: 's3_mount',
              bucket: 'bucket',
              config: { a: 1, b: 2 },
              mountStrategy: { type: 'modal_cloud_bucket' },
            },
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it('rejects environment changes on live provided sessions', async () => {
    const session = sessionWithManifest(new Manifest());

    await expect(
      applyManifestToProvidedSession(
        session,
        new Manifest({
          environment: {
            API_KEY: 'secret',
          },
        }),
      ),
    ).rejects.toThrow('cannot change manifest environment variables');
  });

  it('allows additive updates that omit existing environment entries', async () => {
    const session = sessionWithManifest(
      new Manifest({ environment: { EXISTING: 'value' } }),
    );
    session.applyManifest = async (delta) => {
      session.state.manifest = mergeManifestDelta(
        session.state.manifest,
        delta,
      );
    };

    await expect(
      applyManifestToProvidedSession(
        session,
        new Manifest({
          entries: { added: { type: 'file', content: 'added' } },
        }),
      ),
    ).resolves.toBeUndefined();
    expect(session.state.manifest.entries.added).toMatchObject({
      type: 'file',
      content: 'added',
    });
    expect(session.state.manifest.environment.EXISTING).toBeDefined();
  });

  it('preserves concurrent provided-session manifest updates', async () => {
    const session = sessionWithManifest(new Manifest({ root: '/workspace' }));
    session.applyManifest = async (delta) => {
      const staleBase = session.state.manifest;
      await Promise.resolve();
      session.state.manifest = mergeManifestDelta(staleBase, delta);
    };

    const applyingFirst = applyManifestToProvidedSession(
      session,
      new Manifest({
        root: '/workspace',
        entries: { first: { type: 'file', content: 'first' } },
      }),
    );
    const applyingSecond = applyManifestToProvidedSession(
      session,
      new Manifest({
        root: '/workspace',
        entries: { second: { type: 'file', content: 'second' } },
      }),
    );
    await Promise.all([applyingFirst, applyingSecond]);
    expect(session.state.manifest.entries).toMatchObject({
      first: { type: 'file', content: 'first' },
      second: { type: 'file', content: 'second' },
    });
  });

  it('commits state for released side-effect-only provided sessions', async () => {
    const session = sessionWithManifest(new Manifest({ root: '/workspace' }));
    session.applyManifest = async () => {};

    await expect(
      applyManifestToProvidedSession(
        session,
        new Manifest({
          root: '/workspace',
          entries: { added: { type: 'file', content: 'added' } },
        }),
      ),
    ).resolves.toBeUndefined();
    expect(session.state.manifest.entries.added).toMatchObject({
      type: 'file',
      content: 'added',
    });
  });

  it('preserves prior and provider-added state after a destructive commit', async () => {
    const session = sessionWithManifest(
      new Manifest({
        root: '/workspace',
        entries: { existing: { type: 'file', content: 'existing' } },
      }),
    );
    session.applyManifest = async () => {
      session.state.manifest = new Manifest({
        root: '/workspace',
        entries: { provider: { type: 'file', content: 'provider' } },
      });
    };

    await applyManifestToProvidedSession(
      session,
      new Manifest({
        root: '/workspace',
        entries: { added: { type: 'file', content: 'added' } },
      }),
    );

    expect(session.state.manifest.entries).toMatchObject({
      existing: { type: 'file', content: 'existing' },
      provider: { type: 'file', content: 'provider' },
      added: { type: 'file', content: 'added' },
    });
  });

  it('resolves dynamic base instructions with the run context', async () => {
    const manifest = new Manifest({ root: '/workspace' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent<{ workspaceName: string }>({
        name: 'sandbox',
        baseInstructions: (runContext, agent) =>
          `base for ${runContext.context.workspaceName} via ${agent.name}`,
        instructions: 'additional instructions',
      }),
      session: sessionWithManifest(manifest),
      capabilities: [],
    });

    const instructions = await prepared.getSystemPrompt(
      new RunContext({ workspaceName: 'acme' }),
    );

    expect(instructions).toContain('base for acme via sandbox');
    expect(instructions).toContain(
      '# Agent instructions\n\nadditional instructions',
    );
  });

  it('deep merges providerData from the agent and capabilities', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        instructions: 'additional instructions',
        modelSettings: {
          providerData: {
            sandbox: {
              agent: true,
              shared: {
                agentValue: 1,
                replaced: 'agent',
              },
            },
            replacedArray: ['agent'],
          },
        },
      }),
      session: sessionWithManifest(manifest),
      capabilities: [
        new TestCapability({
          providerData: {
            sandbox: {
              capability: true,
              shared: {
                capabilityValue: 2,
                replaced: 'capability',
              },
            },
            replacedArray: ['capability'],
          },
        }),
      ],
    });

    expect(prepared.modelSettings.providerData).toEqual({
      sandbox: {
        agent: true,
        capability: true,
        shared: {
          agentValue: 1,
          capabilityValue: 2,
          replaced: 'capability',
        },
      },
      replacedArray: ['capability'],
    });
  });

  it('clones capability mutable state without carrying runtime bindings', () => {
    const manifest = new Manifest({ root: '/workspace' });
    const capability = new TestCapability();
    capability.bind(sessionWithManifest(manifest));
    capability.samplingParamCalls.push({ before: true });

    const cloned = capability.clone();
    cloned.samplingParamCalls.push({ after: true });

    expect(cloned).not.toBe(capability);
    expect(cloned.samplingParamCalls).not.toBe(capability.samplingParamCalls);
    expect(capability.samplingParamCalls).toEqual([{ before: true }]);
    expect((cloned as any)._session).toBeUndefined();
  });

  it('allows shell tools to be configured after construction', () => {
    const capability = shell({
      configureTools: (tools) =>
        tools.filter((tool) => tool.name === 'exec_command'),
    });
    capability.bind({
      state: {
        manifest: new Manifest(),
      },
      execCommand: async () => 'ok',
      writeStdin: async () => 'ok',
      supportsPty: () => true,
    });

    expect(capability.tools().map((tool) => tool.name)).toEqual([
      'exec_command',
    ]);
  });

  it('allows filesystem tools to be configured after construction', () => {
    const capability = filesystem({
      configureTools: (tools) =>
        tools.filter((tool) => tool.name === 'view_image'),
    });
    capability
      .bind(sessionWithManifest(new Manifest()))
      .bindModel('gpt-4.1', new OpenAIResponsesModel() as any);

    expect(capability.tools().map((tool) => tool.name)).toEqual(['view_image']);
  });

  it('validates required capabilities', () => {
    const manifest = new Manifest({ root: '/workspace' });

    expect(() =>
      prepareSandboxAgent({
        agent: new SandboxAgent({
          name: 'sandbox',
          instructions: 'base instructions',
        }),
        session: sessionWithManifest(manifest),
        capabilities: [
          new TestCapability({
            type: 'memory',
            requiredTypes: ['filesystem', 'shell'],
          }),
        ],
      }),
    ).toThrowError(
      new UserError('memory requires missing capabilities: filesystem, shell'),
    );
  });

  it('clones the session manifest before applying capability mutations', () => {
    const manifest = new Manifest();
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'sandbox',
        capabilities: [
          skills({
            skills: [
              {
                name: 'fixer',
                description: 'fixes things',
                content: 'Use this skill.',
              },
            ],
          }),
        ],
      }),
      session: sessionWithManifest(manifest),
    });

    expect(manifest.entries).toEqual({});
    expect(prepared.runtimeManifest.entries).toHaveProperty('.agents/fixer');
  });
});
