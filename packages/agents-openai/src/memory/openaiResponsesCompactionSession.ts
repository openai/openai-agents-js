import { skipsAutomaticCompaction } from '@openai/agents-core/utils/internal';
import OpenAI from 'openai';
import {
  getLogger,
  MemorySession,
  Usage,
  UserError,
} from '@openai/agents-core';
import type {
  AgentInputItem,
  OpenAIResponsesCompactionArgs,
  OpenAIResponsesCompactionOwnershipAwareSession as OpenAIResponsesCompactionSessionLike,
  RunContext,
  Session,
} from '@openai/agents-core';
import type { OpenAIResponsesCompactionResult } from '@openai/agents-core';
import {
  assertValidCompactionItems,
  reportModelFailureUsage,
  getModelVisibleSessionItems,
  recordRetainedWindow,
  sessionItemArraysMatch,
  trimToLatestCompaction,
  trySnapshotAgentItems,
  hasCompleteApprovalGroups,
  logModelAndToolActionWarning,
  snapshotTestingValue,
} from '@openai/agents-core/utils/internal';
import { DEFAULT_OPENAI_MODEL, getDefaultOpenAIClient } from '../defaults';
import { getInputItems } from '../openaiResponsesModel';
import { toRequestUsageEntry } from '../responsesUtils';
import {
  OPENAI_SESSION_API,
  type OpenAISessionApiTagged,
} from './openaiSessionApi';
import type { OpenAIClient } from '../openaiClient';
import {
  compactionApprovalMarker,
  getCompactionApprovalMarker,
  stripCompactionApprovalMarker,
} from '../utils/providerData';

type ModelExchange = NonNullable<
  Parameters<OpenAIResponsesCompactionSessionLike['runCompaction']>[3]
>;

const DEFAULT_COMPACTION_THRESHOLD = 10;
const logger = getLogger('openai-agents:openai:compaction');

export type OpenAIResponsesCompactionMode =
  'previous_response_id' | 'input' | 'auto';

export type OpenAIResponsesCompactionDecisionContext = {
  /**
   * The `response.id` from a completed OpenAI Responses API turn, if available.
   * When `compactionMode` is `input`, this may be undefined.
   */
  responseId: string | undefined;
  /**
   * Resolved compaction mode used for this request.
   */
  compactionMode: OpenAIResponsesCompactionMode;
  /**
   * Items considered compaction candidates (excludes user and compaction items).
   * Automatic compaction counts only items in the active model window.
   * The array must not be mutated.
   */
  compactionCandidateItems: AgentInputItem[];
  /**
   * All stored items retrieved from the underlying session, if available.
   * The array must not be mutated.
   */
  sessionItems: AgentInputItem[];
};

export type OpenAIResponsesCompactionSessionOptions = {
  /**
   * OpenAI client used to call `responses.compact`.
   *
   * When omitted, the session will use `getDefaultOpenAIClient()` if configured. Otherwise it
   * creates a new `OpenAI()` instance via `new OpenAI()`.
   */
  client?: OpenAIClient;
  /**
   * Session store that receives items and holds the compacted history.
   *
   * The underlying session is the source of truth for persisted items. Compaction clears the
   * underlying session and writes the output items returned by `responses.compact`.
   *
   * This must not be an `OpenAIConversationsSession`, because compaction relies on locally stored
   * items and replaces the underlying session history after `responses.compact`.
   *
   * Defaults to an in-memory session for demos.
   */
  underlyingSession?: Session & { [OPENAI_SESSION_API]?: 'responses' };
  /**
   * The OpenAI model to use for `responses.compact`.
   *
   * Defaults to `DEFAULT_OPENAI_MODEL`. The final slash-delimited component must resemble an
   * OpenAI model name such as `gpt-6.2-sol` or a fine-tuned `ft:gpt-*` identifier.
   * For a namespaced ID such as `openai/gpt-6.2-sol`, the client receives the full ID.
   */
  model?: OpenAI.ResponsesModel;
  /**
   * Controls how the compaction request is built.
   *
   * - `auto` (default): Uses `input` when the last response was not stored or no eligible response ID was recorded.
   * - `previous_response_id`: Uses the server-managed response chain.
   * - `input`: Sends the locally stored session items as input and does not require a response id.
   */
  compactionMode?: OpenAIResponsesCompactionMode;
  /**
   * Optional positive integer budget for complete history snapshots used for rollback.
   * The budget plus one must be a safe integer. Omitting the budget preserves unlimited reads.
   *
   * Snapshot reads request at most this many items plus one overflow item. When the runner
   * replays users from a still-active compaction window, it skips automatic compaction if the
   * stored history covered by the model input and response already exceeds the budget.
   * Automatic compaction also skips an oversized history when preserving earlier items
   * before the active compaction marker.
   * Otherwise, an oversized rollback snapshot throws a `UserError`, including for manual and
   * forced calls. The session checks the snapshot before the compaction API call and refreshes
   * it before replacing history.
   *
   * This does not limit bytes, tokens, stored history, model input, or ordinary candidate reads.
   * Underlying retrieval defaults remain independent of this budget.
   */
  maxRollbackItems?: number;
  /**
   * Include leading user messages retained by standalone compaction in fresh
   * local model inputs and their input guardrails. Defaults to false.
   *
   * This wrapper must be the only writer to the underlying session. Discard
   * the wrapper after any external change. A new wrapper cannot replay users
   * until it successfully compacts the session itself.
   *
   * Replay requires the full history and a matching sequence of leading users
   * followed by the latest compaction item. A pop, clear, uncertain write, or
   * later compaction item ends replay of that window. Session and model input
   * filters, server-managed history, handoffs, and resumes keep their usual
   * input selection. Replay can increase token usage and allow automatic
   * compaction to run again. If the replayed window is still active and the
   * stored history covered by the model input and response already exceeds
   * `maxRollbackItems`, the session skips automatic compaction and keeps the
   * saved history. Other compaction errors can still surface after the answer
   * has been saved.
   */
  replayRetainedUserMessages?: boolean;
  /**
   * Custom decision hook that determines whether to call `responses.compact`.
   *
   * The default implementation compares the length of
   * {@link OpenAIResponsesCompactionDecisionContext.compactionCandidateItems} to an internal threshold
   * (10). Override this to support token-based triggers or other heuristics using
   * {@link OpenAIResponsesCompactionDecisionContext.compactionCandidateItems} or
   * {@link OpenAIResponsesCompactionDecisionContext.sessionItems}.
   */
  shouldTriggerCompaction?: (
    context: OpenAIResponsesCompactionDecisionContext,
  ) => boolean | Promise<boolean>;
};

