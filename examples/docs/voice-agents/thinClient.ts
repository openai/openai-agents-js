import { OpenAIRealtimeWebRTC } from '@openai/agents/realtime';

// In a browser, fetch a short-lived client secret from your server.
export async function connectVoiceClient(clientSecret: string) {
  const client = new OpenAIRealtimeWebRTC();

  await client.connect({
    apiKey: clientSecret,
    model: 'gpt-realtime-2.1',
    initialSessionConfig: {
      instructions: 'Speak like a pirate',
      outputModalities: ['audio'],
      audio: {
        output: { voice: 'ash' },
      },
    },
  });

  // WebRTC handles microphone input and playback. Call client.close() when done.
  return client;
}
