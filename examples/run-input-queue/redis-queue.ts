import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Redis } from 'ioredis';
import { RedisRunInputQueue } from '@openai/agents-extensions/run-input-queue/redis';
import { checkStorage, demo, runModes, send } from './scenario.ts';

export async function main(polling: boolean, single?: boolean) {
  // ioredis selects TLS from the literal lowercase rediss:// prefix.
  const url = URL.parse(
    process.env.QUEUE_REDIS_URL ??
      `redis://127.0.0.1:${process.env.REDIS_PORT ?? '6379'}`,
  );
  // Redis command logs and child process diagnostics can expose credentials.
  if (process.env.DEBUG || process.env.NODE_DEBUG) {
    throw new Error(
      'Unset DEBUG and NODE_DEBUG before running the Redis example.',
    );
  }
  // URL options take precedence over the numeric timeout and replay settings.
  if (
    !url?.hostname ||
    !['redis:', 'rediss:'].includes(url.protocol) ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Use a redis:// or rediss:// URL without query parameters or fragments.',
    );
  }
  // Connection and command errors can contain the URL or command arguments.
  try {
    await run(url, polling, single);
  } catch {
    throw new Error(
      'Redis example failed. Check the disposable server, connection settings and permissions.',
    );
  }
}

async function run(url: URL, polling: boolean, single?: boolean) {
  // ioredis can keep using DB 0 after an implicit SELECT fails.
  const database = url.pathname.slice(1);
  url.pathname = '';
  const client = new Redis(url.href, {
    autoResendUnfulfilledCommands: false,
    retryStrategy: () => null,
    commandTimeout: 5000,
  });
  // Keep client diagnostics out of conversation output.
  client.on('error', () => {});
  try {
    // Confirm the target before either worker writes or schedules cleanup.
    if (database && database !== '0') await client.select(database);

    const [flag, id, action] = process.argv.slice(2);
    if (flag === '--send') {
      await send(new RedisRunInputQueue(id, { client }), action);
      return;
    }

    // Delete only the disposable keys created by this demo, never a sender's key.
    const probeId = randomUUID();
    try {
      await checkStorage(
        new RedisRunInputQueue(probeId, { client }),
        new RedisRunInputQueue(randomUUID(), { client }),
      );
    } finally {
      await client.del('agents:run-input:' + probeId);
    }

    const delivery = polling ? 'polling' : 'Pub/Sub';
    await runModes(
      `RedisRunInputQueue | separate sender processes | ${delivery}`,
      async (stream, verbose) => {
        const runId = randomUUID();
        const queue = new RedisRunInputQueue(runId, {
          client,
          notificationMode: polling ? 'polling' : 'pubsub',
        });
        try {
          await demo(queue, stream, verbose, {
            module: import.meta.url,
            args: [runId],
          });
        } finally {
          await client.del('agents:run-input:' + runId);
        }
      },
      single,
    );
  } finally {
    client.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.includes('--polling'));
