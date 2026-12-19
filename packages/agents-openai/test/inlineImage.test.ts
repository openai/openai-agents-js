import { Agent, Runner } from '@openai/agents-core';
import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIProvider } from '../src';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGNQSFhAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAKVJgD1zyg4fAAAAAElFTkSuQmCC';

const dataURL = 'data:image/png;base64,' + png;
const official = 'https://api.openai.com/v1';
const custom = 'https://compatible.example/v1';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  { api: 'Chat Completions', useResponses: false },
  { api: 'Responses', useResponses: true },
])('$api user image inputs', ({ useResponses }) => {
  it.each([
    { baseURL: official, injected: false, expected: dataURL },
    {
      baseURL: 'https://eu.api.openai.com/v1',
      injected: false,
      expected: dataURL,
    },
    { baseURL: custom, injected: false, expected: png },
    { baseURL: official, injected: true, expected: png },
  ])(
    'preserves the image contract for $baseURL (injected client: $injected)',
    async ({ baseURL, injected, expected }) => {
      const images = [
        png,
        'https://example.org/photo.jpg',
        dataURL,
        'opaque-token',
        'QUJDREVGR0hJSktM',
        png.slice(0, -1) + '!',
      ];
      let sent: string[] = [];
      vi.stubGlobal('fetch', async (_: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        sent = (body.messages ?? body.input)[0].content.map(
          (part: { image_url: string | { url: string } }) =>
            typeof part.image_url === 'string'
              ? part.image_url
              : part.image_url.url,
        );
        // Unknown strings still reach the provider and preserve its error.
        return Response.json(
          { error: { message: 'Unknown image' } },
          { status: 400 },
        );
      });
      const options = { apiKey: 'test', baseURL };
      const provider = new OpenAIProvider({
        useResponses,
        ...(injected ? { openAIClient: new OpenAI(options) } : options),
      });
      const agent = new Agent({
        name: 'Vision',
        model: await provider.getModel('test'),
      });
      const content = images.map((image) => ({
        type: 'input_image' as const,
        image,
      }));
      const runner = new Runner({ tracingDisabled: true });
      await expect(
        runner.run(agent, [{ role: 'user', content }]),
      ).rejects.toBeInstanceOf(OpenAI.BadRequestError);
      expect(sent).toEqual([expected, ...images.slice(1)]);
      expect(content[0].image).toBe(png);
    },
  );
});
