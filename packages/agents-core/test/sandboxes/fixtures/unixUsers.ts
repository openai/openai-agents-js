import { readFileSync } from 'node:fs';

// Linux user namespaces can report UID 0 while mapping only the root ID.
// In that case chown to nobody fails with EINVAL before any assertion runs.
function mapsOnlyRoot(kind: 'uid' | 'gid'): boolean {
  try {
    const mapping = readFileSync('/proc/self/' + kind + '_map', 'utf8');
    return /^\s*0\s+\d+\s+1\s*$/.test(mapping);
  } catch {
    // Missing procfs is not evidence of an unmapped ID. Try the real fixture.
    return false;
  }
}

const isRoot = process.platform !== 'win32' && process.getuid?.() === 0;
export const isSingleIdRoot =
  isRoot &&
  process.platform === 'linux' &&
  (mapsOnlyRoot('uid') || mapsOnlyRoot('gid'));
export const canTestUnixPermissions = isRoot && !isSingleIdRoot;