/**
 * Session decorator that triggers `responses.compact` when the stored history grows.
 *
 * This session is intended to be passed to `run()` so the runner can automatically supply the
 * latest `responseId` and invoke compaction after each completed turn is persisted.
 * When a local request starts at the latest compaction item, automatic compaction keeps
 * earlier stored items in place. The latest successful model input and response must cover
 * every item being compacted. Automatic compaction waits for function, apply_patch and computer
 * results, local shell approvals and hosted MCP approval responses. When shell, apply_patch or
 * computer pauses, the session stores a private pairing ID in the call and result's providerData.
 * Replay strips it before passing history to the model. Unmarked shell calls keep their previous behavior.
 * In auto mode, manual compaction rechecks the history covered by a verified
 * Runner response. A mismatch skips compaction without sending local input and
 * prevents automatic reuse of that ID on retries, even with force enabled.
 * Manual compaction also waits for function results and hosted MCP approval
 * responses, even with force enabled. Retry after saving the missing results.
 * If a pending request first appears after the API call, the session returns
 * that call's usage and keeps the stored history unchanged.
 *
 * To debug compaction decisions, enable the `debug` logger for
 * `openai-agents:openai:compaction` (for example, `DEBUG=openai-agents:openai:compaction`).
 */
export class OpenAIResponsesCompactionSession
  implements
    OpenAIResponsesCompactionSessionLike,
    OpenAISessionApiTagged<'responses'>
{
  readonly [OPENAI_SESSION_API] = 'responses' as const;

  private readonly client: OpenAI;
  private readonly underlyingSession: Session;
  private readonly model: OpenAI.ResponsesModel;
  private readonly compactionMode: OpenAIResponsesCompactionMode;
  private readonly maxRollbackItems: number | undefined;
  private readonly replayRetainedUserMessages: boolean;
  private retainedWindow?: { prefix: AgentInputItem[]; length: number };
  private response?: {
    id: string;
    // Only caller-supplied IDs omit the exchange.
    exchange?:
      | Pick<ModelExchange, 'items' | 'reasoningItemIdPolicy'>
      | 'revoked'
      | 'unverified';
  };
  private lastStore?: boolean;
  private readonly shouldTriggerCompaction: (
    context: OpenAIResponsesCompactionDecisionContext,
  ) => boolean | Promise<boolean>;
  private compactionCandidateItems: AgentInputItem[] | undefined;
  private sessionItems: AgentInputItem[] | undefined;
  private mutationOperation: Promise<void> = Promise.resolve();
  private mutationGeneration: object = {};
  private readonly compactionOwnership = new WeakMap<object, object>();

  constructor(options: OpenAIResponsesCompactionSessionOptions) {
    const { maxRollbackItems } = options;
    if (
      maxRollbackItems !== undefined &&
      (!Number.isSafeInteger(maxRollbackItems) ||
        maxRollbackItems <= 0 ||
        !Number.isSafeInteger(maxRollbackItems + 1))
    ) {
      throw new UserError(
        'maxRollbackItems must be a positive integer whose value plus one is a safe integer.',
      );
    }
    this.maxRollbackItems = maxRollbackItems;
    this.replayRetainedUserMessages =
      options.replayRetainedUserMessages === true;
    this.client = resolveClient(options);
    if (isOpenAIConversationsSessionDelegate(options.underlyingSession)) {
      throw new UserError(
        'OpenAIResponsesCompactionSession does not support OpenAIConversationsSession as an underlying session.',
      );
    }
    this.underlyingSession = options.underlyingSession ?? new MemorySession();
    const model = (options.model ?? DEFAULT_OPENAI_MODEL).trim();

    assertSupportedOpenAIResponsesCompactionModel(model);
    this.model = model;

    this.compactionMode = options.compactionMode ?? 'auto';
    this.shouldTriggerCompaction =
      options.shouldTriggerCompaction ?? defaultShouldTriggerCompaction;
    this.compactionCandidateItems = undefined;
    this.sessionItems = undefined;
    this.lastStore = undefined;
  }

  async runCompaction(
    args: OpenAIResponsesCompactionArgs = {},
    _runContext?: RunContext<any>,
    ownership?: object | null,
    modelExchange?: ModelExchange,
  ): Promise<OpenAIResponsesCompactionResult | null> {
    return this.runMutationOperation(async () => {
      if (ownership !== undefined && !this.ownsCompaction(ownership)) {
        logger.debug(
          'skip: automatic compaction no longer owns session history',
        );
        return null;
      }
      let automaticInput: AgentInputItem[] | undefined;
      let activeWindow: AgentInputItem[] | undefined;
      let completeApprovalGroups = true;
      if (ownership !== undefined) {
        if (!modelExchange) return null;
        const skipAutomatic =
          modelExchange.opaque ||
          modelExchange.items.some(skipsAutomaticCompaction);
        if (skipAutomatic) {
          // Keep the ID available for explicit use even if it cannot cover the whole store.
          this.response = modelExchange.responseId
            ? { id: modelExchange.responseId, exchange: 'unverified' }
            : undefined;
          this.lastStore = args.store;
          if (!this.response) return null;
        }
        if (
          (args.compactionMode ?? this.compactionMode) ===
            'previous_response_id' &&
          !modelExchange.responseId
        )
          return null;
        // An explicit finite limit avoids mistaking a backend's default window for all history.
        let history = await this.underlyingSession.getItems(
          modelExchange.items.length + 1,
        );
        // A marker-first request omits archived rows. Read the full hook and rollback
        // history only if the bounded read shows rows before the marker.
        if (
          !skipAutomatic &&
          modelExchange.items[0]?.type === 'compaction' &&
          history.some((item, index) => index > 0 && item.type === 'compaction')
        ) {
          const limit = this.maxRollbackItems;
          history = await this.underlyingSession.getItems(
            limit === undefined ? Number.MAX_SAFE_INTEGER : limit + 1,
          );
          if (limit !== undefined && history.length > limit) return null;
          activeWindow = trimToLatestCompaction(history);
        }
        const selected = activeWindow ?? history;
        automaticInput = getModelVisibleSessionItems(
          this,
          selected,
          modelExchange,
        );
        if (!automaticInput || automaticInput.length === 0) {
          logger.debug(
            'skip: stored history is not covered by the successful model exchange',
          );
          return null;
        }
        // Keep only the covered occurrences, without model-only context or the runner's usage scope.
        this.response = modelExchange.responseId
          ? {
              id: modelExchange.responseId,
              exchange: {
                items: automaticInput,
                reasoningItemIdPolicy: modelExchange.reasoningItemIdPolicy,
              },
            }
          : undefined;
        if (skipAutomatic) return null;
        // Read the approval marker from storage. The corresponding model input omits it.
        completeApprovalGroups = hasCompleteApprovalGroups(
          automaticInput,
          (index) => getCompactionApprovalMarker(selected[index])?.id,
        );
        // Keep decisions tied to the actual complete snapshot, not a stale candidate cache.
        this.sessionItems = history;
        this.compactionCandidateItems =
          selectCompactionCandidateItems(selected);
      } else if (args.responseId !== undefined) {
        this.response = { id: args.responseId };
      }
      try {
        const result = await this.runCompactionOperation(
          args,
          automaticInput,
          completeApprovalGroups,
          modelExchange,
          activeWindow,
        );
        if (result && ownership) {
          this.compactionOwnership.set(ownership, this.mutationGeneration);
        }
        return result;
      } finally {
        if (activeWindow) {
          // Manual compaction owns the entire store. Neither this response ID nor
          // the active candidates represent that history.
          this.response = undefined;
          this.sessionItems = undefined;
          this.compactionCandidateItems = undefined;
        }
      }
    });
  }

  private async runCompactionOperation(
    args: OpenAIResponsesCompactionArgs,
    automaticInput?: AgentInputItem[],
    completeApprovalGroups = true,
    modelExchange?: ModelExchange,
    activeWindow?: AgentInputItem[],
  ): Promise<OpenAIResponsesCompactionResult | null> {
    const responseId = this.response?.id;
    if (args.store !== undefined) {
      this.lastStore = args.store;
    }
    // Remember the store setting even when automatic compaction must wait.
    if (!completeApprovalGroups) {
      logger.debug('skip: stored history has an incomplete approval group');
      return null;
    }
    const requestedMode = args.compactionMode ?? this.compactionMode;
    const resolvedMode = resolveCompactionMode({
      requestedMode,
      responseId:
        this.response?.exchange === 'unverified' ? undefined : responseId,
      store: args.store ?? this.lastStore,
    });

    if (resolvedMode === 'previous_response_id' && !responseId) {
      throw new UserError(
        'OpenAIResponsesCompactionSession.runCompaction requires a responseId from the last completed turn when using previous_response_id compaction.',
      );
    }

    let storedItems: AgentInputItem[] | undefined;
    if (args.force === true && this.maxRollbackItems !== undefined) {
      // Forced calls do not need a decision hook or potentially unlimited candidates first.
      storedItems = await this.getAllUnderlyingSessionItems();
    }

    const retained =
      automaticInput === undefined &&
      requestedMode === 'auto' &&
      resolvedMode === 'previous_response_id'
        ? this.response
        : undefined;
    const exchange = retained?.exchange;
    if (typeof exchange === 'string') return null;
    const { compactionCandidateItems, sessionItems } =
      await this.ensureCompactionCandidates();
    const coversHistory = (items: AgentInputItem[]) => {
      // A declined decision can leave cached input stale even when the row count matches.
      if (requestedMode === 'auto' && resolvedMode === 'input') {
        return sessionItemArraysMatch(items, sessionItems);
      }
      // A shorter prefix can still match the exchange after a pop or expiry.
      return (
        !exchange ||
        (items.length === exchange.items.length &&
          getModelVisibleSessionItems(this, items, exchange) !== undefined)
      );
    };

    const shouldTriggerCompaction =
      args.force === true
        ? true
        : await this.shouldTriggerCompaction({
            responseId,
            compactionMode: resolvedMode,
            compactionCandidateItems: structuredClone(compactionCandidateItems),
            sessionItems: structuredClone(sessionItems),
          });
    if (!shouldTriggerCompaction) {
      logger.debug('skip: decision hook %o', {
        responseId,
        compactionMode: resolvedMode,
      });
      return null;
    }

    if (args.force !== true && this.maxRollbackItems !== undefined) {
      if (
        modelExchange?.replayedRetainedUsers &&
        this.retainedWindow &&
        automaticInput &&
        automaticInput.length > this.maxRollbackItems
      ) {
        this.sessionItems = undefined;
        this.compactionCandidateItems = undefined;
        logger.debug('skip: replayed history exceeds maxRollbackItems');
        return null;
      }
      storedItems = await this.getAllUnderlyingSessionItems();
    }

    if (automaticInput === undefined) {
      // Inspect the rows we will replace without widening the hook or request input.
      storedItems ??=
        resolvedMode === 'input'
          ? await this.underlyingSession.getItems(sessionItems.length + 1)
          : await this.getAllUnderlyingSessionItems();
      if (
        resolvedMode === 'input' &&
        storedItems.length > sessionItems.length
      ) {
        this.compactionCandidateItems = undefined;
        this.sessionItems = undefined;
        throw new UserError(
          'Manual compaction input may be incomplete. Retry compaction. If this persists, check whether getItems() without a limit returns only part of the stored history.',
        );
      }
      if (
        !coversHistory(storedItems) ||
        !hasCompleteApprovalGroups(sessionItems, 'manual') ||
        !hasCompleteApprovalGroups(storedItems, 'manual')
      ) {
        if (retained?.exchange) retained.exchange = 'revoked';
        this.compactionCandidateItems = undefined;
        this.sessionItems = undefined;
        return null;
      }
    }

    logger.debug('compact: start %o', {
      responseId,
      model: this.model,
      compactionMode: resolvedMode,
    });

    const inputItems = automaticInput ?? sessionItems;
    const compactRequest: OpenAI.Responses.ResponseCompactParams = {
      model: this.model,
    };
    if (resolvedMode === 'previous_response_id') {
      compactRequest.previous_response_id = responseId!;
    } else {
      compactRequest.input = getInputItems(inputItems);
    }

    const compacted = await this.client.responses.compact(compactRequest);

    const usage = toRequestUsageEntry(compacted.usage, 'responses.compact');
    try {
      const outputItems = normalizeCompactionOutputItems(
        compacted.output ?? [],
      );
      if (
        outputItems.some(
          (item) => item.type === 'configuration_update' && item.reasoning,
        )
      )
        throw new UserError('Compaction cannot change reasoning settings.');
      const outputCompactionCandidateItems =
        selectCompactionCandidateItems(outputItems);
      const marker = this.replayRetainedUserMessages
        ? outputItems.findIndex(
            (item) => !(item.type === 'message' && item.role === 'user'),
          )
        : -1;
      const prefix =
        marker > 0 && outputItems[marker].type === 'compaction'
          ? trySnapshotAgentItems(outputItems.slice(0, marker + 1))
          : undefined;
      const retainedWindow = prefix
        ? { prefix, length: outputItems.length }
        : undefined;
      // Refresh after the request so rollback does not revive items that expired during the await.
      // The underlying session may clear the array returned by getItems in place.
      const previousItems = [...(await this.getAllUnderlyingSessionItems())];
      // Preserve only rows still present after the request. A new marker must
      // separate them from future model inputs, even when replay is enabled.
      if (
        (activeWindow &&
          (!sessionItemArraysMatch(
            trimToLatestCompaction(previousItems),
            activeWindow,
          ) ||
            !outputItems.some((item) => item.type === 'compaction'))) ||
        // Expiry can shrink the requested input even with serialized writes.
        (resolvedMode === 'input' &&
          previousItems.length < inputItems.length) ||
        (automaticInput === undefined &&
          (!coversHistory(previousItems) ||
            !hasCompleteApprovalGroups(previousItems, 'manual')))
      ) {
        // The request incurred usage, but the refreshed history cannot be replaced.
        this.compactionCandidateItems = undefined;
        this.sessionItems = undefined;
        // Forgetting a verified ID would incorrectly select local input on retry.
        if (retained?.exchange) retained.exchange = 'revoked';
        else this.response = undefined;
        return { usage };
      }
      if (activeWindow) assertValidCompactionItems(outputItems);
      // The store may consume the replacement batch. Keep rollback rows independent.
      const archived = activeWindow
        ? snapshotTestingValue(previousItems.slice(0, -activeWindow.length))
        : [];
      try {
        await this.replaceUnderlyingSessionItems({
          outputItems: archived.length
            ? [...archived, ...outputItems]
            : outputItems,
          previousItems,
        });
      } finally {
        // Even a successful replacement can evict items, so reload both views on demand.
        this.compactionCandidateItems = undefined;
        this.sessionItems = undefined;
        this.retainedWindow = undefined;
        this.mutationGeneration = {};
      }
      // Release the original exchange once its history has been replaced.
      if (this.response?.exchange) this.response.exchange = 'revoked';
      // Only a replacement made entirely from this response can authorize replay.
      if (archived.length === 0) this.retainedWindow = retainedWindow;

      logger.debug('compact: done %o', {
        responseId,
        compactionMode: resolvedMode,
        outputItemCount: outputItems.length,
        candidateCount: outputCompactionCandidateItems.length,
      });

      return { usage };
    } catch (error) {
      reportModelFailureUsage(
        modelExchange ?? {},
        error,
        new Usage({ ...usage, requests: 1, requestUsageEntries: [usage] }),
      );
      throw error;
    }
  }

  async getSessionId(): Promise<string> {
    return this.underlyingSession.getSessionId();
  }

  async getItems(limit?: number): Promise<AgentInputItem[]> {
    return this.underlyingSession.getItems(limit);
  }

  async getItemsWithCompactionOwnership(
    _runContext?: RunContext<any>,
  ): Promise<{
    items: AgentInputItem[];
    ownership: object;
  }> {
    return this.runMutationOperation(async () => {
      const items = await this.underlyingSession.getItems();
      const ownership = {};
      this.compactionOwnership.set(ownership, this.mutationGeneration);
      const read = {
        items: items.map(stripCompactionApprovalMarker),
        ownership,
      };
      if (this.retainedWindow) recordRetainedWindow(read, this.retainedWindow);
      return read;
    });
  }

  /** @internal */
  prepareCompactionApprovalForPersistence(
    item: AgentInputItem,
    approvalId: string,
  ): AgentInputItem {
    return {
      ...item,
      providerData: {
        ...item.providerData,
        [compactionApprovalMarker]: {
          id: approvalId,
          hadProviderData: item.providerData !== undefined,
        },
      },
    };
  }

  /** @internal */
  preparePendingWriteForComparison(items: AgentInputItem[]): AgentInputItem[] {
    // Honor the store's payload normalization, but never let a different pause
    // stand in for the original call or result in an unacknowledged append.
    const ids = items.map((item) => getCompactionApprovalMarker(item)?.id);
    return this.prepareHistoryItemsForPersistenceComparison(items).map(
      (item, index) => {
        const id = ids[index];
        return id
          ? this.prepareCompactionApprovalForPersistence(item, id)
          : item;
      },
    );
  }

  prepareHistoryItemForModelInput(item: AgentInputItem): AgentInputItem {
    return stripCompactionApprovalMarker(item);
  }

  prepareHistoryItemsForPersistenceComparison(
    items: AgentInputItem[],
  ): AgentInputItem[] {
    const prepare =
      this.underlyingSession.prepareHistoryItemsForPersistenceComparison;
    const stripped = items.map(stripCompactionApprovalMarker);
    return prepare ? prepare.call(this.underlyingSession, stripped) : stripped;
  }

  async addItems(items: AgentInputItem[]) {
    await this.addItemsWithCompactionOwnership(items, null);
  }

  async addItemsWithCompactionOwnership(
    items: AgentInputItem[],
    ownership: object | null,
    _runContext?: RunContext<any>,
  ): Promise<void> {
    if (items.length === 0) {
      return;
    }

    // Detach caller-owned input before queuing the write, preserving opaque provider metadata.
    const snapshot = snapshotTestingValue(items);
    await this.runMutationOperation(async () => {
      const ownsGeneration = this.ownsCompaction(ownership);
      // The store may consume or mutate the batch while appending it.
      if (this.retainedWindow) {
        if (snapshot.some((item) => item.type === 'compaction')) {
          this.retainedWindow = undefined;
        } else {
          this.retainedWindow.length += snapshot.length;
        }
      }
      // A write may commit before rejecting, and the store may drop older items on append.
      // The next compaction must use the history the store retained.
      this.response = undefined;
      this.compactionCandidateItems = undefined;
      this.sessionItems = undefined;
      try {
        await this.underlyingSession.addItems(snapshot);
      } catch (error) {
        this.retainedWindow = undefined;
        throw error;
      } finally {
        this.mutationGeneration = {};
      }
      if (ownsGeneration && ownership) {
        this.compactionOwnership.set(ownership, this.mutationGeneration);
      }
    });
  }

  async popItem() {
    return this.runMutationOperation(async () => {
      let popped: AgentInputItem | undefined;
      try {
        popped = await this.underlyingSession.popItem();
      } catch (error) {
        this.retainedWindow = undefined;
        this.mutationGeneration = {};
        this.response = undefined;
        this.lastStore = undefined;
        this.compactionCandidateItems = undefined;
        this.sessionItems = undefined;
        throw error;
      }
      if (!popped) {
        return popped;
      }
      this.mutationGeneration = {};
      this.response = undefined;
      this.lastStore = undefined;
      this.retainedWindow = undefined;
      // A successful destructive mutation makes both cached history views stale.
      // Do not try to repair them from the returned item: some backends clone
      // values, and a refresh can fail after the pop has already committed.
      // The next compaction decision will reload authoritative persisted history.
      this.compactionCandidateItems = undefined;
      this.sessionItems = undefined;
      return popped;
    });
  }

  async clearSession() {
    await this.runMutationOperation(async () => {
      this.retainedWindow = undefined;
      try {
        await this.underlyingSession.clearSession();
      } catch (error) {
        this.compactionCandidateItems = undefined;
        this.sessionItems = undefined;
        throw error;
      } finally {
        this.mutationGeneration = {};
        this.response = undefined;
        this.lastStore = undefined;
      }
      this.compactionCandidateItems = [];
      this.sessionItems = [];
    });
  }

  private ownsCompaction(ownership: object | null): boolean {
    return (
      ownership !== null &&
      this.compactionOwnership.get(ownership) === this.mutationGeneration
    );
  }

  private runMutationOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationOperation.then(operation);
    this.mutationOperation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async getAllUnderlyingSessionItems(): Promise<AgentInputItem[]> {
    if (this.maxRollbackItems === undefined) {
      // An omitted limit can select a backend's default window. Rollback
      // needs every item that clearSession() is about to remove.
      return this.underlyingSession.getItems(Number.MAX_SAFE_INTEGER);
    }
    const items = await this.underlyingSession.getItems(
      this.maxRollbackItems + 1,
    );
    if (items.length > this.maxRollbackItems) {
      // Even this partial read can prove that the retained exchange is too short.
      if (
        typeof this.response?.exchange === 'object' &&
        items.length > this.response.exchange.items.length
      ) {
        this.response.exchange = 'revoked';
      }
      this.sessionItems = undefined;
      this.compactionCandidateItems = undefined;
      throw new UserError(
        'Compaction history exceeds maxRollbackItems; history was retained.',
      );
    }
    return items;
  }

  private async replaceUnderlyingSessionItems({
    outputItems,
    previousItems,
  }: {
    outputItems: AgentInputItem[];
    previousItems: AgentInputItem[];
  }): Promise<void> {
    try {
      await this.underlyingSession.clearSession();
    } catch (error) {
      await this.restoreUnderlyingSessionItemsAfterFailedClear(
        previousItems,
        error,
      );
      throw error;
    }

    try {
      if (outputItems.length > 0) {
        await this.underlyingSession.addItems(outputItems);
      }
    } catch (error) {
      await this.restoreUnderlyingSessionItems(previousItems, error);
      throw error;
    }
  }

  private async restoreUnderlyingSessionItemsAfterFailedClear(
    previousItems: AgentInputItem[],
    error: unknown,
  ): Promise<void> {
    let currentItems: AgentInputItem[];
    try {
      currentItems = await this.getAllUnderlyingSessionItems();
    } catch (inspectionError) {
      logModelAndToolActionWarning(
        logger,
        'Failed to inspect session history after compaction replacement clear failed.',
        inspectionError,
      );
      return;
    }

    if (areAgentItemsEqual(currentItems, previousItems)) {
      return;
    }

    await this.restoreUnderlyingSessionItems(previousItems, error, {
      popExistingItemCount: currentItems.length,
    });
  }

  private async restoreUnderlyingSessionItems(
    previousItems: AgentInputItem[],
    error: unknown,
    options: {
      clearExistingItems?: boolean;
      popExistingItemCount?: number;
    } = {},
  ): Promise<void> {
    try {
      if (options.popExistingItemCount !== undefined) {
        for (let i = 0; i < options.popExistingItemCount; i += 1) {
          const popped = await this.underlyingSession.popItem();
          if (!popped) {
            break;
          }
        }
      } else if (options.clearExistingItems !== false) {
        await this.underlyingSession.clearSession();
      }
      if (previousItems.length > 0) {
        await this.underlyingSession.addItems(previousItems);
      }
    } catch (restoreError) {
      logModelAndToolActionWarning(
        logger,
        'Failed to restore session history after compaction replacement failed.',
        restoreError,
      );
      return;
    }

    logModelAndToolActionWarning(
      logger,
      'Restored previous session history after compaction replacement failed.',
      error,
    );
  }

  private async ensureCompactionCandidates(): Promise<{
    compactionCandidateItems: AgentInputItem[];
    sessionItems: AgentInputItem[];
  }> {
    if (this.compactionCandidateItems && this.sessionItems) {
      logger.debug('candidates: cached %o', {
        candidateCount: this.compactionCandidateItems.length,
      });
      return {
        compactionCandidateItems: [...this.compactionCandidateItems],
        sessionItems: [...this.sessionItems],
      };
    }
    const history = await this.underlyingSession.getItems();
    const compactionCandidates = selectCompactionCandidateItems(history);
    this.compactionCandidateItems = compactionCandidates;
    this.sessionItems = history;
    logger.debug('candidates: initialized %o', {
      historyLength: history.length,
      candidateCount: compactionCandidates.length,
    });
    return {
      compactionCandidateItems: [...compactionCandidates],
      sessionItems: [...history],
    };
  }
}

