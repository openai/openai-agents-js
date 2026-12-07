import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RunContext,
  setTraceProcessors,
  setTracingDisabled,
  withTrace,
  type Span,
  type Trace,
  type TracingProcessor,
} from '../src';
import {
  addSandboxEventSink,
  clearSandboxEventSinks,
  shell,
  type ExecCommandArgs,
  type SandboxSession,
  type WriteStdinArgs,
} from '../src/sandbox';
import {
  Manifest,
  UnixLocalSandboxClient,
  UnixLocalSandboxSession,
} from '../src/sandbox/local';

class RecordingProcessor implements TracingProcessor {
  spans: Span<any>[] = [];

  async onTraceStart(_trace: Trace): Promise<void> {}
  async onTraceEnd(_trace: Trace): Promise<void> {}
  async onSpanStart(_span: Span<any>): Promise<void> {}
  async onSpanEnd(span: Span<any>): Promise<void> {
    this.spans.push(span);
  }
  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}

  commandSpans() {
    return this.spans.filter(
      (span) =>
        span.spanData.type === 'custom' &&
        ['sandbox.exec', 'sandbox.write_stdin'].includes(span.spanData.name),
    );
  }
}

function toolsFor(session: SandboxSession) {
  const tools = shell().bind(session).tools();
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const selected = tools.find((tool) => tool.name === name);
    if (selected?.type !== 'function') {
      throw new Error(`Missing shell tool: ${name}`);
    }
    const result = await selected.invoke(
      new RunContext(),
      JSON.stringify(args),
    );
    expect(typeof result).toBe('string');
    return result as string;
  };
  return {
    exec: (args: Record<string, unknown>) =>
      invoke('exec_command', {
        shell: '/bin/sh',
        login: false,
        yield_time_ms: 10_000,
        ...args,
      }),
    poll: (args: Record<string, unknown>) =>
      invoke('write_stdin', { yield_time_ms: 10_000, ...args }),
  };
}

function sessionId(output: string): number {
  const id = Number(output.match(/Process running with session ID (\d+)/)?.[1]);
  expect(id).toBeGreaterThan(0);
  return id;
}

function expectExit(span: Span<any>, code: number | undefined): void {
  expect(span.spanData.data.exit_code).toBe(code);
  expect(span.spanData.data['process.exit.code']).toBe(code);
  expect(span.error).toBeNull();
}

