import type { RealtimeSession } from '@openai/agents/realtime';

// Use the session you already connected.
export function sendGreeting(session: RealtimeSession) {
  session.sendMessage('Hello, how are you?');
}
