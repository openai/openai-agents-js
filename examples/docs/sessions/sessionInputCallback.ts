import { Agent, OpenAIConversationsSession, run, user } from '@openai/agents';

const agent = new Agent({ name: 'Travel planner' });
const session = new OpenAIConversationsSession();
const turnsToKeep = 4;

await run(agent, [user('Where should I stay in Kyoto?')], {
  session,
  sessionInputCallback: (history, newItems) => {
    // Only trim complete pairs of text messages.
    const hasOnlyTextPairs =
      history.length % 2 === 0 &&
      history.every((item, index) => {
        if (
          item.type !== 'message' ||
          !Array.isArray(item.content) ||
          item.content.length !== 1
        ) {
          return false;
        }

        const part = item.content[0];
        if (index % 2 === 0) {
          return item.role === 'user' && part.type === 'input_text';
        }
        return (
          item.role === 'assistant' &&
          item.status === 'completed' &&
          item.phase !== 'commentary' &&
          part.type === 'output_text'
        );
      });

    const context = hasOnlyTextPairs
      ? history.slice(-2 * turnsToKeep)
      : history;
    return [...context, ...newItems];
  },
});
