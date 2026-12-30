import { UserError } from '@openai/agents-core';

import { elapsedSeconds, formatExecResponse, truncateOutput } from './output';
import { shellQuote } from './paths';

const PTY_YIELD_TIME_MS_MIN = 250;
const PTY_EMPTY_YIELD_TIME_MS_MIN = 5_000;
const PTY_YIELD_TIME_MS_MAX = 30_000;
const PTY_WEBSOCKET_CLOSE_TIMEOUT_MS = 1_000;

const PTY_PROCESSES_MAX = 64;
const PTY_PROCESSES_PROTECTED_RECENT = 8;

const PTY_PROCESS_ID_MIN = 1_000;
const PTY_PROCESS_ID_MAX_EXCLUSIVE = 100_000;

export type PtyProcessEntry = {
  tty: boolean;
  output: string;
  /** True only after the provider can no longer append output. */
  outputClosed: boolean;
  exitCode: number | null;
  lastUsed: number;
  waiters: Set<() => void>;
  /** A provider can replace the sandbox while output is being collected. */
  isCurrent?: () => boolean;
  sendInput?: (chars: string) => Promise<void>;
  terminate?: () => Promise<void>;
  /** Carries partial UTF-8 sequences across chunk boundaries. */
  decoder?: PtyTextDecoder;
};

type PtyTextDecoder = {
  decode(
    input?: Uint8Array | ArrayBuffer,
    options?: { stream?: boolean },
  ): string;
};

export type PtyWebSocket = {
  /** Workers upgrades start delivering frames after accept(). */
  accept?: () => void;
  readyState?: number;
  binaryType?: string;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(): void;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (
    type: string,
    listener: (event: unknown) => void,
  ) => void;
  on?: (type: string, listener: (...args: unknown[]) => void) => void;
  off?: (type: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (
    type: string,
    listener: (...args: unknown[]) => void,
  ) => void;
};

export function createPtyProcessEntry(args: {
  tty?: boolean;
  sendInput?: (chars: string) => Promise<void>;
  terminate?: () => Promise<void>;
}): PtyProcessEntry {
  return {
    tty: args.tty ?? true,
    output: '',
    outputClosed: false,
    exitCode: null,
    lastUsed: Date.now(),
    waiters: new Set(),
    sendInput: args.sendInput,
    terminate: args.terminate,
  };
}

export function appendPtyOutput(
  entry: PtyProcessEntry,
  chunk: string | Uint8Array | ArrayBuffer,
): void {
  if (typeof chunk === 'string') {
    // Emit any bytes still buffered by the decoder before the string so the
    // PTY output stays in the order the process produced it.
    entry.output += flushPtyDecoder(entry);
    entry.output += chunk;
  } else {
    // A PTY chunk is an arbitrary slice of the byte stream, so a multi-byte
    // UTF-8 sequence can straddle two chunks. Reuse one streaming decoder per
    // process entry instead of decoding each chunk in isolation.
    entry.decoder ??= new TextDecoder();
    entry.output += entry.decoder.decode(chunk, { stream: true });
  }
  notifyPtyWaiters(entry);
}

export function closePtyOutput(
  entry: PtyProcessEntry,
  exitCode: number | null = null,
): void {
  if (entry.outputClosed) {
    return;
  }
  entry.output += flushPtyDecoder(entry);
  entry.outputClosed = true;
  entry.exitCode = exitCode;
  notifyPtyWaiters(entry);
}

/** Observe a provider wait that settles after its output callbacks finish. */
export function watchPtyOutput(
  entry: PtyProcessEntry,
  waitForOutputClosed: () => Promise<unknown>,
  exitCode: (result: unknown, error?: unknown) => number | null | undefined,
): void {
  void (async () => {
    try {
      const result = await waitForOutputClosed();
      closePtyOutput(entry, coerceExitCode(exitCode(result)));
    } catch (error) {
      closePtyOutput(entry, coerceExitCode(exitCode(undefined, error) ?? 1));
    }
  })();
}

export async function openPtyWebSocket(args: {
  url: string;
  providerName: string;
  headers?: Record<string, string>;
  headersUnsupportedUrl?: string;
  timeoutMs?: number;
  configure?: (socket: PtyWebSocket) => void | Promise<void>;
}): Promise<PtyWebSocket> {
  const { socket, accept } = await createWebSocket(args);
  let accepted = false;
  try {
    socket.binaryType = 'arraybuffer';
    await args.configure?.(socket);
    accept?.();
    accepted = true;
    await waitForPtyWebSocketOpen(
      socket,
      args.timeoutMs ?? 30_000,
      args.providerName,
    );
    return socket;
  } catch (error) {
    if (!accepted) {
      // Workers cannot close an upgrade until it has been accepted.
      try {
        accept?.();
      } catch {
        // Preserve the configuration failure if acceptance also fails.
      }
    }
    await closePtyWebSocket(socket).catch(() => {});
    throw error;
  }
}

export async function closePtyWebSocket(socket: PtyWebSocket): Promise<void> {
  if (socket.readyState === 3) {
    return;
  }
  let removeClose = () => {};
  let removeError = () => {};
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve) => {
      // Native WebSocket may never emit close after a failed connection.
      timeout = setTimeout(resolve, PTY_WEBSOCKET_CLOSE_TIMEOUT_MS);
      removeClose = addPtyWebSocketListener(socket, 'close', () => resolve());
      // Node ws emits an error when closing a socket that is still connecting.
      removeError = addPtyWebSocketListener(socket, 'error', () => {});
      socket.close();
    });
  } finally {
    clearTimeout(timeout);
    removeClose();
    removeError();
  }
}

