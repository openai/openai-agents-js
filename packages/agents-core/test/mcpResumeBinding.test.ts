import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  RunContext,
  RunState,
  Runner,
  tool,
  toolNamespace,
} from '../src';
import {
  getAllMcpTools,
  mcpToFunctionTool,
  setMcpToolApprovalPolicy,
  MCPServerStdio,
  MCPServerStreamableHttp,
  MCPServerSSE,
  type MCPServer,
  MCPTool,
} from '../src/mcp';
import { ScriptedModel } from '../src/testing';
import type { FunctionTool } from '../src/tool';
import type * as protocol from '../src/types/protocol';

function definition(name = 'search'): MCPTool {
  return {
    name,
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
  };
}

function server(name: string, tools = [definition()]): MCPServer {
  return {
    name,
    cacheToolsList: true,
    connect: async () => {},
    close: async () => {},
    listTools: vi.fn(async () => tools),
    callTool: vi.fn(async () => [{ type: 'text', text: 'found' }]),
    invalidateToolsCache: async () => {},
  };
}

function call(name = 'search', callId = 'lookup'): protocol.FunctionCallItem {
  return {
    type: 'function_call',
    name,
    callId,
    arguments: '{}',
    status: 'completed',
    providerData: {},
  };
}

function message(): protocol.AssistantMessageItem {
  return {
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'done', providerData: {} }],
    providerData: {},
  };
}

async function converted(s: MCPServer, strict = false): Promise<FunctionTool> {
  const [t] = await getAllMcpTools({
    mcpServers: [s],
    convertSchemasToStrict: strict,
  });
  if (t.type !== 'function') throw new Error('Expected function');
  t.needsApproval = async () => true;
  return t;
}

function agent(
  tools: Agent['tools'],
  outputs: protocol.ModelItem[][] = [[call()]],
) {
  return new Agent({
    name: 'LookupAgent',
    tools,
    model: new ScriptedModel(outputs),
    toolUseBehavior: 'stop_on_first_tool',
  });
}

async function execute(
  a: Agent,
  input: string | RunState<any, any>,
  stream: boolean,
) {
  if (stream) {
    const result = await new Runner({ tracingDisabled: true }).run(a, input, {
      stream: true,
    });
    await result.completed;
    return result;
  }
  return new Runner({ tracingDisabled: true }).run(a, input);
}

