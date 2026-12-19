import type { RealtimeSession } from '@openai/agents/realtime';

// Pass the connected session and a data URL for the image.
export function describeImage(session: RealtimeSession, imageDataUrl: string) {
  session.addImage(imageDataUrl, { triggerResponse: false });
  session.sendMessage('Describe what is in this image.');
}