describe.skipIf(process.platform === 'win32')(
  'sandbox shell exit traces',
  () => {
    let rootDir: string;
    let processor: RecordingProcessor;
    let sessions: UnixLocalSandboxSession[];

    beforeEach(async () => {
      rootDir = await mkdtemp(join(tmpdir(), 'agents-core-shell-exit-'));
      sessions = [];
      processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
    });

    afterEach(async () => {
      clearSandboxEventSinks();
      await Promise.all(sessions.map((session) => session.close()));
      await rm(rootDir, { recursive: true, force: true });
      setTracingDisabled(true);
      setTraceProcessors([]);
    });

    const createSession = async () => {
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      }).create(new Manifest());
      sessions.push(session);
      return session;
    };

    // The genuine 127 and stdin-gated polling cases adapt @aikins01's #2183 tests.
    it.each([0, 3, 127, 143])(
      'records a native non-TTY exit %s without changing model output or span status',
      async (code) => {
        const { exec } = toolsFor(await createSession());
        const output = await withTrace('shell exit', () =>
          exec({ cmd: `printf marker; exit ${code}` }),
        );

        expect(output).toMatch(
          new RegExp(
            `^Chunk ID: [a-f0-9]{6}\\nWall time: \\d+\\.\\d{4} seconds\\nProcess exited with code ${code}\\nOutput:\\nmarker$`,
          ),
        );
        expect(processor.commandSpans()).toHaveLength(1);
        expectExit(processor.commandSpans()[0], code);
      },
    );

    it.each([
      { cmd: 'true', shell: '/missing/agents-shell', diagnostic: /ENOENT/u },
      { cmd: 'kill -TERM $$', shell: '/bin/sh', diagnostic: /Output:\n$/u },
    ])(
      'omits an exit for $cmd while preserving its model result',
      async (args) => {
        const { exec } = toolsFor(await createSession());
        const { diagnostic, ...input } = args;
        const output = await withTrace('unobserved shell exit', () =>
          exec(input),
        );

        expect(output).toContain('Process exited with code 1\n');
        expect(output).toMatch(diagnostic);
        expect(processor.commandSpans()).toHaveLength(1);
        expectExit(processor.commandSpans()[0], undefined);
      },
    );

    it('omits PTY bridge exits, including a later terminal poll', async () => {
      const { exec, poll } = toolsFor(await createSession());
      await withTrace('PTY exit', async () => {
        expect(await exec({ cmd: 'exit 3', tty: true })).toContain(
          'Process exited with code 3\n',
        );
        const id = sessionId(
          await exec({ cmd: 'read line; exit 7', tty: true, yield_time_ms: 0 }),
        );
        expect(await poll({ session_id: id, chars: 'done\n' })).toContain(
          'Process exited with code 7\n',
        );
      });

      expect(processor.commandSpans()).toHaveLength(3);
      processor.commandSpans().forEach((span) => expectExit(span, undefined));
    });

    it('records only the terminal poll and leaves a stale poll without metadata', async () => {
      const { exec, poll } = toolsFor(await createSession());
      await withTrace('polled shell exit', async () => {
        const id = sessionId(
          await exec({ cmd: 'read a; read b; exit 7', yield_time_ms: 0 }),
        );
        expect(
          await poll({ session_id: id, chars: 'a\n', yield_time_ms: 0 }),
        ).toContain(`Process running with session ID ${id}\n`);
        expect(await poll({ session_id: id, chars: 'b\n' })).toContain(
          'Process exited with code 7\n',
        );
        expect(await poll({ session_id: id })).toContain(
          `Process exited with code 1\nOutput:\nwrite_stdin failed: session not found: ${id}`,
        );
      });

      const spans = processor.commandSpans();
      expect(spans.map((span) => span.spanData.name)).toEqual([
        'sandbox.exec',
        'sandbox.write_stdin',
        'sandbox.write_stdin',
        'sandbox.write_stdin',
      ]);
      [undefined, undefined, 7, undefined].forEach((code, index) =>
        expectExit(spans[index], code),
      );
    });

    it('gives one terminal poll ownership when two stock polls overlap', async () => {
      const { exec, poll } = toolsFor(await createSession());
      let markStarted!: () => void;
      const firstPollStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      addSandboxEventSink((event) => {
        if (event.name === 'sandbox.write_stdin' && event.phase === 'start') {
          markStarted();
        }
      });

      const outputs = await withTrace('overlapping shell polls', async () => {
        const id = sessionId(
          await exec({ cmd: 'read line; exit 7', yield_time_ms: 0 }),
        );
        const first = poll({ session_id: id });
        await firstPollStarted;
        // Let the first invocation finish its async start hooks before releasing stdin.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const second = poll({ session_id: id, chars: 'done\n' });
        return await Promise.all([first, second]);
      });

      outputs.forEach((output) =>
        expect(output).toContain('Process exited with code 7\n'),
      );
      const spans = processor.commandSpans();
      expect(spans).toHaveLength(3);
      expectExit(spans[0], undefined);
      const owners = spans
        .slice(1)
        .filter((span) => span.spanData.data.exit_code === 7);
      expect(owners).toHaveLength(1);
      spans
        .slice(1)
        .forEach((span) =>
          expectExit(span, span === owners[0] ? 7 : undefined),
        );
    });

    it('keeps an awaited event sink diagnostic out of the original command span', async () => {
      const session = await createSession();
      const { exec } = toolsFor(session);
      let diagnostics = 0;
      addSandboxEventSink(async (event) => {
        if (event.name === 'sandbox.exec' && event.phase === 'end') {
          const result = await session.exec({
            cmd: 'exit 29',
            shell: '/bin/sh',
            login: false,
            yieldTimeMs: 10_000,
          });
          expect(result.exitCode).toBe(29);
          diagnostics += 1;
        }
      });

      const output = await withTrace('shell with diagnostic', () =>
        exec({ cmd: 'exit 3' }),
      );
      expect(output).toContain('Process exited with code 3\n');
      expect(diagnostics).toBe(1);
      expect(processor.commandSpans()).toHaveLength(1);
      expectExit(processor.commandSpans()[0], 3);
    });

    it.each([false, true])(
      'preserves clone-and-forward adapters without adding argument properties (tty=%s)',
      async (tty) => {
        const session = await createSession();
        const adapter: SandboxSession = {
          state: session.state,
          supportsPty: () => session.supportsPty(),
          execCommand: async (args: ExecCommandArgs) => {
            expect(Reflect.ownKeys(args).sort()).toEqual([
              'cmd',
              'login',
              'maxOutputTokens',
              'runAs',
              'shell',
              'tty',
              'workdir',
              'yieldTimeMs',
            ]);
            return await session.execCommand(structuredClone(args));
          },
          writeStdin: async (args: WriteStdinArgs) => {
            expect(Reflect.ownKeys(args).sort()).toEqual([
              'chars',
              'maxOutputTokens',
              'sessionId',
              'yieldTimeMs',
            ]);
            return await session.writeStdin(structuredClone(args));
          },
        };
        const { exec, poll } = toolsFor(adapter);
        await withTrace('forwarded shell exit', async () => {
          const id = sessionId(
            await exec({ cmd: 'read line; exit 3', tty, yield_time_ms: 0 }),
          );
          expect(await poll({ session_id: id, chars: 'done\n' })).toContain(
            'Process exited with code 3\n',
          );
        });
        expect(processor.commandSpans()).toHaveLength(2);
        processor.commandSpans().forEach((span) => expectExit(span, undefined));
      },
    );

    it.each(['execCommand', 'exec'] as const)(
      'omits metadata when an overridden %s performs multiple commands with the same args',
      async (method) => {
        const primary = await createSession();
        const secondary = await createSession();
        await writeFile(
          join(secondary.state.workspaceRootPath, 'marker'),
          'exists',
        );
        const Session =
          method === 'execCommand'
            ? class extends UnixLocalSandboxSession {
                override async execCommand(
                  args: ExecCommandArgs,
                ): Promise<string> {
                  expect((await super.exec(args)).exitCode).toBe(1);
                  return await secondary.execCommand(args);
                }
              }
            : class extends UnixLocalSandboxSession {
                override async exec(args: ExecCommandArgs) {
                  expect((await super.exec(args)).exitCode).toBe(1);
                  return await secondary.exec(args);
                }
              };
        const adapter = new Session({
          state: { ...primary.state, workspaceRootOwned: false },
        });
        sessions.push(adapter);
        const { exec } = toolsFor(adapter);
        const output = await withTrace('fallback shell exit', () =>
          exec({ cmd: 'test -f marker' }),
        );
        expect(output).toContain('Process exited with code 0\n');
        expect(processor.commandSpans()).toHaveLength(1);
        expectExit(processor.commandSpans()[0], undefined);
      },
    );

    it('reads an exec getter once and preserves its selected implementation', async () => {
      const session = await createSession();
      const stockExec = session.exec;
      let reads = 0;
      Object.defineProperty(session, 'exec', {
        get() {
          reads += 1;
          return reads === 1
            ? stockExec
            : async (args: ExecCommandArgs) =>
                await stockExec.call(session, { ...args, cmd: 'exit 19' });
        },
      });
      const { exec } = toolsFor(session);
      const output = await withTrace('getter shell exit', () =>
        exec({ cmd: 'exit 3' }),
      );

      expect(output).toContain('Process exited with code 3\n');
      expect(reads).toBe(1);
      expect(processor.commandSpans()).toHaveLength(1);
      expectExit(processor.commandSpans()[0], 3);
    });

    it.each([
      { terminalPoll: false, accessor: false },
      { terminalPoll: true, accessor: false },
      { terminalPoll: false, accessor: true },
    ])(
      'preserves success with processor-owned data (terminal poll=$terminalPoll, accessor=$accessor)',
      async ({ terminalPoll, accessor }) => {
        processor.onSpanStart = async (span) => {
          if (span.spanData.type !== 'custom') return;
          if (accessor) {
            const data = span.spanData.data;
            Object.defineProperty(span.spanData, 'data', {
              enumerable: true,
              get: () => data,
              set: () => {
                throw new Error('Processor owns its attributes');
              },
            });
          } else {
            Object.freeze(span.spanData);
          }
        };
        const session = await createSession();
        const { exec, poll } = toolsFor(session);
        const command = 'printf once >> completed; exit 0';
        const output = await withTrace('frozen span data', async () => {
          if (!terminalPoll) return exec({ cmd: command });
          const id = sessionId(
            await exec({ cmd: 'read line; ' + command, yield_time_ms: 0 }),
          );
          return poll({ session_id: id, chars: 'done\n' });
        });
        expect(output).toContain('Process exited with code 0\nOutput:\n');
        expect(
          await readFile(
            join(session.state.workspaceRootPath, 'completed'),
            'utf8',
          ),
        ).toBe('once');
        processor.commandSpans().forEach((span) => expectExit(span, undefined));
      },
    );

    it('keeps untraced and disabled-tracing commands usable without emitted spans', async () => {
      const { exec } = toolsFor(await createSession());
      setTracingDisabled(true);
      expect(await exec({ cmd: 'exit 3' })).toContain(
        'Process exited with code 3\n',
      );
      expect(
        await withTrace('disabled shell exit', () => exec({ cmd: 'exit 3' })),
      ).toContain('Process exited with code 3\n');
      expect(processor.commandSpans()).toHaveLength(0);
    });
  },
);
