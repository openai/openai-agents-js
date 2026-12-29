import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { SandboxConfigurationError } from '../../errors';

const PTY_BRIDGE_UID_ENV = '__OPENAI_AGENTS_PTY_UID';
const PTY_BRIDGE_GID_ENV = '__OPENAI_AGENTS_PTY_GID';
const PTY_BRIDGE_PYTHON_CHECK_SCRIPT = String.raw`
import pty
import select
import signal
import sys

sys.exit(0 if sys.version_info[0] >= 3 else 1)
`;
const PTY_BRIDGE_SCRIPT = String.raw`
import errno
import os
import pty
import select
import signal
import sys

PTY_CHILD_SIGNAL_DEFAULTS = (signal.SIGINT, signal.SIGQUIT)

def restore_pty_child_signal_defaults():
    for signum in PTY_CHILD_SIGNAL_DEFAULTS:
        signal.signal(signum, signal.SIG_DFL)

executable = sys.argv[1]
argv = sys.argv[1:]
pid, fd = pty.fork()

if pid == 0:
    try:
        uid = os.environ.pop('__OPENAI_AGENTS_PTY_UID', '')
        gid = os.environ.pop('__OPENAI_AGENTS_PTY_GID', '')
        if uid and int(uid) != os.getuid():
            import pwd
            account = pwd.getpwuid(int(uid))
            os.initgroups(account.pw_name, int(gid) if gid else account.pw_gid)
        if gid:
            os.setgid(int(gid))
        if uid:
            os.setuid(int(uid))
        restore_pty_child_signal_defaults()
        child_env = os.environ.pop('__OPENAI_AGENTS_PTY_CHILD_ENV', None)
        if child_env is not None:
            import json
            os.execvpe(executable, argv, json.loads(child_env))
        else:
            os.execvpe(executable, argv, os.environ)
    except BaseException as exc:
        os.write(2, (str(exc) + '\n').encode())
        os._exit(127)

def forward_signal(signum, _frame):
    try:
        os.kill(pid, signum)
    except ProcessLookupError:
        pass

signal.signal(signal.SIGTERM, forward_signal)
signal.signal(signal.SIGINT, forward_signal)

os.set_blocking(fd, False)
exit_status = 0
stdin_open = True
pending = b''
drain_remaining = None

# The target PID owns completion; descendants may keep the terminal open.
while drain_remaining is None or drain_remaining > 0:
    readable = [fd]
    writable = []
    # Finish one chunk before accepting more input, while still draining output.
    if stdin_open and drain_remaining is None:
        if pending:
            writable.append(fd)
        else:
            readable.append(sys.stdin.fileno())
    try:
        ready, write_ready, _ = select.select(readable, writable, [], 0.1 if drain_remaining is None else 0)
    except OSError:
        break

    if not ready and drain_remaining is not None:
        break

    if fd in ready:
        try:
            data = os.read(fd, 4096 if drain_remaining is None else min(4096, drain_remaining))
        except BlockingIOError:
            if drain_remaining is not None:
                break
            data = None
        except OSError as exc:
            if exc.errno == errno.EIO:
                data = b''
            else:
                raise
        if data:
            os.write(sys.stdout.fileno(), data)
            if drain_remaining is not None:
                drain_remaining -= len(data)
        elif data == b'':
            break

    if drain_remaining is None:
        waited_pid, status = os.waitpid(pid, os.WNOHANG)
        if waited_pid == pid:
            if os.WIFEXITED(status):
                exit_status = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                exit_status = 128 + os.WTERMSIG(status)
            # Linux FIONREAD can report only the first batch of queued PTY data.
            # Drain immediately readable batches, with a finite budget in case
            # a descendant keeps writing after the target exits.
            drain_remaining = 64 * 1024

    if drain_remaining is not None:
        continue
    if sys.stdin.fileno() in ready:
        pending = os.read(sys.stdin.fileno(), 4096)
        stdin_open = bool(pending)
    if fd in write_ready:
        try:
            written = os.write(fd, pending)
            pending = pending[written:]
        except BlockingIOError:
            pass
        except OSError as exc:
            if exc.errno not in (errno.EIO, errno.EPIPE):
                raise
            stdin_open = False

try:
    _, status = os.waitpid(pid, 0)
    if os.WIFEXITED(status):
        exit_status = os.WEXITSTATUS(status)
    elif os.WIFSIGNALED(status):
        exit_status = 128 + os.WTERMSIG(status)
except ChildProcessError:
    pass

sys.exit(exit_status)
`;

const checkedPtyBridgePythonExecutables = new Set<string>();

type PseudoTerminalSpawnOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  runAs?: { uid: number; gid: number; pythonExecutable: string };
};

export function spawnInPseudoTerminal(
  executable: string,
  args: string[],
  options: PseudoTerminalSpawnOptions = {},
): ChildProcessWithoutNullStreams {
  // Apply the command's environment only after switching to the target account.
  const { runAs } = options;
  const switchingAccount = runAs && runAs.uid !== process.getuid?.();
  const commandEnv = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = switchingAccount
    ? { PATH: '/usr/bin:/bin' }
    : { ...commandEnv };
  delete env[PTY_BRIDGE_UID_ENV];
  delete env[PTY_BRIDGE_GID_ENV];
  delete env.__OPENAI_AGENTS_PTY_CHILD_ENV;
  if (switchingAccount) {
    env.__OPENAI_AGENTS_PTY_CHILD_ENV = JSON.stringify(commandEnv);
  }
  // A relative host PATH or Python override resolves under the command cwd.
  // When switching users, reuse the absolute interpreter vetted at setup.
  const pythonExecutable = switchingAccount
    ? runAs.pythonExecutable
    : (process.env.OPENAI_AGENTS_PYTHON ?? 'python3');
  assertPtyBridgePythonAvailable(pythonExecutable, {
    cwd: options.cwd,
    env,
  });

  if (runAs) {
    env[PTY_BRIDGE_UID_ENV] = String(runAs.uid);
    env[PTY_BRIDGE_GID_ENV] = String(runAs.gid);
  }

  const bridge = spawn(
    pythonExecutable,
    ['-IS', '-c', PTY_BRIDGE_SCRIPT, executable, ...args],
    {
      cwd: options.cwd,
      env,
      stdio: 'pipe',
    },
  );
  bridge.stdin.on('error', () => {
    // The bridge can exit with input still buffered. Its close event owns the final status.
  });
  return bridge;
}

function assertPtyBridgePythonAvailable(
  pythonExecutable: string,
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
  },
): void {
  const cacheKey = `${pythonExecutable}\0${options.cwd ?? ''}\0${options.env.PATH ?? ''}`;
  if (checkedPtyBridgePythonExecutables.has(cacheKey)) {
    return;
  }

  const result = spawnSync(
    pythonExecutable,
    ['-IS', '-c', PTY_BRIDGE_PYTHON_CHECK_SCRIPT],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: 'pipe',
    },
  );
  if (result.error || result.status !== 0) {
    throw new SandboxConfigurationError(
      'PTY support requires Python 3. Install python3 or set OPENAI_AGENTS_PYTHON to a Python 3 executable.',
      {
        pythonExecutable,
        cwd: options.cwd,
        path: options.env.PATH,
        status: result.status,
        signal: result.signal,
        error: result.error?.message,
        stderr: result.stderr?.toString('utf8').trim() ?? '',
      },
    );
  }

  checkedPtyBridgePythonExecutables.add(cacheKey);
}
