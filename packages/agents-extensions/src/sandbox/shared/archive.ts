import {
  Manifest,
  SandboxArchiveError,
  SandboxUnsupportedFeatureError,
  resolveSandboxArchiveLimits,
  type ResolvedSandboxArchiveLimits,
  type SandboxArchiveLimits,
  type WorkspaceArchiveData,
} from '@openai/agents-core/sandbox';
import {
  workspaceMountPaths,
  workspaceProtectedPaths,
} from '@openai/agents-core/sandbox/internal';
import { shellQuote, validateRemoteSandboxPathForManifest } from './paths';
import type { RemoteManifestWriter } from './types';

const TAR_BLOCK_SIZE = 512;
// Bound synchronous end-marker checks even when the input limit is disabled.
const MAX_TAR_END_BYTES = 1024 * 1024;
// BusyBox tar skips larger PAX headers and uses the fallback name.
const MAX_PAX_OVERRIDE_HEADER_BYTES = 0xfffff;
// libarchive skips larger GNU long names and falls back to the member header.
const MAX_GNU_LONG_NAME_BYTES = 1024 * 1024;

export type RemoteWorkspaceTarCommandResult = {
  status: number;
  stdout?: string;
  stderr?: string;
};

export type RemoteWorkspaceTarIo = RemoteManifestWriter & {
  // Other handles can attach storage even with an empty local manifest.
  sharedMounts?: boolean;
  runCommand(command: string): Promise<RemoteWorkspaceTarCommandResult>;
  readFile(path: string): Promise<Uint8Array>;
};

export type WorkspaceTarValidationOptions = {
  allowSymlinks?: boolean;
  allowExternalSymlinkTargets?: boolean;
  rejectRelPaths?: Iterable<string>;
  rejectSymlinkRelPaths?: Iterable<string>;
  skipRelPaths?: Iterable<string>;
  rootName?: string;
  archiveLimits?: SandboxArchiveLimits | null;
};

export function assertTarWorkspacePersistence(
  providerName: string,
  workspacePersistence: unknown,
): void {
  if (
    workspacePersistence === undefined ||
    workspacePersistence === true ||
    workspacePersistence === 'tar'
  ) {
    return;
  }

  throw new SandboxUnsupportedFeatureError(
    `${providerName} currently supports only tar workspace persistence in TypeScript.`,
    {
      provider: providerName,
      feature: 'workspacePersistence',
      workspacePersistence,
    },
  );
}

export async function persistRemoteWorkspaceTar(args: {
  providerName: string;
  manifest: Manifest;
  io: RemoteWorkspaceTarIo;
  archivePath?: string;
  additionalMountPaths?: ReadonlySet<string>;
  allowInternalSymlinks?: boolean;
}): Promise<Uint8Array> {
  const root = args.manifest.root;
  const archivePath = args.archivePath ?? remoteArchivePath(args.providerName);
  assertRemoteWorkspaceTarRoot(args.providerName, root, archivePath, 'persist');

  const protectedPaths = workspaceTarProtectedPaths(
    args.manifest,
    args.additionalMountPaths,
  );
  if (protectedPaths.includes('')) {
    return createEmptyWorkspaceTarArchive();
  }

  const layout = await prepareArchiveLayout(
    args,
    workspaceMountPaths(args.manifest, args.additionalMountPaths),
  );

  const excludeArgs = workspaceTarExcludeArgs(
    args.manifest,
    args.additionalMountPaths,
  );
  const tarCommand = [
    ...layout,
    `mkdir -p -- ${shellQuote(root)}`,
    [
      'tar',
      ...excludeArgs,
      '-C',
      shellQuote(root),
      '-cf',
      shellQuote(archivePath),
      '.',
    ].join(' '),
  ].join(' && ');

  try {
    const result = await args.io.runCommand(tarCommand);
    if (result.status !== 0) {
      throw new SandboxArchiveError(
        `${args.providerName} failed to create a workspace tar archive.`,
        {
          provider: args.providerName,
          root,
          archivePath,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? '',
        },
      );
    }

    const archive = await args.io.readFile(archivePath);
    validateWorkspaceTarArchive(archive, {
      rejectRelPaths: protectedPaths,
      allowExternalSymlinkTargets: args.allowInternalSymlinks
        ? false
        : undefined,
    });
    return archive;
  } catch (error) {
    if (error instanceof SandboxArchiveError) {
      throw error;
    }
    throw new SandboxArchiveError(
      `${args.providerName} failed to persist the workspace archive.`,
      {
        provider: args.providerName,
        root,
        archivePath,
        cause: error instanceof Error ? error.message : String(error),
      },
    );
  } finally {
    await args.io
      .runCommand(`rm -f -- ${shellQuote(archivePath)}`)
      .catch(() => {});
  }
}

