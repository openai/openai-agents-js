/// <reference lib="es2022.error" preserve="true" />

import {
  DEFAULT_REQUEST_TIMEOUT_MSEC,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  type CacheableRequestOptions,
  type Client,
  type RequestOptions,
  type Transport,
} from '@modelcontextprotocol/client';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

import {
  BaseMCPServerStdio,
  BaseMCPServerStreamableHttp,
  BaseMCPServerSSE,
  MCPTool,
  attachCallToolResultMetadata,
} from '../../mcpShared';
import { UserError } from '../../errors';
import {
  APPROVAL_TOOL_DEFINITION,
  type WithApprovalToolDefinition,
  LISTED_TOOL_KEY,
  FILTERED_TOOL_DEFINITION,
  PREPARE_TOOLS_LIST,
  snapshotMcpTools,
  type PreparedToolsList,
  type WithListedToolKey,
  type WithFilteredToolDefinition,
  clearServerToolsCache,
  localToolsCache,
  markGeneratedName,
  beginServerToolsCacheListing,
} from '../../mcpToolCache';
import type {
  CallToolResult,
  CallToolResultContent,
  DefaultMCPServerStdioOptions,
  InitializeResult,
  MCPCallToolOptions,
  MCPListResourcesParams,
  MCPListResourcesResult,
  MCPListResourceTemplatesResult,
  MCPReadResourceResult,
  MCPServerStdioOptions,
  MCPServerStreamableHttpOptions,
  MCPServerSSEOptions,
} from '../../mcp';
import logger, {
  getSafeErrorType,
  type Logger,
  logToolActionError,
  logToolActionWarning,
} from '../../logger';
import { sanitizeMcpTransportError } from '../../mcpLogging';
import { combineAbortSignals } from '../../utils/abortSignals';

export interface SessionMessage {
  message: any;
}

type MCPClientModule = typeof import('@modelcontextprotocol/client');

function failedToImport(error: unknown): never {
  logger.error(
    `
Failed to load the MCP SDK. Please install the @modelcontextprotocol/client package.

npm install @modelcontextprotocol/client
    `.trim(),
  );
  throw error;
}

function attachParsedCallToolResultMetadata(
  result: CallToolResult,
): CallToolResult {
  result.content = attachCallToolResultMetadata(result.content, {
    _meta: result._meta,
    structuredContent: result.structuredContent,
    isError: result.isError,
  });
  return result;
}

function buildRequestOptions(
  clientSessionTimeoutSeconds?: number,
  overrides?: RequestOptions,
): RequestOptions | undefined {
  const baseOptions =
    clientSessionTimeoutSeconds === undefined
      ? undefined
      : { timeout: clientSessionTimeoutSeconds * 1000 };
  const mergedOptions = { ...(baseOptions ?? {}), ...(overrides ?? {}) };
  return Object.keys(mergedOptions).length === 0 ? undefined : mergedOptions;
}

function buildCacheableRequestOptions(
  clientSessionTimeoutSeconds?: number,
  cacheMode: CacheableRequestOptions['cacheMode'] = 'refresh',
): CacheableRequestOptions {
  return {
    ...buildRequestOptions(clientSessionTimeoutSeconds),
    cacheMode,
  };
}

function validateMaxListPages(value: number | undefined): number {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
    throw new UserError('maxListPages must be a positive integer.');
  }
  return value ?? 64;
}

class ToolListPageLimitError extends UserError {
  constructor() {
    super(
      'MCP tool listing exceeded maxListPages. Increase maxListPages or check the server pagination.',
    );
  }
}

async function listAllMcpTools(
  client: Client,
  requestOptions: RequestOptions | undefined,
  maxListPages: number | undefined,
  onContinuationError?: (error: unknown) => void,
): Promise<{ tools: MCPTool[] }> {
  const tools: MCPTool[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;

  while (true) {
    let response: { tools: MCPTool[]; nextCursor?: string };
    try {
      response = (await client.request(
        {
          method: 'tools/list',
          ...(cursor === undefined ? {} : { params: { cursor } }),
        },
        requestOptions,
      )) as { tools: MCPTool[]; nextCursor?: string };
    } catch (error) {
      if (cursor === undefined) {
        throw error;
      }
      onContinuationError?.(error);
      throw new Error(
        'MCP tool listing failed while fetching a continuation page.',
      );
    }
    pages += 1;
    tools.push(...response.tools);

    const nextCursor = response.nextCursor;
    if (nextCursor === undefined) {
      return { tools };
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(
        'MCP server returned a repeated cursor while listing tools.',
      );
    }
    if (maxListPages !== undefined && pages >= maxListPages) {
      throw new ToolListPageLimitError();
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

async function listMcpTools(
  client: Client,
  requestOptions: RequestOptions | undefined,
  maxListPages: number | undefined,
  onContinuationError?: (error: unknown) => void,
): Promise<{ tools: MCPTool[] }> {
  if (getNegotiatedModernCapabilities(client) !== undefined) {
    try {
      const response = await client.listTools(undefined, {
        ...requestOptions,
        cacheMode: 'bypass',
      });
      return { tools: response.tools as MCPTool[] };
    } catch (error) {
      if (
        error instanceof SdkError &&
        error.code === SdkErrorCode.ListPaginationExceeded
      ) {
        throw new ToolListPageLimitError();
      }
      throw error;
    }
  }
  return listAllMcpTools(
    client,
    requestOptions,
    maxListPages,
    onContinuationError,
  );
}

function getNegotiatedModernCapabilities(client: Client) {
  const capabilities = client.getServerCapabilities();
  return client.getProtocolEra() === 'modern' && capabilities !== undefined
    ? capabilities
    : undefined;
}

function getListedToolForCall(
  tools: readonly MCPTool[],
  toolName: string,
  options?: MCPCallToolOptions,
) {
  const tool = tools.find((tool) => tool.name === toolName) as
    | (MCPTool & {
        execution?: { taskSupport?: 'forbidden' | 'optional' | 'required' };
      })
    | undefined;
  const expected = (options as WithApprovalToolDefinition | undefined)?.[
    APPROVAL_TOOL_DEFINITION
  ];
  if (expected && !isDeepStrictEqual(expected, tool)) {
    throw new Error(
      'The MCP tool definition changed or is no longer available. Rediscover tools before requesting a new call.',
    );
  }
  if (tool?.execution?.taskSupport === 'required') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      `Tool "${toolName}" requires task-based execution. Use client.experimental.tasks.callToolStream() instead.`,
    );
  }
  return tool;
}

function listResourcesPage(
  client: Client,
  params: MCPListResourcesParams | undefined,
  requestOptions: RequestOptions | undefined,
): Promise<MCPListResourcesResult> {
  const capabilities = getNegotiatedModernCapabilities(client);
  if (capabilities !== undefined && capabilities.resources === undefined) {
    return Promise.resolve({ resources: [] });
  }
  return client.request(
    {
      method: 'resources/list',
      ...(params === undefined ? {} : { params }),
    },
    requestOptions,
  ) as Promise<MCPListResourcesResult>;
}

function listResourceTemplatesPage(
  client: Client,
  params: MCPListResourcesParams | undefined,
  requestOptions: RequestOptions | undefined,
): Promise<MCPListResourceTemplatesResult> {
  const capabilities = getNegotiatedModernCapabilities(client);
  if (capabilities !== undefined && capabilities.resources === undefined) {
    return Promise.resolve({ resourceTemplates: [] });
  }
  return client.request(
    {
      method: 'resources/templates/list',
      ...(params === undefined ? {} : { params }),
    },
    requestOptions,
  ) as Promise<MCPListResourceTemplatesResult>;
}

async function callWithMCPRequestSignal<T>(
  sourceSignal: AbortSignal | undefined,
  call: (requestSignal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  const { signal: requestSignal, cleanup } = combineAbortSignals(sourceSignal);
  try {
    // A tool call can refresh tools/list internally after a header mismatch.
    // That refresh must not change the redirect status of an enclosing listing.
    return await toolListRequest.exit(call, requestSignal);
  } catch (error) {
    sourceSignal?.throwIfAborted();
    throw error;
  } finally {
    cleanup();
  }
}

type MaybeSessionTransport = Transport & {
  terminateSession?: () => Promise<void>;
  sessionId?: string;
};

type MaybeProtocolVersionTransport = MaybeSessionTransport & {
  setProtocolVersion?: (version: string) => void;
  protocolVersion?: string;
};

function assertMcpToolListingIsCurrent(args: {
  listedClient: Client;
  currentClient: Client | null;
  listedGeneration: number;
  currentGeneration: number;
}): void {
  if (
    args.currentClient !== args.listedClient ||
    args.currentGeneration !== args.listedGeneration
  ) {
    throw new Error('MCP tool listing became stale before it completed.');
  }
}

type StreamableHttpToolRecoveryStrategy =
  'none' | 'reconnect-only' | 'reconnect-and-retry';

function hasSessionTransport(
  transport: any,
): transport is MaybeSessionTransport {
  return (
    transport != null &&
    typeof transport.close === 'function' &&
    (typeof transport.terminateSession === 'function' ||
      transport.sessionId !== undefined)
  );
}

function getTransportProtocolVersion(transport: unknown): string | undefined {
  if (
    transport != null &&
    typeof (transport as MaybeProtocolVersionTransport).protocolVersion ===
      'string'
  ) {
    return (transport as MaybeProtocolVersionTransport).protocolVersion;
  }

  return undefined;
}

function attachCause(error: unknown, cause: unknown): unknown {
  if (!(error instanceof Error)) {
    return error;
  }

  try {
    if ((error as Error & { cause?: unknown }).cause === undefined) {
      Object.defineProperty(error, 'cause', {
        value: cause,
        configurable: true,
        enumerable: false,
        writable: true,
      });
    }
  } catch {
    // Best effort only.
  }

  return error;
}

function getSessionId(transport: unknown): string | undefined {
  return hasSessionTransport(transport) ? transport.sessionId : undefined;
}

function shouldTerminateTransportSession(
  transportToClose: unknown,
  activeTransport?: unknown,
): boolean {
  const closingSessionId = getSessionId(transportToClose);
  if (closingSessionId === undefined) {
    return false;
  }

  const activeSessionId = getSessionId(activeTransport);
  return activeSessionId === undefined || activeSessionId !== closingSessionId;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      reject(onTimeout());
    }, timeoutMs);

    void promise.then(
      (value) => {
        clearTimeout(timeoutId);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeoutId);
        reject(error);
      },
    );
  });
}

