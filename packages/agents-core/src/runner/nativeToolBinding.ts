import type { Agent } from '../agent';
import { UserError } from '../errors';
import type { RunState } from '../runState';
import type { Capability } from '../sandbox/capabilities';
import type { RunContext } from '../runContext';
import { isSandboxAgent } from '../sandbox/runtime/agentKeys';
import type { ApplyPatchTool, ShellTool, Tool } from '../tool';
import { stableStringify } from '../toolInvocation';
import { ensureToolCallerAllowed } from './toolCaller';
import type { ToolRunApplyPatch, ToolRunShell } from './types';

type NativeAction = ToolRunShell | ToolRunApplyPatch;
type NativeTool = ShellTool | ApplyPatchTool;

function actionTool(action: NativeAction) {
  return 'shell' in action ? action.shell : action.applyPatch;
}

function settings(tool: NativeTool) {
  const environment = tool.type === 'shell' ? tool.environment : undefined;
  return stableStringify({
    allowedCallers: tool.allowedCallers
      ? [...tool.allowedCallers].sort()
      : ['direct'],
    environment: environment?.type ?? 'local',
    skills:
      environment?.type === 'local'
        ? environment.skills?.map(({ name, description, path }) => [
            name,
            description,
            path,
          ])
        : undefined,
  });
}

// Workspace preparation clones capabilities and creates session-specific tools.
const sources = new WeakMap<
  NativeTool,
  { owner: Capability; preceding: Capability[] }
>();

export function registerNativeCapability(
  tool: NativeTool,
  capabilities: Capability[],
  index: number,
) {
  sources.set(tool, {
    owner: capabilities[index],
    preceding: capabilities.slice(0, index),
  });
}

function executionMethod(action: NativeAction) {
  if ('shell' in action) return action.shell.shell?.run;
  const { editor } = action.applyPatch;
  switch (action.toolCall.operation.type) {
    case 'create_file':
      return editor.createFile;
    case 'update_file':
      return editor.updateFile;
    case 'delete_file':
      return editor.deleteFile;
  }
}

function capture(
  action: NativeAction,
  agent: Agent<any, any>,
  lookupName?: string,
) {
  const tool = actionTool(action);
  return {
    tool,
    method: executionMethod(action),
    skippedPreparation: false,
    name: tool.name,
    handler: tool.type === 'shell' ? tool.shell : tool.editor,
    needsApproval: tool.needsApproval,
    onApproval: tool.onApproval,
    extractor:
      tool.type === 'apply_patch' ? tool.customDataExtractor : undefined,
    settings: settings(tool),
    started: false,
    lookupName,
    // A restored name is provisional until workspace tools join the public list.
    workspace:
      lookupName !== undefined && isSandboxAgent(agent)
        ? { capabilities: [...agent.capabilities], resolved: false }
        : undefined,
    capability: agent.tools.includes(tool) ? undefined : sources.get(tool),
  };
}

// One live binding per planned call. A trusted restore establishes its own baseline.
const bindings = new WeakMap<NativeAction, ReturnType<typeof capture>>();

// Model calls use the first tool by kind. Trusted restores historically use
// the last tool matching the saved name. Workspace preparation preserves that choice.
export function selectNativeTool<K extends NativeTool['type']>(
  tools: Tool<any>[],
  kind: K,
  name?: string,
): Extract<NativeTool, { type: K }> | undefined {
  const candidates = name === undefined ? tools : [...tools].reverse();
  return candidates.find(
    (tool): tool is Extract<NativeTool, { type: K }> =>
      tool.type === kind &&
      (name === undefined || ('name' in tool && tool.name === name)),
  );
}

export function bindNativeAction<T extends NativeAction>(
  action: T,
  agent: Agent<any, any>,
  lookupName?: string,
): T {
  bindings.set(action, capture(action, agent, lookupName));
  return action;
}

export function serializedNativeTool<T extends NativeTool>(
  action: NativeAction,
  tool: T,
): T {
  assertNativeStartSafe(action);
  const name = nativeActionName(action);
  return name === tool.name ? tool : { ...tool, name };
}

export function nativeActionName(action: NativeAction): string {
  return bindings.get(action)?.name ?? actionTool(action).name;
}

function bindingChanged() {
  return new UserError(
    'Cannot resume a pending shell or apply_patch call after its tool or configuration changed. Restore the original configuration before retrying unstarted work.',
  );
}

function validateWorkspaceOrder(
  agent: Agent<any, any>,
  binding: ReturnType<typeof capture>,
) {
  const expected = binding.workspace?.capabilities;
  if (
    expected &&
    (!isSandboxAgent(agent) ||
      agent.capabilities.length !== expected.length ||
      expected.some(
        (capability, index) => agent.capabilities[index] !== capability,
      ))
  ) {
    throw bindingChanged();
  }
}

function needsPreparation(
  action: NativeAction,
  original: ReturnType<typeof capture>,
  state: RunState<any, any>,
) {
  const agent = state._currentAgent;
  const { callId, fingerprint } = state._context._validateToolInvocation(
    agent,
    original.name,
    action.toolCall,
  );
  if (state._preflightToolInvocation(agent, callId, fingerprint)) return false;
  // A rejected call needs no handler, but a later approval must not reuse the old workspace.
  original.skippedPreparation =
    state._context._resolveToolInvocationApproval(
      agent,
      original.name,
      action.toolCall,
    ) === false;
  return !original.skippedPreparation;
}

