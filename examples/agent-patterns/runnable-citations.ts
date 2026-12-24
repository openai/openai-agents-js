import { pathToFileURL } from 'node:url';
import { functionCall, ScriptedModel } from '@openai/agents/testing';
import {
  Agent,
  type Model,
  type RunContext,
  Runner,
  tool,
} from '@openai/agents';
import { z } from 'zod';

const citedAnswer = z.object({
  answer: z.string().min(1),
  citations: z
    .array(
      z.looseObject({
        document: z.string().min(1),
        page: z.number().int().positive(),
      }),
    )
    .min(1),
});

type Search = {
  question: string;
  stream: (input: { question: string }) => AsyncIterable<{
    answer?: string;
    citations?: unknown[];
  }>;
  onText: (text: string) => void;
};

const searchDocuments = tool({
  name: 'search_documents',
  description:
    'Answer the original question with citations from the knowledge base.',
  parameters: z.object({}),
  errorFunction: null,
  async execute(_, context?: RunContext<Search>) {
    if (!context) throw new Error('Missing search context.');
    const { question, stream, onText } = context.context;
    let answer = '';
    const citations: unknown[] = [];
    for await (const chunk of stream({ question })) {
      if (chunk.answer !== undefined) {
        const text = z.string().parse(chunk.answer);
        answer += text;
        onText(text);
      }
      if (chunk.citations) citations.push(...chunk.citations);
    }
    return { answer, citations };
  },
});

export async function ask(search: Search, model: Model) {
  let result: z.infer<typeof citedAnswer> | undefined;
  const agent = new Agent<Search>({
    name: 'Knowledge bot',
    model,
    tools: [searchDocuments],
    modelSettings: { toolChoice: 'required', parallelToolCalls: false },
    toolUseBehavior: (_, results) => {
      // All searches share one preview, so only a single tool result can confirm it.
      if (results.length !== 1 || results[0].type !== 'function_output') {
        throw new Error('Expected exactly one search result.');
      }
      result = citedAnswer.parse(results[0].output);
      return {
        isFinalOutput: true,
        isInterrupted: undefined,
        finalOutput: result.answer,
      };
    },
  });
  const runner = new Runner({ tracingDisabled: true });
  await runner.run(agent, search.question, { context: search });
  if (!result) throw new Error('The agent did not call the search tool.');
  return result;
}

// Replace this generator with an adapter for your runnable's stream of new chunks.
async function* demoStream() {
  yield { answer: 'Request a refund ' };
  yield { answer: 'within 30 days.' };
  yield {
    citations: [{ document: 'returns.pdf', page: 3, section: 'Refunds' }],
  };
}

// Escape controls only for display. The caller still receives the original text.
function terminalText(text: string) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, (char) =>
    char === '\n' || char === '\t'
      ? char
      : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export async function main(stream: Search['stream'] = demoStream) {
  const model = new ScriptedModel([
    [functionCall('search_documents', {}, { callId: 'search' })],
  ]);
  process.stdout.write('Preview: ');
  try {
    const result = await ask(
      {
        question: 'What is the refund policy?',
        stream,
        onText: (text) => process.stdout.write(terminalText(text)),
      },
      model,
    );
    console.log('\nFinal result:', terminalText(JSON.stringify(result)));
  } catch {
    console.error(
      '\nDiscard the preview. Search did not return a valid cited answer.',
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void main();
}
