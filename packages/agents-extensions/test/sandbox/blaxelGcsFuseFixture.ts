import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { makeTarArchive } from './tarFixture';

// Exercise the complete provider shell expression, including traps and background
// commands. Only fixture tools are on PATH. Never execute package contents.
export function checkGcsFuseSetup(
  command: string,
  manager: 'apk' | 'apt',
  scenario: string,
  exitCode: number,
  events: string,
) {
  const root = mkdtempSync(join(tmpdir(), 'blaxel-gcs-'));
  try {
    const bin = join(root, 'tools');
    const target = join(root, 'usr/bin/gcsfuse');
    const helper = join(root, 'sbin/mount.gcsfuse');
    for (const dir of [
      bin,
      join(root, 'tmp'),
      join(root, 'usr/bin'),
      join(root, 'sbin'),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(target, 'previous');
    writeFileSync(join(root, 'tmp/data.tar.other'), 'unrelated');
    writeFileSync(
      join(root, 'payload'),
      makeTarArchive([
        { name: './usr/bin/gcsfuse', content: 'main' },
        { name: './sbin/mount.gcsfuse', content: 'helper' },
      ]),
    );
    const stub = (name: string, body: string) =>
      writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + body + '\n', {
        mode: 0o755,
      });
    stub('uname', scenario === 'unsupported' ? 'echo sparc' : 'echo aarch64');
    stub('mount-stub', 'echo mounted');
    const provision = '/bin/ln -s mount-stub "$PATH/gcsfuse"';
    if (scenario === 'installed') stub('gcsfuse', 'echo mounted');
    if (manager === 'apk') {
      stub('apk', 'echo apk');
    } else {
      stub(
        'apt-get',
        `case "$*" in
  *.deb) [ "$4" = "$(/bin/cat "$ROOT/verified")" ]; echo package; ${provision} ;;
  *) echo apt ;;
esac`,
      );
    }
    stub(
      'curl',
      `echo download
case "$2" in */v3.4.4/gcsfuse_3.4.4_arm64.deb) ;; *) exit 2 ;; esac
case "$4" in "$ROOT/tmp/gcsfuse."*/gcsfuse.deb) ;; *) exit 3 ;; esac
printf fixture > "$4"`,
    );
    stub(
      'sha256sum',
      `echo verify
read -r hash file
[ "$hash" = 8587fe2ee274075d8ec5a363e32761bc523a72c531922a69dd35035a371fdf3a ]
[ "$(/bin/cat "$file")" = fixture ]
[ "$SCENARIO" != corrupt ] || exit 42
echo "$file" > "$ROOT/verified"`,
    );
    stub(
      'ar',
      `echo extract
[ "$2" = "$(/bin/cat "$ROOT/verified")" ]
[ "$SCENARIO" != unpack ] || exit 44
/bin/cp "$ROOT/payload" data.tar.xz`,
    );
    stub(
      'mv',
      `[ "$1" = -fT ]
case "$3" in "$ROOT/usr/bin/gcsfuse"|"$ROOT/sbin/mount."*) ;; *) exit 3 ;; esac
case "$2" in "\${3%/*}"/.gcsfuse.*/"\${3##*/}") ;; *) exit 4 ;; esac
if [ "$3" = "$ROOT/usr/bin/gcsfuse" ]; then
  [ "$SCENARIO" != publish ] || exit 43
  ${provision}
fi
/bin/mv -f "$2" "$3"`,
    );
    // Redirect absolute destinations only, preserving relative tar members.
    expect(root).toMatch(/^[/a-zA-Z0-9_.-]+$/u);
    const script = command.replace(
      /(?<![.\w/])\/(tmp|workspace|usr\/bin|sbin)\//gu,
      root + '/$1/',
    );
    if (scenario === 'corrupt') {
      const tokenPath = script.match(/gcs-access-token-\w+\.json/u)?.[0];
      expect(tokenPath).toBeDefined();
      writeFileSync(join(root, 'tmp', tokenPath!), 'synthetic');
    }
    const result = spawnSync(
      '/bin/sh',
      [
        '-c',
        `
mktemp() { /usr/bin/mktemp "$@"; }
tar() { /usr/bin/tar "$@"; }
install() { /usr/bin/install "$@"; }
ln() { /bin/ln "$@"; }
mkdir() { /bin/mkdir "$@"; }
rm() {
  for path in "$@"; do
    case "$path" in -rf|-f|--|"$ROOT"/*) ;; *) exit 5 ;; esac
  done
  /bin/rm "$@"
}
${script}`,
      ],
      {
        cwd: root,
        env: { ROOT: root, PATH: bin, SCENARIO: scenario },
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(exitCode);
    expect(result.stdout.trim().split('\n').join(' ')).toBe(events);
    expect(readdirSync(join(root, 'tmp'))).toEqual(['data.tar.other']);
    expect(readdirSync(join(root, 'usr/bin'))).toEqual(['gcsfuse']);
    const published = manager === 'apk' && scenario === 'missing';
    expect(readFileSync(target, 'utf8')).toBe(published ? 'main' : 'previous');
    if (published || scenario === 'publish') {
      expect(readFileSync(helper, 'utf8')).toBe('helper');
      expect(readlinkSync(join(root, 'sbin/mount.fuse.gcsfuse'))).toBe(
        'mount.gcsfuse',
      );
      expect(statSync(helper).mode & 0o777).toBe(0o755);
      expect(readdirSync(join(root, 'sbin')).sort()).toEqual([
        'mount.fuse.gcsfuse',
        'mount.gcsfuse',
      ]);
    }
    if (published) expect(statSync(target).mode & 0o777).toBe(0o755);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
