import { memory } from '@openai/agents/sandbox';

const memoryCapability = memory({
  generate: {
    maxRawMemoriesForConsolidation: 128,
    phaseOneModel: 'gpt-6-luna',
    phaseTwoModel: 'gpt-6.2-sol',
    extraPrompt:
      'Prioritize workflow corrections, verification commands, and user preferences.',
  },
});