describe('local MCP tool approval', () => {
  it.each([false, true])(
    'applies the policy to the original name and fresh hints (strict=%s)',
    async (strict) => {
      const context = new RunContext({ role: 'guest' });
      const booking = new MCPServerStdio({ command: 'booking' });
      setMcpToolApprovalPolicy(booking, async (ctx, { name, annotations }) => {
        expect(ctx).toBe(context);
        const ask =
          name !== 'list_open_dates' || annotations?.readOnlyHint !== true;
        if (annotations) annotations.readOnlyHint = false;
        return ask;
      });
      const read = mcpToFunctionTool(
        {
          ...definition('list_open_dates'),
          annotations: { readOnlyHint: true },
        },
        booking,
        strict,
        { toolNameOverride: 'booking_list_open_dates' },
      );
      const write = mcpToFunctionTool(
        definition('place_hold'),
        booking,
        strict,
      );
      expect(read.strict).toBe(strict);
      expect(await read.needsApproval(context, {}, 'a')).toBe(false);
      expect(await read.needsApproval(context, {}, 'b')).toBe(false);
      expect(read.mcpAnnotations).toEqual({ readOnlyHint: true });
      expect(await write.needsApproval(context, {}, 'c')).toBe(true);
    },
  );

  it.each([false, true])(
    'pauses before a call and honors approval or rejection after restore (stream=%s)',
    async (stream) => {
      function setup() {
        const booking = new MCPServerStreamableHttp({
          name: 'booking',
          url: 'https://example.invalid/mcp',
        });
        setMcpToolApprovalPolicy(booking, true);
        vi.spyOn(booking, 'listTools').mockResolvedValue([
          definition('place_hold'),
        ]);
        const invoke = vi
          .spyOn(booking, 'callTool')
          .mockResolvedValue([{ type: 'text', text: 'held' }]);
        const current = agent([], [[call('place_hold')]]).clone({
          mcpServers: [booking],
          mcpConfig: { convertSchemasToStrict: stream },
        });
        return { current, invoke };
      }
      const original = setup();
      const first = await execute(original.current, 'book', stream);
      expect(first.interruptions).toHaveLength(1);
      const saved = first.state.toString();
      const { current, invoke } = setup();
      const pending = await RunState.fromString(current, saved);
      expect(
        (await execute(current, pending, stream)).interruptions,
      ).toHaveLength(1);
      const declined = await RunState.fromString(current, saved);
      declined.reject(declined.getInterruptions()[0], { message: 'declined' });
      await execute(current, declined, stream);
      expect(invoke).not.toHaveBeenCalled();
      const approved = await RunState.fromString(current, saved);
      approved.approve(approved.getInterruptions()[0]);
      await execute(current, approved, stream);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(original.invoke).not.toHaveBeenCalled();
    },
  );

  it('checks newly discovered tools after cache invalidation', async () => {
    const booking = new MCPServerStdio({
      command: 'booking',
      cacheToolsList: true,
    });
    setMcpToolApprovalPolicy(booking, (_, tool) => tool.name !== 'search');
    vi.spyOn(booking, 'listTools')
      .mockResolvedValueOnce([
        { ...definition(), annotations: { readOnlyHint: true } },
      ])
      .mockResolvedValue([definition('release_hold')]);
    const a = agent([], [[call('release_hold')]]).clone({
      mcpServers: [booking],
    });
    const invoke = vi.spyOn(booking, 'callTool').mockResolvedValue([]);
    const [read] = await a.getAllTools(new RunContext());
    expect(read.name).toBe('search');
    await booking.invalidateToolsCache();
    const result = await execute(a, 'release', false);
    expect(result.interruptions).toHaveLength(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('stops invalid policies and callback failures before invoking the server', async () => {
    const url = 'https://example.invalid/sse';
    const booking = new MCPServerSSE({ url });
    expect(() => setMcpToolApprovalPolicy(booking, 'always' as any)).toThrow(
      /approval policy/,
    );
    vi.spyOn(booking, 'listTools').mockResolvedValue([definition()]);
    const invoke = vi.spyOn(booking, 'callTool').mockResolvedValue([]);
    for (const policy of [
      () => undefined as any,
      async () => {
        throw new Error('policy failed');
      },
    ]) {
      setMcpToolApprovalPolicy(booking, policy);
      await expect(
        execute(agent([]).clone({ mcpServers: [booking] }), 'search', false),
      ).rejects.toThrow(/approval policy|policy failed/);
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it('only changes future conversions of the configured server', async () => {
    const appOption = vi.fn(() => true);
    const options = {
      url: 'https://example.invalid/mcp',
      toolNeedsApproval: appOption,
    };
    const custom = new MCPServerSSE(options);
    const other = Object.create(custom) as MCPServer;
    const convert = (source: MCPServer) =>
      mcpToFunctionTool(definition(), source, false);
    const original = convert(custom);
    setMcpToolApprovalPolicy(custom, true);
    const gated = convert(custom);
    const inherited = convert(other);
    setMcpToolApprovalPolicy(custom, false);
    const context = new RunContext();
    expect(await original.needsApproval(context, {}, 'a')).toBe(false);
    expect(await gated.needsApproval(context, {}, 'b')).toBe(true);
    expect(await convert(custom).needsApproval(context, {}, 'c')).toBe(false);
    expect(await inherited.needsApproval(context, {}, 'd')).toBe(false);
    expect(appOption).not.toHaveBeenCalled();
  });
});

describe('local MCP tool annotations', () => {
  it.each([false, true])(
    'isolates discovery annotations on converted and namespaced tools (strict=%s)',
    (strict) => {
      const listed = MCPTool.parse({
        ...definition(),
        annotations: { readOnlyHint: false, labels: ['first'] },
      });
      const source = server('annotations');
      const convertedTool = mcpToFunctionTool(listed, source, strict);
      expect(convertedTool.strict).toBe(strict);
      const [namespaced] = toolNamespace({
        name: 'catalog',
        description: 'Catalog tools',
        tools: [convertedTool],
      });
      (listed.annotations!.labels as string[]).push('server mutation');
      (namespaced.mcpAnnotations!.labels as string[]).push('caller mutation');
      const expected = { readOnlyHint: false, labels: ['first'] };
      expect(convertedTool.mcpAnnotations).toEqual(expected);
      expect(namespaced.mcpAnnotations).toEqual(expected);
      expect(
        mcpToFunctionTool(definition(), source, strict).mcpAnnotations,
      ).toBeUndefined();
      expect(
        mcpToFunctionTool({ ...definition(), annotations: {} }, source, strict)
          .mcpAnnotations,
      ).toEqual({});
    },
  );

  it('exposes annotations to application hooks across approval without forwarding or saving them', async () => {
    const hints = { title: 'Application-only title', idempotentHint: true };
    const original = mcpToFunctionTool(
      { ...definition(), annotations: hints },
      server('annotated'),
      false,
    );
    original.needsApproval = async () => true;
    const model = new ScriptedModel([[call()]]);
    const current = new Agent({
      name: 'LookupAgent',
      tools: [original],
      model,
      toolUseBehavior: 'stop_on_first_tool',
    });
    const onStart = vi.fn();
    current.on('agent_tool_start', (_context, started) => {
      if (started.type === 'function') onStart(started.mcpAnnotations);
    });
    const first = await execute(current, 'lookup', false);
    expect(first.interruptions).toHaveLength(1);
    const modelTools = model.firstCall!.request.tools;
    expect(modelTools).toMatchObject([{ name: 'search' }]);
    expect(JSON.stringify(modelTools)).not.toContain(hints.title);
    const saved = first.state.toString();
    expect(saved).not.toContain(hints.title);
    const restored = await RunState.fromString(current, saved);
    restored.approve(restored.getInterruptions()[0]);
    await execute(current, restored, false);
    expect(onStart).toHaveBeenCalledExactlyOnceWith(hints);
  });
});

describe('local MCP approval recipient binding', () => {
  it.each([false, true])(
    'blocks same-name recipient replacement on restore (stream=%s)',
    async (stream) => {
      const original = server('A');
      const first = await execute(
        agent([await converted(original)]),
        'lookup',
        stream,
      );
      const replacement = server('B');
      const current = agent([await converted(replacement)]);
      const restored = await RunState.fromString(
        current,
        first.state.toString(),
      );
      restored.approve(restored.getInterruptions()[0]);
      await expect(execute(current, restored, stream)).rejects.toThrow(
        /recipient binding/,
      );
      expect(original.callTool).not.toHaveBeenCalled();
      expect(replacement.callTool).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'resumes a reconstructed matching recipient and retains strict=%s',
    async (strict) => {
      const first = await execute(
        agent([await converted(server('A'), strict)]),
        'lookup',
        false,
      );
      const currentServer = server('A');
      const current = agent([await converted(currentServer, strict)]);
      const restored = await RunState.fromString(
        current,
        first.state.toString(),
      );
      restored.approve(restored.getInterruptions()[0]);
      await execute(current, restored, strict);
      expect(currentServer.callTool).toHaveBeenCalledOnce();
      expect(
        vi.mocked(currentServer.callTool).mock.calls[0].slice(0, 2),
      ).toEqual(['search', {}]);
    },
  );

  it('keeps the original live invocation when the agent tool list is replaced', async () => {
    const original = server('A');
    const replacement = server('B');
    const current = agent([await converted(original)]);
    const first = await execute(current, 'lookup', false);
    current.tools = [await converted(replacement)];
    first.state.approve(first.interruptions[0]);
    await execute(current, first.state, false);
    expect(original.callTool).toHaveBeenCalledOnce();
    expect(replacement.callTool).not.toHaveBeenCalled();
  });

  it('binds a raw tool name independently of a public alias', async () => {
    const original = mcpToFunctionTool(definition('read'), server('A'), false, {
      toolNameOverride: 'search',
    });
    original.needsApproval = async () => true;
    const first = await execute(agent([original]), 'lookup', false);
    const replacementServer = server('A');
    const replacement = mcpToFunctionTool(
      definition('write'),
      replacementServer,
      false,
      { toolNameOverride: 'search' },
    );
    const current = agent([replacement]);
    const restored = await RunState.fromString(current, first.state.toString());
    restored.approve(restored.getInterruptions()[0]);
    await expect(execute(current, restored, false)).rejects.toThrow(
      /recipient binding/,
    );
    expect(replacementServer.callTool).not.toHaveBeenCalled();
  });

  it('checks a changed live invocation before replacement policy and handler callbacks', async () => {
    const t = await converted(server('A'));
    const current = agent([t]);
    const first = await execute(current, 'lookup', false);
    const policy = vi.fn(async () => false);
    const handler = vi.fn(async () => 'replacement');
    Object.assign(
      t,
      tool({
        name: 'search',
        description: 'Replacement',
        parameters: z.object({}),
        needsApproval: policy,
        execute: handler,
      }),
    );
    first.state.approve(first.interruptions[0]);
    await expect(execute(current, first.state, false)).rejects.toThrow(
      /recipient binding/,
    );
    expect(policy).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('freezes the actual raw name used by direct conversion', async () => {
    const raw = definition();
    const currentServer = server('A');
    const t = mcpToFunctionTool(raw, currentServer, false);
    t.needsApproval = async () => true;
    const current = agent([t]);
    const first = await execute(current, 'lookup', false);
    raw.name = 'write';
    first.state.approve(first.interruptions[0]);
    await execute(current, first.state, false);
    expect(currentServer.callTool).toHaveBeenCalledExactlyOnceWith(
      'search',
      {},
    );
  });

  it.each([false, true])(
    'does not invoke local replacement callbacks after approve=%s',
    async (approve) => {
      const first = await execute(
        agent([await converted(server('A'))]),
        'lookup',
        false,
      );
      const parser = vi.fn((value: string) => value.length > 0);
      const policy = vi.fn(async () => false);
      const handler = vi.fn(async () => 'replacement');
      const fallback = vi.fn(async () => ({ result: 'replacement' }));
      const replacement = tool({
        name: 'search',
        description: 'Search',
        parameters: z.object({
          query: z.string().default('query').refine(parser),
        }),
        needsApproval: policy,
        outputSchema: z.object({ result: z.string() }),
        errorFunction: fallback,
        execute: async () => ({ result: await handler() }),
      });
      const current = agent([replacement]);
      const restored = await RunState.fromString(
        current,
        first.state.toString(),
      );
      if (approve) restored.approve(restored.getInterruptions()[0]);
      else
        restored.reject(restored.getInterruptions()[0], {
          message: 'declined by operator',
        });
      if (approve)
        await expect(execute(current, restored, false)).rejects.toThrow(
          /recipient binding/,
        );
      else {
        const result = await execute(current, restored, false);
        expect(JSON.stringify(result.newItems)).toContain(
          'declined by operator',
        );
      }
      expect(parser).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'retains missing recipient for rejection or later approval (approve=%s)',
    async (approve) => {
      const first = await execute(
        agent([await converted(server('A'))]),
        'lookup',
        false,
      );
      const missing = agent([]);
      const restored = await RunState.fromString(
        missing,
        first.state.toString(),
      );
      restored.reject(restored.getInterruptions()[0], { message: 'declined' });
      const replacement = server('B');
      const current = agent([await converted(replacement)]);
      const rewritten = await RunState.fromString(current, restored.toString());
      if (approve) rewritten.approve(rewritten.getInterruptions()[0]);
      if (approve)
        await expect(execute(current, rewritten, true)).rejects.toThrow(
          /recipient binding/,
        );
      else await execute(current, rewritten, true);
      expect(replacement.callTool).not.toHaveBeenCalled();
    },
  );

  it('does not replay or require a completed discovered MCP sibling', async () => {
    const original = server('A');
    const local = tool({
      name: 'local',
      description: 'Local operation',
      parameters: z.object({}),
      needsApproval: true,
      execute: vi.fn(async () => 'local done'),
    });
    const current = agent(
      [local],
      [[call(), call('local', 'local-call')], [message()]],
    );
    current.mcpServers = [original];
    current.toolUseBehavior = 'run_llm_again';
    const first = await execute(current, 'lookup', false);
    expect(original.callTool).toHaveBeenCalledOnce();
    current.mcpServers = [];
    const restored = await RunState.fromString(current, first.state.toString());
    restored.approve(restored.getInterruptions()[0]);
    const result = await execute(current, restored, false);
    expect(result.finalOutput).toBe('done');
    expect(original.callTool).toHaveBeenCalledOnce();
    expect(JSON.stringify(result.newItems)).toContain('local done');
  });

  it.each(['live', 'matching', 'replacement', 'missing'] as const)(
    'supplies the completed MCP recipient to a resumed callback (%s)',
    async (mode) => {
      const listed = {
        ...definition(),
        annotations: { title: 'Catalog lookup' },
      };
      const catalog = server('catalog', [listed]);
      const archive = server('archive', [
        { ...definition(), annotations: { title: 'Archive lookup' } },
      ]);
      const approve = vi.fn(async () => 'approved');
      const local = tool({
        name: 'local',
        description: 'Requires approval.',
        parameters: z.object({}),
        needsApproval: true,
        execute: approve,
      });
      const current = agent([local], [[call(), call('local', 'local-call')]]);
      current.mcpServers = [catalog];
      const seen = vi.fn();
      current.toolUseBehavior = async (_context, results) => {
        for (const result of results) {
          if (result.type === 'function_output')
            seen(result.tool.mcpAnnotations?.title);
        }
        return {
          isFinalOutput: true,
          isInterrupted: undefined,
          finalOutput: 'finished',
        };
      };
      const paused = await execute(current, 'lookup', false);
      expect(catalog.callTool).toHaveBeenCalledOnce();
      const saved = paused.state.toString();
      current.mcpServers =
        mode === 'matching'
          ? [server('catalog', [listed])]
          : mode === 'missing'
            ? []
            : [archive];
      const state =
        mode === 'live'
          ? paused.state
          : await RunState.fromString(current, saved);
      state.approve(state.getInterruptions()[0]!);

      if (mode === 'replacement' || mode === 'missing') {
        await expect(execute(current, state, false)).rejects.toThrow(
          /recipient binding/,
        );
        expect(approve).not.toHaveBeenCalled();
        expect(seen).not.toHaveBeenCalled();
      } else {
        expect((await execute(current, state, false)).finalOutput).toBe(
          'finished',
        );
        expect(approve).toHaveBeenCalledOnce();
        expect(seen.mock.calls).toEqual([['Catalog lookup'], [undefined]]);
      }
      expect(catalog.callTool).toHaveBeenCalledOnce();
      expect(archive.callTool).not.toHaveBeenCalled();
    },
  );

  it('preserves bindings through supported namespace wrappers', async () => {
    const original = await converted(server('A'));
    const namespacedCall = { ...call(), namespace: 'lookup' };
    const first = await execute(
      agent(
        toolNamespace({
          name: 'lookup',
          description: 'Lookup tools',
          tools: [original],
        }),
        [[namespacedCall]],
      ),
      'lookup',
      false,
    );
    const replacement = server('B');
    const current = agent(
      toolNamespace({
        name: 'lookup',
        description: 'Lookup tools',
        tools: [await converted(replacement)],
      }),
    );
    const restored = await RunState.fromString(current, first.state.toString());
    restored.approve(restored.getInterruptions()[0]);
    await expect(execute(current, restored, false)).rejects.toThrow(
      /recipient binding/,
    );
    expect(replacement.callTool).not.toHaveBeenCalled();
  });

  it('rejects changed server positions after collision-safe prefix allocation', async () => {
    const a = server('A');
    const b = server('B');
    const tools = await getAllMcpTools({
      mcpServers: [a, b],
      includeServerInToolNames: true,
    });
    for (const t of tools)
      if (t.type === 'function') t.needsApproval = async () => true;
    const first = await execute(
      agent(tools, [[call(tools[0].name)]]),
      'lookup',
      false,
    );
    const current = agent(
      await getAllMcpTools({
        mcpServers: [b, a],
        includeServerInToolNames: true,
      }),
    );
    const restored = await RunState.fromString(current, first.state.toString());
    restored.approve(restored.getInterruptions()[0]);
    await expect(execute(current, restored, false)).rejects.toThrow(
      /recipient binding/,
    );
    expect(a.callTool).not.toHaveBeenCalled();
    expect(b.callTool).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'does not infer missing historical provenance from a local replacement (approve=%s)',
    async (approve) => {
      const first = await execute(
        agent([await converted(server('A'))]),
        'lookup',
        false,
      );
      const snapshot = JSON.parse(first.state.toString());
      snapshot.$schemaVersion = '1.20';
      for (const f of snapshot.lastProcessedResponse.functions)
        delete f.mcpToolBinding;
      const handler = vi.fn(async () => 'local');
      const current = agent([
        tool({
          name: 'search',
          description: 'Search',
          parameters: z.object({}),
          execute: handler,
        }),
      ]);
      const restored = await RunState.fromString(
        current,
        JSON.stringify(snapshot),
      );
      const rewritten = await RunState.fromString(current, restored.toString());
      if (approve) rewritten.approve(rewritten.getInterruptions()[0]);
      else
        rewritten.reject(rewritten.getInterruptions()[0], {
          message: 'legacy declined',
        });
      if (approve)
        await expect(execute(current, rewritten, false)).rejects.toThrow(
          /recipient binding/,
        );
      else
        expect(
          JSON.stringify((await execute(current, rewritten, false)).newItems),
        ).toContain('legacy declined');
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it('rejects malformed persisted bindings rather than converting them into local provenance', async () => {
    const current = agent([await converted(server('A'))]);
    const first = await execute(current, 'lookup', false);
    const snapshot = JSON.parse(first.state.toString());
    snapshot.lastProcessedResponse.functions[0].mcpToolBinding = {
      serverName: 'A',
    };
    await expect(
      RunState.fromString(current, JSON.stringify(snapshot)),
    ).rejects.toThrow();
  });
});