type ResolvedCompactionMode = Exclude<OpenAIResponsesCompactionMode, 'auto'>;

function resolveCompactionMode(options: {
  requestedMode: OpenAIResponsesCompactionMode;
  responseId: string | undefined;
  store: boolean | undefined;
}): ResolvedCompactionMode {
  const { requestedMode, responseId, store } = options;
  if (requestedMode !== 'auto') {
    return requestedMode;
  }
  if (store === false) {
    return 'input';
  }
  if (!responseId) {
    return 'input';
  }
  return 'previous_response_id';
}

function resolveClient(
  options: OpenAIResponsesCompactionSessionOptions,
): OpenAI {
  if (options.client) {
    return options.client as OpenAI;
  }

  const defaultClient = getDefaultOpenAIClient();
  if (defaultClient) {
    return defaultClient as OpenAI;
  }

  return new OpenAI();
}

function defaultShouldTriggerCompaction({
  compactionCandidateItems,
}: OpenAIResponsesCompactionDecisionContext): boolean {
  return compactionCandidateItems.length >= DEFAULT_COMPACTION_THRESHOLD;
}

function selectCompactionCandidateItems(
  items: AgentInputItem[],
): AgentInputItem[] {
  return items.filter((item) => {
    if (item.type === 'compaction') {
      return false;
    }
    return !(item.type === 'message' && item.role === 'user');
  });
}