export async function hydrateRemoteWorkspaceTar(args: {
  providerName: string;
  manifest: Manifest;
  io: RemoteWorkspaceTarIo;
  data: WorkspaceArchiveData;
  archivePath?: string;
  additionalMountPaths?: ReadonlySet<string>;
  allowInternalSymlinks?: boolean;
  archiveLimits?: SandboxArchiveLimits | null;
}): Promise<void> {
  const root = args.manifest.root;
  const archive = prepareWorkspaceTarForHydration(args.data, {
    allowSymlinks: args.allowInternalSymlinks ?? false,
    allowExternalSymlinkTargets: false,
    rejectRelPaths: workspaceTarProtectedPaths(
      args.manifest,
      args.additionalMountPaths,
    ),
    archiveLimits: args.archiveLimits,
  });

  const archivePath = args.archivePath ?? remoteArchivePath(args.providerName);
  assertRemoteWorkspaceTarRoot(args.providerName, root, archivePath, 'hydrate');
  const mounts = workspaceMountPaths(args.manifest, args.additionalMountPaths);
  if (mounts.has('')) return;
  const layout = await prepareArchiveLayout(args, mounts);

  try {
    await args.io.writeFile(archivePath, archive);
    const result = await args.io.runCommand(
      [
        // Check at extraction time, after the potentially long upload.
        ...layout,
        `mkdir -p -- ${shellQuote(root)}`,
        workspaceClearCommand(root, mounts),
        `tar -C ${shellQuote(root)} -xf ${shellQuote(archivePath)}`,
      ].join(' && '),
    );
    if (result.status !== 0) {
      throw new SandboxArchiveError(
        `${args.providerName} failed to hydrate a workspace tar archive.`,
        {
          provider: args.providerName,
          root,
          archivePath,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? '',
        },
      );
    }
  } catch (error) {
    if (error instanceof SandboxArchiveError) {
      throw error;
    }
    throw new SandboxArchiveError(
      `${args.providerName} failed to hydrate the workspace archive.`,
      {
        provider: args.providerName,
        root,
        archivePath,
        cause: error instanceof Error ? error.message : String(error),
      },
    );
  } finally {
    await args.io
      .runCommand(`rm -f -- ${shellQuote(archivePath)}`)
      .catch(() => {});
  }
}