// The client can throw a plain Error for a refused SSE POST. Its text alone
// cannot distinguish that response from a rejected custom fetch or cancellation.
// Keep only the last response status for this listing, isolated from other calls.
type ToolListRequest = { redirectStatus?: number };
const toolListRequest = new AsyncLocalStorage<ToolListRequest>();

function isToolsListPost(init: RequestInit | undefined): boolean {
  if (init?.method !== 'POST' || typeof init.body !== 'string') return false;
  try {
    return JSON.parse(init.body)?.method === 'tools/list';
  } catch {
    return false;
  }
}

function observeToolListFetch(
  fetchImpl: typeof fetch | undefined,
): typeof fetch {
  return function (this: unknown, ...args: Parameters<typeof fetch>) {
    const request = toolListRequest.getStore();
    const send = fetchImpl ?? fetch;
    // An adapter may consume its options or start another MCP request while
    // reading this response. Only a tools/list hop can change the listing status.
    if (!request || !isToolsListPost(args[1])) return send.apply(this, args);
    request.redirectStatus = undefined;
    return Promise.resolve(send.apply(this, args)).then((response) => {
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        request.redirectStatus = response.status;
      }
      return response;
    });
  };
}

function getListToolsRedirectStatus(
  error: unknown,
  request: ToolListRequest,
): number | undefined {
  const status = request.redirectStatus;
  if (status === undefined) return undefined;
  try {
    if (error instanceof SdkHttpError) {
      const data = Object.getOwnPropertyDescriptor(error, 'data')?.value;
      if (Object.getOwnPropertyDescriptor(data, 'status')?.value === status)
        return status;
    } else if (
      error instanceof Error &&
      Object.getPrototypeOf(error) === Error.prototype
    ) {
      const message = Object.getOwnPropertyDescriptor(error, 'message')?.value;
      if (
        typeof message === 'string' &&
        message.startsWith(`Error POSTing to endpoint (HTTP ${status}):`)
      )
        return status;
    }
  } catch {
    // Opaque rejections must not replace the existing transport failure.
  }
  return undefined;
}

// Replace a refused redirect before its response text can be copied into
// spans, SDK error wrappers or model-visible tool output.
async function listHttpMcpTools(
  client: Client,
  requestOptions: RequestOptions | undefined,
  maxListPages: number | undefined,
  endpoint: string,
  operation: 'SSE list tools' | 'streamable HTTP list tools',
) {
  const request: ToolListRequest = {};
  let continuationStatus: number | undefined;
  try {
    return await toolListRequest.run(request, () =>
      listMcpTools(client, requestOptions, maxListPages, (error) => {
        // Pagination replaces the error to hide the cursor. Keep only its status.
        continuationStatus = getListToolsRedirectStatus(error, request);
      }),
    );
  } catch (error) {
    if (error instanceof ToolListPageLimitError) throw error;
    const sanitized = sanitizeMcpTransportError(error, endpoint, operation);
    const status =
      continuationStatus ?? getListToolsRedirectStatus(error, request);
    if (status === undefined) throw sanitized;
    if (
      (sanitized !== error || continuationStatus !== undefined) &&
      sanitized instanceof Error
    ) {
      sanitized.message += ` HTTP ${status} redirect.`;
      throw Object.assign(sanitized, { data: { status } });
    }
    const message = `MCP ${operation} failed (HTTP ${status} redirect).`;
    throw error instanceof SdkHttpError
      ? new SdkHttpError(error.code, message, { status })
      : Object.assign(new Error(message), { data: { status } });
  }
}

async function runMcpTransportOperation<T>(
  endpoint: string,
  operation: string,
  action: () => Promise<T>,
  sourceSignal?: AbortSignal,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (
      error instanceof ToolListPageLimitError ||
      isCallerAbortReason(error, sourceSignal)
    ) {
      throw error;
    }
    throw sanitizeMcpTransportError(error, endpoint, operation);
  }
}

function isCallerAbortReason(
  error: unknown,
  sourceSignal: AbortSignal | undefined,
): boolean {
  return sourceSignal?.aborted === true && error === sourceSignal.reason;
}

function logMcpTransportWarning(
  targetLogger: Logger,
  endpoint: string,
  operation: string,
  message: string,
  error: unknown,
): void {
  const redact = targetLogger.dontLogToolData;
  const logError = redact
    ? getSafeErrorType(error)
    : sanitizeMcpTransportError(error, endpoint, operation);
  targetLogger.warn(message, logError);
}

type MCPConnectionCleanup = {
  transport: MaybeSessionTransport | null;
  session: Client | null;
  retry: boolean;
};

class MCPConnectionCleanupRegistry {
  #connections = new Map<
    MaybeSessionTransport | Client,
    MCPConnectionCleanup
  >();
  #closing = new WeakMap<MaybeSessionTransport | Client, Promise<void>>();

  constructor(
    private readonly disposeTransport: (
      transport: MaybeSessionTransport | null,
      closeLocal: () => Promise<void>,
    ) => Promise<void>,
  ) {}

  track(transport: MaybeSessionTransport, session: Client): void {
    this.#connections.set(transport, { transport, session, retry: false });
  }

  finishConnect(transport: MaybeSessionTransport | null): void {
    if (
      transport &&
      !this.#closing.has(transport) &&
      !this.#connections.get(transport)?.retry
    ) {
      this.#connections.delete(transport);
    }
  }

