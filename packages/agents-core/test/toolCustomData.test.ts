import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Agent } from '../src/agent';
import { RunToolCallOutputItem } from '../src/items';
import type { ModelRequest } from '../src/model';
import type { MCPServer, MCPTool } from '../src/mcp';
import { mcpToFunctionTool } from '../src/mcp';
import { run, Runner } from '../src/run';
import { RunContext } from '../src/runContext';
import { RunState } from '../src/runState';
import { applyPatchTool, computerTool, tool } from '../src/tool';
import {
  executeApplyPatchOperations,
  executeComputerActions,
} from '../src/runner/toolExecution';
import * as protocol from '../src/types/protocol';
import { ToolCallError, UserError } from '../src/errors';
import { Usage } from '../src/usage';
import { FakeComputer, FakeEditor, fakeModelMessage } from './stubs';
import { ScriptedModel, functionCall, modelResponse } from '../src/testing';

class RecordingModel extends ScriptedModel {
  get requests(): readonly Readonly<ModelRequest>[] {
    return this.calls.map((call) => call.request);
  }
}

function toolOutputItem(items: unknown[]): RunToolCallOutputItem {
  const item = items.find(
    (candidate) => candidate instanceof RunToolCallOutputItem,
  );
  expect(item).toBeDefined();
  return item as RunToolCallOutputItem;
}

