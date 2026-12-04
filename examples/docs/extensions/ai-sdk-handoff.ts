import { type Agent, Runner } from '@openai/agents';

export function createHandoffRunner(receiver: Agent<any, any>) {
  return new Runner({
    callModelInputFilter({ agent, modelData }) {
      if (agent !== receiver) return modelData;

      return {
        ...modelData,
        input: modelData.input.filter((item) => {
          const emptySourceReasoning =
            item.type === 'reasoning' &&
            item.content.length === 0 &&
            item.rawContent === undefined &&
            item.providerData?.type === 'reasoning' &&
            item.providerData.content === undefined;
          return !emptySourceReasoning;
        }),
      };
    },
  });
}
