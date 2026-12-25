import { protocol, UserError, type ModelRequest } from '@openai/agents-core';
import {
  getUnresolvedClientToolSearchCalls,
  isProviderRecord,
  requestsDeadline,
  validatePersistentEffort,
} from '@openai/agents-core/utils/internal';
import type OpenAI from 'openai';
import { z } from 'zod';

type WireItem = Record<string, any>;
type Response = OpenAI.Responses.Response;
export const expiry = 'reasoning_deadline_exceeded';

export function configurePersistentRequest(
  request: ModelRequest,
  body: WireItem,
  overrides?: WireItem,
  include?: string[],
) {
  const settings = request.modelSettings;
  if (
    !requestsDeadline(settings, request.input) &&
    !requestsDeadline(settings, body.input)
  )
    return;
  if (settings.reasoning?.experimental?.persistent?.deadline !== '24h')
    throw new UserError(
      'Set the 24h persistent reasoning deadline in modelSettings.reasoning on every worker.',
    );
  const protectedKeys = [
    'input',
    'tools',
    'reasoning',
    'conversation',
    'truncation',
    'previous_response_id',
  ];
  if (
    overrides?.reasoning_effort != null ||
    [settings.providerData, overrides].some(
      (raw) => raw && protectedKeys.some((key) => key in raw),
    )
  )
    throw new UserError('Conflicting persistent reasoning request overrides.');
  if (body.conversation != null || body.truncation != null)
    throw new UserError(
      'Persistent reasoning does not support Conversations or truncation.',
    );
  validatePersistentEffort(
    settings,
    (
      request as ModelRequest & {
        _internal?: { reasoningEffortImplicit?: boolean };
      }
    )._internal?.reasoningEffortImplicit,
  );
  // Only an implicit default can remain after validation.
  if (body.reasoning.effort != null) delete body.reasoning.effort;
  for (const item of body.input) {
    if (
      item.type === 'configuration_update' &&
      item.reasoning?.experimental?.persistent &&
      (item.reasoning.experimental.persistent.deadline !== '24h' ||
        item.reasoning.effort != null)
    )
      throw new UserError('Invalid persistent reasoning update.');
  }
  // An omitted tool list inherits the prompt's tools. Sending only the clock would replace them.
  if (body.prompt && body.tools === undefined)
    throw new UserError(
      'Persistent reasoning with a saved prompt requires explicit tools. Set tools on the agent, or use tools: [] for the clock alone.',
    );
  const tools: WireItem[] = body.tools ?? [];
  if (
    tools.some((tool) =>
      [tool.name, tool.namespace, tool.server_label].some(
        (name) =>
          typeof name === 'string' &&
          name.split('.').find((part) => part !== 'functions') === 'clock',
      ),
    )
  )
    throw new UserError('The hosted clock reserves the clock namespace.');
  if (!tools.some((tool) => tool.type === 'clock'))
    body.tools = [...tools, { type: 'clock' }];
  body.include = [
    ...new Set([
      ...(include ?? []),
      ...(body.include ?? []),
      'reasoning.encrypted_content',
    ]),
  ];
}

const commentary = z.object({
  type: z.literal('message'),
  id: z.string().min(1),
  role: z.literal('assistant'),
  status: z.literal('completed'),
  phase: z.literal('commentary'),
  content: z.array(
    z.object({
      type: z.literal('output_text'),
      text: z.string(),
      annotations: z.array(z.unknown()),
    }),
  ),
});
const encrypted = z.object({
  id: z.string().min(1),
  encrypted_content: z.string().min(1),
});
const reasoning = encrypted.extend({
  summary: z.array(
    z.object({ type: z.literal('summary_text'), text: z.string() }),
  ),
});

function passive(item: WireItem) {
  return (
    isProviderRecord(item) ||
    item.type === 'reasoning' ||
    item.type === 'message' ||
    item.type === 'compaction'
  );
}

function safeCheckpoint(output: WireItem[]) {
  const seen = new Set<string>();
  const open = new Set<string>();
  for (const [i, item] of output.entries()) {
    if (
      !item ||
      !item.id ||
      (item.status != null && item.status !== 'completed')
    )
      return false;
    if (item.type === 'message') {
      if (!commentary.safeParse(item).success) return false;
    } else if (item.type === 'reasoning' || item.type === 'compaction') {
      if (
        !(item.type === 'reasoning' ? reasoning : encrypted).safeParse(item)
          .success
      )
        return false;
    } else {
      if (!protocol.ProviderItem.safeParse(item).success) return false;
      if (item.type === 'clock_call') {
        if (seen.has(item.call_id)) return false;
        seen.add(item.call_id);
        open.add(item.call_id);
      } else if (item.type === 'clock_call_output') {
        if (!open.delete(item.call_id)) return false;
      } else if (
        item.type === 'configuration_update' &&
        (output[i - 1]?.type !== 'compaction' ||
          item.reasoning != null ||
          !item.text?.format)
      )
        return false;
    }
  }
  return !open.size;
}

function identity(item: WireItem): string | undefined {
  return (
    item.id ??
    (item.call_id && ['function_call', 'custom_tool_call'].includes(item.type)
      ? item.type + ':' + item.call_id
      : undefined)
  );
}

function equal(a: any, b: any): boolean {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (k) => Object.prototype.hasOwnProperty.call(b, k) && equal(a[k], b[k]),
    )
  );
}

