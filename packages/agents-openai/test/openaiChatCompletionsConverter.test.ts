import { describe, test, expect, vi } from 'vitest';
import {
  convertToolChoice,
  extractAllAssistantContent,
  extractAllUserContent,
  getCompatibleToolChoice,
  itemsToMessages,
  toolToOpenAI,
  convertHandoffTool,
} from '../src/openaiChatCompletionsConverter';
import { protocol, UserError } from '@openai/agents-core';
import type {
  SerializedFunctionTool,
  SerializedHandoff,
  SerializedTool,
} from '@openai/agents-core/model';
import logger from '../src/logger';

/**
 * Tests around the helpers converting internal protocol structures to the
 * shapes expected by OpenAI's Chat Completions API.
 */
describe('itemsToMessages', () => {
  test('rejects Responses compaction history before conversion', () => {
    const compaction: protocol.CompactionItem = {
      type: 'compaction',
      id: 'cmp_1',
      encrypted_content: 'ciphertext',
    };

    expect(() => itemsToMessages([compaction])).toThrowError(
      new UserError(
        'Compaction items are not supported for chat completions. Please use the Responses API when working with compaction.',
      ),
    );
  });

  test('pairs a final file search even when results were omitted', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'hosted_tool_call',
        id: 'call1',
        name: 'file_search_call',
        status: 'completed',
        providerData: { queries: ['foo'] },
      },
    ];

    const messages = itemsToMessages(items);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('assistant');
    expect(messages[0]).toHaveProperty('tool_calls');
    const call = (messages[0] as any).tool_calls[0];
    expect(call.id).toBe('call1');
    expect(call.function.name).toBe('file_search_call');
    const args = JSON.parse(call.function.arguments);
    expect(args.queries).toEqual(['foo']);
    expect(args.status).toBe('completed');
    expect(messages[1]).toEqual({
      role: 'tool',
      tool_call_id: 'call1',
      content: '[tool output omitted]',
    });
  });
});

describe('convertToolChoice', () => {
  test('handles undefined and explicit defaults', () => {
    expect(convertToolChoice(undefined)).toBe(undefined);
    expect(convertToolChoice('auto')).toBe('auto');
    expect(convertToolChoice('required')).toBe('required');
    expect(convertToolChoice('none')).toBe('none');
  });

  test('custom name resolves to function choice', () => {
    expect(convertToolChoice('myFunc')).toEqual({
      type: 'function',
      function: { name: 'myFunc' },
    });
  });

  test('getCompatibleToolChoice rejects impossible choices', () => {
    expect(() => getCompatibleToolChoice('required', [])).toThrow(
      /requires at least one available tool/,
    );
    expect(() =>
      getCompatibleToolChoice('missing', [
        {
          type: 'function',
          function: {
            name: 'available',
            description: 'Available tool',
            parameters: { type: 'object', properties: {}, required: [] },
          },
        },
      ]),
    ).toThrow(/does not match any available tool or handoff/);
  });
});

