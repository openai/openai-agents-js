'use client';

import type { AgentInputItem, RunToolApprovalItem } from '@openai/agents';
import { useState, useRef } from 'react';
import { App } from '@/components/App';
import { Approvals } from '@/components/Approvals';

export default function Home() {
  const inFlight = useRef(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [history, setHistory] = useState<AgentInputItem[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [approvals, setApprovals] = useState<
    ReturnType<RunToolApprovalItem['toJSON']>[]
  >([]);

  async function makeRequest({
    message,
    decisions,
  }: {
    message?: string;
    decisions?: Map<string, 'approved' | 'rejected'>;
  }) {
    if (inFlight.current) return;
    inFlight.current = true;
    setIsLoading(true);
    const messages = [...history];

    if (message) {
      messages.push({ type: 'message', role: 'user', content: message });
    }

    setHistory([
      ...messages,
      // This is just a placeholder to show on the UI to show the agent is working
      {
        type: 'message',
        role: 'assistant',
        content: [],
        status: 'in_progress',
      },
    ]);

    // We will send the messages to the API route along with the conversation ID if we have one
    // and the decisions if we had any approvals in this turn
    setError(undefined);
    try {
      const response = await fetch('/api/basic', {
        method: 'POST',
        body: JSON.stringify({
          messages,
          conversationId,
          decisions: Object.fromEntries(decisions ?? []),
        }),
      });

      if (!response.ok) throw new Error('Request failed.');
      const data = await response.json();

      if (data.conversationId) {
        setConversationId(data.conversationId);
      }

      if (data.history) {
        setHistory(data.history);
      }

      if (data.approvals) {
        setApprovals(data.approvals);
      } else {
        setApprovals([]);
      }
    } catch {
      setHistory(history);
      setApprovals([]);
      setError(
        'Unable to complete the request. Check the result before sending another message.',
      );
    } finally {
      inFlight.current = false;
      setIsLoading(false);
    }
  }

  const handleSend = async (message: string) => {
    await makeRequest({ message });
  };

  async function handleDone(decisions: Map<string, 'approved' | 'rejected'>) {
    await makeRequest({ decisions });
  }

  return (
    <>
      {error && <p role="alert">{error}</p>}
      <App isLoading={isLoading} history={history} onSend={handleSend} />
      {/**
       * If we have any approvals, we will show the approvals component to allow the user to
       * approve or reject the tool calls. If we don't have any approvals, we will just show the
       * history. Once all the approvals are done, we will call the handleDone function to continue
       * the run. What kind of UI you render to show approval requests is up to you. You could also
       * render them as part of the chat history. We are rendering them separately here to show
       * that it can be an entirely different UI.
       */}
      <Approvals approvals={approvals} onDone={handleDone} />
    </>
  );
}