export function addPtyWebSocketListener(
  socket: PtyWebSocket,
  type: string,
  listener: (event: unknown) => void,
): () => void {
  if (socket.addEventListener) {
    socket.addEventListener(type, listener);
    return () => socket.removeEventListener?.(type, listener);
  }

  if (socket.on) {
    const nodeListener = (...args: unknown[]) => {
      listener({ data: args[0] });
    };
    socket.on(type, nodeListener);
    return () => {
      if (socket.off) {
        socket.off(type, nodeListener);
      } else {
        socket.removeListener?.(type, nodeListener);
      }
    };
  }

  return () => {};
}

export class PtyProcessRegistry {
  private readonly processes = new Map<number, PtyProcessEntry>();

  register(entry: PtyProcessEntry): {
    sessionId: number;
    pruned?: PtyProcessEntry;
  } {
    const pruned = this.pruneIfNeeded();
    const sessionId = allocatePtyProcessId(this.processes);
    this.processes.set(sessionId, entry);
    return { sessionId, pruned };
  }

  get(sessionId: number): PtyProcessEntry | undefined {
    return this.processes.get(sessionId);
  }

  async terminateAll(): Promise<void> {
    const entries = [...this.processes.values()];
    this.processes.clear();
    await Promise.allSettled(entries.map((entry) => terminatePtyEntry(entry)));
  }

  async finalize(
    sessionId: number,
    entry: PtyProcessEntry,
    outputClosed: boolean,
  ): Promise<{
    processId?: number;
    exitCode?: number | null;
  }> {
    // A delayed collector can outlive removal and reuse of its numeric ID.
    const registered = this.processes.get(sessionId) === entry;
    if (!outputClosed) {
      // A provider may report an exit code before closing the output stream.
      return registered && (entry.isCurrent?.() ?? true)
        ? { processId: sessionId }
        : { exitCode: entry.exitCode };
    }

    if (registered) {
      this.processes.delete(sessionId);
      await terminatePtyEntry(entry);
    }
    return { exitCode: entry.exitCode ?? 1 };
  }

  private pruneIfNeeded(): PtyProcessEntry | undefined {
    if (this.processes.size < PTY_PROCESSES_MAX) {
      return undefined;
    }

    // Keep the most recently interacted-with sessions even if an older live PTY has to
    // be pruned; this matches the model-facing session ids used by write_stdin().
    const entries = [...this.processes.entries()];
    const protectedIds = new Set(
      [...entries]
        .sort((a, b) => b[1].lastUsed - a[1].lastUsed)
        .slice(0, PTY_PROCESSES_PROTECTED_RECENT)
        .map(([sessionId]) => sessionId),
    );
    const byLeastRecentlyUsed = entries.sort(
      (a, b) => a[1].lastUsed - b[1].lastUsed,
    );

    for (const [sessionId, entry] of byLeastRecentlyUsed) {
      if (!protectedIds.has(sessionId) && entry.outputClosed) {
        this.processes.delete(sessionId);
        return entry;
      }
    }

    for (const [sessionId, entry] of byLeastRecentlyUsed) {
      if (!protectedIds.has(sessionId)) {
        this.processes.delete(sessionId);
        return entry;
      }
    }

    return undefined;
  }
}