describe('content extraction helpers', () => {
  test('extractAllUserContent converts supported entries', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      { type: 'input_text', text: 'u1', providerData: { a: 1 } },
      {
        type: 'input_image',
        image: 'http://img',
        providerData: { image_url: { detail: 'auto' } },
      },
      {
        type: 'audio',
        audio: 'abc',
        providerData: { input_audio: { format: 'mp3', foo: 'bar' } },
      },
    ];
    const converted = extractAllUserContent(userContent);
    expect(converted).toEqual([
      { type: 'text', text: 'u1', a: 1 },
      { type: 'image_url', image_url: { url: 'http://img', detail: 'auto' } },
      {
        type: 'input_audio',
        input_audio: { data: 'abc', format: 'mp3', foo: 'bar' },
      },
    ]);
  });

  test('extractAllUserContent honors top-level input_image detail', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_image',
        image: 'http://img',
        detail: 'low',
      },
    ];
    const converted = extractAllUserContent(userContent);
    expect(converted).toEqual([
      { type: 'image_url', image_url: { url: 'http://img', detail: 'low' } },
    ]);
  });

  test('extractAllUserContent preserves prompt-cache breakpoints', () => {
    const promptCacheBreakpoint = { mode: 'explicit' } as const;
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_text',
        text: 'one',
        promptCacheBreakpoint,
      },
      {
        type: 'input_image',
        image: 'http://img',
        promptCacheBreakpoint,
      },
      {
        type: 'input_file',
        file: 'data:text/plain;base64,SGVsbG8=',
        filename: 'hello.txt',
        promptCacheBreakpoint,
      },
      {
        type: 'audio',
        audio: 'AAA=',
        format: 'wav',
        promptCacheBreakpoint,
      },
    ];

    expect(extractAllUserContent(userContent)).toEqual([
      {
        type: 'text',
        text: 'one',
        prompt_cache_breakpoint: promptCacheBreakpoint,
      },
      {
        type: 'image_url',
        image_url: { url: 'http://img' },
        prompt_cache_breakpoint: promptCacheBreakpoint,
      },
      {
        type: 'file',
        file: {
          file_data: 'data:text/plain;base64,SGVsbG8=',
          filename: 'hello.txt',
        },
        prompt_cache_breakpoint: promptCacheBreakpoint,
      },
      {
        type: 'input_audio',
        input_audio: { data: 'AAA=', format: 'wav' },
        prompt_cache_breakpoint: promptCacheBreakpoint,
      },
    ]);
  });

  test('extractAllUserContent preserves extras but ignores reserved providerData fields', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_text',
        text: 'u1',
        providerData: {
          type: 'override_type',
          text: 'override_text',
          extraText: true,
        },
      },
      {
        type: 'input_image',
        image: 'http://img',
        providerData: {
          type: 'override_image',
          image_url: { url: 'http://override', detail: 'high' },
          extraImage: true,
        },
      },
      {
        type: 'audio',
        audio: 'abc',
        format: 'wav',
        providerData: {
          type: 'override_audio',
          input_audio: { data: 'override', format: 'mp3', foo: 'bar' },
          extraAudio: true,
        },
      },
    ];

    expect(extractAllUserContent(userContent)).toEqual([
      {
        type: 'text',
        text: 'u1',
        extraText: true,
      },
      {
        type: 'image_url',
        image_url: { url: 'http://img', detail: 'high' },
        extraImage: true,
      },
      {
        type: 'input_audio',
        input_audio: { data: 'abc', format: 'wav', foo: 'bar' },
        extraAudio: true,
      },
    ]);
  });

  test('extractAllUserContent preserves extras but ignores reserved providerData fields', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_text',
        text: 'u1',
        providerData: {
          type: 'override_type',
          text: 'override_text',
          extraText: true,
        },
      },
      {
        type: 'input_image',
        image: 'http://img',
        providerData: {
          type: 'override_image',
          image_url: { url: 'http://override', detail: 'high' },
          extraImage: true,
        },
      },
      {
        type: 'audio',
        audio: 'abc',
        providerData: {
          type: 'override_audio',
          input_audio: { data: 'override', format: 'wav', foo: 'bar' },
          extraAudio: true,
        },
      },
    ];

    expect(extractAllUserContent(userContent)).toEqual([
      {
        type: 'text',
        text: 'u1',
        extraText: true,
      },
      {
        type: 'image_url',
        image_url: { url: 'http://img', detail: 'high' },
        extraImage: true,
      },
      {
        type: 'input_audio',
        input_audio: { data: 'abc', format: 'wav', foo: 'bar' },
        extraAudio: true,
      },
    ]);
  });

  test('extractAllUserContent throws on unknown entry', () => {
    const bad: any = [{ type: 'bad' }];
    expect(() => extractAllUserContent(bad)).toThrow();
  });

  test('extractAllUserContent converts input_file with data URL', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_file',
        file: 'data:application/pdf;base64,JVBER...',
        filename: 'document.pdf',
      },
    ];
    const converted = extractAllUserContent(userContent);
    expect(converted).toEqual([
      {
        type: 'file',
        file: {
          file_data: 'data:application/pdf;base64,JVBER...',
          filename: 'document.pdf',
        },
      },
    ]);
  });

  test('extractAllUserContent throws on https URL (not supported in Chat Completions)', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_file',
        file: 'https://example.com/document.pdf',
      },
    ];
    expect(() => extractAllUserContent(userContent)).toThrow(
      /Chat Completions only supports data URLs/,
    );
  });

  test('extractAllUserContent converts input_file with file ID object', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_file',
        file: { id: 'file-abc123' },
      },
    ];
    const converted = extractAllUserContent(userContent);
    expect(converted).toEqual([
      {
        type: 'file',
        file: {
          file_id: 'file-abc123',
        },
      },
    ]);
  });

  test('extractAllUserContent throws on file URL object (not supported in Chat Completions)', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_file',
        file: { url: 'https://example.com/document.pdf' },
      },
    ];
    expect(() => extractAllUserContent(userContent)).toThrow(
      /requires a data URL or file ID/,
    );
  });

  test('extractAllUserContent throws on audio file IDs', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'audio',
        audio: { id: 'file-audio' },
      },
    ];
    expect(() => extractAllUserContent(userContent)).toThrow(
      /only supports inline audio data/i,
    );
  });

  test('extractAllUserContent throws when audio format is missing', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'audio',
        audio: 'abc',
      },
    ];
    expect(() => extractAllUserContent(userContent)).toThrow(
      /requires format "wav" or "mp3"/i,
    );
  });

  test('extractAllUserContent gets filename from providerData', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_file',
        file: 'data:application/pdf;base64,JVBER...',
        providerData: {
          filename: 'from-provider.pdf',
        },
      },
    ];
    const converted = extractAllUserContent(userContent);
    expect(converted).toEqual([
      {
        type: 'file',
        file: {
          file_data: 'data:application/pdf;base64,JVBER...',
          filename: 'from-provider.pdf',
        },
      },
    ]);
  });

  test('extractAllUserContent prefers content filename over providerData', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_file',
        file: 'data:application/pdf;base64,JVBER...',
        filename: 'content-filename.pdf',
        providerData: {
          filename: 'from-provider.pdf',
        },
      },
    ];
    const converted = extractAllUserContent(userContent);
    expect(converted).toEqual([
      {
        type: 'file',
        file: {
          file_data: 'data:application/pdf;base64,JVBER...',
          filename: 'content-filename.pdf',
        },
      },
    ]);
  });

  test('extractAllUserContent throws on unsupported file string format', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_file',
        file: 'not-a-valid-url-or-data',
      },
    ];
    expect(() => extractAllUserContent(userContent)).toThrow(
      /use an object with the id property/,
    );
  });

  test('extractAllUserContent throws when file is missing', () => {
    const userContent: protocol.UserMessageItem['content'] = [
      {
        type: 'input_file',
      },
    ];
    expect(() => extractAllUserContent(userContent)).toThrow(
      /requires a data URL or file ID/,
    );
  });

  test('extractAllAssistantContent converts supported entries and ignores images/audio', () => {
    const assistantContent: protocol.AssistantMessageItem['content'] = [
      { type: 'output_text', text: 'hi', providerData: { b: 2 } },
      { type: 'refusal', refusal: 'no', providerData: { c: 3 } },
      { type: 'image', image: 'ignored', providerData: { id: 'x' } },
      { type: 'audio', audio: 'ignored', providerData: { id: 'y' } },
    ];
    const converted = extractAllAssistantContent(assistantContent);
    expect(converted).toEqual([
      { type: 'text', text: 'hi', b: 2 },
      { type: 'refusal', refusal: 'no', c: 3 },
    ]);
  });

  test('extractAllAssistantContent throws on unknown entry', () => {
    const bad: any = [{ type: 'bad' }];
    expect(() => extractAllAssistantContent(bad)).toThrow();
  });
});

