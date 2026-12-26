import logger, { logModelAndToolActionError } from '../logger';
import { MultiTracingProcessor, type TracingProcessor } from './processor';
import {
  generateSpanId,
  NOOP_TRACE_OR_SPAN_ID,
  removePrivateFields,
  timeIso,
} from './utils';

type SpanDataBase = {
  type: string;
};

export type AgentSpanData = SpanDataBase & {
  type: 'agent';
  name: string;
  handoffs?: string[];
  tools?: string[];
  output_type?: string;
};

export type TurnUsageData = {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
};

export type TaskUsageData = TurnUsageData & {
  requests: number;
  total_tokens: number;
};

export type TaskSpanData = SpanDataBase & {
  type: 'task';
  name: string;
  usage?: TaskUsageData;
};

export type TurnSpanData = SpanDataBase & {
  type: 'turn';
  turn: number;
  agent_name: string;
  usage?: TurnUsageData;
  skills?: { instructions?: (string | null)[]; read_skill?: (string | null)[] };
};

export type FunctionSpanData = SpanDataBase & {
  type: 'function';
  name: string;
  input: string;
  output: string;
  mcp_data?: string;
};

export type GenerationUsageData = {
  input_tokens?: number;
  output_tokens?: number;
  details?: Record<string, unknown> | null;
  [key: string]: unknown;
};

export type GenerationSpanData = SpanDataBase & {
  type: 'generation';
  input?: Array<Record<string, any>>;
  output?: Array<Record<string, any>>;
  /**
   * Tool definitions offered to the model, including handoffs. Chat Completions
   * captures these for processors when sensitive data is enabled. The OpenAI
   * tracing exporter omits them from hosted ingest.
   */
  tools?: Array<Record<string, any>>;
  model?: string;
  model_config?: Record<string, any>;
  /**
   * Usage fields are intentionally flexible in agents-core tracing.
   *
   * Exporters are responsible for backend-specific mapping and validation.
   * For example, the OpenAI tracing exporter in `@openai/agents-openai` keeps
   * top-level generation usage to `input_tokens` and `output_tokens` for OpenAI
   * traces ingest, and maps additional usage fields under `usage.details`.
   * Third-party exporters can choose their own usage schema and transformation
   * strategy.
   */
  usage?: GenerationUsageData;
};

export type ResponseSpanData = SpanDataBase & {
  type: 'response';
  response_id?: string;
  /**
   * Not used by the OpenAI tracing provider but helpful for other tracing providers.
   */
  _input?: string | Record<string, any>[];
  _response?: Record<string, any>;
};

export type HandoffSpanData = SpanDataBase & {
  type: 'handoff';
  from_agent?: string;
  to_agent?: string;
};

export type CustomSpanData = SpanDataBase & {
  type: 'custom';
  name: string;
  data: Record<string, any>;
};

export type GuardrailSpanData = SpanDataBase & {
  type: 'guardrail';
  name: string;
  triggered: boolean;
};

export type TranscriptionSpanData = SpanDataBase & {
  type: 'transcription';
  input: {
    data: string;
    format: 'pcm' | (string & {});
  };
  output?: string;
  model?: string;
  model_config?: Record<string, any>;
};

export type SpeechSpanData = SpanDataBase & {
  type: 'speech';
  input?: string;
  output: {
    data: string;
    format: 'pcm' | (string & {});
  };
  model?: string;
  model_config?: Record<string, any>;
};

export type SpeechGroupSpanData = SpanDataBase & {
  type: 'speech_group';
  input?: string;
};

export type MCPListToolsSpanData = SpanDataBase & {
  type: 'mcp_tools';
  server?: string;
  result?: string[];
};

export type SpanData =
  | AgentSpanData
  | TaskSpanData
  | TurnSpanData
  | FunctionSpanData
  | GenerationSpanData
  | ResponseSpanData
  | HandoffSpanData
  | CustomSpanData
  | GuardrailSpanData
  | TranscriptionSpanData
  | SpeechSpanData
  | SpeechGroupSpanData
  | MCPListToolsSpanData;

export type SpanOptions<TData extends SpanData> = {
  traceId: string;
  spanId?: string;
  parentId?: string;
  data: TData;
  traceMetadata?: Record<string, any>;
  startedAt?: string;
  endedAt?: string;
  error?: SpanError;
  tracingApiKey?: string;
};

export type SpanError = {
  message: string;
  data?: Record<string, any>;
};

export class Span<TData extends SpanData> {
  public type = 'trace.span' as const;

  #data: TData;
  #traceId: string;
  #spanId: string;
  #parentId: string | null;
  #traceMetadata: Record<string, any> | undefined;
  #processor: TracingProcessor;
  #notifyCallId?: (callId: string) => Promise<void>;
  #startedAt: string | null;
  #endedAt: string | null;
  #error: SpanError | null;
  #tracingApiKey: string | undefined;

  #previousSpan: Span<any> | undefined;