  async close(
    transport: MaybeSessionTransport | null,
    session: Client | null,
  ): Promise<void> {
    const results = await Promise.allSettled([
      ...Array.from(this.#connections, ([key, connection]) => {
        if (connection.retry) {
          connection.retry = false;
          this.#closing.delete(key);
        }
        return this.dispose(connection.transport, connection.session);
      }),
      this.dispose(transport, session),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }

  dispose(
    transport: MaybeSessionTransport | null,
    session: Client | null,
  ): Promise<void> {
    const key = transport ?? session;
    if (!key) return Promise.resolve();
    const existing = this.#closing.get(key);
    if (existing) return existing;
    // Keep active cleanup enumerable so overlapping close calls join it.
    this.#connections.set(key, { transport, session, retry: false });
    let remainingTransport = transport;
    let remainingSession = session;
    const sessionOwnsTransport =
      transport !== null && session?.transport === transport;
    const closing = Promise.resolve()
      .then(() =>
        this.disposeTransport(transport, async () => {
          try {
            await transport?.close();
            remainingTransport = null;
          } finally {
            try {
              await session?.close();
              remainingSession = null;
              if (sessionOwnsTransport) remainingTransport = null;
            } finally {
              if (session && !session.transport) {
                remainingSession = null;
                if (sessionOwnsTransport) remainingTransport = null;
              }
            }
          }
        }),
      )
      .finally(() => {
        // A protected Client can reconnect with a fresh transport after close.
        if (!transport) this.#closing.delete(key);
        this.#connections.delete(key);
        const retryKey = remainingTransport ?? remainingSession;
        if (retryKey) {
          this.#connections.set(retryKey, {
            transport: remainingTransport,
            session: remainingSession,
            retry: true,
          });
        }
      });
    this.#closing.set(key, closing);
    return closing;
  }
}

export class NodeMCPServerStdio extends BaseMCPServerStdio {
  protected session: Client | null = null;
  protected _cacheDirty = true;
  protected _toolsList: any[] = [];
  protected _toolsCacheGeneration = 0;
  protected serverInitializeResult: InitializeResult | null = null;
  protected clientSessionTimeoutSeconds?: number;
  protected timeout: number;
  private readonly maxListPages: number | undefined;

  params: DefaultMCPServerStdioOptions;
  private _name: string;
  private transport: MaybeSessionTransport | null = null;
  #connectionVersion = 0;
  #connections = new MCPConnectionCleanupRegistry((transport, closeLocal) =>
    this.#disposeTransport(transport, closeLocal),
  );

  constructor(params: MCPServerStdioOptions) {
    super(params);
    this.maxListPages = validateMaxListPages(params.maxListPages);
    this.clientSessionTimeoutSeconds = params.clientSessionTimeoutSeconds ?? 5;
    this.timeout = params.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC;
    if ('fullCommand' in params) {
      const elements = params.fullCommand.split(' ');
      const command = elements.shift();
      if (!command) {
        throw new Error('Invalid fullCommand: ' + params.fullCommand);
      }
      this.params = {
        ...params,
        command: command,
        args: elements,
        encoding: params.encoding || 'utf-8',
        encodingErrorHandler: params.encodingErrorHandler || 'strict',
      };
    } else {
      this.params = params;
    }
    const name = params.name;
    this._name = name || `stdio: ${this.params.command}`;
    if (!name) {
      markGeneratedName(
        this,
        NodeMCPServerStdio.prototype,
        () => this._toolsCacheGeneration,
      );
    }
  }

  async connect(): Promise<void> {
    const version = this.#connectionVersion;
    let transport: MaybeSessionTransport | null = null;
    let session: Client | null = null;
    try {
      const { StdioClientTransport } =
        await import('@modelcontextprotocol/client/stdio').catch(
          failedToImport,
        );
      const { Client } = await import('@modelcontextprotocol/client').catch(
        failedToImport,
      );
      transport = new StdioClientTransport({
        command: this.params.command,
        args: this.params.args,
        env: this.params.env,
        cwd: this.params.cwd,
      });
      session = new Client(
        {
          name: this._name,
          version: '1.0.0', // You may want to make this configurable
        },
        {
          versionNegotiation: { mode: 'auto' },
          listMaxPages: this.maxListPages ?? 0,
        },
      );
      const requestOptions = buildRequestOptions(
        this.clientSessionTimeoutSeconds,
      );
      // Imports and the handshake can both outlive a close or another connect.
      if (version !== this.#connectionVersion) {
        throw new Error('MCP server changed during connect.');
      }
      this.#connections.track(transport, session);
      await session.connect(transport, requestOptions);
      if (version !== this.#connectionVersion) {
        throw new Error('MCP server changed during connect.');
      }
    } catch (e) {
      logToolActionError(this.logger, 'Error initializing MCP server:', e);
      await this.#connections
        .dispose(transport, session)
        .catch((error) =>
          logToolActionWarning(
            this.logger,
            'Failed to close discarded MCP client:',
            error,
          ),
        );
      throw e;
    } finally {
      this.#connections.finishConnect(transport);
    }
    const previousTransport = this.transport;
    const previousSession = this.session;
    this.#connectionVersion += 1;
    this.transport = transport;
    this.session = session;
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    this._toolsList = [];
    this.serverInitializeResult = {
      serverInfo: { name: this._name, version: '1.0.0' },
    } as InitializeResult;
    await this.#connections
      .dispose(previousTransport, previousSession)
      .catch((error) =>
        logToolActionWarning(
          this.logger,
          'Failed to close replaced MCP client:',
          error,
        ),
      );
    this.debugLog(() => `Connected to MCP server: ${this._name}`);
  }

  async invalidateToolsCache(): Promise<void> {
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    this._toolsList = [];
    await clearServerToolsCache(this.name);
  }

  async listTools(): Promise<MCPTool[]> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const cache = localToolsCache(this);
    if (!this._cacheDirty && cache?.has(this._toolsList)) {
      return this._toolsList;
    }

    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const session = this.session;
    const cacheGeneration = this._toolsCacheGeneration;
    const response = await listMcpTools(
      session,
      requestOptions,
      this.maxListPages,
    );
    this.debugLog(() => `Listed tools: ${JSON.stringify(response)}`);
    assertMcpToolListingIsCurrent({
      listedClient: session,
      currentClient: this.session,
      listedGeneration: cacheGeneration,
      currentGeneration: this._toolsCacheGeneration,
    });
    const tools = response.tools as MCPTool[];
    cache?.store(tools);
    this._toolsList = tools;
    this._cacheDirty = false;
    return tools;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<CallToolResultContent> {
    return (await this.callToolResult(toolName, args, meta, options)).content;
  }

  async callToolResult(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<CallToolResult> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const session = this.session;
    const params = {
      name: toolName,
      arguments: args ?? {},
      ...(meta != null ? { _meta: meta } : {}),
    };
    const response = await callWithMCPRequestSignal(
      options?.signal,
      (requestSignal) =>
        session.callTool(params, {
          ...buildRequestOptions(this.clientSessionTimeoutSeconds, {
            timeout: this.timeout,
            signal: requestSignal,
          }),
          toolDefinition: getListedToolForCall(
            this._toolsList,
            toolName,
            options,
          ),
        }),
    );
    const result = attachParsedCallToolResultMetadata(
      response as CallToolResult,
    );
    this.debugLog(
      () =>
        `Called tool ${toolName} (args: ${JSON.stringify(args)}, result: ${JSON.stringify(result)})`,
    );
    return result;
  }

  async listResources(
    params?: MCPListResourcesParams,
  ): Promise<MCPListResourcesResult> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await listResourcesPage(
      this.session,
      params,
      requestOptions,
    );
    this.debugLog(() => `Listed resources: ${JSON.stringify(response)}`);
    return response as MCPListResourcesResult;
  }

  async listResourceTemplates(
    params?: MCPListResourcesParams,
  ): Promise<MCPListResourceTemplatesResult> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await listResourceTemplatesPage(
      this.session,
      params,
      requestOptions,
    );
    this.debugLog(
      () => `Listed resource templates: ${JSON.stringify(response)}`,
    );
    return response as MCPListResourceTemplatesResult;
  }

  async readResource(uri: string): Promise<MCPReadResourceResult> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const requestOptions = buildCacheableRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await this.session.readResource({ uri }, requestOptions);
    this.debugLog(() => `Read resource ${uri}: ${JSON.stringify(response)}`);
    return response as MCPReadResourceResult;
  }

  get name() {
    return this._name;
  }

  async close(): Promise<void> {
    this.#connectionVersion += 1;
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    this._toolsList = [];
    const transport = this.transport;
    const session = this.session;
    this.transport = null;
    this.session = null;
    await this.#connections.close(transport, session);
  }

  async #disposeTransport(
    transport: MaybeSessionTransport | null,
    closeLocal: () => Promise<void>,
  ): Promise<void> {
    if (transport && typeof transport.terminateSession === 'function') {
      try {
        // Best-effort cleanup: we do not actively manage session lifecycles,
        // but if the server supports sessions we terminate to avoid leaks.
        await transport.terminateSession();
      } catch (error) {
        logToolActionWarning(
          this.logger,
          'Failed to terminate MCP session:',
          error,
        );
      }
    }
    await closeLocal();
  }
}

