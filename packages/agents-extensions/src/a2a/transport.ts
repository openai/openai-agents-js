import { AgentCard } from '@a2a-js/sdk';

type Failure =
  'request' | 'authorization' | 'timeout' | 'transport' | 'protocol' | 'remote';

/** A write with an unknown outcome may already have taken effect. */
export class A2AError extends Error {
  constructor(
    readonly reason: Failure,
    readonly outcomeUnknown: boolean,
  ) {
    super(`A2A operation failed (${reason})`);
    this.name = 'A2AError';
  }
}

export type A2AClientOptions = {
  rpcUrl: string;
  /** Headers sent only to the approved RPC endpoint. */
  rpcHeaders?: RequestInit['headers'];
  /** Total time per operation, including discovery and preflight. Defaults to 30 seconds. */
  timeoutMs?: number;
  /** Must respect the signal and redirect policy and never replay requests. */
  fetch?: typeof fetch;
} & (
  | { cardUrl: string; cardHeaders?: RequestInit['headers']; card?: never }
  | { card: AgentCard; cardUrl?: never; cardHeaders?: never }
);

function endpoint(value: string) {
  const url = new URL(value);
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (
    url.username ||
    url.password ||
    /[?#]/.test(value) ||
    !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
  ) {
    throw new TypeError(
      'Use HTTPS or loopback HTTP without credentials, query or fragment.',
    );
  }
  return url;
}

function matches(interfaces: unknown, rpcUrl: string) {
  return (
    Array.isArray(interfaces) &&
    interfaces.some((entry) => {
      const item = object(entry);
      return (
        item.url === rpcUrl &&
        item.protocolBinding === 'JSONRPC' &&
        typeof item.protocolVersion === 'string' &&
        /^1\.0(?:\.\d+)?$/.test(item.protocolVersion) &&
        (item.tenant === undefined || item.tenant === '')
      );
    })
  );
}

// The generated decoder expands even scalar entries into full messages with
// default fields. Check repeated messages before that allocation.
function checkCardEntries(raw: Record<string, unknown>) {
  function checkList(value: unknown, check: (entry: unknown) => void = object) {
    if (value == null) return;
    if (!Array.isArray(value)) throw new A2AError('protocol', false);
    value.forEach(check);
  }
  function checkMap(value: unknown) {
    if (value == null) return;
    const entries = object(value);
    for (const key in entries) object(entries[key]);
  }
  function checkRequirements(owner: Record<string, unknown>) {
    checkList(
      owner.securityRequirements ?? owner.security_requirements,
      (entry) => checkMap(object(entry).schemes),
    );
  }

  checkList(raw.supportedInterfaces);
  checkList(raw.signatures);
  if (raw.capabilities !== undefined) {
    const { extensions } = object(raw.capabilities);
    if (extensions === null) throw new A2AError('protocol', false);
    checkList(extensions);
  }
  checkMap(raw.securitySchemes ?? raw.security_schemes);
  checkRequirements(raw);

  // A2A requires these three strings. Count their minimum ASCII bytes and
  // a separator, even when the SDK omits default values on the wire.
  const skillBytes = '{"id":"","name":"","description":""},'.length;
  if (Array.isArray(raw.skills) && raw.skills.length * skillBytes > limit) {
    throw new A2AError('protocol', false);
  }
  checkList(raw.skills, (entry) => {
    const skill = object(entry);
    if (
      (skill.id != null && typeof skill.id !== 'string') ||
      (skill.name != null && typeof skill.name !== 'string') ||
      (skill.description != null && typeof skill.description !== 'string')
    ) {
      throw new A2AError('protocol', false);
    }
    checkRequirements(skill);
  });
}

function checkCard(card: AgentCard, rpcUrl: string) {
  if (
    card.capabilities?.extensions.some((e) => e.required) ||
    !matches(card.supportedInterfaces, rpcUrl)
  ) {
    throw new A2AError('protocol', false);
  }
  return card;
}

type Config = {
  rpcUrl: string;
  cardUrl?: string;
  timeoutMs: number;
  card?: AgentCard;
  cardHeaders: Headers;
  rpcHeaders: Headers;
  fetch: typeof fetch;
};

export function configure(options: A2AClientOptions): Config {
  const { rpcUrl, cardUrl, card, timeoutMs = 30000 } = options;
  const { origin } = endpoint(rpcUrl);
  if (
    (card === undefined) === (cardUrl === undefined) ||
    (cardUrl !== undefined && endpoint(cardUrl).origin !== origin)
  ) {
    throw new TypeError('Provide either a card or a same-origin card URL.');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new RangeError('Expected a positive timeout within the timer range.');
  }
  return {
    rpcUrl,
    cardUrl,
    timeoutMs,
    card:
      card === undefined ? undefined : checkCard(structuredClone(card), rpcUrl),
    cardHeaders: new Headers(options.cardHeaders),
    rpcHeaders: new Headers(options.rpcHeaders),
    fetch: options.fetch ?? globalThis.fetch,
  };
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new A2AError('protocol', false);
  return value as Record<string, unknown>;
}

const limit = 1024 * 1024;

async function readResponse(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  const cancel = () => {
    void reader?.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (response.status === 401 || response.status === 403)
      throw new A2AError('authorization', false);
    if (response.status >= 400) throw new A2AError('remote', false);
    if (
      !response.ok ||
      !reader ||
      response.redirected ||
      (response.headers.get('content-encoding') ?? 'identity').toLowerCase() !==
        'identity' ||
      Number(response.headers.get('content-length')) > limit
    )
      throw new A2AError('protocol', false);
    let size = 0;
    let body = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (;;) {
      const chunk = await reader.read().catch(() => {
        throw new A2AError('transport', false);
      });
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new A2AError('protocol', false);
      body += decoder.decode(chunk.value, { stream: true });
    }
    return object(JSON.parse(body + decoder.decode()));
  } catch (err) {
    cancel();
    throw err;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader?.releaseLock();
  }
}

export const requestLimit = 65536;

function encodeRequest(json: string) {
  if (json.length <= requestLimit) {
    const bytes = new TextEncoder().encode(json);
    if (bytes.byteLength <= requestLimit) return bytes;
  }
  throw new A2AError('request', false);
}

type Method = 'SendMessage' | 'GetTask' | 'CancelTask';
export type Rpc = (
  method: Method,
  params: unknown,
  beforeSend?: () => Promise<string | undefined>,
) => Promise<Record<string, unknown>>;

/** One deadline and dispatch boundary per public call, including all preliminary reads. */
export async function operate<T>(
  config: Config,
  caller: AbortSignal | undefined,
  run: (operation: {
    discover: () => Promise<AgentCard>;
    rpc: Rpc;
  }) => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + config.timeoutMs;
  const controller = new AbortController();
  const { signal } = controller;
  let dispatched = false;
  let cancelBodylessFetch = false;
  const abort = () => controller.abort();
  const timer = setTimeout(abort, config.timeoutMs);
  caller?.addEventListener('abort', abort, { once: true });
  function check() {
    caller?.throwIfAborted();
    if (signal.aborted || performance.now() >= deadline)
      throw new A2AError('timeout', dispatched);
  }
  async function request(body?: Uint8Array, write = false) {
    const headers = new Headers(body ? config.rpcHeaders : config.cardHeaders);
    headers.set('A2A-Version', '1.0');
    headers.set('Accept-Encoding', 'identity');
    if (body) headers.set('Content-Type', 'application/json');
    // A string body lets native fetch replay a POST on HTTP 421.
    const init: RequestInit & { duplex?: 'half' } = {
      method: body ? 'POST' : 'GET',
      body:
        body &&
        new ReadableStream({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
      duplex: body ? 'half' : undefined,
      headers,
      signal,
      redirect: 'manual',
      credentials: 'omit',
    };
    const fetchImpl = config.fetch;
    check();
    dispatched = write;
    let response: Response;
    try {
      response = await fetchImpl(body ? config.rpcUrl : config.cardUrl!, init);
    } catch (error) {
      throw new A2AError(
        error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout'
          : 'transport',
        dispatched,
      );
    }
    // Fetch can hide an unfinished response body, leaving no reader to cancel.
    cancelBodylessFetch = response.body === null;
    return readResponse(response, signal);
  }
  async function discover() {
    if (config.card) return structuredClone(config.card);
    const raw = await request();
    if (!matches(raw.supportedInterfaces, config.rpcUrl)) {
      throw new A2AError('protocol', false);
    }
    checkCardEntries(raw);
    return checkCard(AgentCard.fromJSON(raw), config.rpcUrl);
  }
  const rpc: Rpc = async (method, params, beforeSend) => {
    const id = crypto.randomUUID();
    // Snapshot the complete request before any discovery or continuation read.
    const json = JSON.stringify({ jsonrpc: '2.0', method, id, params });
    let body = encodeRequest(json);
    if (beforeSend) {
      const context = await beforeSend();
      if (context !== undefined) {
        if (context.length > requestLimit) throw new A2AError('request', false);
        // The first message key belongs to SendMessage, ahead of all caller data.
        body = encodeRequest(
          json.replace(
            '"message":{',
            (prefix) => prefix + '"contextId":' + JSON.stringify(context) + ',',
          ),
        );
      }
    }
    if (!config.card) await discover();
    const reply = await request(body, method !== 'GetTask');
    if (
      reply.jsonrpc !== '2.0' ||
      reply.id !== id ||
      ('error' in reply && 'result' in reply)
    )
      throw new A2AError('protocol', false);
    if ('error' in reply) {
      object(reply.error);
      throw new A2AError('remote', false);
    }
    return object(reply.result);
  };
  let interrupt: () => void = () => {};
  try {
    check();
    const interrupted = new Promise<never>((_, reject) => {
      interrupt = () => reject(signal.reason);
      signal.addEventListener('abort', interrupt, { once: true });
    });
    const value = await Promise.race([run({ discover, rpc }), interrupted]);
    check();
    return value;
  } catch (error) {
    check();
    throw new A2AError(
      error instanceof A2AError ? error.reason : 'protocol',
      dispatched,
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', interrupt);
    caller?.removeEventListener('abort', abort);
    // Abort after classifying the failure so it does not become a timeout.
    if (cancelBodylessFetch) abort();
  }
}
