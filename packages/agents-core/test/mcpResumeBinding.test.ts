import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  handoff,
  hostedMcpTool,
  defineToolInputGuardrail,
  ToolGuardrailFunctionOutputFactory,
  RunContext,
  RunState,
  RunToolApprovalItem,
  Runner,
  tool,
  toolNamespace,
} from '../src';
import {
  getAllMcpTools,
  mcpToFunctionTool,
  MCPServerStdio,
  MCPServerStreamableHttp,
  MCPServerSSE,
  type MCPServer,
  MCPTool,
} from '../src/mcp';
import { ScriptedModel } from '../src/testing';
import { createFunctionSpan } from '../src/tracing';
import { setToolCallParentSpanOnDetails } from '../src/agentToolRunConfig';
import {
  APPROVAL_TOOL_DEFINITION,
  type WithApprovalToolDefinition,
} from '../src/mcpToolCache';
import { attachClientToolSearchExecutor, type FunctionTool } from '../src/tool';
import { getMcpToolBinding } from '../src/toolIdentity';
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

async function converted(
  s: MCPServer,
  strict = false,
  discover = getAllMcpTools,
): Promise<FunctionTool> {
  const [t] = await discover({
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
  const strictTool: MCPTool = {
    name: 'search',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer' },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
      required: [],
      additionalProperties: false,
    },
  };
  const raw = '{"limit":null,"note":null}';

  it('shows and sends the same strict arguments with a deeply nested payload', async () => {
    const source = server('nested', [
      {
        ...strictTool,
        inputSchema: {
          ...strictTool.inputSchema,
          properties: {
            ...strictTool.inputSchema.properties,
            payload: {
              anyOf: [
                { type: 'integer' },
                {
                  type: 'object',
                  properties: { next: { $ref: '#/properties/payload' } },
                  required: ['next'],
                  additionalProperties: false,
                },
              ],
            },
          },
        },
      },
    ]);
    const depth = 2500;
    const payload = '{"next":'.repeat(depth) + '0' + '}'.repeat(depth);
    const args = `{"payload":${payload},"limit":null,"note":null}`;
    const current = agent(
      [await converted(source, true)],
      [[{ ...call(), arguments: args }]],
    );
    const { state } = await execute(current, 'lookup', false);
    const [item] = state.getInterruptions();
    const reviewed = JSON.parse(item.arguments!);
    expect(Object.keys(reviewed)).toEqual(['payload', 'note']);
    expect(reviewed.note).toBeNull();
    state.approve(item);
    await execute(current, state, false);
    expect(source.callTool).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(source.callTool).mock.calls[0][1])).toBe(
      item.arguments,
    );
  });

  it('restores a child client search approval only for the saved MCP recipient', async () => {
    const source = server('booking', [strictTool]);
    const other = server('replacement', [strictTool]);
    const booking = await converted(source, true);
    let result: FunctionTool | undefined = booking;
    const search = attachClientToolSearchExecutor(
      {
        type: 'hosted_tool',
        name: 'tool_search',
        providerData: { type: 'tool_search', execution: 'client' },
      },
      () => result,
    );
    const child = agent(
      [search],
      [
        [
          {
            type: 'tool_search_call',
            id: 'search_item',
            status: 'completed',
            arguments: { paths: ['search'] },
            providerData: { execution: 'client', call_id: 'search_call' },
          },
        ],
        [{ ...call(), arguments: raw }],
      ],
    );
    const parent = agent(
      [child.asTool({ toolName: 'lookup', toolDescription: 'Search' })],
      [[{ ...call('lookup', 'parent'), arguments: '{"input":"find"}' }]],
    ).clone({ name: 'Parent' });
    const first = await execute(parent, 'book', false);
    expect(JSON.parse(first.interruptions[0].arguments!)).toStrictEqual({
      note: null,
    });
    const pending = first.state.toString();
    for (const replacement of [undefined, await converted(other, true)]) {
      result = replacement;
      const unavailable = await RunState.fromString(parent, pending);
      const [item] = unavailable.getInterruptions();
      expect(() => unavailable.approve(item)).toThrow(/restore/i);
      unavailable.reject(item);
    }
    result = booking;
    const changed = await RunState.fromString(parent, pending);
    changed.approve(changed.getInterruptions()[0]);
    result = await converted(other, true);
    await execute(parent, changed, false);
    expect(other.callTool).not.toHaveBeenCalled();
    expect(source.callTool).not.toHaveBeenCalled();

    result = booking;
    const restored = await RunState.fromString(parent, pending);
    const [item] = restored.getInterruptions();
    expect(JSON.parse(item.arguments!)).toStrictEqual({ note: null });
    restored.approve(item);
    await execute(parent, restored, false);
    expect(other.callTool).not.toHaveBeenCalled();
    expect(source.callTool).toHaveBeenCalledOnce();
    expect(vi.mocked(source.callTool).mock.calls[0][1]).toStrictEqual({
      note: null,
    });
  });

  it('uses the strict server arguments for a prefetched conditional approval', async () => {
    const source = server('conditional', [strictTool]);
    const lookup = await converted(source, true);
    const policy = vi.fn(async (_context, input) => !('limit' in input));
    lookup.needsApproval = policy;
    const current = agent([lookup], [[{ ...call(), arguments: raw }]]).clone({
      mcpConfig: { toolNeedsApproval: () => false },
    });

    const first = await execute(current, 'lookup', false);
    expect(policy.mock.calls[0][1]).toStrictEqual({ note: null });
    expect(source.callTool).not.toHaveBeenCalled();
    first.state.approve(first.interruptions[0]);
    await execute(current, first.state, false);
    expect(source.callTool).toHaveBeenCalledOnce();
    expect(vi.mocked(source.callTool).mock.calls[0][1]).toStrictEqual({
      note: null,
    });
  });

  it.each([true, false])(
    'sends only the original nullable nulls when strict conversion is enabled (strict=%s)',
    async (strict) => {
      const source = server('live-search', [strictTool]);
      const current = agent([], [[{ ...call(), arguments: raw }]]).clone({
        mcpServers: [source],
        mcpConfig: { convertSchemasToStrict: strict },
      });
      await execute(current, 'lookup', false);
      expect(source.callTool).toHaveBeenCalledOnce();
      expect(vi.mocked(source.callTool).mock.calls[0][1]).toStrictEqual(
        strict ? { note: null } : { limit: null, note: null },
      );
    },
  );

  it('shows strict server arguments before and after restoring a local MCP approval', async () => {
    const source = server('strict-approval', [strictTool]);
    const checked: unknown[] = [];
    source.toolInputGuardrails = [
      defineToolInputGuardrail({
        name: 'inspect',
        run: async ({ toolCall }) => {
          checked.push(JSON.parse(toolCall.arguments));
          return ToolGuardrailFunctionOutputFactory.allow();
        },
      }),
    ];
    const current = agent([], [[{ ...call(), arguments: raw }]]).clone({
      mcpServers: [source],
      mcpConfig: { convertSchemasToStrict: true, toolNeedsApproval: true },
    });
    const first = await new Runner({ tracingDisabled: true }).run(
      current,
      'lookup',
      {
        toolExecution: { preApprovalInputGuardrails: true },
      },
    );
    const expected = { note: null };
    expect(checked).toStrictEqual([expected]);
    expect(JSON.parse(first.interruptions[0].arguments!)).toStrictEqual(
      expected,
    );
    expect(first.interruptions[0].rawItem).toMatchObject({ arguments: raw });
    const saved = first.state.toString();
    const changed = server('strict-approval', [
      { ...strictTool, description: 'Changed' },
    ]);
    const unavailable = await RunState.fromString(
      current.clone({ mcpServers: [changed] }),
      saved,
    );
    const [unverified] = unavailable.getInterruptions();
    expect(unverified.arguments).toBe(raw);
    expect(() => unavailable.approve(unverified)).toThrow(/restore/i);
    const denied = await RunState.fromString(current, saved);
    denied.reject(denied.getInterruptions()[0]);
    await execute(current, denied, false);
    const restored = await RunState.fromString(current, saved);
    const item = restored.getInterruptions()[0];
    expect(JSON.parse(item.arguments!)).toStrictEqual(expected);
    expect(item.rawItem).toMatchObject({ arguments: raw });
    expect(source.callTool).not.toHaveBeenCalled();
    restored.approve(item);
    // Agent-level grants expire when saved and need no durable argument record.
    expect(JSON.parse(restored.toString()).$schemaVersion).toBe('1.27');
    const done = await execute(current, restored, true);
    expect(checked).toStrictEqual([expected, expected]);
    expect(source.callTool).toHaveBeenCalledOnce();
    expect(vi.mocked(source.callTool).mock.calls[0][1]).toStrictEqual(expected);
    const completed = await RunState.fromString(current, done.state.toString());
    expect(
      JSON.parse(completed.toString()).modelResponses[0].output[0].arguments,
    ).toBe(raw);
  });

  it.each([
    { strict: false, args: raw },
    { strict: true, args: '{"limit":5,"note":"null"}' },
  ])(
    'allows approval without a schema when no null can be omitted (strict=$strict)',
    async ({ strict, args }) => {
      const source = server('original', [strictTool]);
      const current = agent([], [[{ ...call(), arguments: args }]]).clone({
        mcpServers: [source],
        mcpConfig: { convertSchemasToStrict: strict, toolNeedsApproval: true },
      });
      const first = await execute(current, 'lookup', false);
      const changed = server('original', [
        { ...strictTool, description: 'Changed' },
      ]);
      const restored = await RunState.fromString(
        current.clone({ mcpServers: [changed] }),
        first.state.toString(),
      );
      const [item] = restored.getInterruptions();
      expect(item.arguments).toBe(args);
      restored.approve(item);
      expect(changed.callTool).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'keeps both strict input checks aligned with dispatch (omission=%s)',
    async (omission) => {
      const source = server('strict-limit', [strictTool]);
      const checked: unknown[] = [];
      source.toolInputGuardrails = [
        defineToolInputGuardrail({
          name: 'cap',
          run: async ({ toolCall }) => {
            Reflect.set(toolCall, 'arguments', '{"limit":10}');
            return ToolGuardrailFunctionOutputFactory.allow();
          },
        }),
        defineToolInputGuardrail({
          name: 'inspect',
          run: async ({ toolCall }) => {
            checked.push(JSON.parse(toolCall.arguments));
            return ToolGuardrailFunctionOutputFactory.allow();
          },
        }),
      ];
      const args = omission ? raw : '{"limit":1000,"note":"keep"}';
      const current = agent([], [[{ ...call(), arguments: args }]]).clone({
        mcpServers: [source],
        mcpConfig: { convertSchemasToStrict: true },
      });
      const expected = omission
        ? { note: null }
        : { limit: 1000, note: 'keep' };
      await execute(current, 'lookup', false);
      expect(checked).toStrictEqual([expected]);
      expect(vi.mocked(source.callTool).mock.calls[0][1]).toStrictEqual(
        expected,
      );
    },
  );

  it('lets an input guardrail block a defaulted argument before local MCP dispatch', async () => {
    const source = server('default-limit', [strictTool]);
    source.toolInputGuardrails = [
      defineToolInputGuardrail({
        name: 'require-limit',
        run: async ({ toolCall }) =>
          'limit' in JSON.parse(toolCall.arguments)
            ? ToolGuardrailFunctionOutputFactory.allow()
            : ToolGuardrailFunctionOutputFactory.rejectContent(
                'Specify a limit',
              ),
      }),
    ];
    const current = agent(
      [],
      [[{ ...call(), arguments: raw }], [message()]],
    ).clone({
      mcpServers: [source],
      mcpConfig: { convertSchemasToStrict: true },
    });
    const result = await execute(current, 'lookup', false);
    expect(source.callTool).not.toHaveBeenCalled();
    expect(result.toolInputGuardrailResults[0].output.behavior.type).toBe(
      'rejectContent',
    );
  });

  it.each([false, true])(
    'applies a consuming policy to prefetched tools on every call (stream=%s)',
    async (stream) => {
      const booking = server('prefetched');
      const tools = await getAllMcpTools([booking]);
      const current = agent(tools, [
        [call()],
        [call('search', 'second')],
      ]).clone({
        mcpConfig: { toolNeedsApproval: true },
      });
      const first = await execute(current, 'lookup', stream);
      expect(first.interruptions).toHaveLength(1);
      expect(booking.callTool).not.toHaveBeenCalled();
      expect(() =>
        first.state.approve(first.interruptions[0], { alwaysApprove: true }),
      ).toThrow(/per-call/);
      const restored = await RunState.fromString(
        current,
        first.state.toString(),
      );
      restored.approve(restored.getInterruptions()[0]);
      await execute(current, restored, stream);
      expect(booking.callTool).toHaveBeenCalledOnce();
      const second = await execute(current, 'lookup again', stream);
      expect(second.interruptions).toHaveLength(1);
      expect(booking.callTool).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    'preserves frozen prefetched tools through approved restore (stream=%s)',
    async (stream) => {
      const listed = { ...definition(), annotations: { readOnlyHint: true } };
      const booking = server('frozen-prefetched', [listed]);
      const [original] = await getAllMcpTools([booking]);
      if (original.type !== 'function') throw new Error('Expected function');
      const metadata = Symbol('caller metadata');
      const value = { audit: 'synthetic' };
      Object.defineProperty(original, metadata, { value });
      Object.freeze(original.invoke);
      Object.freeze(original);
      const descriptors = Object.getOwnPropertyDescriptors(original);
      const current = agent([original]).clone({
        mcpConfig: { toolNeedsApproval: true },
      });
      const [prepared] = await current.getAllTools(new RunContext());
      if (prepared.type !== 'function') throw new Error('Expected function');
      expect(Object.getOwnPropertyDescriptor(prepared, metadata)).toEqual(
        Object.getOwnPropertyDescriptor(original, metadata),
      );
      expect(
        Object.getOwnPropertyDescriptor(prepared, 'mcpAnnotations'),
      ).toEqual(descriptors.mcpAnnotations);
      expect(prepared.parameters).toBe(original.parameters);
      expect(getMcpToolBinding(prepared)).toMatchObject(
        getMcpToolBinding(original)!,
      );
      const paused = await execute(current, 'lookup', stream);
      expect(paused.interruptions).toHaveLength(1);
      expect(booking.callTool).not.toHaveBeenCalled();
      const restored = await RunState.fromString(
        current,
        paused.state.toString(),
      );
      restored.approve(restored.getInterruptions()[0]);
      await execute(current, restored, stream);
      expect(booking.callTool).toHaveBeenCalledOnce();
      expect(
        (
          vi.mocked(booking.callTool).mock
            .calls[0][3] as WithApprovalToolDefinition
        )[APPROVAL_TOOL_DEFINITION],
      ).toEqual(listed);
      expect(Object.getOwnPropertyDescriptors(original)).toEqual(descriptors);
      expect(
        await original.needsApproval(new RunContext(), {}, 'original'),
      ).toBe(false);
    },
  );

  it('keeps consuming policies isolated from shared tools and agent clones', async () => {
    const booking = server('prefetched-hints', [
      { ...definition(), annotations: { readOnlyHint: true } },
    ]);
    const tools = await getAllMcpTools([booking]);
    const policy = vi.fn((_, info) => {
      expect(info.server).toBe(booking);
      expect(info.name).toBe('search');
      expect(info.annotations).toEqual({ readOnlyHint: true });
      info.annotations.readOnlyHint = false;
      return true;
    });
    const original = agent(tools, [[call()], [call()]]);
    const protectedAgent = original.clone({
      mcpConfig: { toolNeedsApproval: policy },
    });
    const context = new RunContext();
    for (let i = 0; i < 2; i++) {
      const [prepared] = await protectedAgent.getAllTools(context);
      if (prepared.type !== 'function') throw new Error('Expected function');
      expect(await prepared.needsApproval(context, {}, 'call')).toBe(true);
    }
    expect(policy).toHaveBeenCalledTimes(2);
    expect(
      (await execute(original, 'lookup', false)).interruptions,
    ).toHaveLength(0);
    expect(
      (await execute(protectedAgent, 'lookup', false)).interruptions,
    ).toHaveLength(1);
    expect(booking.callTool).toHaveBeenCalledOnce();
  });

  it('applies a conditional policy to directly converted tools and rejects invalid decisions', async () => {
    const booking = server('direct-conversion');
    const prefetched = mcpToFunctionTool(definition(), booking, true);
    const policy = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce('invalid');
    const current = agent([prefetched]).clone({
      mcpConfig: { toolNeedsApproval: policy },
    });
    const context = new RunContext();
    const [prepared] = await current.getAllTools(context);
    if (prepared.type !== 'function') throw new Error('Expected function');
    expect(await prepared.needsApproval(context, {}, 'first')).toBe(false);
    expect(await prepared.needsApproval(context, {}, 'second')).toBe(true);
    await expect(prepared.needsApproval(context, {}, 'third')).rejects.toThrow(
      /must return a boolean/,
    );
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it('retains server guardrails after the consuming policy grants approval', async () => {
    const booking = server('prefetched-guardrails');
    booking.toolInputGuardrails = [
      defineToolInputGuardrail({
        name: 'block-synthetic-call',
        run: async () =>
          ToolGuardrailFunctionOutputFactory.rejectContent('blocked'),
      }),
    ];
    const tools = await getAllMcpTools([booking]);
    const current = agent(tools).clone({
      mcpConfig: { toolNeedsApproval: true },
    });
    const paused = await execute(current, 'lookup', false);
    expect(paused.interruptions).toHaveLength(1);
    paused.state.approve(paused.interruptions[0]);
    const result = await execute(current, paused.state, false);
    expect(result.toolInputGuardrailResults).toHaveLength(1);
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it('preserves explicit tool approvals and ordinary function behavior', async () => {
    const booking = server('prefetched-restrictions');
    const prefetched = await converted(booking);
    const plain = tool({
      name: 'plain',
      description: 'Return a synthetic result.',
      parameters: z.object({}),
      execute: async () => 'ok',
    });
    const current = agent([prefetched, plain]).clone({
      mcpConfig: { toolNeedsApproval: false },
    });
    const context = new RunContext();
    const [protectedTool, plainTool] = await current.getAllTools(context);
    if (protectedTool.type !== 'function' || plainTool.type !== 'function')
      throw new Error('Expected functions');
    expect(await protectedTool.needsApproval(context, {}, 'mcp')).toBe(true);
    expect(plainTool).toBe(plain);
    expect(await plainTool.needsApproval(context, {}, 'plain')).toBe(false);
  });

  it('ignores an application needsApproval field on a shared settings object', async () => {
    const settings = {
      convertSchemasToStrict: true,
      needsApproval: 'ask-before-write',
    };
    const booking = server('shared-settings');
    const current = agent([]).clone({
      mcpServers: [booking],
      mcpConfig: settings,
    });
    const result = await execute(current, 'lookup', false);
    expect(booking.callTool).toHaveBeenCalledOnce();
    expect(result.state.toJSON().$schemaVersion).toBe('1.23');
  });

  it('applies the policy to the configured server when cache keys match', async () => {
    const first = server('shared-name', [
      { ...definition(), annotations: { readOnlyHint: true } },
    ]);
    const second = server('shared-name', [
      { ...definition(), annotations: { readOnlyHint: false } },
    ]);
    await getAllMcpTools([first]);
    const current = agent([]).clone({
      mcpServers: [second],
      mcpConfig: {
        toolNeedsApproval: (_, tool) => tool.annotations?.readOnlyHint !== true,
      },
    });
    const result = await execute(current, 'lookup', false);
    expect(result.interruptions).toHaveLength(1);
    expect(second.callTool).not.toHaveBeenCalled();
  });

  it('keeps the approval gate when an app copies config entries', async () => {
    const booking = server('copy-config', [definition('place_hold')]);
    const config: Agent['mcpConfig'] = {
      convertSchemasToStrict: true,
      toolNeedsApproval: (_, tool) =>
        tool.server === booking && tool.name === 'place_hold',
    };
    const current = agent([], [[call('place_hold')]]).clone({
      mcpServers: [booking],
      mcpConfig: Object.fromEntries(Object.entries(config)),
    });
    const paused = await execute(current, 'book', false);
    expect(paused.interruptions).toHaveLength(1);
    expect(booking.callTool).not.toHaveBeenCalled();
    paused.state.approve(paused.interruptions[0]);
    await execute(current, paused.state, false);
    expect(booking.callTool).toHaveBeenCalledOnce();
  });

  it('reads a policy getter on the supplied configuration', async () => {
    class ApprovalConfig {
      get toolNeedsApproval() {
        return true;
      }
    }
    const booking = server('getter-config');
    const current = agent([]).clone({
      mcpServers: [booking],
      mcpConfig: new ApprovalConfig(),
    });
    const result = await execute(current, 'lookup', false);
    expect(result.interruptions).toHaveLength(1);
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'applies the agent policy to the original name and fresh hints (strict=%s)',
    async (strict) => {
      const context = new RunContext({ role: 'guest' });
      const booking = new MCPServerStdio({ command: 'booking' });
      vi.spyOn(booking, 'listTools').mockResolvedValue([
        {
          ...definition('list_open_dates'),
          annotations: { readOnlyHint: true },
        },
        definition('place_hold'),
      ]);
      const current = agent([]).clone({
        mcpServers: [booking],
        mcpConfig: {
          convertSchemasToStrict: strict,
          includeServerInToolNames: true,
          toolNeedsApproval: async (ctx, { server, name, annotations }) => {
            expect(server).toBe(booking);
            expect(ctx).toBe(context);
            const ask =
              name !== 'list_open_dates' || annotations?.readOnlyHint !== true;
            if (annotations) annotations.readOnlyHint = false;
            return ask;
          },
        },
      });
      const [read, write] = await current.getMcpTools(context);
      if (read.type !== 'function' || write.type !== 'function')
        throw new Error('Expected functions');
      expect(read.name).not.toBe('list_open_dates');
      expect(read.strict).toBe(strict);
      expect(await read.needsApproval(context, {}, 'a')).toBe(false);
      expect(await read.needsApproval(context, {}, 'b')).toBe(false);
      expect(read.mcpAnnotations).toEqual({ readOnlyHint: true });
      expect(await write.needsApproval(context, {}, 'c')).toBe(true);
    },
  );

  it.each([false, true])(
    'keeps a request pending until a per-call decision across restore (stream=%s)',
    async (stream) => {
      function setup(readOnlyHint: boolean) {
        const booking = new MCPServerStreamableHttp({
          name: 'booking',
          url: 'https://example.invalid/mcp',
        });
        vi.spyOn(booking, 'listTools').mockResolvedValue([
          { ...definition('place_hold'), annotations: { readOnlyHint } },
        ]);
        const invoke = vi
          .spyOn(booking, 'callTool')
          .mockResolvedValue([{ type: 'text', text: 'held' }]);
        const current = agent([], [[call('place_hold')]]).clone({
          mcpServers: [booking],
          mcpConfig: {
            convertSchemasToStrict: stream,
            toolNeedsApproval: (_, tool) =>
              tool.annotations?.readOnlyHint !== true,
          },
        });
        return { current, invoke };
      }
      const original = setup(false);
      const first = await execute(original.current, 'book', stream);
      const item = first.interruptions[0];
      expect(() => first.state.approve(item, { alwaysApprove: true })).toThrow(
        /per-call/,
      );
      expect(() => first.state.reject(item, { alwaysReject: true })).toThrow(
        /per-call/,
      );
      const saved = first.state.toString();
      expect(JSON.parse(saved).$schemaVersion).toBe('1.27');
      expect(JSON.stringify(first.state)).toBe(saved);
      expect(JSON.parse(JSON.stringify({ state: first.state })).state).toEqual(
        JSON.parse(saved),
      );
      expect(() => first.state.toJSON()).toThrow(/state\.toString/);
      expect(saved).not.toContain('readOnlyHint');
      const changed = setup(true);
      const outdated = await RunState.fromString(changed.current, saved);
      outdated.approve(outdated.getInterruptions()[0]);
      await expect(execute(changed.current, outdated, stream)).rejects.toThrow(
        /recipient binding/,
      );
      expect(changed.invoke).not.toHaveBeenCalled();

      const { current, invoke } = setup(false);
      await expect(
        RunState.fromString(current.clone({ mcpConfig: {} }), saved),
      ).rejects.toThrow(/MCP approval policy/);
      const pending = await RunState.fromString(current, saved);
      expect(
        (await execute(current, pending, stream)).interruptions,
      ).toHaveLength(1);
      const declined = await RunState.fromString(changed.current, saved);
      const request = declined.getInterruptions()[0];
      const context = declined._context;
      expect(() =>
        context.approveTool(request, { alwaysApprove: true }),
      ).toThrow(/per-call/);
      expect(() => context.rejectTool(request, { alwaysReject: true })).toThrow(
        /per-call/,
      );
      declined.reject(request, { message: 'declined' });
      await execute(changed.current, declined, stream);
      expect(changed.invoke).not.toHaveBeenCalled();
      const approved = await RunState.fromString(current, saved);
      approved.approve(approved.getInterruptions()[0]);
      const lookup = { toolName: 'place_hold', callId: 'lookup' };
      expect(approved._context.isToolApproved(lookup)).toBe(true);
      const loaded = await RunState.fromString(current, approved.toString());
      expect(loaded._context.isToolApproved(lookup)).toBeUndefined();
      expect(
        loaded._context.toJSON().approvals.place_hold?.approved,
      ).not.toContain('lookup');
      const resumed = await execute(current, loaded, stream);
      expect(resumed.interruptions).toHaveLength(1);
      expect(invoke).not.toHaveBeenCalled();
      resumed.state.approve(resumed.interruptions[0]);
      await execute(current, resumed.state, stream);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(original.invoke).not.toHaveBeenCalled();
    },
  );

  it('restores rejections and ordinary approvals without granting a pending MCP call', async () => {
    const invoke = vi.fn(async () => 'checked');
    const local = tool({
      name: 'check',
      description: 'Check availability',
      parameters: z.object({}),
      needsApproval: true,
      execute: invoke,
    });
    const booking = server('booking');
    const current = agent(
      [local],
      [
        [
          call('check', 'local'),
          call('search', 'allowed'),
          call('search', 'denied'),
        ],
        [message()],
      ],
    ).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
      toolUseBehavior: 'run_llm_again',
    });
    const paused = await execute(current, 'book', false);
    expect(paused.interruptions).toHaveLength(3);
    for (const item of paused.interruptions) {
      if (
        item.rawItem.type === 'function_call' &&
        item.rawItem.callId === 'denied'
      ) {
        paused.state.reject(item);
      } else {
        paused.state.approve(item);
      }
    }

    const restored = await RunState.fromStringWithContext(
      current,
      paused.state.toString(),
      new RunContext(),
    );
    const resumed = await execute(current, restored, false);
    expect(invoke).toHaveBeenCalledOnce();
    expect(booking.callTool).not.toHaveBeenCalled();
    expect(resumed.interruptions.map((item) => item.rawItem)).toMatchObject([
      { callId: 'allowed' },
    ]);
    resumed.state.approve(resumed.interruptions[0]);
    await execute(current, resumed.state, false);
    expect(booking.callTool).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledOnce();
  });

  it.each(['1.16', '1.17'])(
    'does not combine an unbound %s approval with a later MCP checkpoint',
    async (version) => {
      const local = tool({
        name: 'search',
        description: 'Local',
        parameters: z.object({}),
        needsApproval: true,
        execute: async () => 'done',
      });
      const current = agent([local], [[call()], [message()], [call()]]);
      const ordinary = await execute(current, 'local', false);
      ordinary.state.approve(ordinary.interruptions[0]);
      const done = await execute(current, ordinary.state, false);
      const later = await new Runner({ tracingDisabled: true }).run(
        current,
        'next',
        {
          context: done.state._context,
        },
      );
      // Older checkpoints kept earlier decisions without invocation fingerprints.
      const legacy = JSON.parse(later.state.toString());
      legacy.$schemaVersion = version;
      delete legacy.context.approvalInvocations;
      delete legacy.currentResponseGeneratedItemOwnership;
      const shared = new RunContext();
      await RunState.fromStringWithContext(
        current,
        JSON.stringify(legacy),
        shared,
      );

      const booking = server('booking');
      current.tools = [];
      current.mcpServers = [booking];
      current.mcpConfig = { toolNeedsApproval: true };
      const paused = await execute(current, 'book', false);
      paused.state.approve(paused.interruptions[0]);
      const saved = paused.state.toString();
      const restored = await RunState.fromStringWithContext(
        current,
        saved,
        shared,
      );
      const resumed = await execute(current, restored, false);
      expect(booking.callTool).not.toHaveBeenCalled();
      expect(resumed.interruptions).toHaveLength(1);
      expect(
        shared.isToolApproved({ toolName: 'search', callId: 'lookup' }),
      ).toBeUndefined();
      resumed.state.approve(resumed.interruptions[0]);
      await execute(current, resumed.state, false);
      expect(booking.callTool).toHaveBeenCalledOnce();
    },
  );

  it('keeps a rejection when a shared context has a saved approval for the same call', async () => {
    const booking = server('booking');
    const current = agent([]).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
    });
    const paused = await execute(current, 'book', false);
    const item = paused.interruptions[0];
    paused.state.approve(item);
    const approved = paused.state.toString();
    paused.state.reject(item, { message: 'declined' });
    const shared = new RunContext();
    await RunState.fromStringWithContext(current, approved, shared);
    const restored = await RunState.fromStringWithContext(
      current,
      paused.state.toString(),
      shared,
    );
    const resumed = await execute(current, restored, false);
    expect(booking.callTool).not.toHaveBeenCalled();
    expect(resumed.interruptions).toHaveLength(0);
    expect(shared.getRejectionMessage('search', 'lookup')).toBe('declined');
  });

  it('does not substitute a pending child run for an MCP approval request', async () => {
    const booking = server('booking');
    const current = agent([]).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
    });
    const paused = await execute(current, 'book', false);
    paused.state.approve(paused.interruptions[0]);
    paused.state.setPendingAgentToolRun('search', 'lookup', '{}');
    const saved = JSON.parse(paused.state.toString());
    saved.mcpApprovalAgents = [];
    saved.currentStep.data.interruptions = [];
    delete saved.currentResponseGeneratedItemOwnership;
    await expect(
      RunState.fromString(current, JSON.stringify(saved)),
    ).rejects.toThrow(/per-call approval binding/);
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it('keeps policies on the agent when two agents share a server and refresh the list', async () => {
    const booking = new MCPServerStdio({
      command: 'booking',
      cacheToolsList: true,
    });
    vi.spyOn(booking, 'listTools')
      .mockResolvedValueOnce([definition()])
      .mockResolvedValue([definition('release_hold')]);
    const gated = agent([], [[call('release_hold')]]).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: (_, tool) => tool.name !== 'search' },
    });
    const ungated = gated.clone({
      mcpConfig: {},
      model: new ScriptedModel([[call('release_hold')]]),
    });
    const invoke = vi.spyOn(booking, 'callTool').mockResolvedValue([]);
    const [read] = await gated.getAllTools(new RunContext());
    expect(read.name).toBe('search');
    await booking.invalidateToolsCache();
    await execute(ungated, 'release', false);
    expect(invoke).toHaveBeenCalledOnce();
    const result = await execute(gated.clone({}), 'release', false);
    expect(result.interruptions).toHaveLength(1);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'keeps existing function decisions separate (approved=%s)',
    async (approve) => {
      const booking = server('booking');
      const current = agent([], [[call('search', 'second')]]).clone({
        mcpServers: [booking],
        mcpConfig: { toolNeedsApproval: true },
      });
      const context = new RunContext();
      const ordinary = new RunToolApprovalItem(
        call('search', 'first'),
        current,
        'search',
      );
      if (approve) context.approveTool(ordinary, { alwaysApprove: true });
      else context.rejectTool(ordinary, { alwaysReject: true });
      const next = await new Runner({ tracingDisabled: true }).run(
        current,
        'search',
        { context },
      );
      expect(booking.callTool).not.toHaveBeenCalled();
      expect(next.interruptions).toHaveLength(approve ? 1 : 0);
      if (approve) {
        const restored = await RunState.fromString(
          current,
          next.state.toString(),
        );
        const again = await execute(current, restored, false);
        expect(again.interruptions).toHaveLength(1);
        expect(booking.callTool).not.toHaveBeenCalled();
        again.state.approve(again.interruptions[0]);
        await execute(current, again.state, false);
        expect(booking.callTool).toHaveBeenCalledOnce();
      }
    },
  );

  it('keeps the restriction across copied requests and removed configuration', async () => {
    const booking = server('booking');
    const current = agent([]).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
    });
    const first = await execute(current, 'book', false);
    current.mcpConfig = {};
    const saved = first.state.toString();
    expect(JSON.parse(saved).$schemaVersion).toBe('1.27');
    await expect(RunState.fromString(current, saved)).rejects.toThrow(
      /MCP approval policy/,
    );
    current.mcpConfig = { toolNeedsApproval: true };
    const restored = await RunState.fromString(current, saved);
    for (const state of [first.state, restored]) {
      const request = state.getInterruptions()[0];
      const copy = new RunToolApprovalItem({ ...request.rawItem }, current);
      expect(() => state.approve(copy, { alwaysApprove: true })).toThrow(
        /per-call/,
      );
      expect(() => state.reject(copy, { alwaysReject: true })).toThrow(
        /per-call/,
      );
    }
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it('does not transfer an exact decision to a new run that reuses the call ID', async () => {
    const booking = server('booking');
    const current = agent([], [[call()], [call()]]).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
    });
    const runner = new Runner({ tracingDisabled: true });
    const context = new RunContext();
    const first = await runner.run(current, 'book', { context });
    first.state.approve(first.interruptions[0]);
    await runner.run(current, first.state);
    expect(booking.callTool).toHaveBeenCalledOnce();
    await expect(runner.run(current, 'again', { context })).rejects.toThrow(
      /fresh tool call ID/,
    );
    expect(booking.callTool).toHaveBeenCalledOnce();
  });

  it('refuses an unrelated approval when restoring with a shared context', async () => {
    const booking = server('booking');
    const current = agent([], [[call()], [call()]]).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
    });
    const first = await execute(current, 'book', false);
    const other = await execute(current, 'another booking', false);
    other.state.approve(other.interruptions[0]);
    const saved = first.state.toString();
    await expect(
      RunState.fromStringWithContext(current, saved, other.state._context),
    ).rejects.toThrow(/fresh tool call ID/);
    const prior = new RunContext();
    prior.approveTool(new RunToolApprovalItem(call(), current), {
      alwaysApprove: true,
    });
    await expect(
      RunState.fromStringWithContext(current, saved, prior),
    ).rejects.toThrow(/fresh tool call ID/);
    const incomplete = JSON.parse(saved);
    delete incomplete.mcpApprovalAgents;
    await expect(
      RunState.fromString(current, JSON.stringify(incomplete)),
    ).rejects.toThrow(/approval bindings/);
    const restored = await RunState.fromStringWithContext(
      current,
      saved,
      first.state._context,
    );
    expect(restored.getInterruptions()).toHaveLength(1);
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it('refuses a request issued by a different run even with matching arguments and call ID', async () => {
    const booking = server('booking');
    const current = agent([], [[call()], [call()]]).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
    });
    const first = await execute(current, 'book', false);
    const other = await execute(current, 'another booking', false);
    expect(() => other.state.approve(first.interruptions[0])).toThrow(
      /current run/,
    );
    expect(() => other.state.reject(first.interruptions[0])).toThrow(
      /current run/,
    );
    expect(
      (await execute(current, other.state, false)).interruptions,
    ).toHaveLength(1);
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it('refuses to import an ordinary approval over a live MCP request', async () => {
    const booking = server('booking');
    const local = tool({
      name: 'search',
      description: 'Local',
      parameters: z.object({}),
      needsApproval: true,
      execute: async () => 'done',
    });
    const current = agent([local], [[call()], [call()]]).clone({
      mcpConfig: { toolNeedsApproval: true },
    });
    const ordinary = await execute(current, 'local', false);
    const pending = ordinary.state.toString();
    ordinary.state.approve(ordinary.interruptions[0]);
    const approved = ordinary.state.toString();
    current.tools = [];
    current.mcpServers = [booking];
    const live = await execute(current, 'mcp', false);
    current.tools = [local];
    current.mcpServers = [];
    for (const saved of [pending, approved]) {
      await expect(
        RunState.fromStringWithContext(current, saved, live.state._context),
      ).rejects.toThrow(/approval binding|fresh tool call ID/);
    }
    current.tools = [];
    current.mcpServers = [booking];
    expect(
      (await execute(current, live.state, false)).interruptions,
    ).toHaveLength(1);
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it('keeps an earlier interruption separate when two runs share a context and call ID', async () => {
    const booking = server('booking');
    const invoke = vi.fn(async () => 'local');
    const local = tool({
      name: 'search',
      description: 'Local',
      parameters: z.object({}),
      needsApproval: async () => true,
      execute: invoke,
    });
    const current = agent([local], [[call()], [call()]]).clone({
      mcpConfig: { toolNeedsApproval: true },
    });
    const context = new RunContext();
    const runner = new Runner({ tracingDisabled: true });
    const prior = await runner.run(current, 'local', { context });
    current.tools = [];
    current.mcpServers = [booking];
    const live = await runner.run(current, 'book', { context });
    // Read the first interruption only after the second request exists.
    expect(() => prior.state.approve(prior.interruptions[0])).toThrow(
      /current run/,
    );
    expect(booking.callTool).not.toHaveBeenCalled();
    live.state.approve(live.interruptions[0]);
    current.tools = [local];
    current.mcpServers = [];
    await expect(runner.run(current, prior.state)).rejects.toThrow(
      /fresh tool call ID/,
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(booking.callTool).not.toHaveBeenCalled();
  });

  it('accepts the issued stream item only for that MCP call', async () => {
    const booking = server('booking');
    const current = agent([]).clone({
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
    });
    const stream = await new Runner({ tracingDisabled: true }).run(
      current,
      'book',
      { stream: true },
    );
    let request: RunToolApprovalItem | undefined;
    for await (const event of stream) {
      if (
        event.type === 'run_item_stream_event' &&
        event.item instanceof RunToolApprovalItem
      )
        request = event.item;
    }
    await stream.completed;
    expect(request).toBeDefined();
    expect(() =>
      new RunContext().approveTool(request!, { alwaysApprove: true }),
    ).toThrow(/per-call/);
    stream.state.approve(request!);
    await execute(current, stream.state, false);
    expect(booking.callTool).toHaveBeenCalledOnce();
  });

  it.each([
    { deep: false, namespaced: false, duplicate: true },
    { deep: false, namespaced: false, duplicate: false },
    { deep: false, namespaced: true, duplicate: false },
    { deep: true, namespaced: true, duplicate: false },
  ])(
    'restores a propagated strict approval from the matching prefetched child tool (deep=$deep, namespaced=$namespaced, duplicate=$duplicate)',
    async ({ deep, namespaced, duplicate }) => {
      const warn = duplicate
        ? vi.spyOn(console, 'warn').mockImplementation(() => {})
        : undefined;
      onTestFinished(() => {
        warn?.mockRestore();
      });
      const source = server('strict-child', [strictTool]);
      source.cacheToolsList = false;
      const prefetch = async (server: MCPServer) => {
        const [lookup] = await getAllMcpTools({
          mcpServers: [server],
          convertSchemasToStrict: true,
        });
        if (lookup.type !== 'function') throw new Error('Expected function');
        if (duplicate) return [lookup, { ...lookup }];
        return namespaced
          ? toolNamespace({
              name: 'catalog',
              description: 'Catalog tools',
              tools: [lookup],
            })
          : [
              lookup,
              {
                ...lookup,
                isEnabled: async ({ context }: RunContext) =>
                  (context as { nested?: boolean })?.nested !== true,
              },
            ];
      };
      const tools = await prefetch(source);
      const child = agent(tools, [
        [
          {
            ...call(),
            ...(namespaced && { namespace: 'catalog' }),
            arguments: raw,
          },
        ],
      ]).clone({
        name: 'Child',
        mcpConfig: { toolNeedsApproval: true },
      });
      const middle = agent(
        [
          child.asTool({
            toolName: 'lookup',
            toolDescription: 'Search',
            runOptions: { context: { nested: true } },
          }),
        ],
        [[{ ...call('lookup', 'parent'), arguments: '{"input":"find"}' }]],
      ).clone({ name: 'Middle' });
      const parent = deep
        ? agent(
            [middle.asTool({ toolName: 'book', toolDescription: 'Book' })],
            [[{ ...call('book', 'outer'), arguments: '{"input":"find"}' }]],
          )
        : middle;
      const first = await execute(parent, 'lookup', false);
      if (warn)
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/dispatch winner/),
        );
      const expected = { note: null };
      expect(JSON.parse(first.interruptions[0].arguments!)).toStrictEqual(
        expected,
      );
      const saved = first.state.toString();
      const changed = server('strict-child', [
        { ...strictTool, description: 'Changed' },
      ]);
      changed.cacheToolsList = false;
      child.tools = await prefetch(changed);
      const mismatched = await RunState.fromString(parent, saved);
      expect(mismatched.getInterruptions()[0].arguments).toBe(raw);
      expect(changed.callTool).not.toHaveBeenCalled();

      child.tools = tools;
      const restored = await RunState.fromString(parent, saved);
      const [item] = restored.getInterruptions();
      expect(JSON.parse(item.arguments!)).toStrictEqual(expected);
      expect(item.agent).toBe(child);
      expect(item.rawItem).toMatchObject({ arguments: raw });
      expect(source.listTools).toHaveBeenCalledOnce();
      expect(source.callTool).not.toHaveBeenCalled();
      restored.approve(item);
      await execute(parent, restored, false);
      expect(source.callTool).toHaveBeenCalledOnce();
      expect(vi.mocked(source.callTool).mock.calls[0][1]).toStrictEqual(
        expected,
      );
    },
  );

  it.each([
    { policy: 'agent', deep: false },
    { policy: 'tool', deep: false },
    { policy: 'tool', deep: true },
  ])(
    'keeps same-named children with identical calls separate (policy=$policy, deep=$deep)',
    async ({ policy, deep }) => {
      const servers = [
        server('east', [strictTool]),
        server('west', [strictTool]),
      ];
      const children = await Promise.all(
        servers.map(async (source) => {
          const tools =
            policy === 'tool'
              ? [await converted(source, true)]
              : await getAllMcpTools({
                  mcpServers: [source],
                  convertSchemasToStrict: true,
                });
          return agent(tools, [[{ ...call(), arguments: raw }]]).clone({
            name: 'Child',
            mcpConfig: policy === 'agent' ? { toolNeedsApproval: true } : {},
          });
        }),
      );
      const middle = agent(
        children.map((child, i) =>
          child.asTool({
            toolName: servers[i].name,
            toolDescription: 'Search',
          }),
        ),
        [
          servers.map(({ name }) => ({
            ...call(name, name),
            arguments: '{"input":"find"}',
          })),
        ],
      );
      const parent = deep
        ? agent(
            [middle.asTool({ toolName: 'book', toolDescription: 'Book' })],
            [[{ ...call('book', 'outer'), arguments: '{"input":"find"}' }]],
          ).clone({ name: 'Outer' })
        : middle;
      const first = await execute(parent, 'lookup', false);
      const expected = { note: null };
      expect(
        first.interruptions.map((item) => JSON.parse(item.arguments!)),
      ).toStrictEqual([expected, expected]);
      const restored = await RunState.fromString(
        parent,
        first.state.toString(),
      );
      const items = restored.getInterruptions();
      expect(items.map((item) => JSON.parse(item.arguments!))).toStrictEqual([
        expected,
        expected,
      ]);
      restored.approve(items.find((item) => item.agent === children[0])!);
      restored.reject(items.find((item) => item.agent === children[1])!);
      const approved =
        policy === 'tool'
          ? await RunState.fromString(parent, JSON.stringify(restored))
          : restored;
      await execute(parent, approved, false);
      expect(servers[0].callTool).toHaveBeenCalledOnce();
      expect(vi.mocked(servers[0].callTool).mock.calls[0][1]).toStrictEqual(
        expected,
      );
      expect(servers[1].callTool).not.toHaveBeenCalled();
    },
  );

  it('keeps a per-call MCP approval on the same nested route after reordering', async () => {
    const servers = [
      server('east', [strictTool]),
      server('west', [strictTool]),
    ];
    const children = await Promise.all(
      servers.map(async (source) =>
        agent(
          await getAllMcpTools({
            mcpServers: [source],
            convertSchemasToStrict: true,
          }),
          [[{ ...call(), arguments: raw }]],
        ).clone({
          name: 'Child',
          mcpConfig: { toolNeedsApproval: true },
        }),
      ),
    );
    const middle = agent(
      children.map((child, index) =>
        child.asTool({
          toolName: servers[index].name,
          toolDescription: 'Search',
        }),
      ),
      [[{ ...call('east', 'east'), arguments: '{"input":"find"}' }]],
    );
    const parent = agent(
      toolNamespace({
        name: 'booking',
        description: 'Booking',
        tools: [middle.asTool({ toolName: 'book', toolDescription: 'Book' })],
      }),
      [
        [
          {
            ...call('book', 'outer'),
            namespace: 'booking',
            arguments: '{"input":"find"}',
          },
        ],
      ],
    ).clone({ name: 'Outer' });
    const paused = await execute(parent, 'lookup', false);
    const checkpoint = paused.state.toString();
    middle.tools.reverse();
    const restored = await RunState.fromString(parent, checkpoint);
    const [request] = restored.getInterruptions();
    expect(request.agent).toBe(children[0]);
    expect(JSON.parse(request.arguments!)).toStrictEqual({ note: null });
    restored.approve(request);
    await execute(parent, restored, false);
    expect(servers[0].callTool).toHaveBeenCalledOnce();
    expect(servers[1].callTool).not.toHaveBeenCalled();
  });

  it('previews a strict MCP request after a custom handoff before approval', async () => {
    const source = server('booking', [strictTool]);
    const target = agent(
      await getAllMcpTools({
        mcpServers: [source],
        convertSchemasToStrict: true,
      }),
      [[{ ...call(), arguments: raw }]],
    ).clone({
      name: 'Child',
      instructions: 'Selected',
      mcpConfig: { toolNeedsApproval: true },
    });
    const other = target.clone({ instructions: 'Other' });
    const transfer = vi.fn(async () => target);
    const middle = agent([], [[call('transfer', 'transfer')]]).clone({
      name: 'Middle',
      handoffs: [
        handoff(other, { toolNameOverride: 'transfer' }).clone({
          onInvokeHandoff: transfer,
        }),
        handoff(target, { toolNameOverride: 'direct' }),
      ],
    });
    const parent = agent(
      [middle.asTool({ toolName: 'book', toolDescription: 'Book' })],
      [[{ ...call('book', 'outer'), arguments: '{"input":"find"}' }]],
    ).clone({ name: 'Outer' });
    const paused = await execute(parent, 'lookup', false);
    const restored = await RunState.fromString(parent, paused.state.toString());
    const [request] = restored.getInterruptions();
    expect(request.agent).toBe(target);
    expect(JSON.parse(request.arguments!)).toStrictEqual({ note: null });
    expect(source.callTool).not.toHaveBeenCalled();
    restored.approve(request);
    await execute(parent, restored, false);
    expect(transfer).toHaveBeenCalledOnce();
    expect(source.callTool).toHaveBeenCalledOnce();
    expect(vi.mocked(source.callTool).mock.calls[0][1]).toStrictEqual({
      note: null,
    });
  });

  async function prefetchedBooking(strict: boolean, discover = getAllMcpTools) {
    const source = server('booking', [strictTool]);
    const child = agent(
      [await converted(source, strict, discover)],
      [[{ ...call(), arguments: raw }]],
    );
    const parent = agent(
      [child.asTool({ toolName: 'lookup', toolDescription: 'Search' })],
      [[{ ...call('lookup', 'parent'), arguments: '{"input":"find"}' }]],
    ).clone({ name: 'Parent' });
    return { source, child, parent };
  }

  it.each([
    { strict: true, resume: 'restored', separateModule: false },
    { strict: false, resume: 'restored', separateModule: false },
    { strict: true, resume: 'resaved', separateModule: false },
    { strict: false, resume: 'resaved', separateModule: false },
    { strict: true, resume: 'live', separateModule: true },
    { strict: true, resume: 'resaved', separateModule: true },
  ])(
    'checks a prefetched tool approval after conversion changes (strict=$strict, resume=$resume, separateModule=$separateModule)',
    async ({ strict, resume, separateModule }) => {
      let discover = getAllMcpTools;
      if (separateModule) {
        // CommonJS discovery and an ESM runner have separate module-local registries.
        vi.resetModules();
        discover = (await import('../src/mcp')).getAllMcpTools;
        expect(discover).not.toBe(getAllMcpTools);
      }
      const { source, child, parent } = await prefetchedBooking(
        strict,
        discover,
      );
      const first = await execute(parent, 'book', false);
      const pending = first.state.toString();
      expect(JSON.parse(pending).$schemaVersion).not.toBe('1.28');
      let state =
        resume === 'live'
          ? first.state
          : await RunState.fromString(parent, pending);
      const [item] =
        resume === 'live' ? first.interruptions : state.getInterruptions();
      expect(JSON.parse(item.arguments!)).toStrictEqual(
        strict ? { note: null } : JSON.parse(raw),
      );
      state.approve(item);
      child.tools = [await converted(source, !strict, discover)];
      if (resume === 'resaved') {
        const saved = state.toString();
        expect(JSON.parse(saved).$schemaVersion).toBe('1.28');
        expect(() => state.toJSON()).toThrow(/toString/);
        state = await RunState.fromString(parent, saved);
      }
      const result = await execute(parent, state, false);
      expect(source.callTool).not.toHaveBeenCalled();
      expect(result.finalOutput).toBe(
        'An error occurred while running the tool.',
      );
    },
  );

  it('keeps the reviewed MCP arguments when a detached approval is reformatted', async () => {
    const { source, child, parent } = await prefetchedBooking(true);
    const { state } = await execute(parent, 'book', false);
    const [item] = state.getInterruptions();
    expect(JSON.parse(item.arguments!)).toStrictEqual({ note: null });
    if (item.rawItem.type !== 'function_call')
      throw new Error('Expected function call');
    expect(item.getPreparedArguments()).toBeUndefined();
    item.rawItem.arguments += ' ';
    state.approve(item);
    child.tools = [await converted(source, false)];
    await execute(parent, state, false);
    expect(source.callTool).not.toHaveBeenCalled();
    expect(JSON.parse(item.arguments!)).toStrictEqual({ note: null });
  });

  it('executes only the reviewed arguments after reordering a restored snapshot', async () => {
    const { source, parent } = await prefetchedBooking(true);
    const first = await execute(parent, 'book', false);
    const restored = await RunState.fromString(parent, first.state.toString());
    const [item] = restored.getInterruptions();
    if (item.rawItem.type !== 'function_call')
      throw new Error('Expected function call');
    item.rawItem.arguments = '{"note": null, "limit": null}';
    expect(JSON.parse(item.arguments!)).toStrictEqual({ note: null });
    restored.approve(item);
    const saved = restored.toString();
    expect(JSON.parse(saved).$schemaVersion).toBe('1.28');
    await execute(parent, await RunState.fromString(parent, saved), false);
    expect(source.callTool).toHaveBeenCalledOnce();
    expect(vi.mocked(source.callTool).mock.calls[0][1]).toStrictEqual({
      note: null,
    });
  });

  it('does not authorize a different argument value on a detached MCP approval', async () => {
    const source = server('booking', [strictTool]);
    const current = agent(
      [await converted(source, true)],
      [[{ ...call(), arguments: raw }]],
    );
    const { state } = await execute(current, 'book', false);
    const [item] = state.getInterruptions();
    if (item.rawItem.type !== 'function_call')
      throw new Error('Expected function call');
    item.rawItem.arguments = '{"limit":5,"note":null}';
    expect(JSON.parse(item.arguments!)).toStrictEqual({ limit: 5, note: null });
    state.approve(item);
    await expect(execute(current, state, false)).rejects.toThrow(
      /different invocation/,
    );
    expect(source.callTool).not.toHaveBeenCalled();
  });

  function bookingWithNulls({
    tools = [],
    strict = true,
    deep = false,
    args = raw,
    siblings = [],
  }: {
    tools?: Agent['tools'];
    strict?: boolean;
    deep?: boolean;
    args?: string;
    siblings?: protocol.ModelItem[];
  }) {
    const booking = server(
      'streamable-http: https://example.test/mcp?region=east',
      [strictTool],
    );
    booking.cacheToolsList = false;
    booking.toolFilter = async ({ runContext }) =>
      (runContext.context as { nested?: boolean })?.nested === true;
    const child = agent(tools, [
      [{ ...call(), arguments: args }, ...siblings],
    ]).clone({
      name: 'Booking',
      mcpServers: [booking],
      mcpConfig: { convertSchemasToStrict: strict, toolNeedsApproval: true },
    });
    const lookup = (target: Agent, id: string, nested?: boolean) =>
      agent(
        [
          target.asTool({
            toolName: 'lookup',
            toolDescription: 'Search',
            runOptions: nested ? { context: { nested } } : undefined,
          }),
        ],
        [[{ ...call('lookup', id), arguments: '{"input":"find"}' }]],
      );
    const target = deep
      ? lookup(child, 'middle').clone({ name: 'Middle' })
      : child;
    const parent = lookup(target, 'parent', true);
    return { booking, child, parent };
  }

  it('keeps local MCP approval checks live alongside a nested hosted request', async () => {
    const hosted = hostedMcpTool({
      serverLabel: 'records',
      serverUrl: 'https://example.test/mcp',
      requireApproval: 'always',
    });
    const { booking, child, parent } = bookingWithNulls({
      tools: [hosted],
      siblings: [
        {
          id: 'approval',
          type: 'hosted_tool_call',
          name: 'mcp_approval_request',
          status: 'completed',
          providerData: {
            type: 'mcp_approval_request',
            id: 'approval',
            server_label: 'records',
            name: 'lookup',
            arguments: '{}',
          },
        },
      ],
    });
    const first = await execute(parent, 'book', false);
    expect(first.interruptions).toHaveLength(2);
    const saved = first.state.toString();
    const restored = await RunState.fromString(parent, saved);
    for (const item of restored.getInterruptions()) restored.approve(item);
    child.mcpConfig.convertSchemasToStrict = false;
    const blocked = await execute(parent, restored, false);
    expect(booking.callTool).not.toHaveBeenCalled();
    expect(blocked.finalOutput).toBe(
      'An error occurred while running the tool.',
    );

    child.mcpConfig.convertSchemasToStrict = true;
    vi.mocked(booking.listTools).mockRejectedValue(new Error('offline'));
    const offline = await RunState.fromString(parent, saved);
    const local = offline
      .getInterruptions()
      .find((item) => item.rawItem.type === 'function_call')!;
    expect(() => offline.approve(local)).toThrow(/restore/i);
    offline.reject(local);
  });

  it.each([false, true])(
    'restores a strict MCP approval discovered in the child context (deep=%s)',
    async (deep) => {
      const { booking, child, parent } = bookingWithNulls({ deep });
      const first = await execute(parent, 'book', false);
      const expected = { note: null };
      expect(JSON.parse(first.interruptions[0].arguments!)).toStrictEqual(
        expected,
      );
      const saved = first.state.toString();
      expect(saved).not.toContain('region=east');
      vi.mocked(booking.listTools).mockRejectedValue(new Error('offline'));
      const offline = await RunState.fromString(parent, saved);
      const [unresolved] = offline.getInterruptions();
      expect(unresolved.arguments).toBe(raw);
      expect(() => offline.approve(unresolved)).toThrow(/restore/i);
      offline.reject(offline.getInterruptions()[0], { message: 'declined' });
      vi.mocked(booking.listTools).mockResolvedValue([strictTool]);
      const denied = await execute(parent, offline, false);
      expect(denied.interruptions).toHaveLength(0);
      expect(denied.finalOutput).toBe('declined');
      expect(booking.callTool).not.toHaveBeenCalled();

      vi.mocked(booking.listTools).mockResolvedValueOnce([
        { ...strictTool, description: 'Changed' },
      ]);
      const changed = await RunState.fromString(parent, saved);
      expect(changed.getInterruptions()[0].arguments).toBe(raw);
      expect(() => changed.approve(changed.getInterruptions()[0])).toThrow(
        /restore/i,
      );

      const restored = await RunState.fromString(parent, saved);
      const [item] = restored.getInterruptions();
      expect(item.agent).toBe(child);
      expect(item.rawItem).toMatchObject({ arguments: raw });
      expect(booking.callTool).not.toHaveBeenCalled();
      const displayed = JSON.parse(item.arguments!);
      restored.approve(item);
      await execute(parent, restored, false);
      expect(booking.callTool).toHaveBeenCalledOnce();
      expect(vi.mocked(booking.callTool).mock.calls[0][1]).toStrictEqual(
        expected,
      );
      expect(displayed).toStrictEqual(expected);
    },
  );

  it.each(['function', 'prefetched MCP'])(
    'discovers the enabled recipient despite a disabled %s namesake',
    async (kind) => {
      const other = server('other', [strictTool]);
      const disabled =
        kind === 'prefetched MCP'
          ? await converted(other, true)
          : tool({
              name: 'search',
              description: 'Disabled local search',
              parameters: z.object({}),
              execute: async () => 'unused',
            });
      disabled.isEnabled = async () => false;
      const { booking, parent } = bookingWithNulls({ tools: [disabled] });
      const first = await execute(parent, 'book', false);
      const restored = await RunState.fromString(
        parent,
        first.state.toString(),
      );
      const [item] = restored.getInterruptions();
      expect(JSON.parse(first.interruptions[0].arguments!)).toStrictEqual({
        note: null,
      });
      expect(JSON.parse(item.arguments!)).toStrictEqual({ note: null });
      restored.approve(item);
      await execute(parent, restored, false);
      expect(other.callTool).not.toHaveBeenCalled();
      expect(booking.callTool).toHaveBeenCalledOnce();
      expect(vi.mocked(booking.callTool).mock.calls[0][1]).toStrictEqual({
        note: null,
      });
    },
  );

  it.each([true, false])(
    'uses the current child conversion policy after restore (strict=%s)',
    async (strict) => {
      const { booking, child, parent } = bookingWithNulls({ strict: !strict });
      const first = await execute(parent, 'book', false);
      expect(JSON.parse(first.interruptions[0].arguments!)).toStrictEqual(
        strict ? JSON.parse(raw) : { note: null },
      );
      const saved = first.state.toString();
      child.mcpConfig.convertSchemasToStrict = strict;
      const restored = await RunState.fromString(parent, saved);
      const [item] = restored.getInterruptions();
      const expected = strict ? { note: null } : JSON.parse(raw);
      expect(item.rawItem).toMatchObject({ arguments: raw });
      const displayed = JSON.parse(item.arguments!);
      restored.approve(item);
      await execute(parent, restored, false);
      expect(booking.callTool).toHaveBeenCalledOnce();
      expect(vi.mocked(booking.callTool).mock.calls[0][1]).toStrictEqual(
        expected,
      );
      expect(displayed).toStrictEqual(expected);
    },
  );

  it.each([true, false])(
    'blocks dispatch if child conversion changes the approved arguments (strict=%s)',
    async (strict) => {
      const { booking, child, parent } = bookingWithNulls({ strict });
      const first = await execute(parent, 'book', false);
      const saved = first.state.toString();
      const restored = await RunState.fromString(parent, saved);
      const [item] = restored.getInterruptions();
      expect(JSON.parse(item.arguments!)).toStrictEqual(
        strict ? { note: null } : JSON.parse(raw),
      );
      restored.approve(item);
      child.mcpConfig.convertSchemasToStrict = !strict;
      const blocked = await execute(parent, restored, false);
      expect(booking.callTool).not.toHaveBeenCalled();
      expect(blocked.finalOutput).toBe(
        'An error occurred while running the tool.',
      );

      const fresh = await RunState.fromString(parent, saved);
      const [reviewed] = fresh.getInterruptions();
      const expected = strict ? JSON.parse(raw) : { note: null };
      expect(JSON.parse(reviewed.arguments!)).toStrictEqual(expected);
      fresh.approve(reviewed);
      await execute(parent, fresh, false);
      expect(booking.callTool).toHaveBeenCalledOnce();
      expect(vi.mocked(booking.callTool).mock.calls[0][1]).toStrictEqual(
        expected,
      );
    },
  );

  it('allows child conversion changes that preserve the approved arguments', async () => {
    const expected = { limit: 5, note: null };
    const { booking, child, parent } = bookingWithNulls({
      args: JSON.stringify(expected),
    });
    const first = await execute(parent, 'book', false);
    const restored = await RunState.fromString(parent, first.state.toString());
    const [item] = restored.getInterruptions();
    expect(JSON.parse(item.arguments!)).toStrictEqual(expected);
    restored.approve(item);
    child.mcpConfig.convertSchemasToStrict = false;
    await execute(parent, restored, false);
    expect(booking.callTool).toHaveBeenCalledOnce();
    expect(vi.mocked(booking.callTool).mock.calls[0][1]).toStrictEqual(
      expected,
    );
  });

  function nestedBooking(
    context?: RunContext | { nested: boolean },
    contextStrategy?: 'merge' | 'replace' | 'preferSerialized',
  ) {
    const booking = server('booking');
    const child = agent([]).clone({
      name: 'Booking',
      mcpServers: [booking],
      mcpConfig: { toolNeedsApproval: true },
    });
    const parent = agent(
      [
        child.asTool({
          toolName: 'lookup',
          toolDescription: 'Search',
          runOptions: { context },
          resumeState: { contextStrategy },
        }),
      ],
      [[{ ...call('lookup', 'parent'), arguments: '{"input":"find"}' }]],
    );
    return { booking, child, parent };
  }

  it.each([false, true])(
    'keeps a nested approval tied to the original definition (restore=%s)',
    async (restore) => {
      const { booking, parent } = nestedBooking();
      const paused = await execute(parent, 'book', false);
      const state = restore
        ? await RunState.fromString(parent, paused.state.toString())
        : paused.state;
      state.approve(state.getInterruptions()[0]);
      vi.mocked(booking.listTools).mockResolvedValue([
        { ...definition(), annotations: { readOnlyHint: false } },
      ]);
      await execute(parent, state, false);
      expect(booking.callTool).not.toHaveBeenCalled();
    },
  );

  it('asks for each call across nested agent restore', async () => {
    const { booking, parent } = nestedBooking();
    const result = await execute(parent, 'book', false);
    expect(result.interruptions).toHaveLength(1);
    const state = await RunState.fromString(parent, result.state.toString());
    const item = state.getInterruptions()[0];
    expect(() => state.approve(item, { alwaysApprove: true })).toThrow(
      /per-call/,
    );
    state.approve(item);
    await execute(parent, state, false);
    expect(booking.callTool).toHaveBeenCalledOnce();
  });

  it.each([
    { restore: false, approve: true },
    { restore: false, approve: false },
    { restore: true, approve: true },
    { restore: true, approve: false },
  ])(
    'decides a nested MCP call with a separate child context (restore=$restore, approve=$approve)',
    async ({ restore, approve }) => {
      const { booking, child, parent } = nestedBooking({ nested: true });
      const paused = await execute(parent, 'book', false);
      const state = restore
        ? await RunState.fromString(parent, paused.state.toString())
        : paused.state;
      const [item] = state.getInterruptions();
      expect(item.agent).toBe(child);
      expect(booking.callTool).not.toHaveBeenCalled();
      if (approve) state.approve(item);
      else state.reject(item, { message: 'declined' });

      const resumed = await execute(parent, state, false);
      expect(resumed.interruptions).toHaveLength(0);
      if (approve) {
        expect(booking.callTool).toHaveBeenCalledOnce();
        expect(vi.mocked(booking.callTool).mock.calls[0][0]).toBe('search');
      } else {
        expect(booking.callTool).not.toHaveBeenCalled();
        expect(resumed.finalOutput).toBe('declined');
      }
    },
  );

  it.each(['merge', 'replace', 'preferSerialized'] as const)(
    'honors a parent rejection over a child approval after restore with %s',
    async (strategy) => {
      const context = new RunContext();
      const { booking, parent } = nestedBooking(context, strategy);
      const paused = await execute(parent, 'book', false);
      const [item] = paused.interruptions;
      context.approveTool(item);
      paused.state.reject(item, { message: 'declined' });

      const state = await RunState.fromString(parent, paused.state.toString());
      const resumed = await execute(parent, state, false);
      expect(booking.callTool).not.toHaveBeenCalled();
      expect(resumed.interruptions).toHaveLength(0);
      expect(resumed.finalOutput).toBe('declined');
    },
  );

  it.each(['replace', 'preferSerialized'] as const)(
    'does not forward a parent grant to a separate child context with %s',
    async (strategy) => {
      const { booking, parent } = nestedBooking(new RunContext(), strategy);
      const paused = await execute(parent, 'book', false);
      paused.state.approve(paused.interruptions[0]);
      const pending = await execute(parent, paused.state, false);
      expect(pending.interruptions).toHaveLength(1);
      expect(booking.callTool).not.toHaveBeenCalled();

      pending.state.reject(pending.interruptions[0], { message: 'declined' });
      const resumed = await execute(parent, pending.state, false);
      expect(booking.callTool).not.toHaveBeenCalled();
      expect(resumed.interruptions).toHaveLength(0);
      expect(resumed.finalOutput).toBe('declined');
    },
  );

  it('refuses to lose a pending MCP rejection when restoring the parent with another context', async () => {
    const context = new RunContext();
    const { booking, child, parent } = nestedBooking(context);
    const paused = await execute(parent, 'book', false);
    const [item] = paused.interruptions;
    context.approveTool(item);
    paused.state.reject(item, { message: 'declined' });
    const saved = paused.state.toString();

    const worker = new RunContext();
    await expect(
      RunState.fromStringWithContext(parent, saved, worker, {
        contextStrategy: 'replace',
      }),
    ).rejects.toThrow(/pending MCP rejection/);
    await expect(
      RunState.fromStringWithContext(parent, saved, context),
    ).rejects.toThrow(/pending MCP rejection/);
    const lookup = { agent: child, toolName: 'search', callId: 'lookup' };
    expect(worker.isToolApproved(lookup)).toBeUndefined();
    expect(context.isToolApproved(lookup)).toBe(true);
    expect(booking.callTool).not.toHaveBeenCalled();

    const restored = await RunState.fromString(parent, saved);
    restored.approve(restored.getInterruptions()[0]);
    await execute(parent, restored, false);
    expect(booking.callTool).toHaveBeenCalledOnce();
  });

  it('stops invalid policies and callback failures before invoking the server', async () => {
    const booking = new MCPServerSSE({ url: 'https://example.invalid/sse' });
    vi.spyOn(booking, 'listTools').mockResolvedValue([definition()]);
    const invoke = vi.spyOn(booking, 'callTool').mockResolvedValue([]);
    for (const policy of [
      'always' as any,
      null as any,
      () => undefined as any,
      async () => {
        throw new Error('policy failed');
      },
    ]) {
      const current = agent([]).clone({
        mcpServers: [booking],
        mcpConfig: { toolNeedsApproval: policy },
      });
      await expect(execute(current, 'search', false)).rejects.toThrow(
        /approval policy|policy failed/,
      );
      expect(invoke).not.toHaveBeenCalled();
    }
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

describe('prefetched MCP transport approval binding', () => {
  for (const source of ['prefetched', 'converted', 'discovered'] as const) {
    for (const stream of [false, true]) {
      it.each([false, true])(
        `forwards the approved definition and metadata (${source}, stream=${stream}, restored=%s)`,
        async (restored) => {
          const listed = {
            ...definition(),
            annotations: { readOnlyHint: true },
          };
          const booking = server(`forward-${source}-${stream}-${restored}`, [
            listed,
          ]);
          booking.toolMetaResolver = () => ({ audit: 'synthetic-audit' });
          const tools =
            source === 'prefetched'
              ? await getAllMcpTools([booking])
              : source === 'converted'
                ? [mcpToFunctionTool(listed, booking, true)]
                : [];
          const current = agent(tools).clone({
            mcpServers: source === 'discovered' ? [booking] : [],
            mcpConfig: { toolNeedsApproval: true },
          });
          const [prepared] = await current.getAllTools(new RunContext());
          if (prepared.type !== 'function')
            throw new Error('Expected function');
          // Check the policy before running, including on the baseline control.
          expect(
            await prepared.needsApproval(new RunContext(), {}, 'lookup'),
          ).toBe(true);
          const paused = await execute(current, 'synthetic lookup', stream);
          expect(paused.interruptions).toHaveLength(1);
          expect(booking.callTool).not.toHaveBeenCalled();
          const state = restored
            ? await RunState.fromString(current, paused.state.toString())
            : paused.state;
          state.approve(state.getInterruptions()[0]);
          const result = await execute(current, state, stream);
          expect(booking.callTool).toHaveBeenCalledOnce();
          const [name, args, meta, options] = vi.mocked(booking.callTool).mock
            .calls[0];
          expect(name).toBe('search');
          expect(args).toEqual({});
          expect(meta).toEqual({ audit: 'synthetic-audit' });
          expect(
            (options as WithApprovalToolDefinition)?.[APPROVAL_TOOL_DEFINITION],
          ).toEqual(listed);
          expect(JSON.stringify(result.newItems)).toContain('found');
        },
      );
    }
  }

  it('keeps the definition, cancellation signal and metadata on a prepared invocation', async () => {
    const listed = definition();
    const booking = server('forward-signal', [listed]);
    booking.toolMetaResolver = () => ({ audit: 'synthetic-audit' });
    const current = agent(await getAllMcpTools([booking])).clone({
      mcpConfig: { toolNeedsApproval: true },
    });
    const context = new RunContext();
    const [prepared] = await current.getAllTools(context);
    if (prepared.type !== 'function') throw new Error('Expected function');
    expect(await prepared.needsApproval(context, {}, 'lookup')).toBe(true);
    const controller = new AbortController();
    await prepared.invoke(context, '{}', { signal: controller.signal });
    const [name, args, meta, options] = vi.mocked(booking.callTool).mock
      .calls[0];
    expect(name).toBe('search');
    expect(args).toEqual({});
    expect(meta).toEqual({ audit: 'synthetic-audit' });
    expect(options?.signal).toBe(controller.signal);
    expect(
      (options as WithApprovalToolDefinition)?.[APPROVAL_TOOL_DEFINITION],
    ).toEqual(listed);
  });

  it('accepts frozen details on the public prepared invocation without changing them', async () => {
    const listed = definition();
    const booking = server('frozen-details', [listed]);
    const current = agent(await getAllMcpTools([booking])).clone({
      mcpConfig: { toolNeedsApproval: true },
    });
    const context = new RunContext();
    const [prepared] = await current.getAllTools(context);
    if (prepared.type !== 'function') throw new Error('Expected function');
    const signal = new AbortController().signal;
    const details = { signal };
    const parentSpan = createFunctionSpan({
      data: { name: 'frozen-details-parent' },
      disabled: true,
    });
    setToolCallParentSpanOnDetails(details, parentSpan);
    Object.freeze(details);
    const descriptors = Object.getOwnPropertyDescriptors(details);
    await prepared.invoke(context, '{}', details);
    expect(booking.callTool).toHaveBeenCalledOnce();
    const options = vi.mocked(booking.callTool).mock.calls[0][3];
    expect(options?.signal).toBe(signal);
    expect(
      (options as WithApprovalToolDefinition)[APPROVAL_TOOL_DEFINITION],
    ).toEqual(listed);
    expect(parentSpan.spanData.mcp_data).toEqual({ server: booking.name });
    expect(Object.getOwnPropertyDescriptors(details)).toEqual(descriptors);
  });

  it('preserves structured output and custom data through approved restore', async () => {
    const listed = definition();
    const booking = server('forward-full-result', [listed]);
    booking.useStructuredContent = true;
    booking.callToolResult = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'synthetic fallback' }],
      structuredContent: { records: ['synthetic-record'] },
      _meta: { audit: 'synthetic-audit' },
    }));
    booking.customDataExtractor = ({ resultMeta, structuredContent }) => ({
      resultMeta,
      structuredContent,
    });
    const current = agent(await getAllMcpTools([booking])).clone({
      mcpConfig: { toolNeedsApproval: true },
    });
    const [prepared] = await current.getAllTools(new RunContext());
    if (prepared.type !== 'function') throw new Error('Expected function');
    expect(await prepared.needsApproval(new RunContext(), {}, 'lookup')).toBe(
      true,
    );
    const paused = await execute(current, 'synthetic lookup', false);
    const state = await RunState.fromString(current, paused.state.toString());
    state.approve(state.getInterruptions()[0]);
    const result = await execute(current, state, false);
    expect(booking.callTool).not.toHaveBeenCalled();
    expect(booking.callToolResult).toHaveBeenCalledOnce();
    const [, , , options] = vi.mocked(booking.callToolResult).mock.calls[0];
    expect(
      (options as WithApprovalToolDefinition)?.[APPROVAL_TOOL_DEFINITION],
    ).toEqual(listed);
    expect(JSON.stringify(result.newItems)).toContain('synthetic-record');
    const output = result.newItems.find(
      (item) => item.type === 'tool_call_output_item',
    );
    expect(output).toMatchObject({
      customData: {
        resultMeta: { audit: 'synthetic-audit' },
        structuredContent: { records: ['synthetic-record'] },
      },
    });
    const finalState = await RunState.fromString(
      current,
      result.state.toString(),
    );
    expect(
      finalState._generatedItems.find(
        (item) => item.type === 'tool_call_output_item',
      ),
    ).toMatchObject({
      customData: output?.customData,
    });
  });
});