describe('itemsToMessages', () => {
  test('string input becomes user message', () => {
    expect(itemsToMessages('hello')).toEqual([
      { role: 'user', content: 'hello' },
    ]);
  });

  test('converts user and assistant messages with content', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'hi' },
          { type: 'input_image', image: 'http://img' },
        ],
      } as protocol.UserMessageItem,
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'there' },
          { type: 'image', image: 'ignored' },
        ],
      } as protocol.AssistantMessageItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image_url', image_url: { url: 'http://img' } },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'there' }] },
    ]);
  });

  test.each(['commentary', 'final_answer'] as const)(
    'warns before dropping unsupported assistant phase "%s"',
    (phase) => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const items: protocol.ModelItem[] = [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          phase,
          content: [{ type: 'output_text', text: 'assistant reply' }],
        },
      ];

      try {
        expect(itemsToMessages(items)).toEqual([
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'assistant reply' }],
          },
        ]);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Assistant message phase is not supported'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  test('rejects unsupported assistant phases in strict validation mode', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'assistant reply' }],
      },
    ];

    expect(() =>
      itemsToMessages(items, { strictFeatureValidation: true }),
    ).toThrow(UserError);
    expect(() =>
      itemsToMessages(items, { strictFeatureValidation: true }),
    ).toThrow('Use the Responses API to preserve assistant message phases.');
  });

  test('detects and removes assistant phases stored in legacy providerData', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const items: protocol.ModelItem[] = [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'assistant reply' }],
        providerData: { phase: 'commentary', custom: 'keep' },
      },
    ];

    try {
      expect(itemsToMessages(items)).toEqual([
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'assistant reply' }],
          custom: 'keep',
        },
      ]);
      expect(warnSpy).toHaveBeenCalledOnce();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('rejects invalid assistant phases in Chat Completions conversion', () => {
    const items = [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        phase: 'invalid',
        content: [{ type: 'output_text', text: 'assistant reply' }],
      },
    ] as any;

    expect(() => itemsToMessages(items)).toThrow(
      'Invalid assistant message phase: "invalid". Expected "commentary" or "final_answer".',
    );
  });

  test('does not forward assistant-only phase metadata on other message roles', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'message',
        role: 'system',
        content: 'instructions',
        providerData: { phase: 'commentary', custom: 'keep-system' },
      },
      {
        type: 'message',
        role: 'user',
        content: 'input',
        providerData: { phase: 'final_answer', custom: 'keep-user' },
      },
    ];

    expect(itemsToMessages(items)).toEqual([
      { role: 'system', content: 'instructions', custom: 'keep-system' },
      { role: 'user', content: 'input', custom: 'keep-user' },
    ]);
  });

  test('handles function call and result path', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'in_progress',
      } as protocol.FunctionCallItem,
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        output: { type: 'text', text: 'res' },
      } as protocol.FunctionCallResultItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call1',
            type: 'function',
            function: { name: 'f', arguments: '{}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call1', content: 'res' },
    ]);
  });

  test('converges streamed and non-streamed assistant tool turn ordering', () => {
    const reasoning = {
      type: 'reasoning',
      content: [],
      rawContent: [{ type: 'reasoning_text', text: 'why' }],
    } as protocol.ReasoningItem;
    const assistantMessage = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [
        {
          type: 'output_text',
          text: 'Let me calculate.',
          providerData: { type: 'ignored', text: 'ignored', textExtra: true },
        },
        {
          type: 'refusal',
          refusal: 'I cannot explain private reasoning.',
          providerData: {
            type: 'ignored',
            refusal: 'ignored',
            refusalExtra: true,
          },
        },
        {
          type: 'audio',
          audio: 'encoded-audio',
          providerData: { id: 'audio_1' },
        },
      ],
      providerData: {
        role: 'tool',
        content: 'ignored',
        tool_calls: [{ id: 'ignored' }],
        audio: { id: 'ignored' },
        messageExtra: true,
        sharedExtra: 'message',
      },
    } as protocol.AssistantMessageItem;
    const firstCall = {
      type: 'function_call',
      id: '1',
      callId: 'call1',
      name: 'first',
      arguments: '{"value":1}',
      status: 'completed',
      providerData: {
        role: 'tool',
        content: 'ignored',
        tool_calls: [{ id: 'ignored' }],
        audio: { id: 'ignored' },
        callExtra: true,
        sharedExtra: 'call',
      },
    } as protocol.FunctionCallItem;
    const secondCall = {
      type: 'function_call',
      id: '2',
      callId: 'call2',
      name: 'second',
      arguments: '{"value":2}',
      status: 'completed',
    } as protocol.FunctionCallItem;
    const results: protocol.FunctionCallResultItem[] = [
      {
        type: 'function_call_result',
        id: '3',
        callId: 'call1',
        name: 'first',
        status: 'completed',
        output: 'one',
      },
      {
        type: 'function_call_result',
        id: '4',
        callId: 'call2',
        name: 'second',
        status: 'completed',
        output: 'two',
      },
    ];

    const streamed = itemsToMessages([
      reasoning,
      firstCall,
      secondCall,
      assistantMessage,
      ...results,
    ]);
    const nonStreamed = itemsToMessages([
      reasoning,
      assistantMessage,
      firstCall,
      secondCall,
      ...results,
    ]);

    expect(streamed).toEqual(nonStreamed);
    expect(streamed).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me calculate.', textExtra: true },
          {
            type: 'refusal',
            refusal: 'I cannot explain private reasoning.',
            refusalExtra: true,
          },
        ],
        reasoning: 'why',
        audio: { id: 'audio_1' },
        messageExtra: true,
        tool_calls: [
          {
            id: 'call1',
            type: 'function',
            function: { name: 'first', arguments: '{"value":1}' },
            callExtra: true,
            sharedExtra: 'call',
          },
          {
            id: 'call2',
            type: 'function',
            function: { name: 'second', arguments: '{"value":2}' },
          },
        ],
        callExtra: true,
        sharedExtra: 'call',
      },
      { role: 'tool', tool_call_id: 'call1', content: 'one' },
      { role: 'tool', tool_call_id: 'call2', content: 'two' },
    ]);
  });

  test('keeps an assistant message after a completed tool turn separate', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'completed',
      } as protocol.FunctionCallItem,
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Calling the tool.' }],
      } as protocol.AssistantMessageItem,
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: 'result',
      } as protocol.FunctionCallResultItem,
      {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done.' }],
      } as protocol.AssistantMessageItem,
    ];

    expect(itemsToMessages(items)).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Calling the tool.' }],
        tool_calls: [
          {
            id: 'call1',
            type: 'function',
            function: { name: 'f', arguments: '{}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call1', content: 'result' },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ]);
  });

  test('keeps a later reasoning tool turn separate from prior assistant content', () => {
    const items: protocol.ModelItem[] = [
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Earlier answer.' }],
      } as protocol.AssistantMessageItem,
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'new reasoning' }],
      } as protocol.ReasoningItem,
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'completed',
      } as protocol.FunctionCallItem,
    ];

    expect(itemsToMessages(items)).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Earlier answer.' }],
      },
      {
        role: 'assistant',
        content: null,
        reasoning: 'new reasoning',
        tool_calls: [
          {
            id: 'call1',
            type: 'function',
            function: { name: 'f', arguments: '{}' },
          },
        ],
      },
    ]);
  });

  test('keeps strict assistant phase validation with pending tool calls', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'completed',
      } as protocol.FunctionCallItem,
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Calling the tool.' }],
      } as protocol.AssistantMessageItem,
    ];

    expect(() =>
      itemsToMessages(items, { strictFeatureValidation: true }),
    ).toThrow('Use the Responses API to preserve assistant message phases.');
  });

  test('uses placeholder for empty structured function output by default', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: [],
      } as protocol.FunctionCallResultItem,
    ];

    expect(itemsToMessages(items)).toEqual([
      {
        role: 'tool',
        tool_call_id: 'call1',
        content: '[tool output omitted]',
      },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Replacing the tool output with a placeholder'),
    );
    warnSpy.mockRestore();
  });

  test('uses placeholder for non-text-only structured function output by default', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: [
          {
            type: 'input_image',
            image: 'https://example.com/image.png',
          },
        ],
      } as protocol.FunctionCallResultItem,
    ];

    expect(itemsToMessages(items)).toEqual([
      {
        role: 'tool',
        tool_call_id: 'call1',
        content: '[tool output omitted]',
      },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Replacing the tool output with a placeholder'),
    );
    warnSpy.mockRestore();
  });

  test('keeps text from mixed structured function output by default', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: [
          {
            type: 'input_text',
            text: 'visible',
          },
          {
            type: 'input_image',
            image: 'https://example.com/image.png',
          },
        ],
      } as protocol.FunctionCallResultItem,
    ];

    expect(itemsToMessages(items)).toEqual([
      {
        role: 'tool',
        tool_call_id: 'call1',
        content: 'visible',
      },
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  test('keeps explicit empty text from structured function output', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: [
          {
            type: 'input_text',
            text: '',
          },
        ],
      } as protocol.FunctionCallResultItem,
    ];

    expect(itemsToMessages(items)).toEqual([
      {
        role: 'tool',
        tool_call_id: 'call1',
        content: '',
      },
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  test('throws for empty structured function output in strict mode', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: [],
      } as protocol.FunctionCallResultItem,
    ];

    expect(() =>
      itemsToMessages(items, { strictFeatureValidation: true }),
    ).toThrow(/cannot be empty or contain only non-text content/);
  });

  test('throws for non-text-only structured function output in strict mode', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: [
          {
            type: 'input_image',
            image: 'https://example.com/image.png',
          },
        ],
      } as protocol.FunctionCallResultItem,
    ];

    expect(() =>
      itemsToMessages(items, { strictFeatureValidation: true }),
    ).toThrow(/cannot be empty or contain only non-text content/);
  });

  test('throws for mixed structured function output in strict mode', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: [
          {
            type: 'input_text',
            text: 'visible',
          },
          {
            type: 'input_image',
            image: 'https://example.com/image.png',
          },
        ],
      } as protocol.FunctionCallResultItem,
    ];

    expect(() =>
      itemsToMessages(items, { strictFeatureValidation: true }),
    ).toThrow(/Only text tool outputs are supported for chat completions/);
  });

  test('rejects namespaced function call history', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'lookup_account',
        namespace: 'crm',
        arguments: '{}',
        status: 'in_progress',
      } as protocol.FunctionCallItem,
    ];

    expect(() => itemsToMessages(items)).toThrow(
      /Namespaced function call history is not supported for chat completions/,
    );
  });

  test('rejects dotted function call names without namespace metadata', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'crm.lookup_account',
        arguments: '{}',
        status: 'in_progress',
      } as protocol.FunctionCallItem,
    ];

    expect(() => itemsToMessages(items)).toThrow(
      /Namespaced function call history is not supported for chat completions/,
    );
  });

  test('rejects self-namespaced function call history', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'get_shipping_eta',
        namespace: 'get_shipping_eta',
        arguments: '{}',
        status: 'completed',
      } as protocol.FunctionCallItem,
      {
        type: 'function_call_result',
        callId: 'call1',
        output: 'tomorrow',
      } as protocol.FunctionCallResultItem,
    ];

    expect(() => itemsToMessages(items)).toThrow(
      /Namespaced function call history is not supported for chat completions/,
    );
  });

  test('fills only missing search replies in a mixed tool turn', () => {
    const search: protocol.HostedToolCallItem = {
      type: 'hosted_tool_call',
      name: 'file_search_call',
      status: 'completed',
      providerData: { queries: ['foo'], results: null },
    };
    const messages = itemsToMessages([
      { ...search, id: 'fs_1' },
      { ...search, id: 'fs_2' },
      {
        type: 'function_call',
        callId: 'call_1',
        name: 'lookup',
        arguments: '{}',
        status: 'completed',
      },
      {
        type: 'function_call_result',
        callId: 'fs_1',
        name: 'file_search_call',
        status: 'completed',
        output: 'Summary',
      },
      {
        type: 'function_call_result',
        callId: 'call_1',
        name: 'lookup',
        status: 'completed',
        output: 'Match',
      },
      { role: 'user', content: 'Next' },
    ]);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      tool_calls: [{ id: 'fs_1' }, { id: 'fs_2' }, { id: 'call_1' }],
    });
    expect(messages.slice(1)).toEqual([
      { role: 'tool', tool_call_id: 'fs_1', content: 'Summary' },
      { role: 'tool', tool_call_id: 'fs_2', content: '[tool output omitted]' },
      { role: 'tool', tool_call_id: 'call_1', content: 'Match' },
      { role: 'user', content: 'Next' },
    ]);
  });

  test('rejects other hosted tool calls', () => {
    const bad: protocol.ModelItem[] = [
      {
        type: 'hosted_tool_call',
        id: 'call1',
        name: 'web_search_call',
        status: 'completed',
      },
    ];
    expect(() => itemsToMessages(bad)).toThrow(UserError);
  });

  test('includes explicit null content for assistant tool calls', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'in_progress',
      } as protocol.FunctionCallItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toHaveLength(1);
    const toolMsg = msgs[0] as any;
    expect(toolMsg.role).toBe('assistant');
    expect(toolMsg).toHaveProperty('content', null);
  });

  test('converts reasoning items into assistant reasoning', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'why' }],
      } as protocol.ReasoningItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      {
        role: 'assistant',
        content: null,
        reasoning: 'why',
      },
    ]);
  });

  test('keeps reasoning on the assistant message it belongs to', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'why' }],
      } as protocol.ReasoningItem,
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'hello' }],
      } as protocol.AssistantMessageItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        reasoning: 'why',
      },
    ]);
  });

  test('drops an empty reasoning item instead of emitting an empty assistant turn', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'reasoning',
        content: [],
        rawContent: [],
      } as protocol.ReasoningItem,
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'hello' }],
      } as protocol.AssistantMessageItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
      },
    ]);
  });

  test('keeps reasoning with the tool call message when a tool call follows', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'why' }],
      } as protocol.ReasoningItem,
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'completed',
      } as protocol.FunctionCallItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      {
        role: 'assistant',
        content: null,
        reasoning: 'why',
        tool_calls: [
          {
            id: 'call1',
            type: 'function',
            function: { name: 'f', arguments: '{}' },
          },
        ],
      },
    ]);
  });

  test('does not attach reasoning to a following user message', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'why' }],
      } as protocol.ReasoningItem,
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
      } as protocol.UserMessageItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      { role: 'assistant', content: null, reasoning: 'why' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ]);
  });

  test('does not steal reasoning from a previous assistant message', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'first' }],
      } as protocol.ReasoningItem,
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'one' }],
      } as protocol.AssistantMessageItem,
      {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'two' }],
      } as protocol.AssistantMessageItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'one' }],
        reasoning: 'first',
      },
      { role: 'assistant', content: [{ type: 'text', text: 'two' }] },
    ]);
  });

  test('does not carry reasoning across an unknown provider item', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: 'why' }],
      } as protocol.ReasoningItem,
      {
        type: 'unknown',
        providerData: { role: 'assistant', content: 'provider specific' },
      } as unknown as protocol.ModelItem,
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'hello' }],
      } as protocol.AssistantMessageItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toEqual([
      { role: 'assistant', content: null, reasoning: 'why' },
      { role: 'assistant', content: 'provider specific' },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    ]);
  });

  test('keeps an unknown provider item in history order', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'completed',
      } as protocol.FunctionCallItem,
      {
        type: 'unknown',
        providerData: { role: 'assistant', content: 'provider specific' },
      } as unknown as protocol.ModelItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs.map((m) => (m as any).content)).toEqual([
      null,
      'provider specific',
    ]);
  });

  test('does not accumulate contentless assistant messages across turns', () => {
    // Replayed history from a provider that returns reasoning on the assistant
    // message grows by one reasoning item per turn. Each one used to add its own
    // assistant message with no content and no tool calls.
    const items: protocol.ModelItem[] = [];
    for (const turn of [1, 2, 3, 4, 5]) {
      items.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `question ${turn}` }],
      } as protocol.UserMessageItem);
      items.push({
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text: `reasoning ${turn}` }],
      } as protocol.ReasoningItem);
      items.push({
        id: `msg_${turn}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: `answer ${turn}` }],
      } as protocol.AssistantMessageItem);
    }

    const msgs = itemsToMessages(items);
    const assistantMessages = msgs.filter((m) => m.role === 'assistant');

    expect(assistantMessages).toHaveLength(5);
    expect(
      assistantMessages.filter(
        (m) => m.content === null && !(m as any).tool_calls,
      ),
    ).toHaveLength(0);
    expect(assistantMessages.map((m) => (m as any).reasoning)).toEqual([
      'reasoning 1',
      'reasoning 2',
      'reasoning 3',
      'reasoning 4',
      'reasoning 5',
    ]);
  });

  test('propagates providerData from function_call to assistant message', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'myFunc',
        arguments: '{"x":1}',
        status: 'in_progress',
        providerData: { custom_field: 'value', another: 123 },
      } as protocol.FunctionCallItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe('assistant');
    expect((msgs[0] as any).custom_field).toBe('value');
    expect((msgs[0] as any).another).toBe(123);
  });

  test('propagates providerData from function_call_result to tool message', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'completed',
      } as protocol.FunctionCallItem,
      {
        type: 'function_call_result',
        id: '2',
        callId: 'call1',
        name: 'f',
        status: 'completed',
        output: 'result',
        providerData: { extra: 'data' },
      } as protocol.FunctionCallResultItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toHaveLength(2);
    expect((msgs[1] as any).extra).toBe('data');
  });

  test('handles function_call without providerData gracefully', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'in_progress',
      } as protocol.FunctionCallItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe('assistant');
    expect((msgs[0] as any).tool_calls).toHaveLength(1);
  });

  test('merges providerData from multiple function_calls into single assistant message', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f1',
        arguments: '{}',
        status: 'in_progress',
        providerData: { from_first: true },
      } as protocol.FunctionCallItem,
      {
        type: 'function_call',
        id: '2',
        callId: 'call2',
        name: 'f2',
        arguments: '{}',
        status: 'in_progress',
        providerData: { from_second: true },
      } as protocol.FunctionCallItem,
    ];
    const msgs = itemsToMessages(items);
    expect(msgs).toHaveLength(1);
    expect((msgs[0] as any).tool_calls).toHaveLength(2);
    expect((msgs[0] as any).from_first).toBe(true);
    expect((msgs[0] as any).from_second).toBe(true);
  });

  test('preserves extra providerData without letting it overwrite canonical envelopes', () => {
    const items: protocol.ModelItem[] = [
      {
        type: 'message',
        role: 'user',
        content: 'keep-user',
        providerData: {
          role: 'assistant',
          content: 'override-user',
          customUser: true,
        },
      } as protocol.UserMessageItem,
      {
        type: 'function_call',
        id: '1',
        callId: 'call1',
        name: 'f',
        arguments: '{}',
        status: 'completed',
        providerData: {
          role: 'tool',
          content: 'override-assistant',
          tool_calls: [{ id: 'override' }],
          type: 'function',
          function: {
            name: 'override_name',
            arguments: '{"override":true}',
            extraNested: true,
          },
          customAssistant: true,
        },
      } as protocol.FunctionCallItem,
      {
        type: 'function_call_result',
        id: '2',
        name: 'f',
        callId: 'call1',
        status: 'completed',
        output: 'result',
        providerData: {
          role: 'assistant',
          tool_call_id: 'override-call',
          content: 'override-tool',
          extraTool: true,
        },
      } as protocol.FunctionCallResultItem,
    ];

    expect(itemsToMessages(items)).toEqual([
      {
        role: 'user',
        content: 'keep-user',
        customUser: true,
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call1',
            type: 'function',
            function: {
              name: 'f',
              arguments: '{}',
              extraNested: true,
            },
            customAssistant: true,
          },
        ],
        customAssistant: true,
      },
      {
        role: 'tool',
        tool_call_id: 'call1',
        content: 'result',
        extraTool: true,
      },
    ]);
  });
});

describe('tool helpers', () => {
  test('itemsToMessages rejects Programmatic Tool Calling history', () => {
    expect(() =>
      itemsToMessages([
        {
          type: 'program',
          id: 'prog_1',
          callId: 'call_prog_1',
          code: 'text("ok")',
          fingerprint: 'fp_1',
        },
      ]),
    ).toThrow(/Programmatic Tool Calling history is not supported/);
  });

  test('toolToOpenAI rejects non-function tools', () => {
    const tool: SerializedTool = {
      type: 'hosted_tool',
      name: 'file_search',
      providerData: { type: 'file_search', vector_store_ids: ['vs_1'] },
    };
    expect(() => toolToOpenAI(tool)).toThrow();
  });

  test('toolToOpenAI maps function tool correctly', () => {
    const tool: SerializedFunctionTool = {
      type: 'function',
      name: 'do',
      description: 'd',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
      strict: true,
    };
    expect(toolToOpenAI(tool)).toEqual({
      type: 'function',
      function: {
        name: 'do',
        description: 'd',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
        strict: true,
      },
    });
  });

  test('convertHandoffTool maps fields correctly', () => {
    const handoff: SerializedHandoff = {
      toolName: 'h',
      toolDescription: 'desc',
      inputJsonSchema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
      strictJsonSchema: true,
    };
    expect(convertHandoffTool(handoff)).toEqual({
      type: 'function',
      function: {
        name: 'h',
        description: 'desc',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    });
  });
});