describe('tool output customData', () => {
  it.each([false, true])(
    'copies function tool results only for a configured extractor (configured=%s)',
    async (configured) => {
      const callId = 'call_text';
      const model = new RecordingModel([
        [functionCall('get_text', {}, { callId })],
        [fakeModelMessage('done')],
      ]);
      const blocks = [{ type: 'text', text: 'original' }];
      let extractions = 0;
      const getText = tool({
        name: 'get_text',
        description: 'Return text blocks.',
        parameters: z.object({}),
        execute: () => blocks,
        customDataExtractor: configured
          ? ({ output, rawItem }) => {
              extractions++;
              (output as typeof blocks)[0].text = 'changed by extractor';
              (rawItem.output as protocol.InputText[])[0].text =
                'changed for replay';
              return { label: 'visible' };
            }
          : undefined,
      });
      const agent = new Agent({ name: 'TextAgent', model, tools: [getText] });
      const runner = new Runner({ tracingDisabled: true });
      const clone = vi.spyOn(globalThis, 'structuredClone');
      let copied: unknown[] = [];
      try {
        // The next model turn also copies the raw item for replay.
        runner.on('agent_tool_end', () => {
          copied = clone.mock.calls.map(([value]) => value);
        });
        const result = await runner.run(agent, 'start');
        const item = toolOutputItem(result.newItems);
        expect(copied.includes(blocks)).toBe(configured);
        expect(copied.includes(item.rawItem)).toBe(configured);
        expect(extractions).toBe(configured ? 1 : 0);
        expect(item.customData).toEqual(
          configured ? { label: 'visible' } : undefined,
        );
        expect(item.output).toBe(blocks);
        expect(blocks).toEqual([{ type: 'text', text: 'original' }]);
        const expected = {
          type: 'function_call_result',
          callId,
          output: [{ type: 'input_text', text: 'original' }],
        };
        expect(item.rawItem).toMatchObject(expected);
        const replay = model.requests[1].input;
        expect(replay).toContainEqual(expect.objectContaining(expected));
        expect(JSON.stringify([result.history, replay])).not.toContain(
          'visible',
        );
      } finally {
        clone.mockRestore();
      }
    },
  );

  it('attaches function tool customData without replaying it to the model', async () => {
    const model = new RecordingModel([
      modelResponse({
        output: [
          {
            type: 'function_call',
            name: 'get_data',
            callId: 'call_custom_data',
            status: 'completed',
            arguments: '{"key":"alpha"}',
          },
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const getData = tool({
      name: 'get_data',
      description: 'Get data.',
      parameters: z.object({ key: z.string() }),
      execute: ({ key }) => `tool result for ${key}`,
      customDataExtractor: (context) => {
        (context.rawItem as any).providerData = { leaked: true };
        return {
          callId: context.rawItem.callId,
          output: context.output,
        };
      },
    });
    const agent = new Agent({
      name: 'CustomDataAgent',
      model,
      tools: [getData],
      toolUseBehavior: 'run_llm_again',
    });

    const result = await run(agent, 'start');

    const outputItem = toolOutputItem(result.newItems);
    expect(outputItem.customData).toEqual({
      callId: 'call_custom_data',
      output: 'tool result for alpha',
    });
    expect(outputItem.rawItem.providerData).toBeUndefined();

    const secondInput = model.requests[1].input as protocol.ModelItem[];
    expect(JSON.stringify(secondInput)).not.toContain('customData');
    expect(JSON.stringify(secondInput)).not.toContain('leaked');

    const restored = await RunState.fromString(agent, result.state.toString());
    const restoredOutput = toolOutputItem(restored._generatedItems);
    expect(restoredOutput.customData).toEqual(outputItem.customData);
    expect(JSON.stringify(restored.history)).not.toContain('customData');
  });

  it('rejects non-JSON-compatible customData', async () => {
    const model = new RecordingModel([
      modelResponse({
        output: [
          {
            type: 'function_call',
            name: 'bad_data',
            callId: 'call_bad_data',
            status: 'completed',
            arguments: '{}',
          },
        ],
        usage: new Usage(),
      }),
    ]);
    const badData = tool({
      name: 'bad_data',
      description: 'Return invalid custom data.',
      parameters: z.object({}),
      execute: () => 'ok',
      customDataExtractor: () => ({ bad: BigInt(1) }) as any,
    });
    const agent = new Agent({
      name: 'BadCustomDataAgent',
      model,
      tools: [badData],
    });

    const runPromise = run(agent, 'start');

    await expect(runPromise).rejects.toThrow(ToolCallError);
    await expect(runPromise).rejects.toThrow(
      'customDataExtractor must return JSON-compatible data.',
    );
    await runPromise.catch((error) => {
      expect(error).toBeInstanceOf(ToolCallError);
      expect((error as ToolCallError).error).toBeInstanceOf(UserError);
    });
  });

  it('maps local MCP result metadata to tool output customData', async () => {
    const endpoint = new URL(
      'https://example.test/mcp?token=CUSTOM_QUERY#CUSTOM_FRAGMENT',
    );
    endpoint.username = 'CUSTOM_USER';
    endpoint.password = 'CUSTOM_PASSWORD';
    const rawServerName = `streamable-http: ${endpoint.toString()}`;
    let capturedServerName: string | undefined;
    const model = new RecordingModel([
      modelResponse({
        output: [
          {
            type: 'function_call',
            name: 'meta_tool',
            callId: 'call_mcp_meta',
            status: 'completed',
            arguments: '{}',
          },
        ],
        usage: new Usage(),
      }),
      modelResponse({
        output: [fakeModelMessage('done')],
        usage: new Usage(),
      }),
    ]);
    const server: MCPServer = {
      name: rawServerName,
      cacheToolsList: false,
      customDataExtractor: (context) => {
        capturedServerName = context.serverName;
        return {
          responseMeta: context.resultMeta,
          structuredContent: context.structuredContent,
          isError: context.isError,
          output: context.toolOutput,
        };
      },
      connect: async () => {},
      close: async () => {},
      listTools: async () => [],
      callTool: async () => {
        throw new Error(
          'callTool should not be used when extracting metadata.',
        );
      },
      callToolResult: async () => ({
        content: [{ type: 'text', text: 'mcp result' }],
        _meta: { renderer: { type: 'chart' } },
        structuredContent: { rows: [{ x: 1, y: 2 }] },
        isError: false,
      }),
      invalidateToolsCache: async () => {},
    };
    const mcpTool = mcpToFunctionTool(
      {
        name: 'meta_tool',
        description: 'Returns metadata.',
        inputSchema: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      } satisfies MCPTool,
      server,
      false,
    );
    const agent = new Agent({
      name: 'McpCustomDataAgent',
      model,
      tools: [mcpTool],
      toolUseBehavior: 'run_llm_again',
    });

    const result = await run(agent, 'start');

    const outputItem = toolOutputItem(result.newItems);
    expect(outputItem.customData).toEqual({
      responseMeta: { renderer: { type: 'chart' } },
      structuredContent: { rows: [{ x: 1, y: 2 }] },
      isError: false,
      output: { type: 'text', text: 'mcp result' },
    });
    const modelInput = JSON.stringify(model.requests[1].input);
    expect(modelInput).toContain('mcp result');
    expect(modelInput).not.toContain('rows');
    expect(modelInput).not.toContain('customData');
    expect(capturedServerName).toBe(rawServerName);
    const serializedState = result.state.toString();
    for (const secret of [
      'CUSTOM_USER',
      'CUSTOM_PASSWORD',
      'CUSTOM_QUERY',
      'CUSTOM_FRAGMENT',
    ]) {
      expect(serializedState).not.toContain(secret);
    }
  });

  it('attaches computer tool customData', async () => {
    const computer = computerTool({
      computer: new FakeComputer(),
      customDataExtractor: (context) => ({
        callId: context.toolCall.callId,
        output: context.output,
      }),
    });
    const agent = new Agent({ name: 'ComputerAgent', tools: [computer] });
    const toolCall: protocol.ComputerUseCallItem = {
      type: 'computer_call',
      callId: 'call_computer',
      status: 'completed',
      action: { type: 'screenshot' },
    };

    const [item] = await executeComputerActions(
      agent,
      [{ toolCall, computer }],
      new Runner({ tracingDisabled: true }),
      { _context: new RunContext() },
    );

    expect(item).toBeInstanceOf(RunToolCallOutputItem);
    expect((item as RunToolCallOutputItem).customData).toEqual({
      callId: 'call_computer',
      output: 'data:image/png;base64,img',
    });
  });

  it('attaches apply_patch tool customData', async () => {
    const patchTool = applyPatchTool({
      editor: new FakeEditor(),
      customDataExtractor: (context) => {
        (context.rawItem as any).status = 'failed';
        return {
          status: context.status,
          path: context.operation.path,
        };
      },
    });
    const agent = new Agent({ name: 'PatchAgent', tools: [patchTool] });
    const toolCall: protocol.ApplyPatchCallItem = {
      type: 'apply_patch_call',
      callId: 'call_patch',
      status: 'completed',
      operation: {
        type: 'create_file',
        path: 'tasks.md',
        diff: '+hello\n',
      },
    };

    const [item] = await executeApplyPatchOperations(
      agent,
      [{ toolCall, applyPatch: patchTool }],
      new Runner({ tracingDisabled: true }),
      new RunContext(),
    );

    expect(item).toBeInstanceOf(RunToolCallOutputItem);
    expect((item as RunToolCallOutputItem).customData).toEqual({
      status: 'completed',
      path: 'tasks.md',
    });
    expect(
      (
        (item as RunToolCallOutputItem)
          .rawItem as protocol.ApplyPatchCallResultItem
      ).status,
    ).toBe('completed');
  });
});
