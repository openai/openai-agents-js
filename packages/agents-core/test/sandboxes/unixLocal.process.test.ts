import {
  execFile,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Manifest,
  UnixLocalSandboxClient,
  UnixLocalSandboxSession,
} from '../../src/sandbox/local';
import { withUnixLocalFileAccess } from '../../src/sandbox/sandboxes/shared/unixLocalFiles';

const execFileAsync = promisify(execFile);
const ACTIVE_PROCESS_POLL_MS = 50;
const ACTIVE_PROCESS_MAX_POLLS = 80;

// Keep real PTY output without macOS controlling-terminal exit teardown.
const forkPtyWithoutControllingTerminal = String.raw`
def fork_without_controlling_terminal(*, retain_slave=False):
    master, slave = pty.openpty()
    pid = os.fork()
    if pid == 0:
        os.close(master)
        for target in (0, 1, 2):
            os.dup2(slave, target)
        if slave > 2:
            os.close(slave)
        return 0, -1
    if not retain_slave:
        os.close(slave)
    return pid, master
`;

describe('UnixLocalSandboxClient process sessions', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'agents-core-sandbox-test-'));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('isolates the PTY host interpreter from workspace Python modules', async () => {
    const client = new UnixLocalSandboxClient({ workspaceBaseDir: rootDir });
    const session = await client.create(
      new Manifest({
        entries: {
          'pty.py': {
            type: 'file',
            content: 'raise RuntimeError("workspace module loaded")',
          },
        },
      }),
    );
    try {
      const result = await session.exec({
        cmd: 'printf isolated',
        shell: '/bin/sh',
        login: false,
        tty: true,
        yieldTimeMs: 5000,
      });
      expect(result.output).toContain('isolated');
    } finally {
      await session.close();
    }
  });

  it('closes the child before exec yields its first session ID', async () => {
    const session = await new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    }).create(new Manifest());
    const pidFile = join(session.state.workspaceRootPath, 'pid');
    let pid: number | undefined;
    try {
      const running = session.exec({
        cmd: 'echo $$ > pid; exec sleep 15',
        login: false,
        shell: '/bin/sh',
        yieldTimeMs: 10_000,
      });
      await vi.waitFor(async () => {
        pid = Number(await readFile(pidFile, 'utf8'));
        expect(pid).toBeGreaterThan(1);
      });
      await session.close();
      expect(() => process.kill(pid!, 0)).toThrowError(
        expect.objectContaining({ code: 'ESRCH' }),
      );
      pid = undefined;
      expect((await running).sessionId).toBeUndefined();
      await expect(session.exec({ cmd: 'true' })).rejects.toThrow('closed');
    } finally {
      if (pid && pid > 1) killProcessIfRunning(pid);
      await session.close();
    }
  });

  it('keeps a timed-out launch during file cleanup and detaches inherited pipes', async () => {
    const session = await new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    }).create(new Manifest());
    const pidFile = join(session.state.workspaceRootPath, 'pids');
    let shellPid = 0;
    let descendantPid = 0;
    let closing: Promise<void> | undefined;
    try {
      // Keep the same queue used by persistWorkspace busy through the first yield.
      await withUnixLocalFileAccess(session.state, async () => {
        const running = session.exec({
          cmd: 'sleep 15 & echo $$ $! > pids; wait',
          login: false,
          shell: '/bin/sh',
          yieldTimeMs: 1000,
        });
        await vi.waitFor(async () => {
          [shellPid, descendantPid] = (await readFile(pidFile, 'utf8'))
            .trim()
            .split(' ')
            .map(Number);
          expect(shellPid).toBeGreaterThan(1);
          expect(descendantPid).toBeGreaterThan(1);
        });
        closing = session.close();
        await expect(running).rejects.toThrow('closed');
      });
      await closing;
      expect(() => process.kill(shellPid, 0)).toThrowError(
        expect.objectContaining({ code: 'ESRCH' }),
      );
      shellPid = 0;
    } finally {
      if (descendantPid > 1) killProcessIfRunning(descendantPid);
      if (shellPid > 1) killProcessIfRunning(shellPid);
      await session.close();
    }
  });

  it('cancels a pending launch on stop and accepts the next command', async () => {
    const session = await new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    }).create(new Manifest());
    try {
      const running = session.exec({ cmd: 'touch unexpected', login: false });
      await Promise.all([
        expect(running).rejects.toThrow('stopping'),
        session.stop(),
      ]);
      const next = await session.exec({
        cmd: 'test ! -e unexpected',
        login: false,
      });
      expect(next.exitCode).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('allocates a PTY for tty commands', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    const initialOutput = await session.execCommand({
      cmd: 'test -t 0 && printf "tty yes\\n" || printf "tty no\\n"',
      shell: '/bin/sh',
      login: false,
      tty: true,
      yieldTimeMs: 1_000,
    });
    const sessionId = Number(
      initialOutput.match(/Process running with session ID (\d+)/)?.[1],
    );
    const output = Number.isFinite(sessionId)
      ? `${initialOutput}${await writeUntilExit(
          {
            writeStdin: (args) => session.writeStdin(args),
          },
          sessionId,
          '',
        )}`
      : initialOutput;

    expect(output).toContain('Process exited with code 0');
    expect(output).toContain('tty yes');
    expect(output).not.toContain('tty no');
  });

  it('fails tty commands clearly when the Python PTY bridge is unavailable', async () => {
    const originalPython = process.env.OPENAI_AGENTS_PYTHON;
    const missingPython = join(rootDir, 'missing-python3');

    try {
      const client = new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      });
      const session = await client.create(new Manifest());
      process.env.OPENAI_AGENTS_PYTHON = missingPython;

      await expect(
        session.execCommand({
          cmd: 'printf "hello\\n"',
          shell: '/bin/sh',
          login: false,
          tty: true,
          yieldTimeMs: 1_000,
        }),
      ).rejects.toMatchObject({
        code: 'configuration_error',
        message:
          'PTY support requires Python 3. Install python3 or set OPENAI_AGENTS_PYTHON to a Python 3 executable.',
        details: expect.objectContaining({
          pythonExecutable: missingPython,
        }),
      });
    } finally {
      if (originalPython === undefined) {
        delete process.env.OPENAI_AGENTS_PYTHON;
      } else {
        process.env.OPENAI_AGENTS_PYTHON = originalPython;
      }
    }
  });

  it('checks relative PTY Python executables from the command cwd', async () => {
    const originalPython = process.env.OPENAI_AGENTS_PYTHON;
    const pythonPath = await whichPython();

    try {
      const client = new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      });
      const session = await client.create(new Manifest());
      await symlink(
        pythonPath,
        join(session.state.workspaceRootPath, 'python3'),
      );
      process.env.OPENAI_AGENTS_PYTHON = './python3';

      const output = await session.execCommand({
        cmd: 'test -t 0 && printf "tty yes\\n" || printf "tty no\\n"',
        shell: '/bin/sh',
        login: false,
        tty: true,
        yieldTimeMs: 1_000,
      });
      const finalOutput = await collectActiveCommandOutput(
        {
          writeStdin: (args) => session.writeStdin(args),
        },
        output,
      );

      expect(finalOutput).toContain('Process exited with code 0');
      expect(finalOutput).toContain('tty yes');
      expect(finalOutput).not.toContain('tty no');
    } finally {
      if (originalPython === undefined) {
        delete process.env.OPENAI_AGENTS_PYTHON;
      } else {
        process.env.OPENAI_AGENTS_PYTHON = originalPython;
      }
    }
  });

  it('supports interactive sessions with write_stdin', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    const started = await session.execCommand({
      cmd: 'read value; printf "%s\\n" "$value"',
      shell: '/bin/sh',
      login: false,
      tty: true,
      yieldTimeMs: 0,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const finished = await writeUntilExit(
      {
        writeStdin: (args) => session.writeStdin(args),
      },
      sessionId,
      'hello stdin\n',
    );

    expect(started).toContain('Process running with session ID');
    expect(finished).toContain('Process exited with code 0');
    expect(finished).toContain('hello stdin');
  });

  it.each(['drain', 'exit', 'stop'] as const)(
    'keeps PTY output flowing with buffered input (%s)',
    async (action) => {
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      }).create(new Manifest());
      const paste = 'pasted é\n'.repeat(65536);
      const expected = Buffer.from(paste + 'end');
      try {
        // A real raw terminal lets us fill both directions without echo or line limits.
        const started = await session.exec({
          cmd: `exec python3 -c '
import os, signal, sys, tty
tty.setraw(0)
os.write(1, b">")
first = os.read(0, 1)
sys.stdout.buffer.write(b"@" * 131072 + b"!")
sys.stdout.buffer.flush()
if "${action}" == "stop":
    signal.pause()
if "${action}" == "exit":
    sys.exit(7)
with open("received", "wb") as f:
    f.write(first + sys.stdin.buffer.read(${expected.length - 1}))
'`,
          shell: '/bin/sh',
          login: false,
          tty: true,
          yieldTimeMs: 0,
        });
        const sessionId = started.sessionId!;
        if (!started.output.includes('>')) {
          expect(
            await waitForOutputContaining(session, sessionId, '>'),
          ).toContain('>');
        }
        const first = await session.writeStdin({
          sessionId,
          chars: paste,
          yieldTimeMs: 0,
        });
        if (action === 'stop') {
          if (!first.includes('!')) {
            const response = await waitForOutputContaining(
              session,
              sessionId,
              '!',
            );
            expect(response.includes('!')).toBe(true);
          }
          await session.stop();
          expect(await session.writeStdin({ sessionId })).toContain(
            'session not found',
          );
          return;
        }
        const output =
          action === 'exit'
            ? await collectActiveCommandOutput(session, first)
            : first + (await writeUntilExit(session, sessionId, 'end'));
        expect(output.match(/@/g)?.length).toBe(131072);
        expect(output.includes('!')).toBe(true);
        const code = action === 'exit' ? 7 : 0;
        expect(output.includes(`Process exited with code ${code}`)).toBe(true);
        if (action === 'drain') {
          const received = await readFile(
            join(session.state.workspaceRootPath, 'received'),
          );
          expect(received.equals(expected)).toBe(true);
        }
      } finally {
        await session.close();
      }
    },
    10000,
  );

  it('drains PTY output when the child exits after partial stdin writes', async () => {
    const originalPython = process.env.OPENAI_AGENTS_PYTHON;
    const pythonPath = await whichPython();
    const controlledPython = join(rootDir, 'controlled-python');
    // A blocking wait must not wait for macOS to drain a controlling terminal.
    await writeFile(
      controlledPython,
      String.raw`#!${pythonPath}
import os
import pty
import sys

${forkPtyWithoutControllingTerminal}
# Keep queued output readable on macOS until the bridge exits.
pty.fork = lambda: fork_without_controlling_terminal(retain_slave=True)

original_write = os.write
original_waitpid = os.waitpid
forwarded_stdin = False

def waitpid_after_stdin(pid, options):
    return original_waitpid(pid, 0 if forwarded_stdin else options)

def write_with_stdin_marker(fd, data):
    global forwarded_stdin
    if fd <= 2:
        return original_write(fd, data)
    # Force short terminal writes and wait for exit only after the full line.
    written = original_write(fd, data[:3])
    forwarded_stdin = data[:written].endswith(b'\n')
    return written

os.write = write_with_stdin_marker
os.waitpid = waitpid_after_stdin
index = sys.argv.index('-c') + 1
script = sys.argv[index]
sys.argv = [sys.argv[0], *sys.argv[index+1:]]
exec(script)
`,
      { mode: 0o755 },
    );
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());
    process.env.OPENAI_AGENTS_PYTHON = controlledPython;

    try {
      // Exceed one Linux PTY read while the bridge waits for exit. Keep the
      // write small on macOS, where the terminal buffer is smaller.
      const tail = '@'.repeat(process.platform === 'linux' ? 4096 : 128);
      const started = await session.execCommand({
        cmd: `read value; test "$value" = "hello stdin" || exit 1; printf "%s\\n%s" "$value" "${tail}"; exit 7`,
        shell: '/bin/sh',
        login: false,
        tty: true,
        yieldTimeMs: 0,
      });
      const sessionId = Number(
        started.match(/Process running with session ID (\d+)/)?.[1],
      );
      const finished = await writeUntilExit(
        session,
        sessionId,
        'hello stdin\n',
      );

      expect(started).toContain('Process running with session ID');
      expect(finished).toContain('Process exited with code 7');
      expect(finished).toContain('hello stdin');
      expect(finished.match(/@/g)?.length).toBe(tail.length);
    } finally {
      if (originalPython === undefined) {
        delete process.env.OPENAI_AGENTS_PYTHON;
      } else {
        process.env.OPENAI_AGENTS_PYTHON = originalPython;
      }
      await session.close();
    }
  });

  it.each(['native', 'retained-slave'] as const)(
    'completes while a background descendant retains the PTY (%s)',
    async (terminalMode) => {
      const originalPython = process.env.OPENAI_AGENTS_PYTHON;
      const pythonPath = await whichPython();
      const controlledPython = join(rootDir, 'retained-slave-python');
      // Keep real slave descriptors open without macOS controlling-terminal revocation.
      await writeFile(
        controlledPython,
        String.raw`#!${pythonPath}
import os
import pty
import sys

${forkPtyWithoutControllingTerminal}
pty.fork = fork_without_controlling_terminal

index = sys.argv.index('-c') + 1
script = sys.argv[index]
sys.argv = [sys.argv[0], *sys.argv[index+1:]]
exec(script)
`,
        { mode: 0o755 },
      );
      const client = new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      });
      const session = await client.create(new Manifest());
      const descendantPidPath = join(
        session.state.workspaceRootPath,
        'descendant.pid',
      );
      if (terminalMode === 'retained-slave') {
        process.env.OPENAI_AGENTS_PYTHON = controlledPython;
      }

      try {
        const started = await session.execCommand({
          cmd: `trap '' HUP; sleep 600 & printf '%s' $! > descendant.pid; printf 'target output\n'; exit 7`,
          shell: '/bin/sh',
          login: false,
          tty: true,
          yieldTimeMs: 0,
        });
        const output = await collectActiveCommandOutput(session, started);

        expect(output).toContain('Process exited with code 7');
        expect(output).toContain('target output');
        const descendantPid = Number(await readFile(descendantPidPath, 'utf8'));
        expect(() => process.kill(descendantPid, 0)).not.toThrow();
      } finally {
        if (originalPython === undefined) {
          delete process.env.OPENAI_AGENTS_PYTHON;
        } else {
          process.env.OPENAI_AGENTS_PYTHON = originalPython;
        }
        const descendantPid = Number(
          await readFile(descendantPidPath, 'utf8').catch(() => ''),
        );
        try {
          if (descendantPid > 0) {
            killProcessIfRunning(descendantPid);
          }
        } finally {
          await session.close();
        }
      }
    },
  );

  it('waits for final output after observing process completion', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const baseSession = await client.create(new Manifest());
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      kill: () => true,
    }) as unknown as ChildProcessWithoutNullStreams;
    class ControlledUnixLocalSandboxSession extends UnixLocalSandboxSession {
      protected override async spawnShellCommand(): Promise<ChildProcessWithoutNullStreams> {
        return child;
      }
    }
    const session = new ControlledUnixLocalSandboxSession({
      state: baseSession.state,
    });

    const started = await session.execCommand({
      cmd: 'ignored',
      tty: true,
      yieldTimeMs: 0,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    expect(Number.isFinite(sessionId)).toBe(true);

    child.emit('close', 0, null);
    let settled = false;
    const finishedPromise = session
      .writeStdin({ sessionId, yieldTimeMs: 0 })
      .then((output) => {
        settled = true;
        return output;
      });
    await Promise.resolve();
    expect(settled).toBe(false);

    stdout.emit('data', 'late stdout\n');
    stdout.emit('close');
    stderr.emit('close');

    const finished = await finishedPromise;
    expect(finished).toContain('Process exited with code 0');
    expect(finished).toContain('late stdout');
  });

  it('returns buffered PTY output when yielding an active session', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    const started = await session.execCommand({
      cmd: 'printf "prompt> "; sleep 1; read value; printf "received:%s\\n" "$value"',
      shell: '/bin/sh',
      login: false,
      tty: true,
      yieldTimeMs: 500,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const bufferedOutput = started.includes('prompt>')
      ? started
      : await waitForOutputContaining(
          {
            writeStdin: (args) => session.writeStdin(args),
          },
          sessionId,
          'prompt>',
        );
    const polled = await session.writeStdin({
      sessionId,
      yieldTimeMs: 50,
    });
    const finished = await writeUntilExit(
      {
        writeStdin: (args) => session.writeStdin(args),
      },
      sessionId,
      'hello stdin\n',
    );

    expect(started).toContain('Process running with session ID');
    expect(bufferedOutput).toContain('prompt>');
    expect(polled).not.toContain('prompt>');
    expect(finished).toContain('Process exited with code 0');
    expect(finished).toContain('received:hello stdin');
  });

  it('honors yieldTimeMs for non-tty commands', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    const started = await session.execCommand({
      cmd: 'sleep 0.2; printf "done\\n"',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 0,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const finished = await writeUntilExit(
      {
        writeStdin: (args) => session.writeStdin(args),
      },
      sessionId,
      '',
    );

    expect(started).toContain('Process running with session ID');
    expect(finished).toContain('Process exited with code 0');
    expect(finished).toContain('done');
  });

  it('reports SIGINT-terminated non-tty commands as failures', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    const started = await session.execCommand({
      cmd: 'read value',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 0,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const interrupted = await session.writeStdin({
      sessionId,
      chars: '\u0003',
      yieldTimeMs: 1_000,
    });

    expect(started).toContain('Process running with session ID');
    expect(interrupted).toContain('Process exited with code 130');
  });

  it('returns only unread output from active sessions', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    const started = await session.execCommand({
      cmd: 'printf "ready\\n"; read value; printf "done\\n"',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 50,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    const readyOutput = started.includes('ready')
      ? started
      : await waitForOutputContaining(
          {
            writeStdin: (args) => session.writeStdin(args),
          },
          sessionId,
          'ready',
        );
    const polled = await session.writeStdin({
      sessionId,
      yieldTimeMs: 50,
    });
    const finished = await writeUntilExit(
      {
        writeStdin: (args) => session.writeStdin(args),
      },
      sessionId,
      'continue\n',
    );

    expect(readyOutput).toContain('ready');
    expect(polled).not.toContain('ready');
    expect(finished).toContain('done');
    expect(finished).not.toContain('ready');
  });

  it('keeps surrogate pairs intact when capping unread process output', async () => {
    const session = await new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    }).create(new Manifest());
    try {
      // The buffer would start halfway through the first emoji.
      await writeFile(
        join(session.state.workspaceRootPath, 'output.txt'),
        '😀🙂' + 'a'.repeat(1024 * 1024 - 3),
      );
      const result = await session.exec({
        cmd: 'cat output.txt',
        shell: '/bin/sh',
        login: false,
        yieldTimeMs: 5000,
        maxOutputTokens: 64,
      });

      const prefix = '[...2 characters truncated from process output...]\n🙂';
      expect(result.stdout.slice(0, prefix.length)).toBe(prefix);
      expect(result.output).toContain(prefix);
    } finally {
      await session.close();
    }
  });

  it('caps unread active session output', async () => {
    const client = new UnixLocalSandboxClient({
      workspaceBaseDir: rootDir,
    });
    const session = await client.create(new Manifest());

    const started = await session.execCommand({
      cmd: 'sleep 0.1; yes output | head -c 2500000; sleep 2',
      shell: '/bin/sh',
      login: false,
      yieldTimeMs: 10,
    });
    const sessionId = Number(
      started.match(/Process running with session ID (\d+)/)?.[1],
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    const output = await session.writeStdin({
      sessionId,
      chars: '',
      yieldTimeMs: 1_000,
      maxOutputTokens: 20,
    });

    expect(output).toContain('characters truncated from process output');
    expect(output.length).toBeLessThan(2_000);
    const finalOutput = output.includes('Process exited with code')
      ? output
      : await writeUntilExit(
          {
            writeStdin: (args) => session.writeStdin(args),
          },
          sessionId,
          '',
        );
    expect(finalOutput).toContain('Process exited with code 0');
  }, 10_000);
});

function killProcessIfRunning(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
  }
}

