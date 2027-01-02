import { describe, test, expect, beforeAll } from 'vitest';
import { execa as execaBase } from 'execa';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { installNodeFixture } from './_helpers/installNodeFixture';
import { createIntegrationSubprocessEnv } from './_helpers/env';

const execa = execaBase({
  cwd: './integration-tests/node',
  env: createIntegrationSubprocessEnv(),
});

describe('Node.js', () => {
  beforeAll(async () => {
    // Remove lock file to avoid errors.
    console.log('[node] Removing node_modules');
    await execa`rm -rf node_modules`;
    console.log('[node] Installing dependencies');
    await installNodeFixture(
      './integration-tests/node',
      'http://localhost:4873',
    );
  });

  test('should be able to run using CommonJS', { timeout: 15000 }, async () => {
    const { stdout } = await execa`npm run start:cjs`;
    expect(stdout).toContain('[RESPONSE]Hello there![/RESPONSE]');
  });

  test('should be able to run using ESM', { timeout: 15000 }, async () => {
    const { stdout } = await execa`npm run start:esm`;
    expect(stdout).toContain('[RESPONSE]Hello there![/RESPONSE]');
  });

  test('aisdk runner should not lose tracing context', async () => {
    const { stdout } = await execa`npm run start:aisdk:cjs`;
    expect(stdout).toContain('[AISDK_RESPONSE]hello[/AISDK_RESPONSE]');
  });

  test(
    'codex runner should not lose tracing context',
    { timeout: 120_000 },
    async ({ onTestFinished }) => {
      const fixtureManifest = JSON.parse(
        await readFile(new URL('./node/package.json', import.meta.url), 'utf8'),
      );
      const codexHome = await mkdtemp(
        path.join(tmpdir(), 'openai-agents-js-codex-'),
      );
      onTestFinished(() => rm(codexHome, { recursive: true, force: true }));
      const { stdout } = await execa({
        env: { CODEX_HOME: codexHome },
      })`npm run start:codex`;
      expect(stdout).toContain('codex thread started:');
      expect(stdout).toContain('codex turn completed, usage:');
      const toolResponse = stdout.match(
        /\[CODEX_TOOL_RESPONSE\](.*?)\[\/CODEX_TOOL_RESPONSE\]/s,
      )?.[1];
      expect(toolResponse).toContain(
        fixtureManifest.dependencies['@openai/codex-sdk'],
      );
      expect(stdout).toContain('[CODEX_RESPONSE]');
    },
  );

  test(
    'sandbox agent should run with unix-local',
    { timeout: 60_000 },
    async () => {
      const { stdout } = await execa`npm run start:sandbox:unix-local`;
      expect(stdout).toMatch(
        /\[SANDBOX_TOOLS\].*exec_command.*\[\/SANDBOX_TOOLS\]/s,
      );
      expect(stdout).toContain(
        '[SANDBOX_RESPONSE]unix-local-node:unix-local-node-command[/SANDBOX_RESPONSE]',
      );
    },
  );

  test(
    'sandbox agent should run with docker',
    { timeout: 120_000 },
    async (context) => {
      try {
        await execa`docker info`;
      } catch {
        context.skip();
      }

      const { stdout } = await execa`npm run start:sandbox:docker`;
      expect(stdout).toMatch(
        /\[SANDBOX_TOOLS\].*exec_command.*\[\/SANDBOX_TOOLS\]/s,
      );
      expect(stdout).toContain(
        '[SANDBOX_RESPONSE]docker-node:docker-node-command[/SANDBOX_RESPONSE]',
      );
    },
  );

  test(
    'Docker should reject in-container storage and share files through a host bind',
    { timeout: 300_000 },
    async (context) => {
      if (process.env.OPENAI_AGENTS_RUN_STORAGE_MOUNT_INTEGRATION !== '1') {
        context.skip();
      }

      try {
        await execa`docker info`;
      } catch {
        context.skip();
      }

      const { stdout } = await execa`npm run start:sandbox:storage-mounts`;
      expect(stdout).toContain(
        '[STORAGE_MOUNT_RESPONSE]in-container:rejected[/STORAGE_MOUNT_RESPONSE]',
      );
      expect(stdout).toContain(
        '[STORAGE_MOUNT_RESPONSE]bind:ok[/STORAGE_MOUNT_RESPONSE]',
      );
    },
  );
});
