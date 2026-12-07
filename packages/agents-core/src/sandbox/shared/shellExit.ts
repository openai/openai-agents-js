import type { CustomSpanData, Span } from '../../tracing';
import { NOOP_TRACE_OR_SPAN_ID } from '../../tracing/utils';
import type {
  ExecCommandArgs,
  SandboxSessionLike,
  WriteStdinArgs,
} from '../session';

type ShellArgs = ExecCommandArgs | WriteStdinArgs;
type Observation = {
  session: SandboxSessionLike;
  method: object;
  code?: number;
};

// The stock shell owns a fresh argument object for exactly one invocation.
// Clones and calls through another implementation deliberately have no observer.
const observations = new WeakMap<ShellArgs, Observation>();

export async function withShellExitSpan<T extends ShellArgs>(
  span: Span<CustomSpanData> | undefined,
  session: SandboxSessionLike,
  args: T,
  method: (args: T) => Promise<string>,
): Promise<string> {
  if (!span || span.spanId === NOOP_TRACE_OR_SPAN_ID) {
    return Reflect.apply(method, session, [args]);
  }
  const observation: Observation = { session, method };
  observations.set(args, observation);
  try {
    const result = await Reflect.apply(method, session, [args]);
    if (observation.code !== undefined) {
      try {
        span.spanData.data = {
          ...span.spanData.data,
          exit_code: observation.code,
          'process.exit.code': observation.code,
        };
      } catch {
        // Processor-owned attributes must not change a completed command's result.
      }
    }
    return result;
  } finally {
    observations.delete(args);
  }
}

export function discardShellExit(args: ShellArgs): void {
  observations.delete(args);
}

export function recordShellExit(
  session: SandboxSessionLike,
  args: ShellArgs,
  method: object,
  code: number,
): void {
  const observation = observations.get(args);
  if (observation?.session === session && observation.method === method) {
    observation.code = code;
  }
}
