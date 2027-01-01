import { access, readFile, unlink, writeFile } from 'node:fs/promises';
import type { ResultPromise } from 'execa';

export function waitForWrangler(server: ResultPromise): Promise<void> {
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      if (chunk.toString().includes('Ready')) {
        server.stdout?.off('data', onData);
        server.nodeChildProcess.off('exit', onExit);
        resolve();
      }
    };
    server.stdout?.on('data', onData);

    // Report the process status without copying worker output into test errors.
    const onExit = () => {
      server.stdout?.off('data', onData);
      const { exitCode, signalCode } = server.nodeChildProcess;
      reject(
        new Error(
          `Wrangler exited before readiness (status: ${signalCode ?? exitCode ?? 'unknown'}).`,
        ),
      );
    };
    // Descendants can hold stdout open after npm exits. Spawn failures may skip exit.
    server.nodeChildProcess.once('exit', onExit);
    void server.catch(onExit);
  });
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

export function requireEnvVar(name: string, consumer: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be set to run ${consumer}.`);
  }
  return value;
}

export async function withManagedFile(
  filePath: string,
  contents: string,
): Promise<() => Promise<void>> {
  let previousContents: string | null = null;

  try {
    previousContents = await readFile(filePath, 'utf8');
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw error;
    }
  }

  await writeFile(filePath, contents, 'utf8');

  return async () => {
    if (previousContents === null) {
      try {
        await unlink(filePath);
      } catch (error) {
        if (!isNotFoundError(error)) {
          throw error;
        }
      }
      return;
    }

    await writeFile(filePath, previousContents, 'utf8');
  };
}

export async function assertPathExists(
  filePath: string,
  message: string,
): Promise<void> {
  try {
    await access(filePath);
  } catch {
    throw new Error(message);
  }
}
