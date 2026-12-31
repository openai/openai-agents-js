import { describe, it, expect, expectTypeOf, vi, afterEach } from 'vitest';
import { Agent } from '../src/agent';
import { RunContext } from '../src/runContext';
import { Handoff, handoff } from '../src/handoff';
import {
  type FunctionTool,
  getToolSearchRuntimeToolKey,
  tool,
  toolNamespace,
} from '../src/tool';
import { z } from 'zod';
import {
  JsonSchemaDefinition,
  run,
  setDefaultModelProvider,
  type StandardSchemaWithJSON,
} from '../src';
import type { AgentInputItem } from '../src/types';
import {
  ScriptedModelProvider,
  TEST_MODEL_RESPONSE_BASIC,
  TEST_MODEL_RESPONSE_WITH_FUNCTION,
  fakeModelMessage,
} from './stubs';
import { Runner, RunConfig } from '../src/run';
import { RunState } from '../src/runState';
import logger from '../src/logger';
import { ScriptedModel, assistantMessage, modelResponse } from '../src/testing';
import { Usage } from '../src/usage';

describe('Agent', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('should create an agent with default values', () => {
    vi.stubEnv('OPENAI_DEFAULT_MODEL', undefined);
    const agent = new Agent({ name: 'TestAgent' });

    expect(agent.name).toBe('TestAgent');
    expect(agent.instructions).toBe('');
    expect(agent.handoffDescription).toBe('');
    expect(agent.handoffs).toEqual([]);
    expect(agent.model).toBe('');
    expect(agent.modelSettings).toEqual({
      text: { verbosity: 'low' },
    });
    expect(agent.tools).toEqual([]);
    expect(agent.mcpServers).toEqual([]);
    expect(agent.inputGuardrails).toEqual([]);
    expect(agent.outputGuardrails).toEqual([]);
    expect(agent.outputType).toBe('text');
    expect(agent.toolUseBehavior).toBe('run_llm_again');
    expect(agent.resetToolChoice).toBe(true);
  });

  it('warns without inspecting handoff output schemas when model logging is disabled', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const secret = 'SECRET_HANDOFF_OUTPUT_SCHEMA_123';
    const toJSON = vi.fn(() => ({ secret }));
    const handoffOutputType = {
      type: 'json_schema',
      name: 'SensitiveOutput',
      strict: true,
      schema: {
        type: 'object',
        properties: { secret: { type: 'string', description: secret } },
        required: ['secret'],
        additionalProperties: false,
      },
      toJSON,
    } as unknown as JsonSchemaDefinition;
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: handoffOutputType,
    });

    expect(
      () =>
        new Agent({
          name: 'ParentAgent',
          outputType: 'text',
          handoffs: [handoffAgent],
          handoffOutputTypeWarningEnabled: true,
        }),
    ).not.toThrow();
    expect(toJSON).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      '[Agent] Warning: Handoff agents have different output types. Output type details are redacted. You can make it type-safe by using Agent.create({ ... }) method instead.',
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secret);
  });

  it('includes handoff output schema details when model logging is enabled', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(false);
    const parentSecret = 'SECRET_PARENT_OUTPUT_SCHEMA_123';
    const handoffSecret = 'SECRET_HANDOFF_OUTPUT_SCHEMA_456';
    const parentOutputType = {
      type: 'json_schema',
      name: 'ParentOutput',
      strict: true,
      schema: { const: parentSecret },
    } as unknown as JsonSchemaDefinition;
    const handoffOutputType = {
      type: 'json_schema',
      name: 'HandoffOutput',
      strict: true,
      schema: { const: handoffSecret },
    } as unknown as JsonSchemaDefinition;
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: handoffOutputType,
    });

    new Agent({
      name: 'ParentAgent',
      outputType: parentOutputType,
      handoffs: [handoffAgent],
    });

    const warningCalls = JSON.stringify(warnSpy.mock.calls);
    expect(warningCalls).toContain(parentSecret);
    expect(warningCalls).toContain(handoffSecret);
  });

  it('does not warn for separately constructed equivalent schemas when model logging is disabled', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const parentToJSON = vi.fn(() => ({ type: 'object' }));
    const handoffToJSON = vi.fn(() => ({ type: 'object' }));
    const createOutputType = (toJSON: () => object) =>
      ({
        type: 'json_schema',
        name: 'EquivalentOutput',
        strict: true,
        schema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
          toJSON,
        },
        toJSON,
      }) as unknown as JsonSchemaDefinition;
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: createOutputType(handoffToJSON),
    });

    new Agent({
      name: 'ParentAgent',
      outputType: createOutputType(parentToJSON),
      handoffs: [handoffAgent],
    });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(parentToJSON).not.toHaveBeenCalled();
    expect(handoffToJSON).not.toHaveBeenCalled();
  });

  it('warns when schemas differ by an output property named toJSON', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const createOutputType = (properties: Record<string, { type: string }>) =>
      ({
        type: 'json_schema',
        name: 'ToJsonPropertyOutput',
        strict: true,
        schema: {
          type: 'object',
          properties,
          required: [],
          additionalProperties: false,
        },
      }) as JsonSchemaDefinition;
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: createOutputType({}),
    });

    new Agent({
      name: 'ParentAgent',
      outputType: createOutputType({ toJSON: { type: 'string' } }),
      handoffs: [handoffAgent],
    });

    expect(warnSpy).toHaveBeenCalledWith(
      '[Agent] Warning: Handoff agents have different output types. Output type details are redacted. You can make it type-safe by using Agent.create({ ... }) method instead.',
    );
  });

  it('does not warn for separately constructed equivalent Zod schemas when model logging is disabled', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const createOutputType = () => z.object({ value: z.string() });
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: createOutputType(),
    });

    new Agent({
      name: 'ParentAgent',
      outputType: createOutputType(),
      handoffs: [handoffAgent],
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('warns for different JSON schemas without exposing details when model logging is disabled', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const parentSecret = 'SECRET_PARENT_SCHEMA_DESCRIPTION_123';
    const handoffSecret = 'SECRET_HANDOFF_SCHEMA_DESCRIPTION_456';
    const createOutputType = (property: string, description: string) =>
      ({
        type: 'json_schema',
        name: 'StructuredOutput',
        strict: true,
        schema: {
          type: 'object',
          properties: { [property]: { type: 'string', description } },
          required: [property],
          additionalProperties: false,
        },
      }) as JsonSchemaDefinition;
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: createOutputType('child', handoffSecret),
    });

    new Agent({
      name: 'ParentAgent',
      outputType: createOutputType('parent', parentSecret),
      handoffs: [handoffAgent],
    });

    expect(warnSpy).toHaveBeenCalledWith(
      '[Agent] Warning: Handoff agents have different output types. Output type details are redacted. You can make it type-safe by using Agent.create({ ... }) method instead.',
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(parentSecret);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(handoffSecret);
  });

  it('warns for different Zod schemas without exposing details when model logging is disabled', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const parentSecret = 'SECRET_PARENT_ZOD_DESCRIPTION_123';
    const handoffSecret = 'SECRET_HANDOFF_ZOD_DESCRIPTION_456';
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: z.object({ child: z.string().describe(handoffSecret) }),
    });

    new Agent({
      name: 'ParentAgent',
      outputType: z.object({ parent: z.string().describe(parentSecret) }),
      handoffs: [handoffAgent],
    });

    expect(warnSpy).toHaveBeenCalledWith(
      '[Agent] Warning: Handoff agents have different output types. Output type details are redacted. You can make it type-safe by using Agent.create({ ... }) method instead.',
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(parentSecret);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(handoffSecret);
  });

  it('does not invoke JSON schema accessors when model logging is disabled', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const propertiesGetter = vi.fn(() => {
      throw new Error('SECRET_SCHEMA_GETTER_123');
    });
    const schema = {
      type: 'object',
      required: [],
      additionalProperties: false,
    } as Record<string, unknown>;
    Object.defineProperty(schema, 'properties', {
      enumerable: true,
      get: propertiesGetter,
    });
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: {
        type: 'json_schema',
        name: 'AccessorOutput',
        strict: true,
        schema,
      } as JsonSchemaDefinition,
    });

    expect(
      () =>
        new Agent({
          name: 'ParentAgent',
          outputType: {
            type: 'json_schema',
            name: 'AccessorOutput',
            strict: true,
            schema: {
              type: 'object',
              properties: {},
              required: [],
              additionalProperties: false,
            },
          },
          handoffs: [handoffAgent],
        }),
    ).not.toThrow();
    expect(propertiesGetter).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does not read array proxy lengths when model logging is disabled', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const lengthGetter = vi.fn(() => {
      throw new Error('SECRET_ARRAY_LENGTH_GETTER_123');
    });
    const lengthDescriptorGetter = vi.fn(() => {
      throw new Error('SECRET_ARRAY_LENGTH_DESCRIPTOR_456');
    });
    const required = new Proxy(['value'], {
      get(target, property, receiver) {
        if (property === 'length') {
          return lengthGetter();
        }
        return Reflect.get(target, property, receiver);
      },
      getOwnPropertyDescriptor(target, property) {
        if (property === 'length') {
          return lengthDescriptorGetter();
        }
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    const handoffAgent = new Agent({
      name: 'HandoffAgent',
      outputType: {
        type: 'json_schema',
        name: 'ProxyArrayOutput',
        strict: true,
        schema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required,
          additionalProperties: false,
        },
      },
    });

    expect(
      () =>
        new Agent({
          name: 'ParentAgent',
          outputType: {
            type: 'json_schema',
            name: 'ProxyArrayOutput',
            strict: true,
            schema: {
              type: 'object',
              properties: { value: { type: 'string' } },
              required: ['value'],
              additionalProperties: false,
            },
          },
          handoffs: [handoffAgent],
        }),
    ).not.toThrow();
    expect(lengthGetter).not.toHaveBeenCalled();
    expect(lengthDescriptorGetter).toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('compares handoff schemas when the parent schema is not comparable', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);
    const propertiesGetter = vi.fn(() => {
      throw new Error('SECRET_PARENT_SCHEMA_GETTER_123');
    });
    const parentSchema = {
      type: 'object',
      required: [],
      additionalProperties: false,
    } as Record<string, unknown>;
    Object.defineProperty(parentSchema, 'properties', {
      enumerable: true,
      get: propertiesGetter,
    });
    const createHandoffAgent = (name: string, property: string) =>
      new Agent({
        name,
        outputType: {
          type: 'json_schema',
          name: 'HandoffOutput',
          strict: true,
          schema: {
            type: 'object',
            properties: { [property]: { type: 'string' } },
            required: [property],
            additionalProperties: false,
          },
        },
      });

    new Agent({
      name: 'ParentAgent',
      outputType: {
        type: 'json_schema',
        name: 'ParentOutput',
        strict: true,
        schema: parentSchema,
      } as JsonSchemaDefinition,
      handoffs: [
        createHandoffAgent('FirstHandoffAgent', 'first'),
        createHandoffAgent('SecondHandoffAgent', 'second'),
      ],
    });

    expect(propertiesGetter).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      '[Agent] Warning: Handoff agents have different output types. Output type details are redacted. You can make it type-safe by using Agent.create({ ... }) method instead.',
    );
  });

  it('honors an explicit opt-out from handoff output type warnings', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'dontLogModelData', 'get').mockReturnValue(true);

    new Agent({
      name: 'ParentAgent',
      outputType: z.object({ parent: z.string() }),
      handoffs: [
        new Agent({
          name: 'HandoffAgent',
          outputType: z.object({ child: z.string() }),
        }),
      ],
      handoffOutputTypeWarningEnabled: false,
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('should throw if name is missing', () => {
    expect(() => new Agent({} as any)).toThrow('Agent must have a name.');
    expect(() => new Agent({ name: '' } as any)).toThrow(
      'Agent must have a name.',
    );
  });

  it('should create an agent with provided values', () => {
    const agent = new Agent({
      name: 'CustomAgent',
      instructions: 'Custom instructions',
      handoffDescription: 'Custom handoff description',
      model: 'gpt-4',
      modelSettings: { temperature: 0.7 },
      outputType: 'text',
      toolUseBehavior: 'stop_on_first_tool',
      resetToolChoice: false,
    });

    expect(agent.name).toBe('CustomAgent');
    expect(agent.instructions).toBe('Custom instructions');
    expect(agent.handoffDescription).toBe('Custom handoff description');
    expect(agent.model).toBe('gpt-4');
    expect(agent.modelSettings).toEqual({ temperature: 0.7 });
    expect(agent.outputType).toBe('text');
    expect(agent.toolUseBehavior).toBe('stop_on_first_tool');
    expect(agent.resetToolChoice).toBe(false);
  });

  it.each([
    ['gpt-5', { reasoning: { effort: 'low' }, text: { verbosity: 'low' } }],
    ['gpt-5.1', { reasoning: { effort: 'none' }, text: { verbosity: 'low' } }],
    ['gpt-5.2', { reasoning: { effort: 'none' }, text: { verbosity: 'low' } }],
    [
      'gpt-5.2-codex',
      { reasoning: { effort: 'low' }, text: { verbosity: 'low' } },
    ],
    [
      'gpt-5.2-pro',
      { reasoning: { effort: 'medium' }, text: { verbosity: 'low' } },
    ],
    [
      'gpt-5.3-codex',
      { reasoning: { effort: 'none' }, text: { verbosity: 'low' } },
    ],
    ['gpt-5.4', { reasoning: { effort: 'none' }, text: { verbosity: 'low' } }],
    [
      'gpt-5.4-mini',
      { reasoning: { effort: 'none' }, text: { verbosity: 'low' } },
    ],
    [
      'gpt-5.4-pro',
      { reasoning: { effort: 'medium' }, text: { verbosity: 'low' } },
    ],
    ['gpt-5.5', { reasoning: { effort: 'none' }, text: { verbosity: 'low' } }],
    [
      'gpt-5.6-sol',
      { reasoning: { effort: 'none' }, text: { verbosity: 'low' } },
    ],
    [
      'gpt-5.6-terra',
      { reasoning: { effort: 'none' }, text: { verbosity: 'low' } },
    ],
    [
      'gpt-5.6-luna',
      { reasoning: { effort: 'none' }, text: { verbosity: 'low' } },
    ],
    ['gpt-5-mini', { text: { verbosity: 'low' } }],
    ['gpt-5-chat-latest', {}],
  ])(
    'uses model-specific defaults when the agent model is %s',
    (model, expected) => {
      const agent = new Agent({
        name: 'ExplicitModelAgent',
        model,
      });

      expect(agent.modelSettings).toEqual(expected);
    },
  );

  it('accepts max reasoning effort for GPT-5.6 models', () => {
    const agent = new Agent({
      name: 'MaxReasoningAgent',
      model: 'gpt-5.6',
      modelSettings: { reasoning: { effort: 'max' } },
    });

    expect(agent.modelSettings).toMatchObject({
      reasoning: { effort: 'max' },
    });
  });

  it('uses generic defaults when an explicit model is not a GPT-5 model name', () => {
    const agent = new Agent({
      name: 'ExplicitGpt4Agent',
      model: 'gpt-4.1',
    });

    expect(agent.modelSettings).toEqual({});
  });

  it('should clone an agent with modified values', () => {
    const originalAgent = new Agent({
      name: 'OriginalAgent',
      instructions: 'Original instructions',
    });

    const clonedAgent = originalAgent.clone({
      name: 'ClonedAgent',
      instructions: 'Cloned instructions',
    });

    expect(clonedAgent.name).toBe('ClonedAgent');
    expect(clonedAgent.instructions).toBe('Cloned instructions');
    expect(clonedAgent.handoffDescription).toBe(
      originalAgent.handoffDescription,
    );
    expect(clonedAgent.model).toBe(originalAgent.model);
    expect(clonedAgent.modelSettings).toEqual(originalAgent.modelSettings);
    expect(clonedAgent.outputType).toBe(originalAgent.outputType);
    expect(clonedAgent.toolUseBehavior).toBe(originalAgent.toolUseBehavior);
    expect(clonedAgent.resetToolChoice).toBe(originalAgent.resetToolChoice);
  });

  it('recomputes implicit model settings when cloning to another model', () => {
    const originalAgent = new Agent({
      name: 'OriginalAgent',
    });

    const gpt4Clone = originalAgent.clone({ model: 'gpt-4.1' });
    const gpt5Clone = originalAgent.clone({ model: 'gpt-5' });

    expect(gpt4Clone.modelSettings).toEqual({});
    expect(gpt5Clone.modelSettings).toEqual({
      reasoning: { effort: 'low' },
      text: { verbosity: 'low' },
    });
  });

  it('preserves explicit model settings when cloning to another model', () => {
    const originalAgent = new Agent({
      name: 'OriginalAgent',
      modelSettings: { temperature: 0.7 },
    });

    const clonedAgent = originalAgent.clone({ model: 'gpt-5' });

    expect(clonedAgent.modelSettings).toEqual({ temperature: 0.7 });
  });

  it('allows clone config to clear explicit model settings', () => {
    const originalAgent = new Agent({
      name: 'OriginalAgent',
      modelSettings: { temperature: 0.7 },
    });

    const clonedAgent = originalAgent.clone({
      model: 'gpt-5',
      modelSettings: undefined,
    });

    expect(clonedAgent.modelSettings).toEqual({
      reasoning: { effort: 'low' },
      text: { verbosity: 'low' },
    });
  });

  it('shares list properties between a clone and its original as documented', () => {
    const first = tool({
      name: 'first',
      description: 'first',
      parameters: z.object({}),
      execute: async () => 'ok',
    });
    const target = new Agent({ name: 'Target' });

    const originalAgent = new Agent({
      name: 'OriginalAgent',
      tools: [first],
      handoffs: [target],
    });
    const clonedAgent = originalAgent.clone({ name: 'ClonedAgent' });

    // A property that clone() does not override is carried over by reference.
    expect(clonedAgent.tools).toBe(originalAgent.tools);
    expect(clonedAgent.handoffs).toBe(originalAgent.handoffs);
  });

  it('uses the array passed to clone as given for a list property', () => {
    const first = tool({
      name: 'first',
      description: 'first',
      parameters: z.object({}),
      execute: async () => 'ok',
    });
    const second = tool({
      name: 'second',
      description: 'second',
      parameters: z.object({}),
      execute: async () => 'ok',
    });

    const originalAgent = new Agent({ name: 'OriginalAgent', tools: [first] });
    const supplied = [second];
    const clonedAgent = originalAgent.clone({
      name: 'ClonedAgent',
      tools: supplied,
    });

    // The supplied array is used as given rather than copied.
    expect(clonedAgent.tools).toBe(supplied);
    expect(originalAgent.tools).toEqual([first]);
    // Overriding does not by itself share entries with the original agent.
    expect(clonedAgent.tools).not.toContain(first);
  });

  it('still shares a list when clone is given the original agent array', () => {
    const first = tool({
      name: 'first',
      description: 'first',
      parameters: z.object({}),
      execute: async () => 'ok',
    });

    const originalAgent = new Agent({ name: 'OriginalAgent', tools: [first] });
    const clonedAgent = originalAgent.clone({
      name: 'ClonedAgent',
      tools: originalAgent.tools,
    });

    // Overriding with the original array keeps both agents on one array.
    expect(clonedAgent.tools).toBe(originalAgent.tools);
  });

  it('starts a list empty when clone is given that property as undefined', () => {
    const first = tool({
      name: 'first',
      description: 'first',
      parameters: z.object({}),
      execute: async () => 'ok',
    });

    const originalAgent = new Agent({ name: 'OriginalAgent', tools: [first] });
    const clonedAgent = originalAgent.clone({
      name: 'ClonedAgent',
      tools: undefined,
    });

    // Supplying undefined counts as supplying the property, so the list is not inherited.
    expect(clonedAgent.tools).toEqual([]);
    expect(originalAgent.tools).toEqual([first]);
  });

  it('should return static instructions as system prompt', async () => {
    const agent = new Agent({
      name: 'StaticPromptAgent',
      instructions: 'Static instructions',
    });

    const prompt = await agent.getSystemPrompt(new RunContext({}));

    expect(prompt).toBe('Static instructions');
  });

  it('should return dynamic instructions as system prompt', async () => {
    const context = { value: 'test' };

    const agent = new Agent<typeof context>({
      name: 'DynamicPromptAgent',
      instructions: (runContext) =>
        `Dynamic instructions with context: ${runContext.context.value}`,
    });

    const prompt = await agent.getSystemPrompt(new RunContext(context));

    expect(prompt).toBe('Dynamic instructions with context: test');
  });

  it('should initialize with handoffs', async () => {
    const subAgent = new Agent({
      name: 'SubAgent',
      instructions: 'Sub instructions',
    });
    const agent1 = new Agent({
      name: 'StaticPromptAgent',
      instructions: 'Static instructions',
      handoffs: [subAgent],
    });
    expect(agent1.handoffs).toEqual([subAgent]);

    const agent2 = new Agent({
      name: 'StaticPromptAgent',
      instructions: 'Static instructions',
      handoffs: [handoff(subAgent)],
    });
    expect((agent2.handoffs[0] as Handoff).agent).toEqual(subAgent);
  });

  it('should handle Zod outputType properly', async () => {
    const foo = z.object({
      foo: z.string(),
    });
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType: foo,
    });
    expect(agent.outputSchemaName).toBe('ZodOutput');
  });

  it('should handle JsonSchema outputType properly', async () => {
    const foo: JsonSchemaDefinition = {
      type: 'json_schema',
      name: 'Foo',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          foo: { type: 'string' },
        },
        required: ['foo'],
        additionalProperties: false,
      },
    };
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType: foo,
    });
    expect(agent.outputSchemaName).toBe('Foo');
  });

  it('should generate a tool from an agent', async () => {
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
    });
    const tool = agent.asTool({
      toolName: 'Test Agent Tool',
      toolDescription: 'You act as a tool.',
    });
    expect(tool.name).toEqual('Test_Agent_Tool');
    expect(tool.description).toEqual('You act as a tool.');

    const result1 = await tool.invoke({} as any, 'hey how are you?');
    expect(result1).toBe('An error occurred while running the tool.');
    setDefaultModelProvider(new ScriptedModelProvider());
    const result2 = await tool.invoke(
      {} as any,
      JSON.stringify({ input: 'hey how are you?' }),
    );
    expect(result2).toBe('Hello World');
  });

  it.each([
    ['redacted', true],
    ['diagnostic', false],
  ] as const)(
    'applies %s tool argument diagnostics to Agent.asTool',
    async (_mode, dontLogToolData) => {
      const secret = 'SECRET_AGENT_TOOL_ARGUMENT_123';
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      vi.spyOn(logger, 'dontLogToolData', 'get').mockReturnValue(
        dontLogToolData,
      );
      const agent = new Agent({ name: 'Nested Agent' });
      const agentTool = agent.asTool({
        toolName: 'nested_agent',
        toolDescription: 'Run the nested agent.',
        parameters: z.object({ value: z.number() }),
      });

      const output = await agentTool.invoke(
        new RunContext(),
        JSON.stringify({ value: secret }),
      );

      expect(output).toBe('An error occurred while running the tool.');
      if (dontLogToolData) {
        expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(secret);
      } else {
        expect(JSON.stringify(debugSpy.mock.calls)).toContain(secret);
      }
    },
  );

  it('warns when using asTool with stopAtToolNames behavior without custom extractor', async () => {
    const warnSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const runSpy = vi.spyOn(Runner.prototype, 'run').mockResolvedValue({
      rawResponses: [{ output: [] }],
    } as any);

    const agent = new Agent({
      name: 'Stopper Agent',
      instructions: 'Stop instructions.',
      toolUseBehavior: { stopAtToolNames: ['report'] },
    });

    const tool = agent.asTool({
      toolDescription: 'desc',
    });

    await tool.invoke(new RunContext(), JSON.stringify({ input: 'value' }));

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      `You're passing the agent (name: Stopper Agent) with toolUseBehavior.stopAtToolNames configured as a tool to a different agent; this may not work as you expect. You may want to have a wrapper function tool to consistently return the final output.`,
    );
  });

  it('allows configuring needsApproval when using an agent as a tool', async () => {
    const approval = vi.fn().mockResolvedValue(true);
    const agent = new Agent({
      name: 'Approver Agent',
      instructions: 'Check approvals.',
    });
    const tool = agent.asTool({
      toolDescription: 'desc',
      needsApproval: approval,
    });

    const rawArgs = { input: 'hello' };
    const decision = await tool.needsApproval(
      new RunContext(),
      rawArgs,
      'call-id',
    );

    expect(approval).toHaveBeenCalledWith(
      expect.any(RunContext),
      rawArgs,
      'call-id',
    );
    expect(decision).toBe(true);
  });

  it('passes runConfig and runOptions to the runner when used as a tool', async () => {
    const agent = new Agent({
      name: 'Configurable Agent',
      instructions: 'You do tests.',
    });
    const mockResult = {} as any;
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockImplementation(async () => mockResult);

    const runConfig: Partial<RunConfig> = {
      model: 'gpt-5',
      modelSettings: {
        reasoning: { effort: 'low' },
      },
    };
    const runOptions = {
      maxTurns: 3,
      previousResponseId: 'prev-response',
    };
    const customOutputExtractor = vi.fn().mockReturnValue('custom output');

    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      runConfig,
      runOptions,
      customOutputExtractor,
    });

    const runContext = new RunContext({ locale: 'en-US' });
    const inputPayload = { input: 'translate this' };
    const result = await tool.invoke(runContext, JSON.stringify(inputPayload));

    expect(result).toBe('custom output');
    expect(customOutputExtractor).toHaveBeenCalledWith(mockResult);
    expect(runSpy).toHaveBeenCalledTimes(1);

    const [calledAgent, calledInput, calledOptions] = runSpy.mock.calls[0];
    expect(calledAgent).toBe(agent);
    expect(calledInput).toBe(inputPayload.input);
    expect(calledOptions).toMatchObject({
      maxTurns: runOptions.maxTurns,
      previousResponseId: runOptions.previousResponseId,
    });
    const nestedContext = calledOptions?.context as RunContext<unknown>;
    expect(nestedContext).toBe(runContext);
    expect(nestedContext.context).toBe(runContext.context);
    expect(nestedContext.usage).toBe(runContext.usage);

    const runnerInstance = runSpy.mock.instances[0] as unknown as Runner;
    expect(runnerInstance.config.model).toBe(runConfig.model);
    expect(runnerInstance.config.modelSettings).toEqual(
      runConfig.modelSettings,
    );
  });

  it('exposes agent-tool metadata to customOutputExtractor', async () => {
    const agent = new Agent({
      name: 'Context Agent',
      instructions: 'You do tests.',
    });
    const inputPayload = { input: 'translate this' };
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockImplementation(async (_agent, _input, options) => {
        const state = new RunState(
          options?.context as RunContext<any>,
          inputPayload.input,
          agent,
          1,
        );
        return {
          state,
          get runContext() {
            return state._context;
          },
          get agentToolInvocation() {
            return state._agentToolInvocation;
          },
          finalOutput: 'nested output',
        } as any;
      });
    const customOutputExtractor = vi.fn((result: any) => {
      expect(result.runContext.context).toEqual({ locale: 'en-US' });
      expect(result.agentToolInvocation.toolName).toBe('Context_Agent_Tool');
      expect(result.agentToolInvocation.toolCallId).toBe('call-run-context');
      expect(result.agentToolInvocation.toolArguments).toBe(
        JSON.stringify(inputPayload),
      );
      return 'custom output';
    });
    const tool = agent.asTool({
      toolName: 'Context Agent Tool',
      toolDescription: 'You act as a tool.',
      customOutputExtractor,
    });

    const result = await tool.invoke(
      new RunContext({ locale: 'en-US' }),
      JSON.stringify(inputPayload),
      {
        toolCall: {
          type: 'function_call',
          name: tool.name,
          callId: 'call-run-context',
          status: 'completed',
          arguments: JSON.stringify(inputPayload),
        },
      },
    );

    expect(result).toBe('custom output');
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(customOutputExtractor).toHaveBeenCalledTimes(1);
  });

  it('does not persist agent-tool metadata when serializing a nested result state', async () => {
    const agent = new Agent({
      name: 'Serializable Agent',
      instructions: 'You do tests.',
    });
    const inputPayload = { input: 'serialize this' };
    const nestedState = new RunState(
      new RunContext({ locale: 'en-US' }),
      'input',
      agent,
      1,
    );
    const runSpy = vi.spyOn(Runner.prototype, 'run').mockResolvedValue({
      state: nestedState,
      get runContext() {
        return nestedState._context;
      },
      get agentToolInvocation() {
        return nestedState._agentToolInvocation;
      },
      finalOutput: 'nested output',
    } as any);
    const customOutputExtractor = vi.fn(async (result: any) => {
      expect(result.state._agentToolInvocation).toEqual({
        toolName: 'Serializable_Agent',
        toolCallId: 'call-serialize',
        toolArguments: JSON.stringify(inputPayload),
      });
      expect(result.state.toJSON()).not.toHaveProperty('agentToolInvocation');
      const restoredState = await RunState.fromString(
        agent,
        result.state.toString(),
      );
      expect(restoredState._agentToolInvocation).toBeUndefined();
      expect(result.agentToolInvocation).toEqual({
        toolName: 'Serializable_Agent',
        toolCallId: 'call-serialize',
        toolArguments: JSON.stringify(inputPayload),
      });
      return 'custom output';
    });
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor,
    });

    const result = await tool.invoke(
      new RunContext({ locale: 'en-US' }),
      JSON.stringify(inputPayload),
      {
        toolCall: {
          type: 'function_call',
          name: tool.name,
          callId: 'call-serialize',
          status: 'completed',
          arguments: JSON.stringify(inputPayload),
        },
      },
    );

    expect(result).toBe('custom output');
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(customOutputExtractor).toHaveBeenCalledTimes(1);
  });

  it('rebuilds agent-tool metadata for manual resumes without persistence', async () => {
    const agent = new Agent({
      name: 'Resume Agent',
      instructions: 'You do tests.',
    });
    const resumeState = new RunState(
      new RunContext({ locale: 'en-US' }),
      'input',
      agent,
      1,
    );
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockImplementation(async (_agent, input) => {
        expect(input).toBeInstanceOf(RunState);
        const resumedState = input as RunState<any, any>;
        return {
          state: resumedState,
          get agentToolInvocation() {
            return resumedState._agentToolInvocation;
          },
          finalOutput: 'nested output',
          rawResponses: [],
        } as any;
      });
    const customOutputExtractor = vi.fn((result: any) => {
      expect(result.agentToolInvocation).toEqual({
        toolName: 'ResumeTool',
        toolCallId: undefined,
        toolArguments: undefined,
      });
      return 'custom output';
    });
    const tool = agent.asTool({
      toolName: 'ResumeTool',
      toolDescription: 'You act as a tool.',
      customOutputExtractor,
    });

    const result = await tool.invoke(
      new RunContext({ locale: 'en-US' }),
      JSON.stringify({ input: 'resume this' }),
      {
        resumeState: resumeState.toString(),
      },
    );

    expect(result).toBe('custom output');
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(customOutputExtractor).toHaveBeenCalledTimes(1);
  });

  it('passes tool-call abort signal to nested runner when used as a tool', async () => {
    const agent = new Agent({
      name: 'Signal Agent',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
    });

    const runContext = new RunContext({ locale: 'en-US' });
    const inputPayload = { input: 'translate this' };
    const abortController = new AbortController();
    await tool.invoke(runContext, JSON.stringify(inputPayload), {
      toolCall: {
        type: 'function_call',
        name: tool.name,
        callId: 'call-signal',
        status: 'completed',
        arguments: JSON.stringify(inputPayload),
      },
      signal: abortController.signal,
    });

    expect(runSpy).toHaveBeenCalledTimes(1);
    const calledOptions = runSpy.mock.calls[0]?.[2];
    expect(calledOptions?.signal).toBe(abortController.signal);
  });

  it('inherits only the parent RunConfig model for nested agent tools by default', async () => {
    const agent = new Agent({
      name: 'Inherited Config Agent',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
    });
    const inheritedProvider = new ScriptedModelProvider();
    const parentInputGuardrail = {
      name: 'parent-input',
      execute: vi.fn().mockResolvedValue({
        tripwireTriggered: false,
        outputInfo: null,
      }),
    };
    const parentOutputGuardrail = {
      name: 'parent-output',
      execute: vi.fn().mockResolvedValue({
        tripwireTriggered: false,
        outputInfo: null,
      }),
    };
    const handoffInputFilter = vi.fn();
    const parentRunner = new Runner({
      modelProvider: inheritedProvider,
      model: 'parent-model',
      modelSettings: { temperature: 0.2 },
      inputGuardrails: [parentInputGuardrail],
      outputGuardrails: [parentOutputGuardrail],
      handoffInputFilter,
      traceIncludeSensitiveData: false,
      traceId: 'trace_parent_fixed',
      toolNameCollisionPolicy: 'error',
    });

    await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'use inherited config' }),
      {
        parentRunConfig: parentRunner.config,
      },
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    const nestedRunner = runSpy.mock.instances[0] as unknown as Runner;
    expect(nestedRunner.config.modelProvider).toBe(inheritedProvider);
    expect(nestedRunner.config.model).toBe('parent-model');
    expect(nestedRunner.config.modelSettings).toEqual({ temperature: 0.2 });
    expect(nestedRunner.config.inputGuardrails).toBeUndefined();
    expect(nestedRunner.config.outputGuardrails).toBeUndefined();
    expect(nestedRunner.config.handoffInputFilter).toBeUndefined();
    expect(nestedRunner.config.traceId).toBeUndefined();
    expect(nestedRunner.config.traceIncludeSensitiveData).toBe(true);
    expect(nestedRunner.config.toolNameCollisionPolicy).toBe('error');
  });

  it('does not inherit parent tool-selection modelSettings into nested agent tools', async () => {
    const agent = new Agent({
      name: 'Nested Tool Settings Filter Agent',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
    });
    const parentRunner = new Runner({
      modelProvider: new ScriptedModelProvider(),
      modelSettings: {
        temperature: 0.2,
        toolChoice: 'required',
        parallelToolCalls: true,
        providerData: { tenant: 'acme' },
      },
    });

    await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'filter nested tool settings' }),
      {
        parentRunConfig: parentRunner.config,
      },
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    const nestedRunner = runSpy.mock.instances[0] as unknown as Runner;
    expect(nestedRunner.config.modelSettings).toEqual({
      temperature: 0.2,
      providerData: { tenant: 'acme' },
    });
    expect(nestedRunner.config.modelSettings?.toolChoice).toBeUndefined();
    expect(
      nestedRunner.config.modelSettings?.parallelToolCalls,
    ).toBeUndefined();
  });

  it('does not inherit parent model overrides when agent tool overrides modelProvider', async () => {
    const agent = new Agent({
      name: 'Mixed Provider Agent Tool',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const childProvider = new ScriptedModelProvider();
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
      runConfig: {
        modelProvider: childProvider,
      },
    });
    const parentProvider = new ScriptedModelProvider();
    const parentRunner = new Runner({
      modelProvider: parentProvider,
      model: 'parent-model',
      modelSettings: { temperature: 0.4 },
    });

    await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'use child provider' }),
      {
        parentRunConfig: parentRunner.config,
      },
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    const nestedRunner = runSpy.mock.instances[0] as unknown as Runner;
    expect(nestedRunner.config.modelProvider).toBe(childProvider);
    expect(nestedRunner.config.model).toBeUndefined();
    expect(nestedRunner.config.modelSettings).toBeUndefined();
  });

  it('merges inherited modelSettings with agent tool modelSettings overrides', async () => {
    const agent = new Agent({
      name: 'Merged Model Settings Agent Tool',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
      runConfig: {
        modelSettings: {
          maxTokens: 42,
        },
      },
    });
    const parentRunner = new Runner({
      modelProvider: new ScriptedModelProvider(),
      modelSettings: {
        reasoning: { effort: 'medium' },
        providerData: { tenant: 'acme' },
      },
    });

    await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'merge model settings' }),
      {
        parentRunConfig: parentRunner.config,
      },
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    const nestedRunner = runSpy.mock.instances[0] as unknown as Runner;
    expect(nestedRunner.config.modelSettings).toEqual({
      reasoning: { effort: 'medium' },
      providerData: { tenant: 'acme' },
      maxTokens: 42,
    });
  });

  it('deep-merges nested inherited modelSettings objects for agent tool overrides', async () => {
    const agent = new Agent({
      name: 'Nested Model Settings Merge Agent Tool',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
      runConfig: {
        modelSettings: {
          reasoning: { summary: 'detailed' },
        },
      },
    });
    const parentRunner = new Runner({
      modelProvider: new ScriptedModelProvider(),
      modelSettings: {
        reasoning: { effort: 'medium', summary: 'auto' },
        text: { verbosity: 'medium' },
      },
    });

    await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'deep merge nested model settings' }),
      {
        parentRunConfig: parentRunner.config,
      },
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    const nestedRunner = runSpy.mock.instances[0] as unknown as Runner;
    expect(nestedRunner.config.modelSettings).toEqual({
      reasoning: { effort: 'medium', summary: 'detailed' },
      text: { verbosity: 'medium' },
    });
  });

  it('merges inherited providerData within nested agent tool modelSettings', async () => {
    const agent = new Agent({
      name: 'Merged ProviderData Agent Tool',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
      runConfig: {
        modelSettings: {
          providerData: {
            extra_body: { child: true },
            childOnly: 'yes',
          },
        },
      },
    });
    const parentRunner = new Runner({
      modelProvider: new ScriptedModelProvider(),
      modelSettings: {
        providerData: {
          extra_query: { tenant: 'acme' },
          extra_headers: { 'X-Proxy': '1' },
          parentOnly: 'keep',
        },
      },
    });

    await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'merge provider data' }),
      {
        parentRunConfig: parentRunner.config,
      },
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    const nestedRunner = runSpy.mock.instances[0] as unknown as Runner;
    expect(nestedRunner.config.modelSettings?.providerData).toEqual({
      extra_query: { tenant: 'acme' },
      extra_headers: { 'X-Proxy': '1' },
      extra_body: { child: true },
      parentOnly: 'keep',
      childOnly: 'yes',
    });
  });

  it('merges nested transport override maps within inherited providerData', async () => {
    const agent = new Agent({
      name: 'Merged Transport Override ProviderData Agent Tool',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
      runConfig: {
        modelSettings: {
          providerData: {
            extra_headers: { 'X-Child': '2' },
            extra_query: { region: 'us' },
            extra_body: { child: true },
          },
        },
      },
    });
    const parentRunner = new Runner({
      modelProvider: new ScriptedModelProvider(),
      modelSettings: {
        providerData: {
          extra_headers: { 'X-Parent': '1', 'X-Shared': 'parent' },
          extra_query: { tenant: 'acme' },
          extra_body: { parent: true },
        },
      },
    });

    await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'merge nested transport overrides' }),
      {
        parentRunConfig: parentRunner.config,
      },
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    const nestedRunner = runSpy.mock.instances[0] as unknown as Runner;
    expect(nestedRunner.config.modelSettings?.providerData).toEqual({
      extra_headers: {
        'X-Parent': '1',
        'X-Shared': 'parent',
        'X-Child': '2',
      },
      extra_query: {
        tenant: 'acme',
        region: 'us',
      },
      extra_body: {
        parent: true,
        child: true,
      },
    });
  });

  it('merges transport override maps across snake/camel alias keys', async () => {
    const agent = new Agent({
      name: 'Merged Alias Transport Override Agent Tool',
      instructions: 'You do tests.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
      runConfig: {
        modelSettings: {
          providerData: {
            extra_query: { childRegion: 'us' },
            extraHeaders: { 'X-Child': '2' },
            extraBody: { child: true },
          },
        },
      },
    });
    const parentRunner = new Runner({
      modelProvider: new ScriptedModelProvider(),
      modelSettings: {
        providerData: {
          extraQuery: { parentTenant: 'acme' },
          extra_headers: { 'X-Parent': '1' },
          extra_body: { parent: true },
        },
      },
    });

    await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'merge alias transport overrides' }),
      {
        parentRunConfig: parentRunner.config,
      },
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    const nestedRunner = runSpy.mock.instances[0] as unknown as Runner;
    expect(nestedRunner.config.modelSettings?.providerData).toEqual({
      extra_query: { parentTenant: 'acme', childRegion: 'us' },
      extraQuery: { parentTenant: 'acme', childRegion: 'us' },
      extra_headers: { 'X-Parent': '1', 'X-Child': '2' },
      extraHeaders: { 'X-Parent': '1', 'X-Child': '2' },
      extra_body: { parent: true, child: true },
      extraBody: { parent: true, child: true },
    });
  });

  it('combines runOptions and tool-call abort signals for nested runner', async () => {
    const agent = new Agent({
      name: 'Combined Signal Agent',
      instructions: 'You do tests.',
    });
    let passedSignal: AbortSignal | undefined;
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockImplementation(async (_agent, _input, options) => {
        passedSignal = options?.signal;
        return { rawResponses: [] } as any;
      });
    const runOptionsController = new AbortController();
    runOptionsController.abort(new Error('run-options-abort'));

    const tool = agent.asTool({
      toolDescription: 'You act as a tool.',
      customOutputExtractor: () => 'ok',
      runOptions: {
        signal: runOptionsController.signal,
      },
    });

    const runContext = new RunContext({ locale: 'en-US' });
    const inputPayload = { input: 'translate this' };
    const detailsController = new AbortController();
    await tool.invoke(runContext, JSON.stringify(inputPayload), {
      toolCall: {
        type: 'function_call',
        name: tool.name,
        callId: 'call-combined-signal',
        status: 'completed',
        arguments: JSON.stringify(inputPayload),
      },
      signal: detailsController.signal,
    });

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(passedSignal).toBeDefined();
    expect(passedSignal).not.toBe(runOptionsController.signal);
    expect(passedSignal).not.toBe(detailsController.signal);
    expect(passedSignal?.aborted).toBe(true);
    expect(passedSignal?.reason).toBe(runOptionsController.signal.reason);
  });

  it('supports structured input schemas for agent tools', async () => {
    const agent = new Agent({
      name: 'Structured Agent',
      instructions: 'Handle structured input.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'Structured tool.',
      parameters: z.object({
        text: z.string(),
        source: z.string(),
        target: z.string(),
      }),
    });

    const runContext = new RunContext({ locale: 'en-US' });
    const args = { text: 'hola', source: 'es', target: 'en' };
    await tool.invoke(runContext, JSON.stringify(args));

    const call = runSpy.mock.calls[0];
    if (!call) {
      throw new Error('Expected nested agent run to be invoked');
    }
    const calledInput = call[1];
    const calledOptions = call[2];
    if (!calledOptions) {
      throw new Error('Expected nested agent run options to be provided');
    }
    if (typeof calledInput !== 'string') {
      throw new Error('Expected structured input to be a string message');
    }
    expect(JSON.parse(calledInput)).toEqual(args);

    const nestedContext = calledOptions.context as RunContext<unknown>;
    expect(nestedContext).not.toBe(runContext);
    expect(nestedContext.context).toBe(runContext.context);
    expect(nestedContext.usage).toBe(runContext.usage);
    expect(nestedContext.toolInput).toEqual(args);
    expect(runContext.toolInput).toBeUndefined();
  });

  it('clears stale toolInput for non-structured agent tools', async () => {
    const agent = new Agent({
      name: 'Plain Agent',
      instructions: 'Handle plain input.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'Plain tool.',
    });

    const runContext = new RunContext({ locale: 'en-US' });
    const staleToolInput = { text: 'bonjour', source: 'fr', target: 'en' };
    runContext.toolInput = staleToolInput;
    await tool.invoke(runContext, JSON.stringify({ input: 'hello' }));

    const call = runSpy.mock.calls[0];
    if (!call) {
      throw new Error('Expected nested agent run to be invoked');
    }
    const calledOptions = call[2];
    if (!calledOptions) {
      throw new Error('Expected nested agent run options to be provided');
    }

    const nestedContext = calledOptions.context as RunContext<unknown>;
    expect(nestedContext).not.toBe(runContext);
    expect(nestedContext.context).toBe(runContext.context);
    expect(nestedContext.usage).toBe(runContext.usage);
    expect(nestedContext.toolInput).toBeUndefined();
    expect(runContext.toolInput).toEqual(staleToolInput);
  });

  it('preserves custom RunContext subclasses when clearing stale toolInput', async () => {
    class ExtendedRunContext extends RunContext<{ locale: string }> {
      marker: string;

      constructor(context: { locale: string }, marker: string) {
        super(context);
        this.marker = marker;
      }

      protected override _createFork(): RunContext<{ locale: string }> {
        return new ExtendedRunContext(this.context, this.marker);
      }

      describe() {
        return `${this.context.locale}:${this.marker}`;
      }
    }

    const agent = new Agent({
      name: 'Subclass Plain Agent',
      instructions: 'Handle plain input.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'Plain tool.',
    });

    const runContext = new ExtendedRunContext({ locale: 'en-US' }, 'marker');
    runContext.toolInput = { input: 'stale' };
    await tool.invoke(runContext, JSON.stringify({ input: 'hello' }));

    const call = runSpy.mock.calls[0];
    if (!call?.[2]) {
      throw new Error('Expected nested agent run options to be provided');
    }

    const nestedContext = call[2].context as RunContext<unknown>;
    expect(nestedContext).toBeInstanceOf(ExtendedRunContext);
    expect((nestedContext as ExtendedRunContext).describe()).toBe(
      'en-US:marker',
    );
    expect(nestedContext.toolInput).toBeUndefined();
    expect(runContext.toolInput).toEqual({ input: 'stale' });
  });

  it('includes a schema summary when structured input has descriptions', async () => {
    const agent = new Agent({
      name: 'Schema Summary Agent',
      instructions: 'Handle structured input with schema summary.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'Structured tool.',
      parameters: z
        .object({
          text: z.string().describe('Text to translate'),
          target: z.string().describe('Target language'),
        })
        .describe('Translation input'),
    });

    const runContext = new RunContext({ locale: 'en-US' });
    const args = { text: 'hola', target: 'en' };
    await tool.invoke(runContext, JSON.stringify(args));

    const call = runSpy.mock.calls[0];
    if (!call) {
      throw new Error('Expected nested agent run to be invoked');
    }
    const calledInput = call[1];
    if (typeof calledInput !== 'string') {
      throw new Error('Expected structured input to be a string message');
    }
    expect(calledInput).toContain('You are being called as a tool.');
    expect(calledInput).toContain('Input Schema Summary:');
    expect(calledInput).toContain('text (string, required)');
    expect(calledInput).toContain('Text to translate');
    expect(calledInput).toContain('target (string, required)');
    expect(calledInput).toContain('Target language');
    expect(calledInput).toContain('"text": "hola"');
    expect(calledInput).toContain('"target": "en"');
  });

  it('supports custom structured tool input builders', async () => {
    const agent = new Agent({
      name: 'Schema Summary Agent',
      instructions: 'Handle structured input with schema summary.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const inputItems = [
      { role: 'user', content: 'custom input' },
    ] satisfies AgentInputItem[];
    const inputBuilder = vi.fn(() => inputItems);
    const tool = agent.asTool({
      toolDescription: 'Structured tool.',
      inputBuilder,
      parameters: z.object({
        text: z.string(),
      }),
    });

    const runContext = new RunContext({ locale: 'en-US' });
    const args = { text: 'hola' };
    await tool.invoke(runContext, JSON.stringify(args));

    const call = runSpy.mock.calls[0];
    if (!call) {
      throw new Error('Expected nested agent run to be invoked');
    }
    const calledInput = call[1];
    expect(calledInput).toEqual(inputItems);
    expect(inputBuilder).toHaveBeenCalledWith({
      params: args,
      summary: undefined,
      jsonSchema: undefined,
    });
  });

  it('rejects invalid structured tool input builder output', async () => {
    const agent = new Agent({
      name: 'Invalid Builder Agent',
      instructions: 'Handle structured input.',
    });
    const tool = agent.asTool({
      toolDescription: 'Structured tool.',
      inputBuilder: () => 123 as any,
    });

    const result = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'hi' }),
    );
    expect(result).toBe('An error occurred while running the tool.');
  });

  it('includes JSON Schema when includeInputSchema is true', async () => {
    const agent = new Agent({
      name: 'Schema Full Agent',
      instructions: 'Handle structured input with JSON schema.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'Structured tool.',
      includeInputSchema: true,
      parameters: z.object({
        text: z.string().describe('Text to translate'),
        target: z.string().describe('Target language'),
      }),
    });

    const runContext = new RunContext();
    const args = { text: 'hola', target: 'en' };
    await tool.invoke(runContext, JSON.stringify(args));

    const call = runSpy.mock.calls[0];
    if (!call) {
      throw new Error('Expected nested agent run to be invoked');
    }
    const calledInput = call[1];
    if (typeof calledInput !== 'string') {
      throw new Error('Expected structured input to be a string message');
    }
    expect(calledInput).toContain('Input JSON Schema:');
    expect(calledInput).toContain('"properties"');
    expect(calledInput).toContain('"text"');
    expect(calledInput).toContain('"target"');
    expect(calledInput).toContain('"text": "hola"');
    expect(calledInput).toContain('"target": "en"');
  });

  it('keeps input bounds on the outer tool when the nested agent receives a default', async () => {
    const agent = new Agent({ name: 'Counter' });
    vi.spyOn(Runner.prototype, 'run').mockResolvedValue({
      rawResponses: [],
    } as any);
    const inputBuilder = vi.fn(() => 'Count the results.');
    const tool = agent.asTool({
      toolDescription: 'Count the results.',
      parameters: z.object({
        count: z.number().min(1).optional().default(0),
        note: z.string().optional(),
      }),
      includeInputSchema: true,
      inputBuilder,
    });
    expect(tool.parameters.properties.count).toMatchObject({
      anyOf: [{ type: 'number', minimum: 1 }, { type: 'null' }],
    });
    await tool.invoke(new RunContext(), '{"count":null,"note":"ok"}');
    expect(inputBuilder).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { count: 0, note: 'ok' },
        jsonSchema: expect.objectContaining({
          properties: expect.objectContaining({
            count: { anyOf: [{ type: 'number' }, { type: 'null' }] },
          }),
        }),
      }),
    );
  });

  it('ignores includeInputSchema when parameters are omitted', async () => {
    const agent = new Agent({
      name: 'Default Schema Agent',
      instructions: 'Handle default tool input.',
    });
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue({ rawResponses: [] } as any);
    const tool = agent.asTool({
      toolDescription: 'Default tool schema.',
      includeInputSchema: true,
    });

    const runContext = new RunContext({ locale: 'en-US' });
    await tool.invoke(runContext, JSON.stringify({ input: 'hello' }));

    const call = runSpy.mock.calls[0];
    if (!call) {
      throw new Error('Expected nested agent run to be invoked');
    }
    const calledInput = call[1];
    expect(calledInput).toBe('hello');
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: expect.objectContaining({
        input: expect.any(Object),
      }),
    });
  });

  it('uses handled final output when maxTurns error handler completes the tool run', async () => {
    const agent = new Agent({
      name: 'MaxTurnsTool',
      instructions: 'Short runs.',
      model: new ScriptedModel([modelResponse(TEST_MODEL_RESPONSE_BASIC)]),
    });
    const tool = agent.asTool({
      toolDescription: 'desc',
      runOptions: {
        maxTurns: 0,
        errorHandlers: {
          maxTurns: () => ({ finalOutput: 'handled output' }),
        },
      },
    });

    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'hi' }),
    );

    expect(output).toBe('handled output');
  });

  it('prefers error handler output when maxTurns is exceeded after a model response', async () => {
    const testTool = tool({
      name: 'test',
      description: 'desc',
      parameters: z.object({}),
      execute: async () => 'ok',
    });
    const agent = new Agent({
      name: 'MaxTurnsToolAfterResponse',
      instructions: 'Short runs.',
      model: new ScriptedModel([
        modelResponse(TEST_MODEL_RESPONSE_WITH_FUNCTION),
        modelResponse(TEST_MODEL_RESPONSE_BASIC),
      ]),
      tools: [testTool],
      toolUseBehavior: 'run_llm_again',
    });
    const agentToolInvocation = agent.asTool({
      toolDescription: 'desc',
      runOptions: {
        maxTurns: 1,
        errorHandlers: {
          maxTurns: () => ({ finalOutput: 'handled summary' }),
        },
      },
    });

    const output = await agentToolInvocation.invoke(
      new RunContext(),
      JSON.stringify({ input: 'hi' }),
    );

    expect(output).toBe('handled summary');
  });

  it('falls back to final output when the last response has no output text', async () => {
    const agent = new Agent({
      name: 'FinalOutputFallback',
      instructions: 'Fallback to tool output.',
    });
    const runSpy = vi.spyOn(Runner.prototype, 'run').mockResolvedValue({
      rawResponses: [{ output: [] }],
      finalOutput: 'tool output',
    } as any);
    const tool = agent.asTool({
      toolDescription: 'desc',
    });

    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'hi' }),
    );

    expect(output).toBe('tool output');
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it('returns the full concatenated assistant text from nested agent tools', async () => {
    setDefaultModelProvider(new ScriptedModelProvider());
    const agent = new Agent({
      name: 'Segmented Streamer',
      instructions: 'Return segmented output.',
    });
    const runSpy = vi.spyOn(Runner.prototype, 'run').mockResolvedValue({
      rawResponses: [
        {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [
                { type: 'output_text', text: 'first ' },
                { type: 'output_text', text: 'second' },
              ],
            },
          ],
        },
      ],
      finalOutput: 'first second',
    } as any);
    const tool = agent.asTool({
      toolDescription: 'desc',
    });

    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'hi' }),
    );

    expect(output).toBe('first second');
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it('returns the full concatenated structured output text from nested agent tools', async () => {
    setDefaultModelProvider(new ScriptedModelProvider());
    const agent = new Agent({
      name: 'Structured Streamer',
      instructions: 'Return segmented structured output.',
      outputType: z.object({
        answer: z.string(),
      }),
    });
    const runSpy = vi.spyOn(Runner.prototype, 'run').mockResolvedValue({
      rawResponses: [
        {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [
                { type: 'output_text', text: '{"answer":"str' },
                { type: 'output_text', text: 'uctured"}' },
              ],
            },
          ],
        },
      ],
      finalOutput: {
        answer: 'structured',
      },
    } as any);
    const tool = agent.asTool({
      toolDescription: 'desc',
    });

    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'hi' }),
    );

    expect(output).toBe('{"answer":"structured"}');
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps commentary out of a structured agent tool result', async () => {
    const agent = new Agent({
      name: 'Structured tool',
      model: new ScriptedModel([
        [
          { type: 'reasoning', content: [] },
          assistantMessage('Checking...', { phase: 'commentary' }),
          assistantMessage('{"answer": "done"}', { phase: 'final_answer' }),
        ],
      ]),
      outputType: z.object({ answer: z.string() }),
    });
    const tool = agent.asTool({ toolDescription: 'Get the answer' });

    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'hi' }),
    );

    expect(output).toBe('{"answer": "done"}');
  });

  it('streams nested agent events when onStream is provided and still returns final text', async () => {
    const agent = new Agent({
      name: 'Streamer Agent',
      instructions: 'Stream things.',
    });
    const streamEvents = [
      { type: 'raw_model_stream_event', data: { type: 'response_started' } },
      {
        type: 'raw_model_stream_event',
        data: { type: 'output_text_delta', delta: 'hi' },
      },
    ] as any[];
    const streamResult = {
      rawResponses: [
        {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'final text' }],
            },
          ],
        },
      ],
      completed: Promise.resolve(),
      interruptions: [],
      [Symbol.asyncIterator]: async function* () {
        for (const ev of streamEvents) {
          yield ev;
        }
      },
    };
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue(streamResult as any);
    const onStream = vi.fn();

    const tool = agent.asTool({
      toolDescription: 'Stream as tool',
      onStream,
    });

    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'run streaming' }),
    );

    expect(output).toBe('final text');
    expect(runSpy).toHaveBeenCalledWith(
      agent,
      'run streaming',
      expect.objectContaining({ stream: true }),
    );
    expect(onStream).toHaveBeenCalledTimes(streamEvents.length);
    expect(onStream).toHaveBeenCalledWith(
      expect.objectContaining({
        event: streamEvents[0],
        agent,
        toolCall: undefined,
      }),
    );
  });

  it('includes toolCall when streaming from nested agent tools', async () => {
    const agent = new Agent({
      name: 'Streamer Agent',
      instructions: 'Stream things.',
    });
    const toolCall = { callId: 'call-123' } as any;
    const streamEvents = [
      { type: 'raw_model_stream_event', data: { type: 'response_started' } },
    ] as any[];
    const streamResult = {
      rawResponses: [
        {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'tool output' }],
            },
          ],
        },
      ],
      completed: Promise.resolve(),
      interruptions: [],
      [Symbol.asyncIterator]: async function* () {
        for (const ev of streamEvents) {
          yield ev;
        }
      },
    };
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue(streamResult as any);
    const onStream = vi.fn();

    const tool = agent.asTool({
      toolDescription: 'Stream as tool',
      onStream,
    });

    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'run streaming' }),
      { toolCall },
    );

    expect(output).toBe('tool output');
    expect(runSpy).toHaveBeenCalledWith(
      agent,
      'run streaming',
      expect.objectContaining({ stream: true }),
    );
    expect(onStream).toHaveBeenCalledWith(
      expect.objectContaining({
        agent,
        toolCall,
        event: streamEvents[0],
      }),
    );
  });

  it('exposes agent-tool run context to streaming customOutputExtractor', async () => {
    const agent = new Agent({
      name: 'Streamer Agent',
      instructions: 'Stream things.',
    });
    const inputPayload = { input: 'run streaming' };
    const streamEvents = [
      { type: 'raw_model_stream_event', data: { type: 'response_started' } },
    ] as any[];
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockImplementation(async (_agent, _input, options) => {
        const state = new RunState(
          options?.context as RunContext<any>,
          inputPayload.input,
          agent,
          1,
        );
        return {
          state,
          rawResponses: [],
          completed: Promise.resolve(),
          interruptions: [],
          get runContext() {
            return state._context;
          },
          get agentToolInvocation() {
            return state._agentToolInvocation;
          },
          finalOutput: 'tool output',
          [Symbol.asyncIterator]: async function* () {
            for (const event of streamEvents) {
              yield event;
            }
          },
        } as any;
      });
    const customOutputExtractor = vi.fn((result: any) => {
      expect(result.agentToolInvocation.toolName).toBe('Streamer_Agent');
      expect(result.agentToolInvocation.toolCallId).toBe('call-stream-context');
      expect(result.agentToolInvocation.toolArguments).toBe(
        JSON.stringify(inputPayload),
      );
      return 'custom output';
    });

    const tool = agent.asTool({
      toolDescription: 'Stream as tool',
      onStream: vi.fn(),
      customOutputExtractor,
    });

    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify(inputPayload),
      {
        toolCall: {
          type: 'function_call',
          name: tool.name,
          callId: 'call-stream-context',
          status: 'completed',
          arguments: JSON.stringify(inputPayload),
        },
      },
    );

    expect(output).toBe('custom output');
    expect(runSpy).toHaveBeenCalledWith(
      agent,
      inputPayload.input,
      expect.objectContaining({ stream: true }),
    );
    expect(customOutputExtractor).toHaveBeenCalledTimes(1);
  });

  it('supports event handlers registered via on (agent tool only) and wildcard handlers', async () => {
    const agent = new Agent({
      name: 'Streamer Agent',
      instructions: 'Stream things.',
    });
    const streamEvents = [
      { type: 'raw_model_stream_event', data: { type: 'response_started' } },
      {
        type: 'run_item_stream_event',
        name: 'message_output_created',
        item: { type: 'message_output_item' },
      },
    ] as any[];
    const streamResult = {
      rawResponses: [
        {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'tool output' }],
            },
          ],
        },
      ],
      completed: Promise.resolve(),
      interruptions: [],
      [Symbol.asyncIterator]: async function* () {
        for (const ev of streamEvents) {
          yield ev;
        }
      },
    };
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue(streamResult as any);
    const rawHandler = vi.fn();
    const wildcardHandler = vi.fn();

    const tool = agent.asTool({
      toolDescription: 'Stream as tool',
    });

    tool.on('raw_model_stream_event', rawHandler).on('*', wildcardHandler);

    const toolCall = { callId: 'call-abc' } as any;
    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'run streaming' }),
      { toolCall },
    );

    expect(output).toBe('tool output');
    expect(runSpy).toHaveBeenCalledWith(
      agent,
      'run streaming',
      expect.objectContaining({ stream: true }),
    );
    expect(rawHandler).toHaveBeenCalledTimes(1);
    expect(rawHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        agent,
        toolCall,
        event: streamEvents[0],
      }),
    );
    expect(wildcardHandler).toHaveBeenCalledTimes(streamEvents.length);
  });

  it('enables streaming when handlers are registered even without onStream', async () => {
    const agent = new Agent({
      name: 'Handler Agent',
      instructions: 'Stream things.',
    });
    const streamEvents = [
      { type: 'raw_model_stream_event', data: { type: 'response_started' } },
    ] as any[];
    const streamResult = {
      rawResponses: [
        {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'tool output' }],
            },
          ],
        },
      ],
      completed: Promise.resolve(),
      interruptions: [],
      [Symbol.asyncIterator]: async function* () {
        for (const ev of streamEvents) {
          yield ev;
        }
      },
    };
    const runSpy = vi
      .spyOn(Runner.prototype, 'run')
      .mockResolvedValue(streamResult as any);
    const handler = vi.fn();

    const tool = agent.asTool({
      toolDescription: 'Stream as tool',
    });

    tool.on('raw_model_stream_event', handler);

    const toolCall = { callId: 'call-xyz' } as any;
    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ input: 'run streaming' }),
      { toolCall },
    );

    expect(output).toBe('tool output');
    expect(runSpy).toHaveBeenCalledWith(
      agent,
      'run streaming',
      expect.objectContaining({ stream: true }),
    );
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        agent,
        toolCall,
        event: streamEvents[0],
      }),
    );
  });

  it('filters tools using isEnabled predicates', async () => {
    const conditionalTool = tool({
      name: 'conditional',
      description: 'conditionally available',
      parameters: z.object({}),
      execute: async () => 'ok',
      isEnabled: ({
        runContext,
      }: {
        runContext: RunContext<unknown>;
        agent: Agent<any, any>;
      }) => (runContext.context as { allowed: boolean }).allowed,
    });
    const agent = new Agent<{ allowed: boolean }>({
      name: 'Conditional Agent',
      instructions: 'test',
      tools: [conditionalTool],
    });

    const disabledTools = await agent.getAllTools(
      new RunContext({ allowed: false }),
    );
    expect(disabledTools).toEqual([]);

    const enabledTools = await agent.getAllTools(
      new RunContext({ allowed: true }),
    );
    expect(enabledTools.map((t) => t.name)).toEqual(['conditional']);
  });

  it('evaluates enablement on each configured function tool and its namespace copy', async () => {
    const original: FunctionTool = {
      type: 'function',
      name: 'delete_item',
      description: 'Delete an item.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
        required: [],
      },
      strict: true,
      needsApproval: async () => false,
      invoke: async () => 'deleted',
      async isEnabled() {
        return getToolSearchRuntimeToolKey(this) !== 'readonly.delete_item';
      },
    };
    const [readonlyTool] = toolNamespace({
      name: 'readonly',
      description: 'Read-only tools.',
      tools: [original] as const,
    });
    const agent = new Agent({ name: 'Items', tools: [original, readonlyTool] });

    const enabled = await agent.getAllTools(new RunContext());

    expect(enabled).toHaveLength(1);
    expect(enabled[0]).toBe(original);
  });

  it('keeps tool candidates stable during asynchronous enablement and refreshes the next call', async () => {
    const evaluated: string[] = [];
    let signalStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = tool({
      name: 'first',
      description: 'first',
      parameters: z.object({}),
      execute: async () => 'ok',
      isEnabled: async () => {
        evaluated.push('first');
        signalStarted();
        await blocked;
        return true;
      },
    });
    const second = tool({
      name: 'second',
      description: 'second',
      parameters: z.object({}),
      execute: async () => 'ok',
      isEnabled: () => {
        evaluated.push('second');
        return true;
      },
    });
    const third = tool({
      name: 'third',
      description: 'third',
      parameters: z.object({}),
      execute: async () => 'ok',
      isEnabled: () => {
        evaluated.push('third');
        return true;
      },
    });
    const configuredTools = [first, second, third];
    const agent = new Agent({ name: 'Mutable tools', tools: configuredTools });
    const context = new RunContext();
    const pending = agent.getAllTools(context);
    try {
      await started;
      expect(evaluated).toEqual(['first']);
      agent.tools.reverse();
    } finally {
      release();
      await pending;
    }

    const resolved = await pending;
    expect(evaluated).toEqual(['first', 'second', 'third']);
    expect(resolved).toHaveLength(3);
    expect(resolved[0]).toBe(first);
    expect(resolved[1]).toBe(second);
    expect(resolved[2]).toBe(third);
    expect(agent.tools).toBe(configuredTools);
    expect(agent.tools).toEqual([third, second, first]);

    evaluated.length = 0;
    const refreshed = await agent.getAllTools(context);
    expect(evaluated).toEqual(['third', 'second', 'first']);
    expect(refreshed).toHaveLength(3);
    expect(refreshed[0]).toBe(third);
    expect(refreshed[1]).toBe(second);
    expect(refreshed[2]).toBe(first);
  });

  it('respects isEnabled option on Agent.asTool', async () => {
    const nestedAgent = new Agent({
      name: 'Nested',
      instructions: 'nested',
    });
    const nestedTool = nestedAgent.asTool({
      toolDescription: 'nested',
      isEnabled: ({
        runContext,
        agent,
      }: {
        runContext: RunContext<unknown>;
        agent: Agent<any, any>;
      }) => {
        expect(agent).toBe(hostAgent);
        return (runContext.context as { enabled: boolean }).enabled;
      },
    });

    const hostAgent = new Agent<{ enabled: boolean }>({
      name: 'Host',
      instructions: 'host',
      tools: [nestedTool],
    });

    const disabled = await hostAgent.getAllTools(
      new RunContext({ enabled: false }),
    );
    expect(disabled).toEqual([]);

    const enabled = await hostAgent.getAllTools(
      new RunContext({ enabled: true }),
    );
    expect(enabled.map((t) => t.name)).toEqual([nestedTool.name]);
  });

  it('enables agent tools based on language preference predicates', async () => {
    type LanguagePreference = 'spanish_only' | 'french_spanish' | 'european';

    type AppContext = {
      languagePreference: LanguagePreference;
    };

    const spanishAgent = new Agent<AppContext>({
      name: 'spanish_agent',
      instructions: 'Always respond in Spanish.',
    });

    const frenchAgent = new Agent<AppContext>({
      name: 'french_agent',
      instructions: 'Always respond in French.',
    });

    const italianAgent = new Agent<AppContext>({
      name: 'italian_agent',
      instructions: 'Always respond in Italian.',
    });

    const orchestrator = new Agent<AppContext>({
      name: 'orchestrator',
      instructions: 'Use language specialists.',
      tools: [
        spanishAgent.asTool({
          toolName: 'respond_spanish',
          toolDescription: 'Respond in Spanish.',
          isEnabled: true,
        }),
        frenchAgent.asTool({
          toolName: 'respond_french',
          toolDescription: 'Respond in French.',
          isEnabled: ({ runContext }) =>
            ['french_spanish', 'european'].includes(
              runContext.context.languagePreference,
            ),
        }),
        italianAgent.asTool({
          toolName: 'respond_italian',
          toolDescription: 'Respond in Italian.',
          isEnabled: ({ runContext }) =>
            runContext.context.languagePreference === 'european',
        }),
      ],
    });

    const collect = async (preference: LanguagePreference) =>
      (
        await orchestrator.getAllTools(
          new RunContext<AppContext>({ languagePreference: preference }),
        )
      ).map((toolInstance) => toolInstance.name);

    await expect(collect('spanish_only')).resolves.toEqual(['respond_spanish']);
    await expect(collect('french_spanish')).resolves.toEqual([
      'respond_spanish',
      'respond_french',
    ]);
    await expect(collect('european')).resolves.toEqual([
      'respond_spanish',
      'respond_french',
      'respond_italian',
    ]);
  });

  it('should process final output (text)', async () => {
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType: 'text',
    });
    const result1 = agent.processFinalOutput('Hi, how are you?');
    expect(result1).toBe('Hi, how are you?');
  });
  it('should process final output (zod)', async () => {
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType: z.object({ message: z.string() }),
    });
    const result1 = agent.processFinalOutput('{"message": "Hi, how are you?"}');
    expect(result1).toEqual({ message: 'Hi, how are you?' });
  });
  it('keeps Zod schemas on the Zod path without Standard JSON Schema', () => {
    const outputType = z.object({ message: z.string() });
    const zodWithoutStandardJsonSchema = new Proxy(outputType, {
      get(target, property, receiver) {
        if (property === '~standard') {
          return {
            version: 1,
            vendor: 'zod',
            validate: (target as any)['~standard'].validate,
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType: zodWithoutStandardJsonSchema,
    });

    expect(agent.outputSchemaName).toBe('ZodOutput');
    expect(agent.processFinalOutput('{"message":"ok"}')).toEqual({
      message: 'ok',
    });
  });
  it('should process and infer Standard Schema final output', () => {
    type Input = { value?: string | null };
    type Output = { value: string; length: number };
    const outputType: StandardSchemaWithJSON<Input, Output> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        types: undefined as unknown as { input: Input; output: Output },
        jsonSchema: {
          input: () => ({
            type: 'object',
            properties: { value: { type: 'string' } },
            additionalProperties: false,
          }),
          output: () => ({ type: 'object' }),
        },
        validate: (input) => {
          const value = (input as Input | undefined)?.value ?? 'default';
          return { value: { value, length: value.length } };
        },
      },
    };
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType,
    });

    const result = agent.processFinalOutput('{"value": null}');
    expectTypeOf(result).toEqualTypeOf<Output>();
    expect(result).toEqual({ value: 'default', length: 7 });
  });

  it('rejects asynchronous Standard Schema final-output validation when used', () => {
    const validate = vi.fn(async (value: unknown) => ({
      value: value as object,
    }));
    const outputType: StandardSchemaWithJSON<object> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        types: undefined as unknown as { input: object; output: object },
        jsonSchema: {
          input: () => ({
            type: 'object',
            properties: {},
            additionalProperties: false,
          }),
          output: () => ({ type: 'object' }),
        },
        validate,
      },
    };
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType,
    });

    expect(validate).not.toHaveBeenCalled();
    expect(() => agent.processFinalOutput('{}')).toThrow(
      /validation returned a Promise/,
    );
    expect(validate).toHaveBeenCalledOnce();
  });
  it('does not recover asynchronous Standard Schema final-output validation', async () => {
    const outputType: StandardSchemaWithJSON<object> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        types: undefined as unknown as { input: object; output: object },
        jsonSchema: {
          input: () => ({
            type: 'object',
            properties: {},
            additionalProperties: false,
          }),
          output: () => ({ type: 'object' }),
        },
        validate: async (value) => ({ value: value as object }),
      },
    };
    const agent = new Agent({
      name: 'Async output Agent',
      instructions: 'Return structured output.',
      outputType,
      model: new ScriptedModel([
        modelResponse({
          output: [fakeModelMessage('{}')],
          usage: new Usage(),
        }),
      ]),
    });
    const invalidFinalOutput = vi.fn(() => ({ finalOutput: {} }));

    await expect(
      run(agent, 'test', {
        errorHandlers: { invalidFinalOutput },
      }),
    ).rejects.toThrow(/validation returned a Promise/);
    expect(invalidFinalOutput).not.toHaveBeenCalled();
  });
  it('processes callable Standard Schema final output', () => {
    const standard = {
      version: 1 as const,
      vendor: 'test',
      types: undefined as unknown as {
        input: { value: string };
        output: { value: string };
      },
      jsonSchema: {
        input: () => ({
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
        }),
        output: () => ({ type: 'object' }),
      },
      validate: (value: unknown) => ({
        value: value as { value: string },
      }),
    };
    const outputType = Object.assign(() => {}, { '~standard': standard });
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType,
    });

    expect(agent.processFinalOutput('{"value":"ok"}')).toEqual({
      value: 'ok',
    });
  });
  it('rejects input-dependent asynchronous final-output validation', () => {
    const validate = vi.fn((value: unknown) =>
      typeof value === 'undefined'
        ? { value: {} }
        : Promise.resolve({ value: value as object }),
    );
    const outputType: StandardSchemaWithJSON<object> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        types: undefined as unknown as { input: object; output: object },
        jsonSchema: {
          input: () => ({
            type: 'object',
            properties: {},
            additionalProperties: false,
          }),
          output: () => ({ type: 'object' }),
        },
        validate,
      },
    };
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType,
    });

    expect(validate).not.toHaveBeenCalled();
    expect(() => agent.processFinalOutput('{}')).toThrow(
      /validation returned a Promise/,
    );
    expect(validate).toHaveBeenCalledOnce();
    expect(validate).toHaveBeenCalledWith({});
  });
  it('rejects validation-only Standard Schema agent output', () => {
    expect(
      () =>
        new Agent({
          name: 'Test Agent',
          instructions: 'You do tests.',
          outputType: {
            '~standard': {
              version: 1,
              vendor: 'test',
              validate: (value: unknown) => ({ value }),
            },
          } as never,
        }),
    ).toThrow(/must provide both.*validate.*jsonSchema/);
  });
  it('rejects unsupported Standard JSON Schema at Agent construction', () => {
    const outputType: StandardSchemaWithJSON<object> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        types: undefined as unknown as { input: object; output: object },
        jsonSchema: {
          input: () => ({
            type: 'object',
            allOf: [{ type: 'object' }],
          }),
          output: () => ({ type: 'object' }),
        },
        validate: (value) => ({ value: value as object }),
      },
    };

    expect(
      () =>
        new Agent({
          name: 'Unsupported output Agent',
          instructions: 'Return structured output.',
          outputType,
        }),
    ).toThrow(/unsupported keyword `allOf`/);
  });
  it('should process final output (json schema)', async () => {
    const agent = new Agent({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType: {
        type: 'json_schema',
        name: 'TestOutput',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            message: { type: 'string' },
          },
          required: ['message'],
          additionalProperties: false,
        },
      },
    });
    const result1 = agent.processFinalOutput('{"message": "Hi, how are you?"}');
    expect(result1).toEqual({ message: 'Hi, how are you?' });
  });
  it('should create an instance using create method', async () => {
    const agent = Agent.create({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType: z.object({ message: z.string() }),
    });
    const result1 = agent.processFinalOutput('{"message": "Hi, how are you?"}');
    expect(result1).toEqual({ message: 'Hi, how are you?' });
  });
  it('should create an instance using create method + handoffs', async () => {
    const agent = Agent.create({
      name: 'Test Agent',
      instructions: 'You do tests.',
      outputType: z.object({ message: z.string() }),
      handoffs: [
        Agent.create({
          name: 'Test Agent 2',
          instructions: 'You do tests.',
          outputType: z.object({ message: z.string() }),
        }),
      ],
    });
    const result1 = agent.processFinalOutput('{"message": "Hi, how are you?"}');
    expect(result1).toEqual({ message: 'Hi, how are you?' });
  });
});
