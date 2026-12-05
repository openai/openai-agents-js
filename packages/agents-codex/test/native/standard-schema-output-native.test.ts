import type { StandardSchemaWithJSON } from '@openai/agents-core';
import { expect, expectTypeOf, it, vi } from 'vitest';
import {
  Agent,
  AiSdkModel,
  NativeProvider,
  OutputValidationError,
} from '../../src';

type Input = { title: string; note?: string };
type Output = { size: number };

function schema(
  validate: StandardSchemaWithJSON<Input, Output>['~standard']['validate'],
): StandardSchemaWithJSON<Input, Output> {
  return {
    '~standard': {
      version: 1,
      vendor: 'fixture',
      validate,
      jsonSchema: {
        input: () => ({
          type: 'object',
          additionalProperties: false,
          properties: { title: { type: 'string' }, note: { type: 'string' } },
          required: ['title'],
        }),
        output: () => ({
          type: 'object',
          properties: { size: { type: 'number' } },
          required: ['size'],
        }),
      },
    },
  };
}

function fixture(text: string) {
  return new NativeProvider({
    modelBackend: new AiSdkModel({
      specificationVersion: 'v4',
      provider: 'fixture',
      modelId: 'fixture',
      doGenerate(options) {
        expect(options.responseFormat).toMatchObject({
          type: 'json',
          schema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
            required: ['title', 'note'],
            additionalProperties: false,
          },
        });
        return { content: [{ type: 'text', text }], finishReason: 'stop' };
      },
    }),
  });
}

it.each([false, true])(
  'runs the Standard Schema validator on normalized final input once (session=%s)',
  async (session) => {
    const validate = vi.fn((input: unknown) => ({
      value: { size: (input as Input).title.length },
    }));
    await using provider = fixture('{"title":"hello","note":null}');
    const agent = new Agent({
      instructions: 'Answer.',
      model: 'fixture',
      provider,
      outputType: schema(validate),
    });
    const result = session
      ? await (async () => {
          await using owned = await agent.session();
          return await (await owned.submit('begin')).wait();
        })()
      : await agent.run('begin');
    expectTypeOf(result.finalOutput).toEqualTypeOf<Output>();
    expect(result.finalOutput).toEqual({ size: 5 });
    expect(validate).toHaveBeenCalledExactlyOnceWith({ title: 'hello' });
  },
);

it.each([false, true])(
  'rejects invalid and asynchronous output before exposing a result (async=%s)',
  async (asynchronous) => {
    const validate = vi.fn(() =>
      asynchronous
        ? Promise.resolve({ value: { size: 7 } })
        : { issues: [{ message: 'Private validation detail' }] },
    );
    await using provider = fixture('{"title":"invalid","note":null}');
    const agent = new Agent({
      instructions: 'Answer.',
      model: 'fixture',
      provider,
      outputType: schema(validate),
    });
    await expect(agent.run('begin')).rejects.toBeInstanceOf(
      OutputValidationError,
    );
    expect(validate).toHaveBeenCalledOnce();
  },
);
