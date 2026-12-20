import { createIntegrationSubprocessEnv } from './env';
import { execa } from 'execa';
import {
  PUBLIC_PACKAGES,
  readJson,
} from '../../scripts/released-api-contract-surface.mjs';

// Pin the entire local SDK graph without redirecting unrelated @openai packages.
export async function installNodeFixture(cwd: string, registry: string) {
  const tarballs = await Promise.all(
    PUBLIC_PACKAGES.map(async ([name, directory]) => {
      const manifest = new URL(
        `../../packages/${directory}/package.json`,
        import.meta.url,
      );
      const { version } = await readJson(manifest);
      return `${registry}/${name}/-/${directory}-${version}.tgz`;
    }),
  );
  await execa('npm', ['install', '--no-save', '--prefer-online', ...tarballs], {
    cwd,
    env: createIntegrationSubprocessEnv({ OPENAI_API_KEY: undefined }),
  });
}