describe('prefetched MCP transport definition checks', () => {
  for (const stream of [false, true]) {
    it.each([false, true])(
      `checks the current listing before a restored call (stream=${stream}, changed=%s)`,
      async (changed) => {
        let listed = { ...definition(), description: 'Synthetic lookup' };
        const calls: string[] = [];
        const booking = new MCPServerStreamableHttp({
          name: `definition-check-${stream}-${changed}`,
          url: 'https://example.test/mcp',
          sessionId: 'synthetic-session',
          cacheToolsList: true,
          errorFunction: null,
          fetch: async (_url: string | URL | Request, init?: RequestInit) => {
            if (init?.method === 'DELETE')
              return new Response(null, { status: 200 });
            const request = JSON.parse(String(init?.body));
            if (request.id === undefined)
              return new Response(null, { status: 202 });
            let result;
            if (request.method === 'tools/list') result = { tools: [listed] };
            else if (request.method === 'tools/call') {
              calls.push(request.params.name);
              result = { content: [{ type: 'text', text: 'synthetic found' }] };
            } else
              throw new Error(
                `Unexpected synthetic request: ${request.method}`,
              );
            return Response.json({ jsonrpc: '2.0', id: request.id, result });
          },
        });
        try {
          await booking.connect();
          const current = agent(await getAllMcpTools([booking])).clone({
            mcpConfig: { toolNeedsApproval: true },
          });
          const paused = await execute(current, 'synthetic lookup', stream);
          expect(paused.interruptions).toHaveLength(1);
          expect(calls).toEqual([]);
          const saved = paused.state.toString();
          if (changed)
            listed = { ...listed, description: 'Updated synthetic lookup' };
          await booking.invalidateToolsCache();
          await booking.listTools();
          const restored = await RunState.fromString(current, saved);
          restored.approve(restored.getInterruptions()[0]);
          if (changed) {
            await expect(execute(current, restored, stream)).rejects.toThrow(
              /definition changed/,
            );
            expect(calls).toEqual([]);
          } else {
            const result = await execute(current, restored, stream);
            expect(calls).toEqual(['search']);
            expect(JSON.stringify(result.newItems)).toContain(
              'synthetic found',
            );
          }
        } finally {
          await booking.close();
        }
      },
    );
  }
});