  constructor(options: SpanOptions<TData>, processor: TracingProcessor) {
    this.#traceId = options.traceId;
    this.#spanId = options.spanId ?? generateSpanId();
    this.#data = options.data;
    this.#processor = processor;
    this.#parentId = options.parentId ?? null;
    this.#traceMetadata = options.traceMetadata;
    this.#error = options.error ?? null;
    this.#startedAt = options.startedAt ?? null;
    this.#endedAt = options.endedAt ?? null;
    this.#tracingApiKey = options.tracingApiKey;
  }

  get traceId() {
    return this.#traceId;
  }

  get spanData() {
    return this.#data;
  }

  get traceMetadata() {
    return this.#traceMetadata;
  }

  get spanId() {
    return this.#spanId;
  }

  get parentId() {
    return this.#parentId;
  }

  get previousSpan() {
    return this.#previousSpan;
  }

  set previousSpan(span: Span<any> | undefined) {
    this.#previousSpan = span;
  }

  start() {
    if (this.#startedAt) {
      logger.warn('Span already started');
      return;
    }

    this.#startedAt = timeIso();
    const notify =
      this.#data.type === 'function' &&
      this.#processor instanceof MultiTracingProcessor
        ? this.#processor._captureFunctionToolCallId(this)
        : undefined;
    const started = this.#processor.onSpanStart(this);
    if (notify) {
      this.#notifyCallId = (id) =>
        started.then(
          () => notify(id),
          () => {},
        );
    }
    void started.catch((error) => {
      logModelAndToolActionError(
        logger,
        'Tracing processor failed during span start',
        error,
      );
    });
  }

  /** @internal Only the runner associates a call with its started span. */
  _notifyFunctionToolCallId(callId: string) {
    const notify = this.#notifyCallId;
    this.#notifyCallId = undefined;
    return notify?.(callId);
  }

  end() {
    this.#notifyCallId = undefined;
    if (this.#endedAt) {
      if (logger.dontLogModelData || logger.dontLogToolData) {
        logger.debug('Span already finished. Span data is redacted.');
      } else {
        logger.debug('Span already finished', this.spanData);
      }
      return;
    }

    this.#endedAt = timeIso();
    void this.#processor.onSpanEnd(this).catch((error) => {
      logModelAndToolActionError(
        logger,
        'Tracing processor failed during span end',
        error,
      );
    });
  }

  setError(error: SpanError) {
    this.#error = error;
  }

  get error() {
    return this.#error;
  }

  get startedAt() {
    return this.#startedAt;
  }

  get endedAt() {
    return this.#endedAt;
  }

  get tracingApiKey() {
    return this.#tracingApiKey;
  }

  clone(): Span<TData> {
    const span = new Span(
      {
        traceId: this.traceId,
        spanId: this.spanId,
        parentId: this.parentId ?? undefined,
        data: this.spanData,
        traceMetadata: this.traceMetadata,
        startedAt: this.#startedAt ?? undefined,
        endedAt: this.#endedAt ?? undefined,
        error: this.#error ?? undefined,
        tracingApiKey: this.#tracingApiKey,
      },
      this.#processor,
    );
    span.previousSpan = this.previousSpan?.clone();
    return span;
  }

  toJSON(): object | null {
    return {
      object: this.type,
      id: this.spanId,
      trace_id: this.traceId,
      parent_id: this.parentId,
      started_at: this.startedAt,
      ended_at: this.endedAt,
      span_data: removePrivateFields(serializeSpanData(this.spanData)),
      error: this.error,
    };
  }
}

function serializeRunnerUsage(usage: TaskUsageData | TurnUsageData) {
  // Keep malformed provider values out of trace counters without changing billing.
  return Object.fromEntries(
    Object.entries(usage).filter(([, value]) => typeof value === 'number'),
  );
}

function serializeSpanData(spanData: SpanData): SpanData | CustomSpanData {
  if (spanData.type === 'task') {
    return {
      type: 'custom',
      name: 'task',
      data: {
        sdk_span_type: 'task',
        name: spanData.name,
        ...(spanData.usage
          ? { usage: serializeRunnerUsage(spanData.usage) }
          : {}),
      },
    };
  }
  if (spanData.type === 'turn') {
    return {
      type: 'custom',
      name: 'turn',
      data: {
        sdk_span_type: 'turn',
        turn: spanData.turn,
        agent_name: spanData.agent_name,
        ...(spanData.skills ? { skills: spanData.skills } : {}),
        ...(spanData.usage
          ? { usage: serializeRunnerUsage(spanData.usage) }
          : {}),
      },
    };
  }
  return spanData;
}

export class NoopSpan<TSpanData extends SpanData> extends Span<TSpanData> {
  constructor(data: TSpanData, processor: TracingProcessor) {
    super(
      {
        traceId: NOOP_TRACE_OR_SPAN_ID,
        spanId: NOOP_TRACE_OR_SPAN_ID,
        data,
      },
      processor,
    );
  }

  start() {
    return;
  }

  end() {
    return;
  }

  setError() {
    return;
  }

  toJSON() {
    return null;
  }
}
