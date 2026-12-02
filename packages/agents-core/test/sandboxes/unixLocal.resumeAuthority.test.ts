import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  Manifest,
  NoopSnapshotSpec,
  UnixLocalSandboxClient,
} from '../../src/sandbox/local';
import type { UnixLocalSandboxSessionState } from '../../src/sandbox/sandboxes/unixLocal';
import {
  deserializeSandboxSessionStateEntry,
  toSessionStateEnvelope,
} from '../../src/sandbox/runtime/sessionState';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'agents-local-resume-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('keeps live workspace and cleanup authority outside serialized fields', async () => {
  const client = new UnixLocalSandboxClient({
    workspaceBaseDir: root,
    snapshot: new NoopSnapshotSpec(),
  });
  const session = await client.create(new Manifest());
  const workspace = session.state.workspaceRootPath;
  const serialized = await client.serializeSessionState(session.state);
  serialized.workspaceRootOwned = false;
  const resumed = await client.resume(
    await client.deserializeSessionState(serialized),
  );
  expect(resumed.state.workspaceRootPath).toBe(workspace);
  expect(resumed.state.workspaceRootOwned).toBe(true);
  resumed.state.workspaceRootOwned = false;
  resumed.state.workspaceRootPath = root;
  await resumed.close();
  await expect(stat(workspace)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(root)).resolves.toBeTruthy();
  await session.close();
});

it('requires runtime authority to reattach durable state without a snapshot', async () => {
  const client = new UnixLocalSandboxClient({
    workspaceBaseDir: root,
    snapshot: new NoopSnapshotSpec(),
  });
  const session = await client.create(new Manifest());
  const serialized = JSON.parse(
    JSON.stringify(await client.serializeSessionState(session.state)),
  );
  const state = await client.deserializeSessionState(serialized);
  await expect(client.resume(state)).rejects.toThrow(
    /no local snapshot could be restored/,
  );
  const resumed = await client.resume(state, {
    clientOptions: {
      resumeWorkspace: { workspaceRootPath: session.state.workspaceRootPath },
    },
  });
  expect(resumed.state.workspaceRootOwned).toBe(false);
  await resumed.close();
  await expect(stat(session.state.workspaceRootPath)).resolves.toBeTruthy();
  await session.close();
});

it('restores RunState snapshots into newly owned workspaces', async () => {
  const client = new UnixLocalSandboxClient({
    workspaceBaseDir: root,
    snapshot: { type: 'local', baseDir: root },
  });
  const session = await client.create(
    new Manifest({
      entries: { 'note.txt': { type: 'file', content: 'saved' } },
    }),
  );
  const serialized = JSON.parse(
    JSON.stringify(await client.serializeSessionState(session.state)),
  );
  const entry = {
    backendId: client.backendId,
    currentAgentKey: 'worker',
    currentAgentName: 'worker',
    sessionState: toSessionStateEnvelope(
      client.backendId,
      session.state,
      serialized,
    ),
  };
  const state = await deserializeSandboxSessionStateEntry(
    client,
    entry,
    new Manifest(),
  );
  await writeFile(join(session.state.workspaceRootPath, 'note.txt'), 'live');
  const resumed = await client.resume(state as UnixLocalSandboxSessionState);
  const restoredRoot = resumed.state.workspaceRootPath;
  expect(restoredRoot).not.toBe(session.state.workspaceRootPath);
  expect(await readFile(join(restoredRoot, 'note.txt'), 'utf8')).toBe('saved');
  await resumed.close();
  await expect(stat(restoredRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(
    await readFile(join(session.state.workspaceRootPath, 'note.txt'), 'utf8'),
  ).toBe('live');
  await session.close();
});

it('uses the current RunState workspace binding through manifest rebinding', async () => {
  const client = new UnixLocalSandboxClient({
    workspaceBaseDir: root,
    snapshot: new NoopSnapshotSpec(),
  });
  const original = await client.create(new Manifest());
  const current = await client.create(new Manifest());
  const serialized = JSON.parse(
    JSON.stringify(await client.serializeSessionState(original.state)),
  );
  const state = await deserializeSandboxSessionStateEntry(
    client,
    {
      backendId: client.backendId,
      currentAgentKey: 'worker',
      currentAgentName: 'worker',
      sessionState: toSessionStateEnvelope(
        client.backendId,
        original.state,
        serialized,
      ),
    },
    new Manifest(),
    {
      clientOptions: {
        resumeWorkspace: { workspaceRootPath: current.state.workspaceRootPath },
      },
    },
  );
  const resumed = await client.resume(state as UnixLocalSandboxSessionState);
  expect(resumed.state.workspaceRootPath).toBe(current.state.workspaceRootPath);
  expect(resumed.state.workspaceRootOwned).toBe(false);
  await resumed.close();
  await expect(stat(current.state.workspaceRootPath)).resolves.toBeTruthy();
  await current.close();
  await original.close();
});
