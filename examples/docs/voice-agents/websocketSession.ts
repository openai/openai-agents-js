import { RealtimeAgent, RealtimeSession } from '@openai/agents/realtime';

const agent = new RealtimeAgent({
  name: 'Greeter',
  instructions: 'Greet the user with cheer and answer questions.',
});

const wsSession = new RealtimeSession(agent, {
  transport: 'websocket',
  model: 'gpt-realtime-2.1',
});

wsSession.on('error', () => {
  console.error('Realtime session error');
  process.exitCode = 1;
  wsSession.close();
});
wsSession.on('audio', (event) => {
  // event.data is a chunk of PCM16 audio
});

await wsSession.connect({ apiKey: process.env.OPENAI_API_KEY! });

// Replace this 100 ms of silence with your own 24 kHz mono PCM16 audio.
const chunk = new Int16Array(2400);
wsSession.sendAudio(chunk.buffer);

// Keep the session open for replies until the user presses Ctrl+C.
process.on('SIGINT', () => wsSession.close());
