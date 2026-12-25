import { z } from 'zod';
import { ModelResponse } from '../model';
import { RunItem } from '../items';
import { AgentInputItem } from '../types';
import type { FinalOutputSource } from '../runState';

export const nextStepSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('next_step_handoff'),
    newAgent: z.any(),
  }),
  z.object({
    type: z.literal('next_step_final_output'),
    output: z.string(),
    responseAccepted: z.literal(true).optional(),
    localFinalizationStarted: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('next_step_run_again'),
    checkpointReason: z.string().min(1).optional(),
    // An admitted renewal may outlive a failed local write before dispatch.
    renewalInputId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('next_step_interruption'),
    data: z.record(z.string(), z.any()),
  }),
]);

export type NextStep = z.infer<typeof nextStepSchema>;

export class SingleStepResult {
  // Propagate a late failure after committing the completed part of an interrupted turn.
  resumeFailure?: { error: unknown };

  constructor(
    public originalInput: string | AgentInputItem[],
    public modelResponse: ModelResponse,
    public preStepItems: RunItem[],
    public newStepItems: RunItem[],
    public nextStep: NextStep,
    public finalOutputSource?: FinalOutputSource,
    public toolInvocationCommitItems: RunItem[] = newStepItems,
  ) {}

  get generatedItems(): RunItem[] {
    return this.preStepItems.concat(this.newStepItems);
  }
}
