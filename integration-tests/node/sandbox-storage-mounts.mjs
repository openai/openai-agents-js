// @ts-check

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Manifest,
  inContainerMountStrategy,
  s3Mount,
} from '@openai/agents/sandbox';
import { DockerSandboxClient } from '@openai/agents/sandbox/local';

const client = new DockerSandboxClient({
  image: process.env.SANDBOX_STORAGE_MOUNT_IMAGE ?? 'node:22-bookworm-slim',
});

await assert.rejects(
  client.create(
    new Manifest({
      entries: {
        data: s3Mount({
          bucket: 'fixture',
          mountStrategy: inContainerMountStrategy(),
        }),
      },
    }),
  ),
  { code: 'mount_config_invalid', message: /Docker.*in-container/u },
);
console.log(
  '[STORAGE_MOUNT_RESPONSE]in-container:rejected[/STORAGE_MOUNT_RESPONSE]',
);

const source = await mkdtemp(join(tmpdir(), 'agents-storage-'));
try {
  await writeFile(join(source, 'input.txt'), 'hello from host\n');
  const session = await client.create(
    new Manifest({
      extraPathGrants: [
        { hostPath: source, path: '/mnt/data', readOnly: false },
      ],
    }),
  );
  try {
    const input = await session.readFile({ path: '/mnt/data/input.txt' });
    assert.equal(Buffer.from(input).toString(), 'hello from host\n');
    await session.createEditor().createFile({
      type: 'create_file',
      path: '/mnt/data/output.txt',
      diff: '+hello from sandbox\n+',
    });
  } finally {
    await session.close();
  }
  assert.equal(
    await readFile(join(source, 'output.txt'), 'utf8'),
    'hello from sandbox\n',
  );
  console.log('[STORAGE_MOUNT_RESPONSE]bind:ok[/STORAGE_MOUNT_RESPONSE]');
} finally {
  await rm(source, { recursive: true, force: true });
}