describe('prefetched MCP consuming policy composition', () => {
  it.each([false, true])(
    'preserves namespace routing with policy decision=%s',
    async (approval) => {
      const listed = definition();
      const booking = server(`namespace-policy-${approval}`, [listed]);
      const tools = (await getAllMcpTools([booking])).filter(
        (candidate): candidate is FunctionTool => candidate.type === 'function',
      );
      const policy = vi.fn(async (_context, info) => {
        expect(info.server).toBe(booking);
        expect(info.name).toBe('search');
        return approval;
      });
      const current = agent(
        toolNamespace({
          name: 'catalog',
          description: 'Synthetic catalog',
          tools,
        }),
        [[{ ...call(), namespace: 'catalog' }]],
      ).clone({
        mcpConfig: { toolNeedsApproval: policy },
      });
      const result = await execute(current, 'synthetic lookup', false);
      if (approval) {
        expect(result.interruptions).toHaveLength(1);
        expect(booking.callTool).not.toHaveBeenCalled();
        const restored = await RunState.fromString(
          current,
          result.state.toString(),
        );
        restored.approve(restored.getInterruptions()[0]);
        await execute(current, restored, false);
      } else expect(result.interruptions).toHaveLength(0);
      expect(policy).toHaveBeenCalled();
      expect(booking.callTool).toHaveBeenCalledOnce();
      const [name, , , options] = vi.mocked(booking.callTool).mock.calls[0];
      expect(name).toBe('search');
      expect(
        (options as WithApprovalToolDefinition)?.[APPROVAL_TOOL_DEFINITION],
      ).toEqual(listed);
    },
  );

  it('keeps an explicit rejection through restore without calling the server', async () => {
    const booking = server('prefetched-rejection');
    const current = agent(await getAllMcpTools([booking])).clone({
      mcpConfig: { toolNeedsApproval: true },
    });
    const paused = await execute(current, 'synthetic lookup', true);
    expect(paused.interruptions).toHaveLength(1);
    const state = await RunState.fromString(current, paused.state.toString());
    state.reject(state.getInterruptions()[0], {
      message: 'Synthetic operator rejection',
    });
    const result = await execute(current, state, true);
    expect(booking.callTool).not.toHaveBeenCalled();
    expect(JSON.stringify(result.newItems)).toContain(
      'Synthetic operator rejection',
    );
  });
});
