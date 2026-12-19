import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';

import { agent } from '@/agents';
import { protocol, Runner, RunState } from '@openai/agents';
import type { AgentInputItem } from '@openai/agents';
import { db } from '@/db';

const messageHistorySchema = protocol.ModelItem.array();

function generateConversationId() {
  return `conv_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

export async function POST(req: NextRequest) {
  try {
    const data = await req.json().catch(() => null);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    const { messages, decisions = {} } = data;
    if (
      !decisions ||
      typeof decisions !== 'object' ||
      Array.isArray(decisions)
    ) {
      return NextResponse.json({ error: 'Invalid decisions' }, { status: 400 });
    }
    const resuming = Object.keys(decisions).length > 0;
    // Only server-issued IDs can refer to pending approvals.
    const conversationId = resuming
      ? data.conversationId
      : generateConversationId();
    if (typeof conversationId !== 'string' || !conversationId) {
      return NextResponse.json(
        { error: 'Missing conversation ID' },
        { status: 400 },
      );
    }

    const runner = new Runner({
      groupId: conversationId,
    });

    let input: AgentInputItem[] | RunState<any, any>;
    if (resuming) {
      const stateString = db().get(conversationId);
      if (!stateString) {
        return NextResponse.json(
          { error: 'Conversation not found' },
          { status: 404 },
        );
      }

      // We then deserialize the state so we can manipulate it and continue the run
      const state = await RunState.fromString(agent, stateString);

      const interruptions = state.getInterruptions();

      if (interruptions.length !== Object.keys(decisions).length) {
        return NextResponse.json(
          { error: 'Expected one decision per approval' },
          { status: 400 },
        );
      }
      for (const item of interruptions) {
        const callId = 'callId' in item.rawItem && item.rawItem.callId;
        const decision =
          callId && Object.hasOwn(decisions, callId) && decisions[callId];
        if (decision === 'approved') state.approve(item);
        else if (decision === 'rejected') state.reject(item);
        else
          return NextResponse.json(
            { error: 'Invalid decision' },
            { status: 400 },
          );
      }
      if (!db().consume(conversationId, stateString)) {
        return NextResponse.json(
          { error: 'Approval already handled' },
          { status: 409 },
        );
      }
      input = state;
    } else {
      const parsedMessages = messageHistorySchema.safeParse(messages ?? []);
      if (!parsedMessages.success) {
        return NextResponse.json(
          { error: 'Invalid messages' },
          { status: 400 },
        );
      }
      input = parsedMessages.data;
    }

    const result = await runner.run(agent, input);

    if (result.interruptions.length > 0) {
      // If the run resulted in one or more interruptions, we will store the current state in the database

      // store the state in the database
      await db().set(conversationId, JSON.stringify(result.state));

      // We will return all the interruptions as approval requests to the UI/client so it can generate
      // the UI for approvals
      // We will also still return the history that contains the tool calls and potentially any interim
      // text response the agent might have generated (like announcing that it's calling a function)
      return NextResponse.json({
        conversationId,
        approvals: result.interruptions
          .filter((item) => item.type === 'tool_approval_item')
          .map((item) => item.toJSON()),
        history: result.history,
      });
    }

    return NextResponse.json({
      response: result.finalOutput,
      history: result.history,
      conversationId,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 },
    );
  }
}