function assertSupportedOpenAIResponsesCompactionModel(model: string): void {
  if (!isOpenAIModelName(model)) {
    throw new Error(
      `Unsupported model for OpenAI responses compaction: ${JSON.stringify(model)}`,
    );
  }
}

function isOpenAIModelName(model: string): boolean {
  const modelName = model.slice(model.lastIndexOf('/') + 1);
  // The OpenAI SDK does not ship a runtime allowlist of model names.
  // This check relies on common model naming conventions and intentionally allows unknown `gpt-*` variants.
  // Fine-tuned model IDs typically look like: ft:gpt-4o-mini:org:project:suffix.
  const withoutFineTunePrefix = modelName.startsWith('ft:')
    ? modelName.slice('ft:'.length)
    : modelName;
  const root = withoutFineTunePrefix.split(':', 1)[0];

  // Allow unknown `gpt-*` variants to avoid needing updates whenever new models ship.
  if (root.startsWith('gpt-')) {
    return true;
  }
  // Allow the `o*` reasoning models
  if (/^o\d[a-z0-9-]*$/i.test(root)) {
    return true;
  }

  return false;
}

type CompactionOutputItem =
  | OpenAI.Responses.ResponseOutputItem
  | OpenAI.Responses.ResponseInputMessageItem;

function normalizeCompactionOutputItems(
  items: ReadonlyArray<CompactionOutputItem>,
): AgentInputItem[] {
  return items.flatMap((item) => {
    if (isCompactionInputMessage(item)) {
      return [normalizeCompactionInputMessage(item)];
    }

    return [item as AgentInputItem];
  });
}

