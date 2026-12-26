import logger from '../src/logger';
import { fileURLToPath } from 'node:url';
import { vi, expect, it } from 'vitest';
import { Skill, Agent, handoff } from '@openai/agents-core';
import {
  RealtimeAgent,
  RealtimeSession,
  type RealtimeContextData,
} from '../src';
import { ScriptedRealtimeTransport } from '../src/testing';

it('dispatches direct skills on the active Realtime agent and replaces the catalog on update', async () => {
  const transport = new ScriptedRealtimeTransport();
  const agent = (name: string) =>
    new RealtimeAgent({
      name,
      skills: [
        new Skill({
          name,
          description: 'lookup',
          markdown: 'procedure ' + name,
        }),
      ],
    });
  const session = new RealtimeSession(agent('first'), {
    transport,
    tracingDisabled: true,
  });
  await session.connect({ apiKey: 'test' });
  await transport.expectCall('connect');
  for (const name of ['first', 'second']) {
    if (name === 'second') {
      await session.updateAgent(agent(name).clone({ name: 'new' }));
      await transport.expectCall('updateSessionConfig');
    }
    transport.emit('function_call', {
      type: 'function_call',
      name: 'read_skill',
      callId: name,
      responseId: name,
      arguments: JSON.stringify({ skill_name: name }),
    });
    expect((await transport.expectCall('sendFunctionCallOutput')).output).toBe(
      'procedure ' + name,
    );
  }
  session.close();
});

it('keeps a selection on refresh and isolates it from other agents and connections', async () => {
  const badges = await Skill.fromDirectory(
    fileURLToPath(
      new URL('../../../examples/skills/assets/badges', import.meta.url),
    ),
  );
  let instructions: string | Promise<string> = 'Help';
  const agent = new RealtimeAgent({
    name: 'desk',
    skills: [badges],
    instructions: async () => instructions,
  });
  const other = agent.clone({ name: 'other', instructions: 'Other' });
  const transport = new ScriptedRealtimeTransport();
  const session = new RealtimeSession(agent, {
    transport,
    tracingDisabled: true,
  });
  const invoke = async (callId: string, resource = true) => {
    transport.emit('function_call', {
      type: 'function_call',
      name: resource ? 'read_skill_resource' : 'read_skill',
      callId,
      responseId: callId,
      arguments: JSON.stringify({
        skill_name: 'badges',
        ...(resource ? { path: 'references/limits.txt', offset: 0 } : {}),
      }),
    });
    return (await transport.expectCall('sendFunctionCallOutput')).output;
  };
  try {
    await session.connect({ apiKey: 'test' });
    await transport.expectCall('connect');
    expect(await invoke('select', false)).toContain('references/limits.txt');
    await session.updateAgent(agent);
    await transport.expectCall('updateSessionConfig');
    expect(await invoke('refreshed')).toContain('Allow up to ten badges');
    await session.connect({ apiKey: 'test' });
    await transport.expectCall('connect');
    expect(await invoke('reconnected')).toContain('unselected');
    expect(await invoke('reselect', false)).toContain('references/limits.txt');
    // Both updates start on the selected agent, but the replacement commits first.
    const switching = session.updateAgent(other);
    let resume!: (value: string) => void;
    instructions = new Promise<string>((resolve) => (resume = resolve));
    const returning = session.updateAgent(agent);
    await switching;
    await transport.expectCall('updateSessionConfig');
    expect(await invoke('other')).toContain('unselected');
    resume('Help again');
    await returning;
    await transport.expectCall('updateSessionConfig');
    expect(session.currentAgent).toBe(agent);
    expect(await invoke('returned')).toContain('unselected');
  } finally {
    session.close();
  }
});

it('preserves read-only discovery on a Realtime clone', () => {
  const desk = new RealtimeAgent({
    name: 'desk',
    skills: [
      new Skill({
        name: 'policy',
        description: 'lookup',
        markdown: 'return policy',
      }),
    ],
  });
  expect(() => desk.clone({ skillConfig: { catalog: 'compact' } })).toThrow(
    'Realtime',
  );
});

it('refuses an executable catalog returned by a wrapped voice handoff', async () => {
  const postage = await Skill.fromDirectory(
    fileURLToPath(
      new URL('../../../examples/skills/assets/postage', import.meta.url),
    ),
    { allowScripts: true },
  );
  const target = new Agent<RealtimeContextData<unknown>>({
    name: 'post',
    skills: [postage],
    skillConfig: { selectedSkills: ['postage'] },
  });
  const agent = new RealtimeAgent<unknown>({
    name: 'desk',
    handoffs: [handoff(target, { toolNameOverride: 'transfer' })],
  });
  const transport = new ScriptedRealtimeTransport();
  const session = new RealtimeSession(agent, {
    transport,
    tracingDisabled: true,
  });
  const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
  try {
    const errors: unknown[] = [];
    session.on('error', (event) => errors.push(event.error));
    await session.connect({ apiKey: 'test' });
    await transport.expectCall('connect');
    transport.emit('function_call', {
      type: 'function_call',
      name: 'transfer',
      callId: 'handoff',
      responseId: 'one',
      arguments: '{}',
    });
    await vi.waitFor(() => expect(errors.length).toBe(1));
    expect(String(errors[0])).toContain(
      'Realtime skills require a RealtimeAgent target.',
    );

    expect(session.currentAgent.name).toBe('desk');
    expect(transport.calls.map((c) => c.method)).not.toContain(
      'updateSessionConfig',
    );
  } finally {
    log.mockRestore();
    session.close();
  }
});
