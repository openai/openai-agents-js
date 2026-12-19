import { redirect } from 'next/navigation';
import { OpenAIConversationsSession } from '@openai/agents-openai';
import { findSession, getOwnerId } from '@/app/lib/session';
import { toUiMessages } from '@/app/lib/messageConverters';
import TextStreamChatClient from './TextStreamChatClient';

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

export default async function TextStreamPage({ searchParams }: PageProps) {
  const resolvedSearchParams = await Promise.resolve(searchParams);
  const sessionId = readSessionId(resolvedSearchParams);

  const ownerId = sessionId ? await getOwnerId(sessionId) : undefined;
  const entry = sessionId ? findSession(sessionId, ownerId) : undefined;
  if (!sessionId) {
    redirect('/api/session?stream=text');
  }

  if (!entry) {
    return (
      <p>
        Session unavailable. Enable cookies and{' '}
        <a href="/text">start a new chat</a>.
      </p>
    );
  }

  const session = new OpenAIConversationsSession({
    conversationId: entry.conversationId,
  });
  const historyItems = await session.getItems(10);
  const initialMessages = toUiMessages(historyItems);

  return (
    <TextStreamChatClient
      sessionId={sessionId}
      initialMessages={initialMessages}
    />
  );
}