async function prepareArchiveLayout(
  args: {
    manifest: Manifest;
    io: RemoteWorkspaceTarIo;
    additionalMountPaths?: ReadonlySet<string>;
  },
  mounts: Set<string>,
): Promise<string[]> {
  const root = args.manifest.root;
  const resolvedRoot = await validateRemoteSandboxPathForManifest({
    manifest: args.manifest,
    path: root,
    options: { forWrite: true },
    runCommand: args.io.runCommand,
  });
  if (
    !args.io.sharedMounts &&
    !args.additionalMountPaths?.size &&
    !args.manifest.mountTargets().length
  )
    return [];
  if (root !== resolvedRoot) {
    throw new SandboxArchiveError(
      'Cannot verify mount layout for a redirected workspace root.',
    );
  }

  // A renamed parent moves its child mounts. Check the current Linux mount table
  // on the provider without returning its contents or relying on a directory name.
  const literal = (path: string) =>
    shellQuote(
      path.replace(
        /[\\ \t\n]/gu,
        (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`,
      ),
    );
  const command = [
    '(',
    // Compare the exact physical path, including any trailing whitespace.
    `cd -P ${shellQuote(root)} && test "$PWD" = ${shellQuote(root)} || exit 1`,
    'seen=0',
    'while IFS=" " read -r id parent device source target rest; do',
    '  seen=1',
    // A second handle can choose a workspace at or below an existing attachment.
    ...(args.io.sharedMounts
      ? [`  case ${literal(root)}/ in "$target"/*) exit 1 ;; esac`]
      : []),
    '  case "$target" in',
    ...[...mounts].map((path) => {
      const target = literal(`${root}/${path}`);
      return `    ${target}|${target}/*) ;;`;
    }),
    `    ${literal(root)}/*) exit 1 ;;`,
    '  esac',
    'done < /proc/self/mountinfo',
    'test "$seen" = 1',
    ')',
  ].join('\n');
  return [command];
}

function workspaceClearCommand(root: string, mounts: Set<string>): string {
  if (!mounts.size) {
    return `find ${shellQuote(root)} -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +`;
  }
  // Only descend into real parent directories. Prune each attachment before removal.
  const parents = new Set<string>();
  for (const mount of mounts) {
    let parent = '';
    for (const part of mount.split('/').slice(0, -1)) {
      parent = parent ? `${parent}/${part}` : part;
      if (mounts.has(parent)) break;
      parents.add(parent);
    }
  }
  const pattern = (path: string) =>
    shellQuote(`${root}/${path}`.replace(/([*?[\]\\])/gu, '\\$1'));
  const checks = [...parents].map(
    (path) => `test ! -L ${shellQuote(`${root}/${path}`)}`,
  );
  return [
    ...checks,
    [
      `find ${shellQuote(root)} -mindepth 1`,
      ...[...mounts].map((path) => `-path ${pattern(path)} -prune -o`),
      ...[...parents].map((path) => `! -path ${pattern(path)}`),
      '-prune -exec rm -rf -- {} +',
    ].join(' '),
  ].join(' && ');
}

function assertRemoteWorkspaceTarRoot(
  providerName: string,
  root: string,
  archivePath: string,
  operation: 'hydrate' | 'persist',
): void {
  if (root !== '/') {
    return;
  }

  throw new SandboxArchiveError(
    `${providerName} refuses to ${operation} a workspace tar archive at filesystem root.`,
    {
      provider: providerName,
      root,
      archivePath,
    },
  );
}

export function validateWorkspaceTarArchive(
  data: WorkspaceArchiveData,
  options: WorkspaceTarValidationOptions = {},
): void {
  processWorkspaceTarArchive(data, options, 'validate');
}

// Hydration owns the entire backing buffer so transports can send it directly.
export function prepareWorkspaceTarForHydration(
  data: WorkspaceArchiveData,
  options: WorkspaceTarValidationOptions,
): Uint8Array<ArrayBuffer> {
  return processWorkspaceTarArchive(data, options, 'hydrate');
}

function processWorkspaceTarArchive(
  data: WorkspaceArchiveData,
  options: WorkspaceTarValidationOptions,
  operation: 'validate' | 'hydrate',
): Uint8Array<ArrayBuffer> {
  const input = toWorkspaceArchiveBytes(data);
  const archiveLimits = resolveSandboxArchiveLimits(options.archiveLimits);
  const rejectedPaths = [...(options.rejectRelPaths ?? [])].map(
    normalizeTarRelPath,
  );
  checkArchiveInputBytes(input.byteLength, archiveLimits);
  const composedRejectedPaths = rejectedPaths.map((path) =>
    path.normalize('NFC'),
  );
  const composedRoot = options.rootName?.normalize('NFC');
  // Only ArrayBuffer inputs still share caller storage after conversion.
  const bytes =
    operation === 'hydrate' && data instanceof ArrayBuffer
      ? input.slice()
      : input;
  const root: TarPathNode = {};
  const members: TarMember[][] = [];
  let extractedBytes = 0;
  let pending: TarPathOverrides = {};

  try {
    for (let offset = 0; offset < bytes.byteLength;) {
      const header = bytes.subarray(offset, offset + TAR_BLOCK_SIZE);
      if (header.byteLength < TAR_BLOCK_SIZE) {
        throw tarError('<tar>', 'truncated header');
      }
      // Some extractors treat an empty name and prefix as an end marker
      // before reading the type or size, and can continue after one marker.
      if (header[0] === 0 && header[345] === 0) {
        if (bytes.byteLength - offset > MAX_TAR_END_BYTES) {
          throw tarError('<tar>', 'tar end padding exceeds limit');
        }
        for (let i = offset; i < bytes.byteLength; i++) {
          if (bytes[i] !== 0) {
            throw tarError('<tar>', 'nonzero data at tar end marker');
          }
        }
        break;
      }
      // Old GNU headers store timestamps where POSIX stores the name prefix.
      const magic = String.fromCharCode(...header.subarray(257, 265));
      const isPosix = magic.startsWith('ustar\0') && magic.endsWith('00');
      if (!isPosix && magic !== 'ustar  \0') {
        throw tarError('<tar>', 'invalid tar magic');
      }
      if (offset === 0) {
        assertUncompressedTarHeader(header);
      }
      offset += TAR_BLOCK_SIZE;

      const rawType = header[156] === 0 ? '' : String.fromCharCode(header[156]);
      const headerName = joinTarName(
        readTarString(header, 0, 100),
        isPosix ? readTarString(header, 345, 155) : '',
      );
      const name = pending.path ?? headerName;
      if (
        operation === 'hydrate' &&
        parseTarOctal(header, 148, 8, 'checksum') !== tarHeaderChecksum(header)
      ) {
        throw tarError(name, 'invalid tar header checksum');
      }

      if (rejectedPaths.length) {
        if (pending.path === '') {
          throw tarError('<tar>', 'empty tar path override');
        }
        if (operation === 'hydrate' && !isPosix) {
          // Clear both the ambiguous POSIX prefix and old GNU sparse metadata.
          // Extractors may read sparse fields even when the timestamp is empty.
          header.fill(0, 345, 500);
          writeTarChecksum(header);
        }
      }
      const size = parseTarOctal(header, 124, 12);
      if (rawType === 'L' && size > MAX_GNU_LONG_NAME_BYTES) {
        throw tarError(name, 'GNU long name exceeds supported header size');
      }
      // GNU tar treats slash-terminated regular names as directories.
      const isDirectory =
        rawType === '5' ||
        ((rawType === '0' || rawType === '') && name.endsWith('/'));
      if (size !== 0 && (isDirectory || rawType === '2')) {
        const kind = isDirectory ? 'directory' : 'symlink';
        throw tarError(name, `nonzero ${kind} size`);
      }
      const payloadEnd = offset + size;
      const payload = bytes.subarray(offset, payloadEnd);
      if (payload.byteLength !== size) {
        throw tarError('<tar>', 'truncated member payload');
      }
      offset += Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;

      if (rawType === 'x' || rawType === 'g') {
        parsePaxPayload(
          payload,
          readTarString(header, 0, 100),
          rawType === 'x' ? pending : undefined,
        );
        continue;
      }
      if (rawType === 'L') {
        // GNU tar can read an unterminated name through the end of the block.
        if (
          !payload.includes(0) &&
          bytes.subarray(payloadEnd, offset).some((byte) => byte !== 0)
        ) {
          throw tarError('<tar>', 'nonzero GNU long-name padding');
        }
        setTarPathOverride(
          pending,
          'path',
          readTarString(payload, 0, payload.byteLength),
        );
        pending.gnuLongName = true;
        continue;
      }

      // Extractors may ignore a PAX path or trim a final LF from a GNU long name.
      let alternateName: string | undefined;
      const paxPath = pending.gnuLongName ? undefined : pending.path;
      if (pending.gnuLongName && name.endsWith('\n')) {
        alternateName = name.slice(0, -1);
      } else if (!pending.gnuLongName && name !== headerName) {
        alternateName = headerName;
      }
      const headerLink = readTarString(header, 157, 100);
      const linkName = pending.linkpath ?? headerLink;
      pending = {};

      if (
        shouldSkipTarMember(name, {
          skipRelPaths: options.skipRelPaths ?? [],
          rootName: options.rootName,
        })
      ) {
        continue;
      }
      const mode =
        rejectedPaths.length > 0 && rawType === '5'
          ? parseTarOctal(header, 100, 8, 'mode')
          : undefined;
      const member = validateTarMember(name, rawType, options, linkName);
      const destinations = [member];
      let composedMember: TarMember | undefined;
      let paxFallback: TarMember | undefined;
      if (rejectedPaths.length) {
        // libarchive's COLLECT_CPS can compose across combining class 228
        // and produce a destination outside the path's NFC equivalence class.
        if (
          paxPath !== undefined &&
          /[\u05AE\u18A9\u1DF7\u1DF8\u302B]/u.test(paxPath)
        ) {
          throw tarError('<pax>', 'ambiguous PAX path composition');
        }
        // libarchive can compose a UTF-8 PAX path on Linux. Index it as a
        // real destination before considering the raw header fallback.
        const composed = paxPath?.normalize('NFC');
        if (composed !== undefined) {
          composedMember =
            composed === name
              ? member
              : validateTarMember(composed, rawType, options, linkName);
          if (composedMember !== member) destinations.push(composedMember);
        }
        if (alternateName !== undefined && alternateName !== composed) {
          const alternate = validateTarMember(
            alternateName,
            rawType,
            options,
            linkName,
          );
          destinations.push(alternate);
          if (paxPath !== undefined) paxFallback = alternate;
        }
      }
      for (const destination of destinations) {
        // A PAX linkpath can be ignored independently of the member path.
        if (
          rejectedPaths.length &&
          destination.type === 'symlink' &&
          headerLink !== linkName
        ) {
          validateSymlinkTarget(
            destination.rawName,
            destination.path,
            headerLink,
            options,
          );
        }
        assertTarMemberDoesNotOverlapRejectedPath(
          destination,
          rejectedPaths,
          options.rootName,
          mode,
        );
      }
      if (composedMember) {
        // Extractors can compose only part of a PAX path. Compare both sides
        // in NFC as well as checking each literal destination above.
        assertTarMemberDoesNotOverlapRejectedPath(
          composedMember,
          composedRejectedPaths,
          composedRoot,
          mode,
        );
      }
      const paths = destinations.filter(
        (destination) => destination.path !== '',
      );
      if (!paths.length) {
        continue;
      }
      checkArchiveMemberCount(members.length + 1, name, archiveLimits);
      if (member.type === 'file') {
        extractedBytes += size;
        checkArchiveExtractedBytes(extractedBytes, name, archiveLimits);
        if (operation === 'hydrate') {
          normalizeTarRegularHeader(header, name, isDirectory);
        }
      }

      // Index one component at a time so deep names never require hashing every prefix.
      // Names from one header are alternatives, so only other headers can conflict.
      for (const destination of paths) {
        let node: TarPathNode = root;
        for (const part of destination.path.split('/')) {
          node.children ??= new Map();
          let child = node.children.get(part);
          if (!child) {
            child = {};
            node.children.set(part, child);
          }
          node = child;
        }

        const previous = node.member;
        if (previous && paths.includes(previous)) continue;
        const fallback = destination === paxFallback;
        if (!previous) {
          node.member = destination;
          if (fallback) node.paxFallback = 'single';
        } else if (
          node.paxFallback &&
          fallback &&
          (previous.type === 'symlink') === (destination.type === 'symlink')
        ) {
          // Only another symlink may share a symlink fallback. Keep non-directories
          // in the tree so no other member can descend through the shared name.
          if (destination.type !== 'directory') {
            if (previous.type !== 'directory') node.paxFallback = 'shared';
            node.member = destination;
          }
        } else if (
          previous.type === 'directory' &&
          destination.type === 'directory'
        ) {
          // A real directory cannot be replaced by a later file fallback.
          node.paxFallback = undefined;
        } else {
          throw tarError(
            destination.rawName,
            `duplicate archive path: ${destination.path}`,
          );
        }
      }
      members.push(paths);
    }

    // A file or symlink can follow its descendants. Check the completed tree
    // in archive order before handing the bytes to a remote extractor.
    for (const paths of members) {
      for (const member of paths) {
        let node = root;
        for (const part of member.path.split('/')) {
          const parent = node.member;
          if (
            parent &&
            parent.type !== 'directory' &&
            (node.paxFallback === 'shared' || !paths.includes(parent))
          ) {
            throw tarError(
              member.rawName,
              `archive path descends through non-directory: ${parent.path}`,
            );
          }
          node = node.children!.get(part)!;
        }
      }
    }
  } catch (error) {
    if (error instanceof SandboxArchiveError) {
      throw error;
    }
    throw new SandboxArchiveError('Invalid workspace tar archive.', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  return bytes;
}

function assertUncompressedTarHeader(header: Uint8Array): void {
  const prefix = String.fromCharCode(...header);

  // libarchive accepts bytes through DEL in leading UU and Base64 lines.
  // The NUL in the TAR magic bounds this search to the first header.
  const [asciiLines] = prefix.split(/[^\x20-\x7f\r\n]/u, 1);
  if (/^begin(?:-base64)? [0-7]{3,} .+[\r\n]/mu.test(asciiLines)) {
    throw tarError('<tar>', 'encoded tar input not allowed');
  }

  // Check binary filter signatures before decoding the member name.
  // Legacy LZMA uses a properties byte and a nonzero, aligned dictionary size.
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  const dictionarySize = view.getUint32(1, true);
  const looksLikeLzma =
    header[0] <= 224 && dictionarySize !== 0 && dictionarySize % 4096 === 0;
  // Require a block or end marker so a name like BZh9.txt remains valid.
  const looksLikeBzip2 =
    /^BZh[1-9]/u.test(prefix) &&
    (prefix.startsWith('1AY&SY', 4) || prefix.startsWith('\x17rE8P\x90', 4));
  if (
    looksLikeLzma ||
    looksLikeBzip2 ||
    prefix.startsWith('\x1f\x8b') || // gzip.
    prefix.startsWith('\x1f\x9d') || // compress.
    prefix.startsWith('\xfd7zXZ\0') ||
    prefix.startsWith('\x89LZO') ||
    prefix.startsWith('\xffLZMA') ||
    prefix.startsWith('\x04\x22\x4d\x18') || // LZ4.
    prefix.startsWith('\x28\xb5\x2f\xfd') || // Zstandard.
    // Skippable LZ4 or Zstandard frame.
    ((header[0] & 0xf0) === 0x50 && prefix.startsWith('\x2a\x4d\x18', 1)) ||
    prefix.startsWith('\xed\xab\xee\xdb') || // RPM filter.
    prefix.startsWith('GRZipII\0\x02\x04:)') ||
    (prefix.startsWith('LRZI\0') && header[5] !== 0) ||
    (prefix.startsWith('LZIP') && header[4] <= 1 && header[5] !== 0)
  ) {
    throw tarError('<tar>', 'compressed tar input not allowed');
  }

  // bsdtar can select another format if any first-header numeric field is
  // malformed, even with a valid checksum. The member walk checks size.
  for (const [field, start, length] of [
    ['mode', 100, 8],
    ['uid', 108, 8],
    ['gid', 116, 8],
    ['mtime', 136, 12],
    ['devmajor', 329, 8],
    ['devminor', 337, 8],
  ] as const) {
    // Unused metadata can be blank or GNU base-256. Fields the SDK consumes
    // still have to pass the stricter octal parser.
    if (header[start] === 0x80 || header[start] === 0xff) {
      continue;
    }
    if (tarOctalDigits(header, start, length) === undefined) {
      throw tarError('<tar>', `invalid octal ${field}`);
    }
  }
}

function tarHeaderChecksum(header: Uint8Array): number {
  // Count the checksum field as eight spaces without modifying the header.
  let sum = 0;
  for (let i = 0; i < header.length; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i];
  }
  return sum;
}

function normalizeTarRegularHeader(
  header: Uint8Array,
  name: string,
  isDirectory: boolean,
): void {
  const mode = parseTarOctal(header, 100, 8, 'mode');
  if ((mode & 0o6000) === 0) {
    return;
  }

  const encoder = new TextEncoder();
  if (isDirectory) {
    // Some extractors rely on the type flag alone. Preserve the directory mode
    // without sending a privileged regular-file header.
    header[156] = '5'.charCodeAt(0);
  } else {
    const permissions = (mode & ~0o6000).toString(8).padStart(7, '0');
    // Leave room for the terminating NUL before the UID field.
    if (permissions.length > 7) {
      throw tarError(name, 'tar mode does not fit the header field');
    }
    header.set(encoder.encode(`${permissions}\0`), 100);
  }
  writeTarChecksum(header);
}

function writeTarChecksum(header: Uint8Array): void {
  header.set(
    new TextEncoder().encode(
      `${tarHeaderChecksum(header).toString(8).padStart(6, '0')}\0 `,
    ),
    148,
  );
}

export function toWorkspaceArchiveBytes(
  data: WorkspaceArchiveData,
): Uint8Array<ArrayBuffer> {
  if (typeof data === 'string') {
    return new TextEncoder().encode(data);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  return Uint8Array.from(data);
}

export function workspaceTarExcludeArgs(
  manifest: Manifest,
  additionalMountPaths?: ReadonlySet<string>,
): string[] {
  return workspaceTarProtectedPaths(manifest, additionalMountPaths)
    .filter((path) => path.length > 0)
    .map(
      (path) =>
        `--exclude=${shellQuote(`./${path.replace(/([*?[\]\\])/gu, '\\$1')}`)}`,
    );
}

export function workspaceTarProtectedPaths(
  manifest: Manifest,
  additionalMountPaths?: ReadonlySet<string>,
): string[] {
  return [...workspaceProtectedPaths(manifest, additionalMountPaths)].sort(
    (left, right) => left.localeCompare(right),
  );
}

export function createEmptyWorkspaceTarArchive(): Uint8Array {
  return new Uint8Array(TAR_BLOCK_SIZE * 2);
}

type TarPathNode = {
  children?: Map<string, TarPathNode>;
  member?: TarMember;
  paxFallback?: 'single' | 'shared';
};

type TarMember = {
  rawName: string;
  path: string;
  type: 'directory' | 'file' | 'symlink';
};

function validateTarMember(
  name: string,
  typeFlag: string,
  options: WorkspaceTarValidationOptions,
  linkName: string,
): TarMember {
  const relPath = safeTarMemberRelPath(name);
  if (relPath === null) {
    if (typeFlag === '5') {
      return { rawName: name, path: '', type: 'directory' };
    }
    if (typeFlag === '2') {
      throw tarError(name, 'archive root symlink');
    }
    if (typeFlag === '1') {
      throw tarError(name, 'archive root hardlink');
    }
    throw tarError(name, 'archive root member must be directory');
  }

  if (typeFlag === '1') {
    throw tarError(name, 'hardlink member not allowed');
  }
  if (typeFlag === '2') {
    if (
      options.allowSymlinks === false ||
      matchesNormalizedPath(relPath, options.rejectSymlinkRelPaths ?? [])
    ) {
      throw tarError(name, `symlink member not allowed: ${relPath}`);
    }
    validateSymlinkTarget(name, relPath, linkName, options);
    return { rawName: name, path: relPath, type: 'symlink' };
  }
  if (typeFlag === '5') {
    return { rawName: name, path: relPath, type: 'directory' };
  }
  if (typeFlag === '' || typeFlag === '0') {
    return { rawName: name, path: relPath, type: 'file' };
  }

  throw tarError(name, 'unsupported member type');
}

function assertTarMemberDoesNotOverlapRejectedPath(
  member: TarMember,
  rejectedPaths: Iterable<string>,
  rootName?: string,
  mode?: number,
): void {
  const memberPaths = [member.path];
  const normalizedRootName = rootName
    ? normalizeTarRelPath(rootName)
    : undefined;
  if (normalizedRootName && member.path === normalizedRootName) {
    memberPaths.push('');
  } else if (
    normalizedRootName &&
    member.path.startsWith(`${normalizedRootName}/`)
  ) {
    memberPaths.push(member.path.slice(normalizedRootName.length + 1));
  }

  for (const rejectedPath of rejectedPaths) {
    for (const memberPath of memberPaths) {
      const isAncestor =
        memberPath === ''
          ? rejectedPath !== ''
          : rejectedPath.startsWith(`${memberPath}/`);
      if (
        member.type === 'directory' &&
        isAncestor &&
        mode !== undefined &&
        (mode & 0o300) !== 0o300
      ) {
        throw tarError(
          member.rawName,
          `archive directory blocks protected path: ${rejectedPath}`,
        );
      }
      if (
        rejectedPath === '' ||
        memberPath === rejectedPath ||
        memberPath.startsWith(`${rejectedPath}/`) ||
        (member.type !== 'directory' && isAncestor)
      ) {
        throw tarError(
          member.rawName,
          `archive member overlaps protected path: ${rejectedPath}`,
        );
      }
    }
  }
}

function validateSymlinkTarget(
  name: string,
  relPath: string,
  linkName: string,
  options: WorkspaceTarValidationOptions,
): void {
  if (options.allowExternalSymlinkTargets !== false) {
    return;
  }
  if (linkName.startsWith('/')) {
    throw tarError(name, `absolute symlink target not allowed: ${linkName}`);
  }

  const parent = parentPath(relPath);
  if (
    normalizePosixPathWithoutRoot(parent ? `${parent}/${linkName}` : linkName)
  ) {
    return;
  }
  throw tarError(name, `symlink target escapes archive root: ${linkName}`);
}

function checkArchiveInputBytes(
  actual: number,
  limits: ResolvedSandboxArchiveLimits | null,
): void {
  const limit = limits?.maxInputBytes;
  if (limit != null && actual > limit) {
    throw archiveResourceLimitError(
      'archive input size exceeds limit',
      limit,
      actual,
    );
  }
}

function checkArchiveMemberCount(
  actual: number,
  member: string,
  limits: ResolvedSandboxArchiveLimits | null,
): void {
  const limit = limits?.maxMembers;
  if (limit != null && actual > limit) {
    throw archiveResourceLimitError(
      'archive member count exceeds limit',
      limit,
      actual,
      member,
    );
  }
}

function checkArchiveExtractedBytes(
  actual: number,
  member: string,
  limits: ResolvedSandboxArchiveLimits | null,
): void {
  const limit = limits?.maxExtractedBytes;
  if (limit != null && actual > limit) {
    throw archiveResourceLimitError(
      'archive extracted size exceeds limit',
      limit,
      actual,
      member,
    );
  }
}

function archiveResourceLimitError(
  reason: string,
  limit: number,
  actual: number,
  member?: string,
): SandboxArchiveError {
  return new SandboxArchiveError(`Workspace ${reason}.`, {
    reason,
    limit,
    actual,
    ...(member !== undefined ? { member } : {}),
  });
}

function safeTarMemberRelPath(name: string): string | null {
  if (name === '' || name === '.' || name === './') {
    return null;
  }
  if (name.startsWith('/')) {
    throw tarError(name, 'absolute path');
  }
  if (/^[A-Za-z]:/u.test(name)) {
    throw tarError(name, 'windows drive path');
  }
  if (name.includes('\\')) {
    throw tarError(name, 'windows path separator');
  }

  const parts = name
    .split('/')
    .filter((part) => part.length > 0 && part !== '.');
  if (parts.length === 0) {
    return null;
  }
  if (parts.includes('..')) {
    throw tarError(name, 'parent traversal');
  }
  return parts.join('/');
}

function shouldSkipTarMember(
  memberName: string,
  options: { skipRelPaths: Iterable<string>; rootName?: string },
): boolean {
  return matchesTarMemberPath(
    memberName,
    options.skipRelPaths,
    options.rootName,
  );
}

function matchesTarMemberPath(
  memberName: string,
  candidates: Iterable<string>,
  rootName?: string,
): boolean {
  const relPath = safeTarMemberRelPath(memberName);
  if (relPath === null) {
    return false;
  }
  const variants = [relPath];
  if (rootName && relPath === rootName) {
    variants.push('');
  } else if (rootName && relPath.startsWith(`${rootName}/`)) {
    variants.push(relPath.slice(rootName.length + 1));
  }

  return variants.some((variant) => matchesNormalizedPath(variant, candidates));
}

function matchesNormalizedPath(
  path: string,
  candidates: Iterable<string>,
): boolean {
  return [...candidates].some((candidate) => {
    const normalized = normalizeTarRelPath(candidate);
    return path === normalized || path.startsWith(`${normalized}/`);
  });
}

function normalizeTarRelPath(path: string): string {
  const normalized = safeTarMemberRelPath(path);
  return normalized ?? '';
}

function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}

function normalizePosixPathWithoutRoot(path: string): string[] | null {
  const normalized: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      if (normalized.length === 0) {
        return null;
      }
      normalized.pop();
      continue;
    }
    normalized.push(part);
  }
  return normalized;
}

type TarPathOverrides = {
  path?: string;
  linkpath?: string;
  gnuLongName?: boolean;
  hasPaxHeader?: boolean;
};

function setTarPathOverride(
  pending: TarPathOverrides,
  key: 'path' | 'linkpath',
  value: string,
): void {
  // Extractors disagree on precedence when multiple records supply a name.
  if (pending[key] !== undefined) {
    throw tarError('<tar>', `multiple tar ${key} overrides`);
  }
  pending[key] = value;
}

function parsePaxPayload(
  payload: Uint8Array,
  headerName: string,
  pending: TarPathOverrides | undefined,
): void {
  // GNU tar replaces the previous per-file header even if this one only has comments.
  if (pending) {
    if (pending.hasPaxHeader) {
      throw tarError(headerName, 'multiple PAX headers for one member');
    }
    pending.hasPaxHeader = true;
  }
  // A leading BOM is part of the keyword or value, including path overrides.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let offset = 0;
  while (offset < payload.byteLength) {
    const space = payload.indexOf(0x20, offset);
    if (space === -1) {
      throw tarError('<pax>', 'invalid PAX record length');
    }
    if (space === offset) {
      throw tarError('<pax>', 'invalid PAX record length');
    }

    let length = 0;
    for (let index = offset; index < space; index += 1) {
      const digit = payload[index] - 0x30;
      if (digit < 0 || digit > 9) {
        throw tarError('<pax>', 'invalid PAX record length');
      }
      length = length * 10 + digit;
      if (!Number.isSafeInteger(length)) {
        throw tarError('<pax>', 'invalid PAX record length');
      }
    }

    const recordEnd = offset + length;
    if (recordEnd > payload.byteLength) {
      throw tarError('<pax>', 'PAX record exceeds payload');
    }
    if (recordEnd < space + 4 || payload[recordEnd - 1] !== 0x0a) {
      throw tarError('<pax>', 'invalid PAX record framing');
    }

    let equals = -1;
    for (let index = space + 1; index < recordEnd - 1; index += 1) {
      if (payload[index] === 0x3d) {
        equals = index;
        break;
      }
    }
    if (equals <= space + 1) {
      throw tarError('<pax>', 'invalid PAX record framing');
    }

    let key: string;
    let value: string;
    try {
      key = decoder.decode(payload.subarray(space + 1, equals));
      value = decoder.decode(payload.subarray(equals + 1, recordEnd - 1));
    } catch {
      throw tarError('<pax>', 'invalid UTF-8 in PAX record');
    }
    if (key.includes('\0') || value.includes('\0')) {
      throw tarError('<pax>', 'NUL byte in PAX record');
    }
    // Some extractors skip additional blanks after the record length.
    if (key.startsWith(' ') || key.startsWith('\t')) {
      throw tarError('<pax>', 'invalid PAX keyword');
    }
    if (key === 'size' || key === 'GNU.sparse.name') {
      throw tarError(headerName, `PAX ${key} override not allowed`);
    }
    if (key.startsWith('GNU.sparse.')) {
      throw tarError(headerName, 'GNU sparse PAX records not allowed');
    }
    if (key === 'path' || key === 'linkpath') {
      if (!pending) {
        throw tarError(headerName, `global PAX ${key} override not allowed`);
      }
      if (payload.byteLength > MAX_PAX_OVERRIDE_HEADER_BYTES) {
        throw tarError(
          headerName,
          `PAX ${key} override exceeds supported header size`,
        );
      }
      setTarPathOverride(pending, key, value);
    }

    offset = recordEnd;
  }
}

function tarOctalDigits(
  header: Uint8Array,
  start: number,
  length: number,
): string | undefined {
  // Check every byte. A NUL can pad the end but cannot precede more digits.
  const text = String.fromCharCode(...header.subarray(start, start + length));
  const value = text.replace(/^ +/u, '');
  return /^([0-7]*)[ \0]*$/u.exec(value)?.[1];
}

function parseTarOctal(
  header: Uint8Array,
  start: number,
  length: number,
  field: 'size' | 'mode' | 'checksum' = 'size',
): number {
  if ((header[start] & 0x80) !== 0) {
    throw tarError('<tar>', `base-256 tar ${field}s are not supported`);
  }
  const digits = tarOctalDigits(header, start, length);
  if (!digits) {
    throw tarError('<tar>', `invalid octal ${field}`);
  }
  return Number.parseInt(digits, 8);
}

function readTarString(
  bytes: Uint8Array,
  start: number,
  length: number,
): string {
  const field = bytes.subarray(start, start + length);
  const nul = field.indexOf(0);
  const content = nul === -1 ? field : field.subarray(0, nul);
  // Only NUL terminates the field. A leading BOM and trailing LF are literal.
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(content);
}

function joinTarName(name: string, prefix: string): string {
  return prefix ? `${prefix}/${name}` : name;
}

function remoteArchivePath(providerName: string): string {
  const suffix = Math.random().toString(16).slice(2);
  const provider = providerName.toLowerCase().replace(/[^a-z0-9]+/gu, '-');
  return `/tmp/openai-agents-${provider}-${Date.now()}-${suffix}.tar`;
}

function tarError(member: string, reason: string): SandboxArchiveError {
  return new SandboxArchiveError(`Unsafe tar member "${member}": ${reason}`, {
    member,
    reason,
  });
}
