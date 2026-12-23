import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  Agent,
  InMemoryRunInputQueue,
  Runner,
  type RemoteRunInputQueue,
} from '@openai/agents';
import {
  ScriptedModel,
  assistantMessage,
  modelResponder,
} from '@openai/agents/testing';

const room = 'Include Room 2.';
const time = 'Start at 7 PM.';

// This scripted editor honors cancellation and can safely replay a request.
class Editor extends ScriptedModel {
  getLiveInputMode() {
    return 'steer' as const;
  }
}

// Each remote update comes from a fresh producer process.
export async function send(queue: RemoteRunInputQueue, action: string) {
  const messageId = randomUUID();
  if (action === 'add') await queue.addInput(room, { messageId });
  else if (action === 'steer') await queue.steer(time, { messageId });
  else throw new Error('Unknown update.');
}

// Only use disposable probe keys here. These bytes are not queue records.
export async function checkStorage(
  queue: RemoteRunInputQueue,
  other: RemoteRunInputQueue,
) {
  const read = async () => (await queue.readFields(['head'])).get('head');
  const write = (expected: Uint8Array | undefined, next: Uint8Array) =>
    queue.commit(expected, new Map([['head', next]]), { notify: false });
  assert.equal(await read(), undefined);
  const values = [Buffer.from([0, 1]), Buffer.from([255, 2])];
  const wins = await Promise.all(
    values.map((value) => write(undefined, value)),
  );
  assert.equal(wins.filter(Boolean).length, 1);
  const current = values[wins.indexOf(true)];
  assert.deepEqual(Buffer.from((await read())!), current);
  assert.equal((await other.readFields(['head'])).size, 0);
  assert(await write(current, Buffer.from('next')));
  assert(!(await write(current, Buffer.from('stale'))));
  assert.deepEqual(Buffer.from((await read())!), Buffer.from('next'));
}

// The single-run shortcut prints just the final answer.
export async function runModes(
  title: string,
  exercise: (stream: boolean, verbose: boolean) => Promise<void>,
  single?: boolean,
) {
  if (single !== undefined) return exercise(single, false);
  console.log(title);
  for (const stream of [false, true]) {
    console.log(stream ? '\nRunner.run({ stream: true })' : '\nRunner.run');
    await exercise(stream, true);
  }
}

export async function demo(
  inputQueue: InMemoryRunInputQueue | RemoteRunInputQueue,
  stream: boolean,
  verbose: boolean,
  sender?: { module: string; args: string[] },
) {
  const show = (label: string, text: string) => {
    if (verbose) console.log(`  ${label.padEnd(12)} ${text}`);
  };
  async function submit(action: 'add' | 'steer') {
    if (inputQueue instanceof InMemoryRunInputQueue) {
      if (action === 'add') inputQueue.addInput(room);
      else inputQueue.steer(time);
      return;
    }
    assert(sender);
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(sender.module), '--send', ...sender.args, action],
      { timeout: 15000 },
    );
  }

  const prompt = 'Announce the meeting.';
  const draft = 'Meeting at 6 PM.';
  const answer = 'Meeting at 7 PM in Room 2.';
  const model = new Editor([
    modelResponder(async () => {
      show('Request 1', prompt);
      show('addInput()', room);
      await submit('add');
      return [assistantMessage(draft)];
    }),
    modelResponder(async ({ request }) => {
      show('Draft', draft);
      show('Request 2', 'Revising the draft with the room number...');
      const signal = request.signal!;
      signal.throwIfAborted();
      const interrupted = new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      show('steer()', time);
      await submit('steer');
      await interrupted;
      throw signal.reason;
    }),
    [assistantMessage(answer)],
  ]);
  const runner = new Runner({ tracingDisabled: true });
  const agent = new Agent({ name: 'Editor', model });
  const options = { inputQueue, signal: AbortSignal.timeout(30000) };
  const result = stream
    ? await runner.run(agent, prompt, { ...options, stream: true })
    : await runner.run(agent, prompt, options);
  if ('completed' in result) await result.completed;

  const calls = model.calls;
  assert.equal(calls.length, 3);
  assert(calls.every((call) => call.streamed === stream));
  assert(calls[1].request.signal?.aborted);
  assert.deepEqual(calls[1].request.input.slice(-1), [
    { type: 'message', role: 'user', content: room },
  ]);
  assert.deepEqual(
    calls[2].request.input.slice(-2),
    [room, time].map((content) => ({ type: 'message', role: 'user', content })),
  );
  assert.equal(result.finalOutput, answer);
  if (inputQueue instanceof InMemoryRunInputQueue) {
    assert.deepEqual(inputQueue.takePendingInput(), []);
  } else {
    const status = await inputQueue.inspectRecovery();
    assert(!status.active && !status.pending.length && !status.applying.length);
  }
  show('Request 2', 'Interrupted by steer().');
  show('Request 3', `${room} ${time}`);
  if (verbose) show('Final', result.finalOutput);
  else console.log(result.finalOutput);
}