// Even a live session can have a different working directory on the next run.
export function needsNativeWorkspacePreparation(state: RunState<any, any>) {
  const response = state._lastProcessedResponse;
  if (!response) return false;
  return [
    ...(response.shellActions ?? []),
    ...(response.applyPatchActions ?? []),
  ].some((action) => {
    const binding = bindings.get(action);
    return (
      binding &&
      (binding.workspace || binding.capability || binding.skippedPreparation) &&
      needsPreparation(action, binding, state)
    );
  });
}

// Sandbox preparation may replace workspace capabilities, but application tools
// must retain the same binding even across internal response reconstruction.
export function rebindNativeAction<T extends NativeAction>(
  action: T,
  state: RunState<any, any>,
  tools: Tool<any>[],
): T {
  const original = bindings.get(action);
  if (!original || !needsPreparation(action, original, state)) return action;
  const agent = state._currentAgent;
  const kind = 'shell' in action ? 'shell' : 'apply_patch';
  const selected = selectNativeTool(tools, kind, original.lookupName);
  if (selected)
    ensureToolCallerAllowed(
      action.toolCall,
      selected.allowedCallers,
      selected.name,
      agent,
    );
  validateWorkspaceOrder(agent, original);
  if (!original.capability) {
    if (selected === original.tool) {
      if (original.workspace) original.workspace.resolved = true;
      return action;
    }
    if (!original.workspace || original.workspace.resolved)
      throw bindingChanged();
  }
  const source = selected && sources.get(selected);
  if (
    !selected ||
    selected.name !== original.name ||
    !source ||
    agent.tools.includes(selected) ||
    (original.capability && source.owner !== original.capability.owner)
  ) {
    throw new UserError(
      'Cannot resume a pending native tool with a different sandbox capability.',
    );
  }
  // The selected capability can supply a new handler bound to this workspace.
  const rebound =
    selected.type === 'shell'
      ? { ...action, shell: selected }
      : { ...action, applyPatch: selected };
  return bindNativeAction(rebound, agent, original.lookupName);
}

export function validateNativeAction(
  action: NativeAction,
  agent: Agent<any, any>,
  context: RunContext<any>,
  starting = false,
): void {
  const original = bindings.get(action);
  if (!starting) assertNativeStartSafe(action);
  if (!original) return;
  if (
    context._resolveToolInvocationApproval(
      agent,
      original.name,
      action.toolCall,
    ) === false
  ) {
    if (starting)
      throw new UserError(
        'The pending tool call was rejected before execution.',
      );
    return;
  }
  if (original.skippedPreparation) {
    throw new UserError(
      'A rejected tool was approved after workspace preparation. Retry to prepare the newly approved tool.',
    );
  }
  const tool = actionTool(action);
  const kind = 'shell' in action ? 'shell' : 'apply_patch';
  validateWorkspaceOrder(agent, original);
  const source = original.capability;
  // The prepared capability follows public tools, so it wins a saved-name lookup.
  const current =
    source && original.workspace
      ? tool
      : (selectNativeTool(agent.tools, kind, original.lookupName) ??
        (source ? tool : undefined));
  if (current?.type === kind) {
    ensureToolCallerAllowed(
      action.toolCall,
      current.allowedCallers,
      original.name,
      agent,
    );
  }
  if (
    current !== original.tool ||
    (source &&
      !original.workspace &&
      (!isSandboxAgent(agent) ||
        agent.capabilities[source.preceding.length] !== source.owner ||
        source.preceding.some(
          (capability, index) => agent.capabilities[index] !== capability,
        ))) ||
    tool !== original.tool ||
    tool.type !== kind ||
    tool.name !== original.name ||
    (tool.type === 'shell'
      ? !tool.shell || tool.shell !== original.handler
      : tool.editor !== original.handler ||
        tool.customDataExtractor !== original.extractor) ||
    executionMethod(action) !== original.method ||
    tool.needsApproval !== original.needsApproval ||
    tool.onApproval !== original.onApproval ||
    settings(tool) !== original.settings
  ) {
    throw bindingChanged();
  }
}

// A synchronous start hook can change configuration or throw after external effects.
export function startResumedNativeAction(
  action: NativeAction,
  validate: (starting?: NativeAction) => void,
  start: () => boolean,
): boolean {
  validate(action);
  const binding = bindings.get(action);
  // Keep the guard until the invocation commits, including through handoff filters.
  if (binding) binding.started = true;
  if (!start()) return false;
  validate(action);
  return true;
}

export function finishCommittedNativeActions(state: RunState<any, any>) {
  const completed = state._completedToolInvocations.get(state._currentAgent);
  const response = state._lastProcessedResponse;
  if (!completed || !response) return;
  for (const action of [
    ...(response.shellActions ?? []),
    ...(response.applyPatchActions ?? []),
  ]) {
    const binding = bindings.get(action);
    if (binding?.started && completed.has(action.toolCall.callId)) {
      binding.started = false;
    }
  }
}

export function assertNativeStartSafe(action: NativeAction) {
  if (bindings.get(action)?.started) {
    throw new UserError(
      'A resumed native tool start hook already ran. Check its effects before starting a new run.',
    );
  }
}
