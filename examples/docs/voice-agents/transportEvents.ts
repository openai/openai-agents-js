import type { RealtimeSession } from '@openai/agents/realtime';

// Call this after session.connect() resolves.
export function requestResponse(session: RealtimeSession) {
  session.transport.once('*', (event) => {
    // Observe the next event from the underlying transport.
    console.log(event.type);
  });

  session.transport.sendEvent({ type: 'response.create' });
}
