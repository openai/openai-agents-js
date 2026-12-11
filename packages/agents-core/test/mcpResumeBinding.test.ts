import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  Agent,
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
