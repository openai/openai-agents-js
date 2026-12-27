import { UserError } from '../errors';
import { RunInputItem } from '../items';
import type { RunState } from '../runState';
import type { AgentInputItem } from '../types';
import { isDeadlineRenewal } from './providerRecords';
import { getAgentInputItemKey } from './items';
import { mapOwnedInputItemsAfterContextProcessing } from './sessionPersistence';
import type { NextStep } from './steps';

// Only live calls share this window. A restored checkpoint must never reopen it.
// Parallel function calls can finish in either order.
export const deferredInputTools = new WeakMap<NextStep, { active: number }>();

type PendingInputPreparation = {
  turnInput: AgentInputItem[];
  sourceItems: (AgentInputItem | undefined)[];
  persistedItems: AgentInputItem[];
  sourceMatchKinds: Array<'identity' | 'content' | 'fallback' | 'injected'>;
  preserveInputIdentity: boolean;
};

/**
 * Resolves which staged occurrences reached the model after filtering.
 */
export function selectPendingInputForAdmission(
  state: RunState<any, any>,
  pendingItems: RunInputItem[],
  preparation: PendingInputPreparation,
  outstanding?: ReadonlyMap<string, string>,
): RunInputItem[] {
  const step = state._currentStep;
  if (
    step?.type !== 'next_step_run_again' ||
    step.checkpointReason !== 'reasoning_deadline_exceeded'
  )
    return selectFilteredItems(pendingItems, preparation, outstanding);

  // Retry the previously admitted occurrence without appending it a second time.
  // Older identical updates in history cannot renew the current checkpoint.
  const retry = step.renewalInputId
    ? state._generatedItems.find(
        (item): item is RunInputItem =>
          item.type === 'input_item' && item.inputId === step.renewalInputId,
      )
    : undefined;
  const candidates = retry ? [retry, ...pendingItems] : pendingItems;
  const selected = selectFilteredItems(candidates, preparation, outstanding);
  if (
    !selected.some(
      (item) =>
        isDeadlineRenewal(item.rawItem) &&
        candidates.some(
          (source) =>
            source.inputId === item.inputId &&
            isDeadlineRenewal(source.rawItem),
        ),
    )
  )
    throw new UserError(
      'Resuming an expired reasoning deadline requires a fresh 24h renewal. Stage it with state.addInput() and preserve it in the model input filter.',
    );
  return retry
    ? selected.filter((item) => item.inputId !== retry.inputId)
    : selected;
}

function selectFilteredItems(
  pendingItems: RunInputItem[],
  preparation: PendingInputPreparation,
  outstanding?: ReadonlyMap<string, string>,
): RunInputItem[] {
  if (pendingItems.length === 0) {
    return [];
  }

  const pendingByRawItem = new Map<object, RunInputItem>();
  for (const item of pendingItems) {
    pendingByRawItem.set(item.rawItem, item);
  }

  for (const [index, sourceItem] of preparation.sourceItems.entries()) {
    if (
      sourceItem &&
      pendingByRawItem.has(sourceItem) &&
      preparation.sourceMatchKinds[index] === 'fallback'
    ) {
      throw new UserError(
        'callModelInputFilter cannot safely associate a reconstructed item with pending RunState input. Preserve the input item object, return an unchanged copy, or omit the pending item.',
      );
    }
  }

  const pendingKeys = new Set(
    pendingItems.map((item) => getAgentInputItemKey(item.rawItem)),
  );
  for (const key of pendingKeys) {
    const candidates = preparation.turnInput.filter(
      (item) => getAgentInputItemKey(item) === key,
    );
    const reconstructedMatches = preparation.sourceItems.flatMap(
      (sourceItem, index) =>
        sourceItem &&
        getAgentInputItemKey(sourceItem) === key &&
        preparation.sourceMatchKinds[index] === 'content'
          ? [sourceItem]
          : [],
    );
    // A partial copy cannot distinguish equal staged and live messages.
    if (
      outstanding?.size &&
      reconstructedMatches.length &&
      reconstructedMatches.length < candidates.length
    ) {
      const unmatched = candidates.filter(
        (item) =>
          !preparation.sourceItems.some(
            (source, index) =>
              source === item &&
              preparation.sourceMatchKinds[index] === 'identity',
          ),
      );
      const fromQueue = unmatched.filter((item) =>
        outstanding.has(pendingByRawItem.get(item)?.inputId ?? ''),
      ).length;
      if (
        fromQueue &&
        (fromQueue < unmatched.length || fromQueue > 1) &&
        reconstructedMatches.length < unmatched.length
      ) {
        throw new UserError(
          'Ambiguous live input copy. Preserve the original item in callModelInputFilter.',
        );
      }
    }
    const hasPendingCandidate = candidates.some((candidate) =>
      pendingByRawItem.has(candidate),
    );
    const hasNonPendingCandidate = candidates.some(
      (candidate) => !pendingByRawItem.has(candidate),
    );
    if (
      reconstructedMatches.length > 0 &&
      reconstructedMatches.length < candidates.length &&
      hasPendingCandidate &&
      hasNonPendingCandidate
    ) {
      throw new UserError(
        'callModelInputFilter cannot safely associate a reconstructed item with pending RunState input. Preserve the input item object, return an unchanged copy, or omit the pending item.',
      );
    }
  }

  const admitted: RunInputItem[] = [];
  const acceptedIds = new Set<string>();
  for (const [index, sourceItem] of preparation.sourceItems.entries()) {
    if (!sourceItem) {
      continue;
    }
    const pendingItem = pendingByRawItem.get(sourceItem);
    if (!pendingItem || acceptedIds.has(pendingItem.inputId)) {
      continue;
    }
    const persistedItem = preparation.persistedItems[index];
    if (!persistedItem) {
      continue;
    }
    acceptedIds.add(pendingItem.inputId);
    const preservesPreparedItem =
      preparation.preserveInputIdentity &&
      preparation.sourceMatchKinds[index] === 'identity' &&
      getAgentInputItemKey(pendingItem.rawItem) ===
        getAgentInputItemKey(persistedItem);
    admitted.push(
      preservesPreparedItem
        ? pendingItem
        : new RunInputItem(
            structuredClone(persistedItem),
            pendingItem.agent,
            pendingItem.inputId,
          ),
    );
  }
  return admitted;
}

