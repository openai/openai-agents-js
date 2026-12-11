// AI SDK block IDs can repeat across responses. Associate each normalized
// completion event with its final item ID, without carrying text across filters.
const completedReasoningIds = new WeakMap<object, string>();

export function setCompletedReasoningId(part: object, id: string): void {
  completedReasoningIds.set(part, id);
}

export function getCompletedReasoningId(part: object): string | undefined {
  return completedReasoningIds.get(part);
}