function isCompactionInputMessage(
  item: CompactionOutputItem,
): item is OpenAI.Responses.ResponseInputMessageItem {
  return item.type === 'message' && item.role === 'user';
}

function normalizeCompactionInputMessage(
  item: OpenAI.Responses.ResponseInputMessageItem,
): AgentInputItem {
  return {
    id: (item as { id?: string }).id,
    type: 'message',
    role: 'user',
    content: item.content.map((content) => {
      if (content.type === 'input_text') {
        return {
          type: 'input_text',
          text: content.text,
        };
      }

      if (content.type === 'input_image') {
        if (
          typeof content.image_url === 'string' &&
          content.image_url.length > 0
        ) {
          return {
            type: 'input_image',
            image: content.image_url,
            ...(content.detail ? { detail: content.detail } : {}),
          };
        }
        if (typeof content.file_id === 'string' && content.file_id.length > 0) {
          return {
            type: 'input_image',
            image: { id: content.file_id },
            ...(content.detail ? { detail: content.detail } : {}),
          };
        }
        throw new UserError(
          'Compaction input_image item missing image_url or file_id.',
        );
      }

      if (content.type === 'input_file') {
        if (
          typeof content.file_data === 'string' &&
          content.file_data.length > 0
        ) {
          return {
            type: 'input_file',
            file: content.file_data,
            ...(content.filename ? { filename: content.filename } : {}),
          };
        }
        if (
          typeof content.file_url === 'string' &&
          content.file_url.length > 0
        ) {
          return {
            type: 'input_file',
            file: content.file_url,
            ...(content.filename ? { filename: content.filename } : {}),
          };
        }
        if (typeof content.file_id === 'string' && content.file_id.length > 0) {
          return {
            type: 'input_file',
            file: { id: content.file_id },
            ...(content.filename ? { filename: content.filename } : {}),
          };
        }
        throw new UserError(
          'Compaction input_file item missing file_data, file_url, or file_id.',
        );
      }

      throw new UserError(
        `Unsupported compaction message content type: ${JSON.stringify(content)}`,
      );
    }),
  };
}

function isOpenAIConversationsSessionDelegate(
  underlyingSession: Session | undefined,
): underlyingSession is Session & OpenAISessionApiTagged<'conversations'> {
  return (
    !!underlyingSession &&
    typeof underlyingSession === 'object' &&
    OPENAI_SESSION_API in underlyingSession &&
    (underlyingSession as OpenAISessionApiTagged<'conversations'>)[
      OPENAI_SESSION_API
    ] === 'conversations'
  );
}

function areAgentItemsEqual(
  left: AgentInputItem[],
  right: AgentInputItem[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
