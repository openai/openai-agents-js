import { redirect } from 'next/navigation';
import { OpenAIConversationsSession } from '@openai/agents-openai';
import ChatView from '@/app/components/ChatView';
import { toUiMessages } from '@/app/lib/messageConverters';
import { findSession, getOwnerId } from '@/app/lib/session';

export const dynamic = 'force-dynamic';

const SESSION_QUERY_KEY = 'session';

type PageProps = {
  searchParams?:
    | Record<string, string | string[] | undefined>
    | Promise<Record<string, string | string[] | undefined>>;
};

function readSessionId(
  searchParams: Record<string, string | string[] | undefined> | undefined,
): string | undefined {
  const value = searchParams?.[SESSION_QUERY_KEY];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export default async function Page({ searchParams }: PageProps) {
  const resolvedSearchParams = await Promise.resolve(searchParams);
  const sessionId = readSessionId(resolvedSearchParams);

  const ownerId = sessionId ? await getOwnerId(sessionId) : undefined;
  const entry = sessionId ? findSession(sessionId, ownerId) : undefined;
  if (!sessionId) {
    redirect('/api/session');
  }

  if (!entry) {
    return (
      <p>
        Session unavailable. Enable cookies and <a href="/">start a new chat</a>
        .
      </p>
    );
  }

  const session = new OpenAIConversationsSession({
    conversationId: entry.conversationId,
  });
  const historyItems = await session.getItems(10);
  const initialMessages = toUiMessages(historyItems);

  return (
    <ChatView
      title="AI SDK UI Data Stream"
      description="UI message streaming backed by the Agents SDK, including tool calls and reasoning parts."
      placeholder="Ask about the night sky..."
      sessionId={sessionId}
      initialMessages={initialMessages}
    />
  );
}