export class NodeMCPServerSSE extends BaseMCPServerSSE {
  protected session: Client | null = null;
  protected _cacheDirty = true;
  protected _toolsList: any[] = [];
  protected _toolsCacheGeneration = 0;
  protected serverInitializeResult: InitializeResult | null = null;
  protected clientSessionTimeoutSeconds?: number;
  protected timeout: number;
  private readonly maxListPages: number | undefined;

  params: MCPServerSSEOptions;
  private _name: string;
  private transport: MaybeSessionTransport | null = null;
  #connectionVersion = 0;
  #connections = new MCPConnectionCleanupRegistry((transport, closeLocal) =>
    this.#disposeTransport(transport, closeLocal),
  );

  constructor(params: MCPServerSSEOptions) {
    super(params);
    this.maxListPages = validateMaxListPages(params.maxListPages);
    this.clientSessionTimeoutSeconds = params.clientSessionTimeoutSeconds ?? 5;
    this.params = params;
    const name = params.name;
    this._name = name || `sse: ${this.params.url}`;
    if (!name) {
      markGeneratedName(
        this,
        NodeMCPServerSSE.prototype,
        () => this._toolsCacheGeneration,
      );
    }
    this.timeout = params.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC;
  }

  async connect(): Promise<void> {
    const version = this.#connectionVersion;
    let transport: MaybeSessionTransport | null = null;
    let session: Client | null = null;
    try {
      const { SSEClientTransport } =
        await import('@modelcontextprotocol/client').catch(failedToImport);
      const { Client } = await import('@modelcontextprotocol/client').catch(
        failedToImport,
      );
      transport = new SSEClientTransport(new URL(this.params.url), {
        authProvider: this.params.authProvider,
        requestInit: this.params.requestInit,
        eventSourceInit: this.params.eventSourceInit,
        fetch: observeToolListFetch(this.params.fetch),
      });
      session = new Client(
        {
          name: this._name,
          version: '1.0.0', // You may want to make this configurable
        },
        { listMaxPages: this.maxListPages ?? 0 },
      );
      const requestOptions = buildRequestOptions(
        this.clientSessionTimeoutSeconds,
      );
      // Imports and the handshake can both outlive a close or another connect.
      if (version !== this.#connectionVersion) {
        throw new Error('MCP server changed during connect.');
      }
      this.#connections.track(transport, session);
      await session.connect(transport, requestOptions);
      if (version !== this.#connectionVersion) {
        throw new Error('MCP server changed during connect.');
      }
    } catch (e) {
      const error = sanitizeMcpTransportError(
        e,
        this.params.url,
        'SSE connect',
      );
      logToolActionError(this.logger, 'Error initializing MCP server:', error);
      await this.#connections
        .dispose(transport, session)
        .catch((error) =>
          logToolActionWarning(
            this.logger,
            'Failed to close discarded MCP client:',
            error,
          ),
        );
      throw error;
    } finally {
      this.#connections.finishConnect(transport);
    }
    const previousTransport = this.transport;
    const previousSession = this.session;
    this.#connectionVersion += 1;
    this.transport = transport;
    this.session = session;
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    this._toolsList = [];
    this.serverInitializeResult = {
      serverInfo: { name: this._name, version: '1.0.0' },
    } as InitializeResult;
    await this.#connections
      .dispose(previousTransport, previousSession)
      .catch((error) =>
        logToolActionWarning(
          this.logger,
          'Failed to close replaced MCP client:',
          error,
        ),
      );
    this.debugLog(() => `Connected to MCP server: ${this._name}`);
  }

  async invalidateToolsCache(): Promise<void> {
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    this._toolsList = [];
    await clearServerToolsCache(this.name);
  }

  async listTools(): Promise<MCPTool[]> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const cache = localToolsCache(this);
    if (!this._cacheDirty && cache?.has(this._toolsList)) {
      return this._toolsList;
    }

    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const session = this.session;
    const cacheGeneration = this._toolsCacheGeneration;
    const response = await listHttpMcpTools(
      session,
      requestOptions,
      this.maxListPages,
      this.params.url,
      'SSE list tools',
    );
    this.debugLog(() => `Listed tools: ${JSON.stringify(response)}`);
    assertMcpToolListingIsCurrent({
      listedClient: session,
      currentClient: this.session,
      listedGeneration: cacheGeneration,
      currentGeneration: this._toolsCacheGeneration,
    });
    const tools = response.tools as MCPTool[];
    cache?.store(tools);
    this._toolsList = tools;
    this._cacheDirty = false;
    return tools;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<CallToolResultContent> {
    return (await this.callToolResult(toolName, args, meta, options)).content;
  }

  async callToolResult(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<CallToolResult> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const session = this.session;
    const params = {
      name: toolName,
      arguments: args ?? {},
      ...(meta != null ? { _meta: meta } : {}),
    };
    const response = await runMcpTransportOperation(
      this.params.url,
      'SSE tool call',
      () =>
        callWithMCPRequestSignal(options?.signal, (requestSignal) =>
          session.callTool(params, {
            ...buildRequestOptions(this.clientSessionTimeoutSeconds, {
              timeout: this.timeout,
              signal: requestSignal,
            }),
            toolDefinition: getListedToolForCall(
              this._toolsList,
              toolName,
              options,
            ),
          }),
        ),
      options?.signal,
    );
    const result = attachParsedCallToolResultMetadata(
      response as CallToolResult,
    );
    this.debugLog(
      () =>
        `Called tool ${toolName} (args: ${JSON.stringify(args)}, result: ${JSON.stringify(result)})`,
    );
    return result;
  }

  async listResources(
    params?: MCPListResourcesParams,
  ): Promise<MCPListResourcesResult> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await runMcpTransportOperation(
      this.params.url,
      'SSE list resources',
      () => listResourcesPage(this.session!, params, requestOptions),
    );
    this.debugLog(() => `Listed resources: ${JSON.stringify(response)}`);
    return response as MCPListResourcesResult;
  }

  async listResourceTemplates(
    params?: MCPListResourcesParams,
  ): Promise<MCPListResourceTemplatesResult> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await runMcpTransportOperation(
      this.params.url,
      'SSE list resource templates',
      () => listResourceTemplatesPage(this.session!, params, requestOptions),
    );
    this.debugLog(
      () => `Listed resource templates: ${JSON.stringify(response)}`,
    );
    return response as MCPListResourceTemplatesResult;
  }

  async readResource(uri: string): Promise<MCPReadResourceResult> {
    if (!this.session) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const requestOptions = buildCacheableRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await runMcpTransportOperation(
      this.params.url,
      'SSE read resource',
      () => this.session!.readResource({ uri }, requestOptions),
    );
    this.debugLog(() => `Read resource ${uri}: ${JSON.stringify(response)}`);
    return response as MCPReadResourceResult;
  }

  get name() {
    return this._name;
  }

  async close(): Promise<void> {
    this.#connectionVersion += 1;
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    this._toolsList = [];
    const transport = this.transport;
    const session = this.session;
    this.transport = null;
    this.session = null;
    await this.#connections.close(transport, session);
  }

  async #disposeTransport(
    transport: MaybeSessionTransport | null,
    closeLocal: () => Promise<void>,
  ): Promise<void> {
    await runMcpTransportOperation(this.params.url, 'SSE cleanup', async () => {
      if (hasSessionTransport(transport)) {
        const sessionId = transport.sessionId;
        if (
          sessionId &&
          shouldTerminateTransportSession(transport, this.transport) &&
          typeof transport.terminateSession === 'function'
        ) {
          try {
            // Best-effort cleanup: we do not actively manage session lifecycles,
            // but if the server supports sessions we terminate to avoid leaks.
            await transport.terminateSession();
          } catch (error) {
            logMcpTransportWarning(
              this.logger,
              this.params.url,
              'SSE session termination',
              'Failed to terminate MCP session:',
              error,
            );
          }
        }
      }
      await closeLocal();
    });
  }
}