function unfinished(item: WireItem) {
  if (['function_call', 'custom_tool_call'].includes(item.type))
    return item.status != null && item.status !== 'completed';
  return (
    [
      'apply_patch_call',
      'computer_call',
      'local_shell_call',
      'shell_call',
      'tool_search_call',
    ].includes(item.type) && item.status !== 'completed'
  );
}

// The terminal may contain a subsequence of the completed slots. Never fill a
// populated terminal with an unconfirmed action or replace its final message.
export class CompletedOutput {
  private slots = new Map<number, WireItem>();
  private ids = new Map<string, number>();
  private conflict = false;
  private replay = false;
  add(event: WireItem) {
    if (event.type !== 'response.output_item.done') return;
    const { item, output_index: index } = event;
    if (!item) {
      this.conflict = true;
      return;
    }
    this.replay ||= isProviderRecord(item);
    const id = identity(item);
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      !id ||
      unfinished(item) ||
      (this.ids.has(id) && this.ids.get(id) !== index) ||
      (this.slots.has(index) && !equal(this.slots.get(index), item))
    ) {
      this.conflict = true;
      return;
    }
    this.slots.set(index, structuredClone(item));
    this.ids.set(id, index);
  }

  resolve(
    response: Response,
    request: ModelRequest,
    eventType?: string,
  ): Response | undefined {
    const persistent =
      !!request.modelSettings.reasoning?.experimental?.persistent;
    const terminal: WireItem[] = response.output;
    if (!persistent && !this.replay && !terminal?.some(isProviderRecord))
      return response;
    if (
      this.conflict ||
      !Array.isArray(terminal) ||
      response.error ||
      terminal.some((item) => !item || unfinished(item))
    )
      return;
    const pause = response.status === 'incomplete';
    if (pause) {
      if (
        !persistent ||
        (eventType && eventType !== 'response.incomplete') ||
        String(response.incomplete_details?.reason) !== expiry
      )
        return;
    } else if (
      (eventType && eventType !== 'response.completed') ||
      (response.status !== 'completed' &&
        !(
          eventType === 'response.completed' && response.status === undefined
        )) ||
      response.incomplete_details
    )
      return;
    const output = this.reconcile(
      terminal,
      pause,
      (persistent && (response as WireItem).end_turn === false) ||
        getUnresolvedClientToolSearchCalls(
          response.output,
          request.tools.some(
            (tool) =>
              tool.type === 'hosted_tool' &&
              tool.providerData?.type === 'tool_search' &&
              tool.providerData.execution === 'client',
          ),
        ).length > 0 ||
        (terminal.some((item) => item.type === 'shell_call') &&
          request.tools.some(
            (tool) =>
              tool.type === 'shell' &&
              (!tool.environment || tool.environment.type === 'local'),
          )),
    );
    if (!output || (pause && !safeCheckpoint(output))) return;
    // A completed event supplies the status when the embedded payload omits it.
    return {
      ...response,
      status: response.status ?? 'completed',
      output: output as Response['output'],
    };
  }

  private reconcile(terminal: WireItem[], pause: boolean, continues: boolean) {
    if (!this.slots.size) return terminal;
    const slots = new Map(this.slots);
    const confirmed = new Set<number>();
    let previous = -1;
    for (let item of terminal) {
      const key = identity(item);
      if (!key) return;
      let i = this.ids.get(key);
      if (i === undefined) {
        i = previous + 1;
        while (
          slots.has(i) &&
          passive(slots.get(i)!) &&
          slots.get(i)!.type !== item.type
        )
          i++;
      }
      if (i <= previous) return;
      previous = i;
      let done = slots.get(i);
      if (done) {
        if (item.type === 'reasoning' && done.type === item.type) {
          if (!item.encrypted_content && done.encrypted_content)
            item = { ...item, encrypted_content: done.encrypted_content };
          if (item.encrypted_content && (!pause || !done.encrypted_content))
            done = { ...done, encrypted_content: item.encrypted_content };
        }
        if (item.type === 'function_call' && done.type === item.type) {
          // Both frames passed unfinished(). Replay the exact terminal shape.
          if (
            !equal(
              { ...done, status: undefined },
              { ...item, status: undefined },
            )
          )
            return;
        } else if (!equal(done, item)) return;
      }
      slots.set(i, item);
      confirmed.add(i);
    }
    const output: WireItem[] = [];
    const hasMessage = terminal.some((item) => item.type === 'message');
    const expectsMore =
      continues ||
      terminal.some((item) =>
        [
          'function_call',
          'custom_tool_call',
          'apply_patch_call',
          'computer_call',
          'local_shell_call',
          'mcp_approval_request',
        ].includes(item.type),
      );
    for (let i = 0; i < slots.size; i++) {
      const item = slots.get(i);
      if (!item) return;
      if (!pause && terminal.length && !confirmed.has(i)) {
        if (!passive(item)) return;
        if (
          item.type === 'message' &&
          (!commentary.safeParse(item).success || (!expectsMore && !hasMessage))
        )
          return;
      }
      output.push(item);
    }
    if (
      !pause &&
      hasMessage &&
      !confirmed.has(output.map((item) => item.type).lastIndexOf('message'))
    )
      return;
    return output;
  }
}

export function turnDecision(response: Response, request: ModelRequest) {
  if (!request.modelSettings.reasoning?.experimental?.persistent) return {};
  if (response.status === 'incomplete') return { checkpointReason: expiry };
  return (response as WireItem).end_turn === false ? { endTurn: false } : {};
}
