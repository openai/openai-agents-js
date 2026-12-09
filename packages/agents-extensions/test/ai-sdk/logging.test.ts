import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  withTrace,
  type ModelRequest,
  type ModelResponse,
} from '@openai/agents';
import { AiSdkModel } from '../../src/ai-sdk/index';
import { stubModel } from './fixtures';

const debug = vi.hoisted(() => vi.fn());
vi.mock(import('@openai/agents'), async (original) => {
  const sdk = await original();
  return {
    ...sdk,
    getLogger: (namespace?: string) =>
      Object.assign(sdk.getLogger(namespace), { debug }),
  };
});

const historySecret = 'private-lookup-result';
const argumentSecret = 'private-lookup-argument';
const args = JSON.stringify({ query: argumentSecret });
const request = {
  input: [
    {
      type: 'function_call',
      callId: 'prior',
      name: 'lookup',
      arguments: '{}',
      status: 'completed',
    },
    {
      type: 'function_call_result',
      callId: 'prior',
      name: 'lookup',
      output: historySecret,
      status: 'completed',
    },
  ],
  tools: [
    {
      type: 'function',
      name: 'lookup',
      description: 'Lookup',
      parameters: {
        type: 'object',
        required: [],
        additionalProperties: false,
        properties: { query: { type: 'string' } },
      },
      strict: false,
    },
  ],
  handoffs: [],
  modelSettings: {},
  outputType: 'text',
  tracing: false,
} satisfies ModelRequest;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(['generate', 'stream'])('%s provider logging', (mode) => {
  it.each([
    [true, false],
    [false, true],
    [true, true],
    [false, false],
  ])('suppresses model=%s tool=%s', async (modelFlag, toolFlag) => {
    vi.stubEnv('OPENAI_AGENTS_DONT_LOG_MODEL_DATA', String(modelFlag));
    vi.stubEnv('OPENAI_AGENTS_DONT_LOG_TOOL_DATA', String(toolFlag));

    debug.mockClear();
    const part = {
      type: 'tool-call',
      toolName: 'lookup',
      toolCallId: 'next',
      input: args,
    };
    const finish = {
      finishReason: 'tool-calls',
      usage: { inputTokens: 1, outputTokens: 1 },
    };
    const model = new AiSdkModel(
      stubModel({
        async doGenerate() {
          return { content: [part], ...finish, warnings: [] } as any;
        },
        async doStream() {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(part);
                controller.enqueue({ type: 'finish', ...finish });
                controller.close();
              },
            }),
          } as any;
        },
      }),
    );
    let output: ModelResponse['output'] | undefined;
    if (mode === 'generate') {
      output = (await withTrace('test', () => model.getResponse(request)))
        .output;
    } else {
      for await (const event of model.getStreamedResponse(request)) {
        if (event.type === 'response_done') {
          output = event.response.output;
        }
      }
    }
    expect(output?.[0]).toMatchObject({
      type: 'function_call',
      arguments: args,
    });
    if (modelFlag || toolFlag) {
      expect(debug.mock.calls).toEqual(
        mode === 'generate'
          ? [['Request sent'], ['Response ready']]
          : [['Request received (streamed)'], ['Response ready (streamed)']],
      );
    }
    const logs = JSON.stringify(debug.mock.calls);
    for (const secret of [historySecret, argumentSecret]) {
      expect(logs.includes(secret), secret).toBe(!modelFlag && !toolFlag);
    }
  });
});