async function writeUntilExit(
  session: {
    writeStdin(args: {
      sessionId: number;
      chars?: string;
      yieldTimeMs?: number;
    }): Promise<string>;
  },
  sessionId: number,
  chars: string,
): Promise<string> {
  let output = await session.writeStdin({
    sessionId,
    chars,
    yieldTimeMs: ACTIVE_PROCESS_POLL_MS,
  });
  let combinedOutput = output;

  for (
    let attempt = 0;
    attempt < ACTIVE_PROCESS_MAX_POLLS &&
    !output.includes('Process exited with code');
    attempt += 1
  ) {
    output = await session.writeStdin({
      sessionId,
      chars: '',
      yieldTimeMs: ACTIVE_PROCESS_POLL_MS,
    });
    combinedOutput += output;
  }

  return combinedOutput;
}

async function whichPython(): Promise<string> {
  const { stdout } = await execFileAsync('which', ['python3']);
  return stdout.trim();
}

async function collectActiveCommandOutput(
  session: {
    writeStdin(args: {
      sessionId: number;
      chars?: string;
      yieldTimeMs?: number;
    }): Promise<string>;
  },
  initialOutput: string,
): Promise<string> {
  const sessionId = Number(
    initialOutput.match(/Process running with session ID (\d+)/)?.[1],
  );
  if (!Number.isFinite(sessionId)) {
    return initialOutput;
  }

  return `${initialOutput}${await writeUntilExit(session, sessionId, '')}`;
}

async function waitForOutputContaining(
  session: {
    writeStdin(args: {
      sessionId: number;
      chars?: string;
      yieldTimeMs?: number;
      maxOutputTokens?: number;
    }): Promise<string>;
  },
  sessionId: number,
  expected: string,
  options: { yieldTimeMs?: number; maxOutputTokens?: number } = {},
): Promise<string> {
  let output = '';

  for (
    let attempt = 0;
    attempt < ACTIVE_PROCESS_MAX_POLLS && !output.includes(expected);
    attempt += 1
  ) {
    output += await session.writeStdin({
      sessionId,
      chars: '',
      yieldTimeMs: options.yieldTimeMs ?? ACTIVE_PROCESS_POLL_MS,
      maxOutputTokens: options.maxOutputTokens,
    });
  }

  return output;
}