export class NodeMCPServerStreamableHttp extends BaseMCPServerStreamableHttp {
  protected session: Client | null = null;
  protected _cacheDirty = true;
  protected _toolsList: any[] = [];
  protected _toolsCacheGeneration = 0;
  #toolsListingSequence = 0;
  #publishedToolsListing = 0;
  #bindings?: {
    lifetime: ReturnType<typeof beginServerToolsCacheListing>;
    tools: WeakMap<object, MCPTool>;
  };
  protected serverInitializeResult: InitializeResult | null = null;
  protected clientSessionTimeoutSeconds?: number;
  protected timeout: number;
  private readonly maxListPages: number | undefined;

  params: MCPServerStreamableHttpOptions;
  private _name: string;
  private transport: any = null;
  private reconnectingClientPromise: Promise<Client> | null = null;
  private reconnectingClientTarget: {
    client: Client;
    stateVersion: number;
  } | null = null;
  private isClosed = false;
  private connectionStateVersion = 0;
  #httpSession?: {
    client: Client;
    active: number;
    expired: boolean;
    requireListedTool: boolean;
  };

  constructor(params: MCPServerStreamableHttpOptions) {
    super(params);
    this.maxListPages = validateMaxListPages(params.maxListPages);
    this.clientSessionTimeoutSeconds = params.clientSessionTimeoutSeconds ?? 5;
    this.params = params;
    const name = params.name;
    this._name = name || `streamable-http: ${this.params.url}`;
    if (!name) {
      markGeneratedName(
        this,
        NodeMCPServerStreamableHttp.prototype,
        () => this._toolsCacheGeneration,
      );
    }
    this.timeout = params.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC;
  }

  private async operationalClient(): Promise<Client> {
    const client = this.session;
    if (!client) {
      throw new Error(
        'Server not initialized. Make sure you call connect() first.',
      );
    }
    const state = this.#httpSession;
    if (!state?.expired) return client;
    if (state.active > 0) {
      throw new Error(
        'Cannot renew an expired MCP session while other operations are in flight. Retry after they finish.',
      );
    }
    const stateVersion = this.connectionStateVersion;
    if (
      this.reconnectingClientPromise &&
      this.reconnectingClientTarget?.client === client &&
      this.reconnectingClientTarget.stateVersion === stateVersion
    ) {
      return this.reconnectingClientPromise;
    }

    const reconnect = runMcpTransportOperation(
      this.params.url,
      'streamable HTTP fresh session',
      async () => {
        await this.closeStreamableHttpClient(
          { client, transport: this.transport },
          {
            terminateSession: false,
            closeWarningMessage: 'Failed to close expired MCP client:',
            terminateWarningMessage: 'Failed to terminate expired MCP session:',
          },
        );
        const recovered = await this.createConnectedStreamableHttpClient();
        if (this.isClosed || this.connectionStateVersion !== stateVersion) {
          await this.closeStreamableHttpClient(recovered, {
            terminateSession: shouldTerminateTransportSession(
              recovered.transport,
              this.transport,
            ),
            closeWarningMessage: 'Failed to close discarded MCP client:',
            terminateWarningMessage:
              'Failed to terminate discarded MCP session:',
          });
          throw new Error(
            'Streamable HTTP MCP server changed during reconnect.',
          );
        }
        await this.publishConnectedStreamableHttpClient({
          ...recovered,
          requireListedTool: true,
        });
        return recovered.client;
      },
    );
    this.reconnectingClientPromise = reconnect;
    this.reconnectingClientTarget = { client, stateVersion };
    try {
      return await reconnect;
    } finally {
      if (this.reconnectingClientPromise === reconnect) {
        this.reconnectingClientPromise = null;
        this.reconnectingClientTarget = null;
      }
    }
  }

  private async withHttpOperation<T>(
    client: Client,
    operation: () => Promise<T>,
  ): Promise<T> {
    const state = this.#httpSession;
    if (
      this.isClosed ||
      this.session !== client ||
      state?.client !== client ||
      state.expired
    ) {
      throw new Error(
        'Streamable HTTP MCP session changed before the operation started.',
      );
    }
    state.active += 1;
    try {
      return await operation();
    } finally {
      state.active -= 1;
    }
  }

  private async loadStreamableHttpRuntime(): Promise<{
    clientModule: MCPClientModule;
    transportModule: MCPClientModule;
  }> {
    const clientModule = await import('@modelcontextprotocol/client').catch(
      failedToImport,
    );

    return { clientModule, transportModule: clientModule };
  }

  private createStreamableHttpTransport(
    StreamableHTTPClientTransport: MCPClientModule['StreamableHTTPClientTransport'],
    options: { protocolVersion?: string; sessionId?: string } = {},
  ): InstanceType<MCPClientModule['StreamableHTTPClientTransport']> {
    const send = observeToolListFetch(this.params.fetch);
    const inspectResponse = async (response: Response, init?: RequestInit) => {
      const client = this.session;
      const state = this.#httpSession;
      if (
        response.status === 404 &&
        init?.method === 'POST' &&
        this.params.sessionId === undefined &&
        state?.client === client &&
        this.transport === transport &&
        !state.expired &&
        getSessionId(transport) !== undefined &&
        new Headers(init?.headers).get('mcp-session-id') ===
          getSessionId(transport)
      ) {
        // A 404 can follow effects or indicate a missing route. Never replay
        // this request. Let concurrent operations finish before fresh work.
        state.expired = true;
        await this.invalidateToolsCache();
      }
      return response;
    };
    const transportOptions = {
      authProvider: this.params.authProvider,
      requestInit: this.params.requestInit,
      fetch: async function (this: unknown, ...args: Parameters<typeof fetch>) {
        return inspectResponse(await send.apply(this, args), args[1]);
      },
      reconnectionOptions: this.params.reconnectionOptions,
      sessionId: options.sessionId,
    };

    const transport = new StreamableHTTPClientTransport(
      new URL(this.params.url),
      transportOptions,
    );

    if (
      options.protocolVersion !== undefined &&
      typeof (
        transport as InstanceType<
          MCPClientModule['StreamableHTTPClientTransport']
        > &
          MaybeProtocolVersionTransport
      ).setProtocolVersion === 'function'
    ) {
      (
        transport as InstanceType<
          MCPClientModule['StreamableHTTPClientTransport']
        > &
          MaybeProtocolVersionTransport
      ).setProtocolVersion!(options.protocolVersion);
    }

    return transport;
  }

  private async createConnectedStreamableHttpClient(
    options: { sessionId?: string } = {},
  ): Promise<{
    client: Client;
    transport: InstanceType<MCPClientModule['StreamableHTTPClientTransport']>;
  }> {
    const { clientModule, transportModule } =
      await this.loadStreamableHttpRuntime();
    const { Client } = clientModule;
    const { StreamableHTTPClientTransport } = transportModule;
    const transport = this.createStreamableHttpTransport(
      StreamableHTTPClientTransport,
      options,
    );
    const client = new Client(
      {
        name: this._name,
        version: '1.0.0',
      },
      {
        versionNegotiation: { mode: 'auto' },
        listMaxPages: this.maxListPages ?? 0,
      },
    );
    try {
      const requestOptions = buildRequestOptions(
        this.clientSessionTimeoutSeconds,
      );
      await client.connect(transport, requestOptions);
      return { client, transport };
    } catch (error) {
      await this.closeStreamableHttpClient(
        {
          client,
          transport,
        },
        {
          terminateSession: options.sessionId === undefined,
          closeWarningMessage: 'Failed to close failed MCP connect client:',
          terminateWarningMessage:
            'Failed to terminate failed MCP connect session:',
        },
      );
      throw error;
    }
  }

  private getClientSessionTimeoutMs(): number {
    return Math.max(1, (this.clientSessionTimeoutSeconds ?? 5) * 1000);
  }

  private async publishConnectedStreamableHttpClient(args: {
    client: Client;
    transport: MaybeSessionTransport;
    preserveTools?: boolean;
    requireListedTool?: boolean;
  }): Promise<void> {
    const toolsAlreadyInvalidated = this.#httpSession?.expired;
    this.transport = args.transport;
    this.session = args.client;
    if (this.#httpSession?.client !== args.client) {
      this.#httpSession = {
        client: args.client,
        active: 0,
        expired: false,
        requireListedTool: args.requireListedTool ?? false,
      };
    }
    this.connectionStateVersion += 1;
    this.#releaseBindings();
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    if (!args.preserveTools) {
      this._toolsList = [];
    }

    // Expiry cleared the shared cache before callers could begin fresh work.
    // Clearing it again would invalidate the fresh wrapper's pending listing.
    if (!toolsAlreadyInvalidated) await clearServerToolsCache(this.name);
  }

  private async clearPublishedStreamableHttpClientIfCurrent(args: {
    client: Client;
    transport: MaybeSessionTransport;
    stateVersion: number;
  }): Promise<void> {
    if (
      this.connectionStateVersion !== args.stateVersion ||
      this.session !== args.client ||
      this.transport !== args.transport
    ) {
      return;
    }

    this.session = null;
    this.transport = null;
    this._cacheDirty = true;
    this._toolsList = [];
    this.#releaseBindings();
    await clearServerToolsCache(this.name);
  }

  private async reopenSharedStreamableHttpSession(
    client: Client,
  ): Promise<void> {
    await withTimeout(
      client.notification({ method: 'notifications/initialized' }),
      this.getClientSessionTimeoutMs(),
      () =>
        new Error('Timed out reopening shared streamable HTTP MCP session.'),
    );
  }

  private async terminateDetachedStreamableHttpSession(
    transport: MaybeSessionTransport,
    warningMessage: string,
  ): Promise<void> {
    const sessionId = getSessionId(transport);
    if (sessionId === undefined) {
      return;
    }

    try {
      const { transportModule } = await this.loadStreamableHttpRuntime();
      const detachedTransport = this.createStreamableHttpTransport(
        transportModule.StreamableHTTPClientTransport,
        {
          protocolVersion: getTransportProtocolVersion(transport),
          sessionId,
        },
      );

      try {
        if (typeof detachedTransport.terminateSession === 'function') {
          // start() installs the abort controller used by terminateSession().
          // Closing this detached transport then cancels a stalled DELETE too.
          await detachedTransport.start();
          await withTimeout(
            detachedTransport.terminateSession(),
            this.getClientSessionTimeoutMs(),
            () =>
              new Error('Timed out terminating streamable HTTP MCP session.'),
          );
        }
      } finally {
        await detachedTransport.close().catch(() => {});
      }
    } catch (error) {
      logMcpTransportWarning(
        this.logger,
        this.params.url,
        'streamable HTTP session termination',
        warningMessage,
        error,
      );
    }
  }

  private async closeCloseOwnedStreamableHttpState(args: {
    client: Client | null;
    transport: MaybeSessionTransport | null;
    closeStateVersion: number;
    closeWarningMessage: string;
    terminateWarningMessage: string;
  }): Promise<void> {
    const {
      client,
      transport,
      closeStateVersion,
      closeWarningMessage,
      terminateWarningMessage,
    } = args;

    if (client && transport) {
      await this.closeStreamableHttpClient(
        {
          client,
          transport,
        },
        {
          terminateSession: false,
          closeWarningMessage,
          terminateWarningMessage,
        },
      );
    } else if (transport) {
      await transport.close().catch((error) => {
        logMcpTransportWarning(
          this.logger,
          this.params.url,
          'streamable HTTP cleanup',
          closeWarningMessage,
          error,
        );
      });
    } else if (client) {
      await client.close().catch((error) => {
        logMcpTransportWarning(
          this.logger,
          this.params.url,
          'streamable HTTP cleanup',
          closeWarningMessage,
          error,
        );
      });
    }

    if (
      !transport ||
      this.connectionStateVersion !== closeStateVersion ||
      !this.isClosed ||
      !shouldTerminateTransportSession(transport, this.transport)
    ) {
      return;
    }

    await this.terminateDetachedStreamableHttpSession(
      transport,
      terminateWarningMessage,
    );
  }

  private async callToolWithClient(
    client: Client,
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<CallToolResult> {
    const params = {
      name: toolName,
      arguments: args ?? {},
      ...(meta != null ? { _meta: meta } : {}),
    };
    const response = await this.withHttpOperation(client, () =>
      callWithMCPRequestSignal(options?.signal, (requestSignal) =>
        client.callTool(params, {
          ...buildRequestOptions(this.clientSessionTimeoutSeconds, {
            timeout: this.timeout,
            signal: requestSignal,
          }),
          toolDefinition: this.#toolForCall(toolName, options),
        }),
      ),
    );
    return attachParsedCallToolResultMetadata(response as CallToolResult);
  }

  #toolForCall(toolName: string, options?: MCPCallToolOptions) {
    // A current task-only tool must still reject before sending a normal call.
    const current = getListedToolForCall(this._toolsList, toolName, options);
    const key = (options as WithListedToolKey | undefined)?.[LISTED_TOOL_KEY];
    const bindings = this.#bindings;
    const bound = key && bindings?.tools.get(key);
    if (bound && bound.name === toolName && bindings?.lifetime.isCurrent()) {
      return getListedToolForCall([bound], toolName);
    }
    return current;
  }

  #releaseBindings() {
    this.#bindings?.lifetime.release();
    this.#bindings = undefined;
  }

  #currentBindings() {
    if (!this.#bindings?.lifetime.isCurrent()) {
      // A different module may have retired this name without clearing this
      // module's cached arrays. Do not reuse the old list while refilling it.
      this._cacheDirty = true;
      this.#releaseBindings();
      this.#bindings = {
        lifetime: beginServerToolsCacheListing(this.name, 'binding'),
        tools: new WeakMap(),
      };
    }
    return this.#bindings;
  }

  private async closeStreamableHttpClient(
    args: {
      client: Client;
      transport: MaybeSessionTransport;
    },
    options: {
      terminateSession: boolean;
      closeWarningMessage: string;
      terminateWarningMessage: string;
    },
  ): Promise<void> {
    const { client, transport } = args;

    if (options.terminateSession && transport.sessionId) {
      await this.terminateDetachedStreamableHttpSession(
        transport,
        options.terminateWarningMessage,
      );
    }

    if (client.transport === transport) {
      await client.close().catch((error) => {
        logMcpTransportWarning(
          this.logger,
          this.params.url,
          'streamable HTTP cleanup',
          options.closeWarningMessage,
          error,
        );
      });
      return;
    }

    await transport.close().catch((error) => {
      logMcpTransportWarning(
        this.logger,
        this.params.url,
        'streamable HTTP cleanup',
        options.closeWarningMessage,
        error,
      );
    });
    await client.close().catch((error) => {
      logMcpTransportWarning(
        this.logger,
        this.params.url,
        'streamable HTTP cleanup',
        options.closeWarningMessage,
        error,
      );
    });
  }

  private async closeStreamableHttpTransport(
    transport: MaybeSessionTransport,
    warningMessage: string,
  ): Promise<void> {
    await transport.close().catch((error) => {
      logMcpTransportWarning(
        this.logger,
        this.params.url,
        'streamable HTTP cleanup',
        warningMessage,
        error,
      );
    });
  }

  private async reconnectExistingStreamableHttpClient(args: {
    client: Client;
    sessionId?: string;
    protocolVersion?: string;
  }): Promise<{
    client: Client;
    transport: InstanceType<MCPClientModule['StreamableHTTPClientTransport']>;
  }> {
    const { transportModule } = await this.loadStreamableHttpRuntime();
    const { StreamableHTTPClientTransport } = transportModule;
    const transport = this.createStreamableHttpTransport(
      StreamableHTTPClientTransport,
      {
        protocolVersion: args.protocolVersion,
        sessionId: args.sessionId,
      },
    );

    try {
      const requestOptions = buildRequestOptions(
        this.clientSessionTimeoutSeconds,
      );
      await args.client.connect(transport, requestOptions);
      if (
        args.sessionId !== undefined &&
        args.client.getProtocolEra() === 'legacy'
      ) {
        // Reconnecting with an existing session skips initialize(), so resend
        // initialized to reopen the shared SSE stream for async responses.
        await this.reopenSharedStreamableHttpSession(args.client);
      }
      return { client: args.client, transport };
    } catch (error) {
      await this.closeStreamableHttpClient(
        {
          client: args.client,
          transport,
        },
        {
          terminateSession: args.sessionId === undefined,
          closeWarningMessage: 'Failed to close failed MCP reconnect client:',
          terminateWarningMessage:
            'Failed to terminate failed MCP reconnect session:',
        },
      );
      throw error;
    }
  }

  private async reconnectClosedStreamableHttpClient(args: {
    cause: unknown;
    failedClient: Client;
    failedStateVersion: number;
  }): Promise<Client> {
    const { cause, failedClient, failedStateVersion } = args;

    if (this.isClosed) {
      throw attachCause(
        new Error('Cannot reconnect a closed streamable HTTP MCP server.'),
        cause,
      );
    }

    if (
      this.connectionStateVersion !== failedStateVersion ||
      this.session !== failedClient
    ) {
      if (this.session) {
        return this.session;
      }

      throw attachCause(
        new Error('Streamable HTTP MCP server changed before reconnect.'),
        cause,
      );
    }

    // Multiple tool calls can discover the same closed shared session in parallel.
    // Share one reconnect so later callers do not replace and close the new client.
    if (this.reconnectingClientPromise) {
      const reconnectingClientTarget = this.reconnectingClientTarget;

      if (
        reconnectingClientTarget?.client === failedClient &&
        reconnectingClientTarget.stateVersion === failedStateVersion
      ) {
        try {
          return await this.reconnectingClientPromise;
        } catch (error) {
          throw attachCause(error, cause);
        }
      }
    }

    const reconnectStateVersion = this.connectionStateVersion;
    const previousClient = this.session;
    const previousTransport = this.transport;
    const reconnectPromise = (async () => {
      const sessionId =
        previousTransport && hasSessionTransport(previousTransport)
          ? previousTransport.sessionId
          : undefined;
      const protocolVersion = getTransportProtocolVersion(previousTransport);

      if (!previousClient || !previousTransport) {
        throw new Error(
          'Cannot reconnect streamable HTTP MCP server without an active client.',
        );
      }

      try {
        if (sessionId === undefined) {
          await this.closeStreamableHttpClient(
            {
              client: previousClient,
              transport: previousTransport,
            },
            {
              terminateSession: false,
              closeWarningMessage: 'Failed to close stale MCP client:',
              terminateWarningMessage: 'Failed to terminate stale MCP session:',
            },
          );
        } else {
          // Keep the v2 Client's negotiated capabilities and tool metadata when
          // resuming the same server session on a replacement transport.
          await this.closeStreamableHttpTransport(
            previousTransport,
            'Failed to close stale MCP transport:',
          );
        }

        const recovered = await this.reconnectExistingStreamableHttpClient({
          client: previousClient,
          protocolVersion,
          sessionId,
        });

        if (
          this.connectionStateVersion !== reconnectStateVersion ||
          this.isClosed
        ) {
          await this.closeStreamableHttpClient(
            {
              client: recovered.client,
              transport: recovered.transport,
            },
            {
              terminateSession: false,
              closeWarningMessage: 'Failed to close discarded MCP client:',
              terminateWarningMessage:
                'Failed to terminate discarded MCP session:',
            },
          );
          if (this.isClosed) {
            throw new Error(
              'Streamable HTTP MCP server was closed during reconnect.',
            );
          }

          if (this.session) {
            return this.session;
          }

          throw new Error(
            'Streamable HTTP MCP server changed during reconnect.',
          );
        }

        await this.publishConnectedStreamableHttpClient({
          client: recovered.client,
          transport: recovered.transport,
          preserveTools: sessionId !== undefined,
        });

        return recovered.client;
      } catch (error) {
        await this.clearPublishedStreamableHttpClientIfCurrent({
          client: previousClient,
          transport: previousTransport,
          stateVersion: reconnectStateVersion,
        });
        throw error;
      }
    })();

    this.reconnectingClientPromise = reconnectPromise;
    this.reconnectingClientTarget = {
      client: failedClient,
      stateVersion: failedStateVersion,
    };

    try {
      return await reconnectPromise;
    } catch (error) {
      throw attachCause(error, cause);
    } finally {
      if (this.reconnectingClientPromise === reconnectPromise) {
        this.reconnectingClientPromise = null;
        this.reconnectingClientTarget = null;
      }
    }
  }

  private async shouldReconnectClosedStreamableHttpClient(
    error: unknown,
    client: Client,
  ): Promise<StreamableHttpToolRecoveryStrategy> {
    // Explicit session ids are a released contract, so keep callers pinned to the
    // session they selected instead of silently switching them to a fresh one.
    if (
      this.params.sessionId !== undefined ||
      (this.#httpSession?.client === client && this.#httpSession.expired)
    ) {
      return 'none';
    }

    const { clientModule } = await this.loadStreamableHttpRuntime();
    const { SdkError, SdkErrorCode } = clientModule;

    if (error instanceof SdkError && error.code === SdkErrorCode.NotConnected) {
      return client.transport == null ? 'reconnect-and-retry' : 'none';
    }

    // MCP SDK v2 currently throws this plain Error after a transport detaches.
    // Guard the message match with the actual disconnected client state.
    if (
      client.transport == null &&
      error instanceof Error &&
      error.message === 'Not connected'
    ) {
      return 'reconnect-and-retry';
    }

    return error instanceof SdkError &&
      error.code === SdkErrorCode.ConnectionClosed
      ? 'reconnect-only'
      : 'none';
  }

  async connect(): Promise<void> {
    const connectStateVersion = this.connectionStateVersion;
    this.isClosed = false;

    try {
      const { client, transport } =
        await this.createConnectedStreamableHttpClient({
          sessionId: this.params.sessionId,
        });

      if (
        this.isClosed ||
        this.connectionStateVersion !== connectStateVersion
      ) {
        await this.closeStreamableHttpClient(
          {
            client,
            transport,
          },
          {
            // A stale overlapping connect can point at the same shared session as
            // the winner, so only terminate truly discarded sessions.
            terminateSession: shouldTerminateTransportSession(
              transport,
              this.transport,
            ),
            closeWarningMessage: 'Failed to close discarded MCP client:',
            terminateWarningMessage:
              'Failed to terminate discarded MCP session:',
          },
        );

        if (this.isClosed) {
          throw new Error(
            'Streamable HTTP MCP server was closed during connect.',
          );
        }

        throw new Error('Streamable HTTP MCP server changed during connect.');
      }

      const previousClient = this.session;
      const previousTransport = this.transport;
      await this.publishConnectedStreamableHttpClient({
        client,
        transport,
      });
      this.serverInitializeResult = {
        serverInfo: { name: this._name, version: '1.0.0' },
      } as InitializeResult;

      if (previousClient && previousTransport) {
        await this.closeStreamableHttpClient(
          {
            client: previousClient,
            transport: previousTransport,
          },
          {
            terminateSession: shouldTerminateTransportSession(
              previousTransport,
              transport,
            ),
            closeWarningMessage: 'Failed to close replaced MCP client:',
            terminateWarningMessage:
              'Failed to terminate replaced MCP session:',
          },
        );
      }
    } catch (e) {
      // A losing concurrent connect can fail after another connect already
      // published a healthy shared session, so avoid closing shared state here.
      const error = sanitizeMcpTransportError(
        e,
        this.params.url,
        'streamable HTTP connect',
      );
      logToolActionError(this.logger, 'Error initializing MCP server:', error);
      throw error;
    }
    this.debugLog(() => `Connected to MCP server: ${this._name}`);
  }

  async invalidateToolsCache(): Promise<void> {
    this.#releaseBindings();
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    this._toolsList = [];
    await clearServerToolsCache(this.name);
  }

  async listTools(): Promise<MCPTool[]> {
    const sessionless = this.sessionId === undefined;
    const listing = await this[PREPARE_TOOLS_LIST](true);
    listing.publish?.(listing.tools);
    return sessionless ? snapshotMcpTools(listing.tools) : listing.tools;
  }

  private async [PREPARE_TOOLS_LIST](
    allowCachedTools: boolean,
  ): Promise<PreparedToolsList> {
    const session = await this.operationalClient();
    const cache = localToolsCache(this);
    if (
      allowCachedTools &&
      !this._cacheDirty &&
      cache?.has(this._toolsList) &&
      (!this.#bindings || this.#bindings.lifetime.isCurrent())
    ) {
      return { tools: this._toolsList };
    }
    const sessionless = this.sessionId === undefined;
    // Capture the name before the request. Even an uncached read must not
    // acquire a binding for a newer lifetime if invalidation races its reply.
    const bindings = sessionless ? this.#currentBindings() : undefined;
    const listing = ++this.#toolsListingSequence;
    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const cacheGeneration = this._toolsCacheGeneration;
    const response = await this.withHttpOperation(session, () =>
      listHttpMcpTools(
        session,
        requestOptions,
        this.maxListPages,
        this.params.url,
        'streamable HTTP list tools',
      ),
    );
    this.debugLog(() => `Listed tools: ${JSON.stringify(response)}`);
    const tools = response.tools as MCPTool[];
    return {
      tools,
      publish: (listedTools, wrapperCachesTools) => {
        assertMcpToolListingIsCurrent({
          listedClient: session,
          currentClient: this.session,
          listedGeneration: cacheGeneration,
          currentGeneration: this._toolsCacheGeneration,
        });
        if (
          bindings &&
          (cache || wrapperCachesTools) &&
          !bindings.lifetime.isCurrent()
        ) {
          throw new Error('MCP tool listing became stale before it completed.');
        }
        cache?.store(tools);
        if (bindings?.lifetime.isCurrent()) {
          listedTools.forEach((tool, index) => {
            const key = {};
            bindings.tools.set(key, tools[index]);
            Object.defineProperty(tool, LISTED_TOOL_KEY, {
              value: key,
              configurable: true,
            });
          });
        }
        // A pending or failed request has no definitions for callTool. Keep the
        // newest successful sessionless listing, even if an older one finishes last.
        if (!sessionless || listing > this.#publishedToolsListing) {
          this.#publishedToolsListing = listing;
          this._toolsList = tools;
          this._cacheDirty = false;
        }
      },
    };
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<CallToolResultContent> {
    return (await this.callToolResult(toolName, args, meta, options)).content;
  }

  async callToolResult(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<CallToolResult> {
    const client = await this.operationalClient();
    if (this.#httpSession?.requireListedTool) {
      if (this._cacheDirty) await this.listTools();
      if (!this._toolsList.some((tool) => tool.name === toolName)) {
        throw new Error(
          `Tool "${toolName}" is not available in the recovered MCP session.`,
        );
      }
      const filteredDefinition = (
        options as WithFilteredToolDefinition | undefined
      )?.[FILTERED_TOOL_DEFINITION];
      const currentDefinition = this._toolsList.find(
        (tool) => tool.name === toolName,
      );
      if (
        filteredDefinition &&
        !isDeepStrictEqual(filteredDefinition, currentDefinition)
      ) {
        throw new Error(
          `Tool "${toolName}" definition changed in the recovered MCP session. Rediscover tools to apply the tool filter again.`,
        );
      }
    }
    const callToolStateVersion = this.connectionStateVersion;
    let result: CallToolResult;

    try {
      result = await this.callToolWithClient(
        client,
        toolName,
        args,
        meta,
        options,
      );
    } catch (error) {
      if (isCallerAbortReason(error, options?.signal)) {
        throw error;
      }
      const recoveryStrategy = await runMcpTransportOperation(
        this.params.url,
        'streamable HTTP tool call recovery classification',
        () => this.shouldReconnectClosedStreamableHttpClient(error, client),
      );
      if (recoveryStrategy === 'none') {
        throw sanitizeMcpTransportError(
          error,
          this.params.url,
          'streamable HTTP tool call',
        );
      }

      this.debugLog(
        () =>
          `Reconnecting closed streamable HTTP MCP session for ${toolName}.`,
      );

      const recoveredClient = await runMcpTransportOperation(
        this.params.url,
        'streamable HTTP reconnect',
        () =>
          this.reconnectClosedStreamableHttpClient({
            cause: error,
            failedClient: client,
            failedStateVersion: callToolStateVersion,
          }),
      );

      if (recoveryStrategy === 'reconnect-only') {
        throw sanitizeMcpTransportError(
          error,
          this.params.url,
          'streamable HTTP tool call',
        );
      }

      try {
        result = await this.callToolWithClient(
          recoveredClient,
          toolName,
          args,
          meta,
          options,
        );
      } catch (retryError) {
        if (isCallerAbortReason(retryError, options?.signal)) {
          throw retryError;
        }
        throw sanitizeMcpTransportError(
          attachCause(retryError, error),
          this.params.url,
          'streamable HTTP tool call retry',
        );
      }
    }

    this.debugLog(
      () =>
        `Called tool ${toolName} (args: ${JSON.stringify(args)}, result: ${JSON.stringify(result)})`,
    );
    return result;
  }

  async listResources(
    params?: MCPListResourcesParams,
  ): Promise<MCPListResourcesResult> {
    const client = await this.operationalClient();
    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await runMcpTransportOperation(
      this.params.url,
      'streamable HTTP list resources',
      () =>
        this.withHttpOperation(client, () =>
          listResourcesPage(client, params, requestOptions),
        ),
    );
    this.debugLog(() => `Listed resources: ${JSON.stringify(response)}`);
    return response as MCPListResourcesResult;
  }

  async listResourceTemplates(
    params?: MCPListResourcesParams,
  ): Promise<MCPListResourceTemplatesResult> {
    const client = await this.operationalClient();
    const requestOptions = buildRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await runMcpTransportOperation(
      this.params.url,
      'streamable HTTP list resource templates',
      () =>
        this.withHttpOperation(client, () =>
          listResourceTemplatesPage(client, params, requestOptions),
        ),
    );
    this.debugLog(
      () => `Listed resource templates: ${JSON.stringify(response)}`,
    );
    return response as MCPListResourceTemplatesResult;
  }

  async readResource(uri: string): Promise<MCPReadResourceResult> {
    const client = await this.operationalClient();
    const requestOptions = buildCacheableRequestOptions(
      this.clientSessionTimeoutSeconds,
    );
    const response = await runMcpTransportOperation(
      this.params.url,
      'streamable HTTP read resource',
      () =>
        this.withHttpOperation(client, () =>
          client.readResource({ uri }, requestOptions),
        ),
    );
    this.debugLog(() => `Read resource ${uri}: ${JSON.stringify(response)}`);
    return response as MCPReadResourceResult;
  }

  get name() {
    return this._name;
  }

  get sessionId(): string | undefined {
    const transport = this.transport;
    return hasSessionTransport(transport) ? transport.sessionId : undefined;
  }

  async close(): Promise<void> {
    this.isClosed = true;
    this.connectionStateVersion += 1;
    this.#releaseBindings();
    this._toolsCacheGeneration += 1;
    this._cacheDirty = true;
    this._toolsList = [];
    const closeStateVersion = this.connectionStateVersion;

    const reconnectPromise = this.reconnectingClientPromise;
    const client = this.session;
    const transport = this.transport;
    this.session = null;
    this.transport = null;

    this.#httpSession = undefined;

    await this.closeCloseOwnedStreamableHttpState({
      client,
      transport,
      closeStateVersion,
      closeWarningMessage:
        client && transport
          ? 'Failed to close MCP client:'
          : transport
            ? 'Failed to close MCP transport:'
            : 'Failed to close MCP client:',
      terminateWarningMessage: 'Failed to terminate MCP session:',
    });

    if (reconnectPromise) {
      await reconnectPromise.catch(() => {});

      // A new connect() may have reopened the server while close() was waiting
      // for the stale reconnect to settle, so only clean up close-owned state.
      if (this.connectionStateVersion !== closeStateVersion || !this.isClosed) {
        return;
      }

      const recoveredClient = this.session;
      const recoveredTransport = this.transport;
      this.session = null;
      this.transport = null;

      await this.closeCloseOwnedStreamableHttpState({
        client: recoveredClient,
        transport: recoveredTransport,
        closeStateVersion,
        closeWarningMessage: 'Failed to close reconnected MCP client:',
        terminateWarningMessage: 'Failed to terminate reconnected MCP session:',
      });
    }
  }
}
