import type { IncomingMessage } from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DemoAuthStore } from '../src/server/demoAuth';

function request(cookie?: string): IncomingMessage {
  return {
    headers: cookie ? { cookie } : {},
  } as unknown as IncomingMessage;
}

describe('DemoAuthStore', () => {
  it('reclaims expired principals during idle cleanup without another bootstrap', () => {
    let now = 0;
    const auth = new DemoAuthStore({ secureCookie: false, now: () => now });
    auth.getOrCreate(request());
    now = 60 * 60_000 - 1;
    expect(auth.pruneExpired()).toBe(0);
    now++;
    expect(auth.pruneExpired()).toBe(1);
    expect(auth.pruneExpired()).toBe(0);
  });

  it('eventually reclaims a store larger than one idle cleanup batch', () => {
    let now = 0;
    const auth = new DemoAuthStore({ secureCookie: false, now: () => now });
    for (let index = 0; index < 25; index++) auth.getOrCreate(request());
    now = 60 * 60_000;
    let removed = 0;
    for (let tick = 0; tick < 6; tick++) {
      const batch = auth.pruneExpired();
      expect(batch).toBeLessThanOrEqual(8);
      removed += batch;
    }
    expect(removed).toBe(25);
    expect(auth.pruneExpired()).toBe(0);
    auth.getOrCreate(request());
    now += 60 * 60_000;
    expect(auth.pruneExpired()).toBe(1);
  });

  it('preserves renewed principals during idle cleanup until their existing expiry', () => {
    let now = 0;
    const auth = new DemoAuthStore({ secureCookie: false, now: () => now });
    const user = auth.getOrCreate(request());
    const cookie = user.setCookie!.split(';', 1)[0]!;
    now = 59 * 60_000;
    expect(auth.getOrCreate(request(cookie)).principal).toBe(user.principal);
    now = 60 * 60_000;
    expect(auth.pruneExpired()).toBe(0);
    expect(auth.authenticate(request(cookie))).toBe(user.principal);
    now = 119 * 60_000;
    expect(auth.pruneExpired()).toBe(1);
    expect(auth.authenticate(request(cookie))).toBeNull();
  });

  it('releases expired principals on a new bootstrap without replaying their cookies', () => {
    const source = new URL('../src/server/demoAuth.ts', import.meta.url).href;
    const script = `
      import { DemoAuthStore } from ${JSON.stringify(source)};
      const turn = () => new Promise((resolve) => setImmediate(resolve));
      let now = 0;
      const auth = new DemoAuthStore({ secureCookie: false, now: () => now });
      const expired = (() => new WeakRef(auth.getOrCreate({ headers: {} }).principal))();
      await turn();
      globalThis.gc();
      const retainedWhileValid = expired.deref() !== undefined;
      await turn();
      now = 60 * 60_000 + 1;
      auth.getOrCreate({ headers: {} });
      for (let index = 0; index < 4; index++) {
        await turn();
        globalThis.gc();
      }
      console.log(JSON.stringify({ retainedWhileValid, reclaimed: expired.deref() === undefined }));
    `;
    const result = spawnSync(
      process.execPath,
      [
        '--expose-gc',
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        script,
      ],
      {
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        encoding: 'utf8',
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      retainedWhileValid: true,
      reclaimed: true,
    });
  });

  it('preserves live principals while fresh bootstraps advance cleanup', () => {
    const auth = new DemoAuthStore({ secureCookie: false, now: () => 0 });
    const users = Array.from({ length: 32 }, () => auth.getOrCreate(request()));
    for (let index = 0; index < 64; index++) {
      auth.getOrCreate(request());
    }
    for (const user of users) {
      const cookie = user.setCookie!.split(';', 1)[0]!;
      expect(auth.authenticate(request(cookie))).toBe(user.principal);
      expect(auth.getOrCreate(request(cookie)).principal).toBe(user.principal);
    }
  });

  it('preserves renewal and expiry while cleanup advances past other principals', () => {
    let now = 0;
    const auth = new DemoAuthStore({ secureCookie: false, now: () => now });
    const users = Array.from({ length: 32 }, () => auth.getOrCreate(request()));
    const renewed = users[16]!;
    const renewedCookie = renewed.setCookie!.split(';', 1)[0]!;
    now = 59 * 60_000;
    expect(auth.getOrCreate(request(renewedCookie)).principal).toBe(
      renewed.principal,
    );
    now = 61 * 60_000;
    for (let index = 0; index < 16; index++) {
      auth.getOrCreate(request());
    }
    expect(auth.authenticate(request(renewedCookie))).toBe(renewed.principal);
    for (const user of users.filter((user) => user !== renewed)) {
      const cookie = user.setCookie!.split(';', 1)[0]!;
      expect(auth.authenticate(request(cookie))).toBeNull();
    }
  });

  it('renews the same principal when a voice session is about to start', () => {
    let now = 0;
    const auth = new DemoAuthStore({
      now: () => now,
      secureCookie: false,
    });
    const initial = auth.getOrCreate(request());
    const cookie = initial.setCookie!.split(';', 1)[0]!;

    now = 59 * 60 * 1000;
    const renewed = auth.getOrCreate(request(cookie));

    expect(renewed.principal).toMatchObject({
      csrfToken: initial.principal.csrfToken,
      ownerId: initial.principal.ownerId,
    });
    expect(renewed.setCookie).toContain('Max-Age=3600');
    expect(renewed.setCookie!.split(';', 1)[0]).toBe(cookie);

    now = 61 * 60 * 1000;
    expect(auth.authenticate(request(cookie))).toMatchObject({
      csrfToken: initial.principal.csrfToken,
      ownerId: initial.principal.ownerId,
    });
  });
});