async function createWebSocket(args: {
  url: string;
  providerName: string;
  headers?: Record<string, string>;
  headersUnsupportedUrl?: string;
  timeoutMs?: number;
}): Promise<{ socket: PtyWebSocket; accept?: () => void }> {
  if (
    args.headers &&
    typeof globalThis.WebSocket === 'function' &&
    typeof (globalThis.WebSocket.prototype as PtyWebSocket).accept ===
      'function'
  ) {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      args.timeoutMs ?? 30_000,
    );
    try {
      const response = (await fetch(args.url.replace(/^ws/u, 'http'), {
        headers: { ...args.headers, Upgrade: 'websocket' },
        redirect: 'manual',
        signal: controller.signal,
      })) as Response & { webSocket?: PtyWebSocket };
      if (response.status !== 101 || !response.webSocket) {
        await response.body?.cancel().catch(() => {});
        throw new UserError(
          `${args.providerName} PTY WebSocket upgrade failed (status ${response.status}).`,
        );
      }
      const socket = response.webSocket;
      return { socket, accept: () => socket.accept?.() };
    } finally {
      clearTimeout(timeout);
    }
  }

  if (!args.headers && typeof globalThis.WebSocket === 'function') {
    return {
      socket: new globalThis.WebSocket(args.url) as unknown as PtyWebSocket,
    };
  }

  let wsImportError: unknown;
  try {
    const mod = (await import('ws')) as {
      WebSocket?: new (
        url: string,
        options?: { headers?: Record<string, string> },
      ) => PtyWebSocket;
      default?: new (
        url: string,
        options?: { headers?: Record<string, string> },
      ) => PtyWebSocket;
    };
    const WebSocketImpl = mod.WebSocket ?? mod.default;
    if (WebSocketImpl) {
      return {
        socket: new WebSocketImpl(
          args.url,
          args.headers ? { headers: args.headers } : undefined,
        ),
      };
    }
  } catch (error) {
    wsImportError = error;
  }

  if (typeof globalThis.WebSocket === 'function') {
    if (!args.headers || args.headersUnsupportedUrl) {
      return {
        socket: new globalThis.WebSocket(
          args.headersUnsupportedUrl ?? args.url,
        ) as unknown as PtyWebSocket,
      };
    }
  }

  if (args.headers) {
    const reason =
      wsImportError instanceof Error
        ? wsImportError.message
        : 'custom WebSocket headers are unavailable';
    throw new UserError(
      `${args.providerName} PTY WebSocket support requires the optional \`ws\` package when headers are needed. ${reason}`,
    );
  }

  throw new UserError(
    `${args.providerName} PTY support requires a WebSocket implementation.`,
  );
}

function waitForPtyWebSocketOpen(
  socket: PtyWebSocket,
  timeoutMs: number,
  providerName: string,
): Promise<void> {
  const readyState = socket.readyState;
  if (readyState === 1) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let removeOpen = () => {};
    let removeError = () => {};
    let removeClose = () => {};
    const cleanup = () => {
      removeOpen();
      removeError();
      removeClose();
      clearTimeout(timer);
    };
    const settle = (callback: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      callback();
    };
    removeOpen = addPtyWebSocketListener(socket, 'open', () => {
      settle(resolve);
    });
    removeError = addPtyWebSocketListener(socket, 'error', (event) => {
      settle(() =>
        reject(
          new UserError(
            `${providerName} PTY WebSocket failed to connect: ${formatWebSocketEvent(event)}`,
          ),
        ),
      );
    });
    removeClose = addPtyWebSocketListener(socket, 'close', () => {
      settle(() =>
        reject(
          new UserError(`${providerName} PTY WebSocket closed before opening.`),
        ),
      );
    });
    const timer = setTimeout(() => {
      settle(() =>
        reject(
          new UserError(`${providerName} PTY WebSocket connection timed out.`),
        ),
      );
    }, timeoutMs);
    if (socket.readyState === 1) {
      settle(resolve);
      return;
    }
  });
}

export async function collectPtyOutput(args: {
  entry: PtyProcessEntry;
  yieldTimeMs: number;
  maxOutputTokens?: number;
}): Promise<{
  text: string;
  originalTokenCount?: number;
  outputClosed: boolean;
}> {
  const deadline = Date.now() + args.yieldTimeMs;
  let output = consumePtyOutput(args.entry);

  while (!args.entry.outputClosed && Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    await waitForPtyNotification(args.entry, remainingMs);
    output += consumePtyOutput(args.entry);
  }

  // Capture closure with the final drain. A caller may resume after more output
  // arrives, so finalization must use this snapshot rather than the live entry.
  const outputClosed = args.entry.outputClosed;
  output += consumePtyOutput(args.entry);

  return { ...truncateOutput(output, args.maxOutputTokens), outputClosed };
}

