import { cleanupSandboxSession } from '../sandbox/runtime/sessionLifecycle';
import { skillHost } from '@openai/agents-core/_shims';
import { UserError } from '../errors';
import type {
  SandboxClientCreateArgs,
  SandboxClientOptions,
} from '../sandbox/client';
import type {
  SandboxSessionLike,
  SandboxSessionState,
} from '../sandbox/session';
import { shellQuote } from '../sandbox/shared/shell';
import { fingerprint, pathParts } from './files';
import type { Skill } from './skill';

// A formatted shell transcript cannot reliably tell us whether a command succeeded.
type ScriptSession<S extends SandboxSessionState> = SandboxSessionLike<S> &
  Required<Pick<SandboxSessionLike<S>, 'exec'>>;
type ScriptClient<
  O extends SandboxClientOptions,
  S extends SandboxSessionState,
> = {
  backendId: string;
} & (
  | {
      create(
        args: SandboxClientCreateArgs<O>,
      ): Promise<
        ScriptSession<S> & Required<Pick<SandboxSessionLike<S>, 'delete'>>
      >;
      delete?(state: S): Promise<void>;
    }
  | {
      create(args: SandboxClientCreateArgs<O>): Promise<ScriptSession<S>>;
      delete(state: S): Promise<void>;
    }
);

export type SkillScriptRunner = (
  skill: Skill,
  path: string,
  args: string[],
  checkAccess: () => void,
  signal?: AbortSignal,
) => Promise<string>;
export type ScriptRuntimeOptions = {
  runner: SkillScriptRunner;
  runtimeId: string;
  extensions: readonly string[];
  /**
   * Exact callable paths under scripts/. When set, runners receive only these
   * files from scripts/. Put shared modules and data in assets/ or references/.
   * Omit to retain the entire snapshot and expose all supported entry points.
   */
  allowedScripts?: readonly string[];
  needsApproval?: boolean;
};

/** Rotate runtimeId whenever the destination, runner privileges or policy changes. */
export class ScriptRuntime {
  readonly runner: SkillScriptRunner;
  readonly runtimeId: string;
  readonly extensions: readonly string[];
  readonly allowedScripts?: readonly string[];
  readonly needsApproval: boolean;
  constructor(options: ScriptRuntimeOptions) {
    this.runtimeId = options.runtimeId;
    this.runner = options.runner;
    this.extensions = Object.freeze([...options.extensions]);
    this.needsApproval = options.needsApproval ?? false;
    if (
      !this.runtimeId.trim() ||
      !this.extensions.length ||
      this.extensions.some((e) => !e.startsWith('.')) ||
      typeof this.runner !== 'function' ||
      typeof this.needsApproval !== 'boolean'
    )
      throw new UserError('Invalid script runtime.');
    if (options.allowedScripts) {
      this.allowedScripts = Object.freeze([...options.allowedScripts]);
      for (const path of this.allowedScripts) {
        pathParts(path);
        if (!this.accepts(path))
          throw new UserError('Expected a supported scripts/ entry.');
      }
    }
    Object.freeze(this);
  }
  private accepts(path: string) {
    return (
      path.startsWith('scripts/') &&
      this.extensions.some((ext) => path.endsWith(ext))
    );
  }
  paths(skill: Skill) {
    return skill.paths.filter(
      (path) =>
        this.accepts(path) &&
        (!this.allowedScripts || this.allowedScripts.includes(path)),
    );
  }

  /** Use a fresh disposable sandbox for each invocation. The command is an argv array. */
  static sandbox<
    O extends SandboxClientOptions,
    S extends SandboxSessionState,
  >({
    client,
    options,
    command,
    ...settings
  }: Omit<ScriptRuntimeOptions, 'runner'> & {
    client: ScriptClient<O, S>;
    options: O;
    command: readonly string[];
  }) {
    const argv = [...command];
    if (!settings.runtimeId.trim() || !argv[0]?.trim() || !client.create)
      throw new UserError(
        'Supply a sandbox command and a client supporting create.',
      );
    return new ScriptRuntime({
      ...settings,
      runtimeId: fingerprint(settings.runtimeId, client.backendId, argv),
      runner: async (skill, path, args, check, signal) => {
        const entries = Object.fromEntries(
          ['SKILL.md', ...skill.paths].map((name) => [
            name,
            {
              type: 'file' as const,
              content:
                name === 'SKILL.md'
                  ? skill.markdown
                  : skill.resourceBytes(name),
            },
          ]),
        );
        check();
        const session = await client.create({
          manifest: { entries },
          options,
        });
        let onAbort: (() => void) | undefined;
        try {
          check();
          if (!session.delete && !client.delete)
            throw new UserError('Sandbox must support deletion.');
          if (!session.exec) throw new UserError('Sandbox must support exec.');
          await session.start?.();
          check();
          signal?.throwIfAborted();
          const command = session.exec({
            // The session must own the interpreter, even when sh would fork and wait.
            cmd: 'exec ' + [...argv, path, ...args].map(shellQuote).join(' '),
            shell: '/bin/sh',
            login: false,
            tty: false,
            yieldTimeMs: 30000,
            maxOutputTokens: 65536,
          });
          // Enter the single cleanup path even while the provider is waiting for output.
          const result = signal
            ? await Promise.race([
                command,
                new Promise<never>((_, reject) => {
                  onAbort = () => reject(signal.reason);
                  if (signal.aborted) onAbort();
                  else
                    signal.addEventListener('abort', onAbort, { once: true });
                }),
              ])
            : await command;
          if (result.exitCode !== 0 || result.sessionId != null)
            return 'Skill script failed.';
          return result.stdout;
        } finally {
          if (onAbort) signal?.removeEventListener('abort', onAbort);
          try {
            await cleanupSandboxSession(session);
          } finally {
            if (!session.delete) await client.delete?.(session.state);
          }
        }
      },
    });
  }
}

export const localRuntime = new ScriptRuntime({
  runtimeId: 'sdk-local-v1',
  extensions: ['.py', '.js', '.cjs', '.mjs'],
  async runner(skill, path, args, check, signal) {
    const files = new Map(
      skill.paths.map((name) => [name, skill.resourceBytes(name)]),
    );
    files.set('SKILL.md', new TextEncoder().encode(skill.markdown));
    return (await skillHost()).runLocal(files, path, args, check, signal);
  },
});
