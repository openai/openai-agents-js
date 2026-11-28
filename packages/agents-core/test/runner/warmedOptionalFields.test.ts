import { expect, it, vi } from 'vitest';
import { captureTextHistory } from '../../src/runner/orderedInput';
import type { AgentInputItem } from '../../src/types';

it('does not restore inherited optional fields after a warmed layout', () => {
  for (const key of ['id', 'phase'] as const) {
    const source: AgentInputItem[] = Array.from({ length: 48 }, (_, index) => ({
      role: 'user' as const,
      content: String(index),
      [key]: 'saved',
    }));
    const warm = captureTextHistory(source, [...source]);
    expect(warm).toBeDefined();
    expect(Object.getOwnPropertyDescriptor(warm!.read()[0], key)?.value).toBe(
      'saved',
    );
    for (const item of source) delete (item as Record<string, unknown>)[key];
    const prior = Object.getOwnPropertyDescriptor(Object.prototype, key);
    let copies: AgentInputItem[];
    try {
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        writable: true,
        enumerable: true,
        value: 'inherited',
      });
      copies =
        captureTextHistory(source, [...source])?.read() ??
        structuredClone(source);
    } finally {
      if (prior) Object.defineProperty(Object.prototype, key, prior);
      else Reflect.deleteProperty(Object.prototype, key);
    }
    expect(Object.getOwnPropertyDescriptor(copies[0], key)).toBeUndefined();
    expect(Object.keys(copies[0])).toStrictEqual(['role', 'content']);
    expect(copies).toStrictEqual(source);
  }
});

it('separates cached headers when message helpers share a writer', async () => {
  vi.resetModules();
  vi.doMock('../../src/helpers/message', async () => {
    const actual = await vi.importActual<
      typeof import('../../src/helpers/message')
    >('../../src/helpers/message');
    const shared = (content: string) => ({ role: 'user' as const, content });
    return { ...actual, user: shared, system: shared };
  });
  try {
    const { captureTextHistory: capture } =
      await import('../../src/runner/orderedInput');
    const users: AgentInputItem[] = Array.from({ length: 48 }, (_, index) => ({
      type: 'message' as const,
      role: 'user' as const,
      content: [{ type: 'input_text' as const, text: String(index) }],
      providerData: undefined,
      id: String(index),
    }));
    expect(capture(users, [...users])?.read()[0].role).toBe('user');
    const systems: AgentInputItem[] = Array.from(
      { length: 48 },
      (_, index) => ({
        type: 'message' as const,
        role: 'system' as const,
        content: String(index),
        providerData: undefined,
        id: String(index),
      }),
    );
    const copied = capture(systems, [...systems])?.read();
    expect(copied).toBeDefined();
    expect(copied?.map((item) => item.role)).toStrictEqual(
      systems.map(() => 'system'),
    );
  } finally {
    vi.doUnmock('../../src/helpers/message');
    vi.resetModules();
  }
});