export async function writePtyStdin(args: {
  providerName: string;
  registry: PtyProcessRegistry;
  sessionId: number;
  chars?: string;
  yieldTimeMs?: number;
  maxOutputTokens?: number;
}): Promise<string> {
  const entry = args.registry.get(args.sessionId);
  if (!entry) {
    return formatExecResponse({
      output: `write_stdin failed: session not found: ${args.sessionId}`,
      wallTimeSeconds: 0,
      exitCode: 1,
    });
  }

  const start = Date.now();
  const chars = args.chars ?? '';
  if (chars.length > 0) {
    if (!entry.tty || !entry.sendInput) {
      throw new UserError(
        `${args.providerName} stdin is not available for this process.`,
      );
    }
    await entry.sendInput(chars);
  }

  const output = await collectPtyOutput({
    entry,
    yieldTimeMs: resolvePtyWriteYieldTimeMs(
      args.yieldTimeMs ?? 250,
      chars.length === 0,
    ),
    maxOutputTokens: args.maxOutputTokens,
  });
  entry.lastUsed = Date.now();
  const finalized = await args.registry.finalize(
    args.sessionId,
    entry,
    output.outputClosed,
  );

  return formatExecResponse({
    output: output.text,
    wallTimeSeconds: elapsedSeconds(start),
    sessionId: finalized.processId,
    exitCode: finalized.exitCode,
    originalTokenCount: output.originalTokenCount,
  });
}

export async function formatPtyExecUpdate(args: {
  registry: PtyProcessRegistry;
  sessionId: number;
  entry: PtyProcessEntry;
  startTime: number;
  yieldTimeMs?: number;
  maxOutputTokens?: number;
}): Promise<string> {
  const output = await collectPtyOutput({
    entry: args.entry,
    yieldTimeMs: clampPtyYieldTimeMs(args.yieldTimeMs ?? 10_000),
    maxOutputTokens: args.maxOutputTokens,
  });
  const finalized = await args.registry.finalize(
    args.sessionId,
    args.entry,
    output.outputClosed,
  );

  return formatExecResponse({
    output: output.text,
    wallTimeSeconds: elapsedSeconds(args.startTime),
    sessionId: finalized.processId,
    exitCode: finalized.exitCode,
    originalTokenCount: output.originalTokenCount,
  });
}

export function shellCommandForPty(args: {
  cmd: string;
  shell?: string;
  login?: boolean;
}): string {
  const shellPath = args.shell ?? '/bin/sh';
  const login = args.shell ? (args.login ?? true) : false;
  const flag = login ? '-lc' : '-c';
  return `${shellPath} ${flag} ${shellQuote(args.cmd)}`;
}

function clampPtyYieldTimeMs(yieldTimeMs: number): number {
  return Math.max(
    PTY_YIELD_TIME_MS_MIN,
    Math.min(PTY_YIELD_TIME_MS_MAX, yieldTimeMs),
  );
}

function resolvePtyWriteYieldTimeMs(
  yieldTimeMs: number,
  inputEmpty: boolean,
): number {
  const normalized = clampPtyYieldTimeMs(yieldTimeMs);
  return inputEmpty
    ? Math.max(normalized, PTY_EMPTY_YIELD_TIME_MS_MIN)
    : normalized;
}

function allocatePtyProcessId(processes: Map<number, PtyProcessEntry>): number {
  while (true) {
    const processId =
      Math.floor(
        Math.random() * (PTY_PROCESS_ID_MAX_EXCLUSIVE - PTY_PROCESS_ID_MIN),
      ) + PTY_PROCESS_ID_MIN;
    if (!processes.has(processId)) {
      return processId;
    }
  }
}

function flushPtyDecoder(entry: PtyProcessEntry): string {
  if (!entry.decoder) {
    return '';
  }
  const rest = entry.decoder.decode();
  entry.decoder = undefined;
  return rest;
}

function consumePtyOutput(entry: PtyProcessEntry): string {
  const output = entry.output;
  entry.output = '';
  return output;
}

function waitForPtyNotification(
  entry: PtyProcessEntry,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      entry.waiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    entry.waiters.add(done);
  });
}

function notifyPtyWaiters(entry: PtyProcessEntry): void {
  const waiters = [...entry.waiters];
  entry.waiters.clear();
  for (const waiter of waiters) {
    waiter();
  }
}

async function terminatePtyEntry(entry: PtyProcessEntry): Promise<void> {
  try {
    await entry.terminate?.();
  } catch {
    // PTY cleanup is best-effort.
  }
}

function coerceExitCode(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : null;
}

function formatWebSocketEvent(event: unknown): string {
  if (event instanceof Error) {
    return event.message;
  }
  if (
    event &&
    typeof event === 'object' &&
    'message' in event &&
    typeof event.message === 'string'
  ) {
    return event.message;
  }
  return 'unknown error';
}