/**
 * Preserves staged occurrence identity through sandbox capability processing.
 */
export function mapPendingInputAfterContextProcessing(
  pendingItems: RunInputItem[],
  preparedItems: AgentInputItem[],
  processedItems: AgentInputItem[],
): RunInputItem[] {
  if (pendingItems.length === 0 || preparedItems === processedItems) {
    return pendingItems;
  }
  return mapOwnedInputItemsAfterContextProcessing(
    preparedItems,
    processedItems,
    pendingItems.map((item) => item.rawItem),
  ).map(({ item, ownerIndex }) => {
    const pendingItem = pendingItems[ownerIndex]!;
    return new RunInputItem(item, pendingItem.agent, pendingItem.inputId);
  });
}

/**
 * Commits accepted occurrences to RunState and leaves omitted occurrences pending.
 */
export function commitPendingInput(
  state: RunState<any, any>,
  preparedItems: RunInputItem[],
  admittedItems: RunInputItem[],
  sourceItems: AgentInputItem[],
): void {
  if (preparedItems.length === 0) {
    return;
  }
  const admittedIds = new Set(admittedItems.map((item) => item.inputId));
  const sourceItemSet = new Set(sourceItems);
  const preparedQueueIsIntact = sourceItems.every(
    (item, index) => state._pendingInput[index] === item,
  );
  const newlyStagedItems = preparedQueueIsIntact
    ? state._pendingInput.slice(sourceItems.length)
    : state._pendingInput.filter((item) => !sourceItemSet.has(item));
  const step = state._currentStep;
  if (
    step?.type === 'next_step_run_again' &&
    step.checkpointReason === 'reasoning_deadline_exceeded'
  ) {
    const renewal = admittedItems.find((item) =>
      isDeadlineRenewal(item.rawItem),
    );
    if (renewal) step.renewalInputId = renewal.inputId;
  }
  state._generatedItems.push(...admittedItems);
  state._pendingInput = [
    ...(preparedQueueIsIntact
      ? preparedItems
          .filter((item) => !admittedIds.has(item.inputId))
          .map((item) => item.rawItem)
      : []),
    ...structuredClone(newlyStagedItems),
  ];
}

/**
 * Returns whether a committed input occurrence still belongs to the unpersisted
 * suffix for the current local-session turn.
 */
export function hasUnpersistedRunInput(state: RunState<any, any>): boolean {
  return state._generatedItems
    .slice(state._currentTurnPersistedItemCount)
    .some((item) => item instanceof RunInputItem);
}
