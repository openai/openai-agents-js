import { randomUUID, skillHost } from '@openai/agents-core/_shims';
type OpenAI = import('openai/index.mjs').OpenAI | import('openai').OpenAI;
import { UserError } from '../errors';
import {
  attachment,
  decode,
  digest,
  fingerprint,
  type Files,
  MAX_BYTES,
  MAX_FILES,
  pathParts,
  readResponse,
} from './files';

export type ArchiveOptions = {
  subpath?: string;
  expectedSha256?: string;
  revision?: string;
  origin?: string;
};
export type GitOptions = {
  ref: string;
  subpath?: string;
  signal?: AbortSignal;
};

function validateTree(files: Files) {
  const seen = new Map<string, string>();
  let remaining = MAX_BYTES;
  if (files.size > MAX_FILES) throw new UserError('Too many package files.');
  for (const [name, data] of files) {
    const parts = pathParts(name.replace(/\/$/, ''));
    remaining -= data.length;
    if (remaining < 0) throw new UserError('Package exceeds 16 MiB.');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const key = prefix.normalize('NFC').toUpperCase();
      const full = prefix + (i < parts.length || name.endsWith('/') ? '/' : '');
      if (seen.has(key) && seen.get(key) !== full)
        throw new UserError('Conflicting package paths.');
      seen.set(key, full);
    }
  }
  return files;
}

export async function unzip(
  input: string | Uint8Array,
  marker: string,
  options: ArchiveOptions,
) {
  if (typeof input !== 'string' && input.byteLength > MAX_BYTES)
    throw new UserError('Invalid ZIP size.');
  const bytes =
    typeof input === 'string'
      ? await (await skillHost()).readFile(input)
      : new Uint8Array(input);
  if (
    bytes.length > MAX_BYTES ||
    (options.expectedSha256 !== undefined &&
      digest(bytes) !== options.expectedSha256)
  )
    throw new UserError('Invalid ZIP size or digest.');
  const { ZipReader, Uint8ArrayReader } = await import('@zip.js/zip.js');
  const zip = new ZipReader(new Uint8ArrayReader(bytes), {
    useWebWorkers: false,
  });
  const files: Files = new Map();
  let remaining = MAX_BYTES;
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      const name = entry.filename;
      const type = (entry.externalFileAttributes >>> 16) & 0xf000;
      if (
        files.has(name) ||
        files.size >= MAX_FILES ||
        entry.encrypted ||
        ![0, 8].includes(entry.compressionMethod) ||
        (type && type !== (entry.directory ? 0x4000 : 0x8000)) ||
        entry.uncompressedSize > remaining ||
        (entry.directory && entry.uncompressedSize)
      )
        throw new Error();
      const data = new Uint8Array(entry.uncompressedSize);
      remaining -= data.length;
      if (!entry.directory) {
        let written = 0;
        await entry.getData(
          new WritableStream<Uint8Array>({
            write(chunk) {
              data.set(chunk, written);
              written += chunk.length;
            },
          }),
          { checkSignature: true, checkOverlappingEntry: true },
        );
        if (written !== data.length) throw new Error();
      }
      files.set(name, data);
    }
    validateTree(files);
  } catch {
    throw new UserError('Invalid ZIP package.');
  } finally {
    await zip.close();
  }
  let root = options.subpath ? pathParts(options.subpath).join('/') + '/' : '';
  const roots = new Set([...files.keys()].map((k) => k.split('/')[0]));
  if (!root && !files.has(marker) && roots.size === 1)
    root = [...roots][0] + '/';
  if (!files.has(root + marker))
    throw new UserError('Missing root ' + marker + '.');
  return {
    files: new Map(
      [...files]
        .filter(([n]) => n.startsWith(root) && n !== root)
        .map(([n, d]) => [n.slice(root.length), d]),
    ),
    origin: fingerprint('zip', options.origin, root),
  };
}

// Bound tree and Base64 blob responses before parsing, independently of decoded package bytes.
const MAX_GITHUB_OBJECT_BYTES = 2 * 1024 * 1024;

function decodeBlob(content: string, remaining: number) {
  // GitHub wraps Base64 lines. Count only payload symbols before allocating decoded bytes.
  if (content.length * 3 > remaining * 4) {
    const symbols = content.replace(/[\t\n\f\r =]/g, '').length;
    if (Math.floor((symbols * 3) / 4) > remaining) throw new Error();
  }
  const binary = atob(content);
  // Avoid collecting the string iterator into a temporary array of individual characters.
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type GitAdapter = {
  origin?: string;
  resolve: (ref: string, signal?: AbortSignal) => Promise<string>;
  fetch: (
    commit: string,
    subpath: string,
    signal?: AbortSignal,
    resources?: boolean,
  ) => Promise<Uint8Array | Files>;
};
function objectId(id: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))
    throw new UserError('Expected a Git object ID.');
  return id;
}

/** An application-owned Git adapter. Use a stable origin to restore on another worker. */
export class GitSource {
  readonly origin: string;
  readonly #adapter: GitAdapter;

  constructor(adapter: GitAdapter) {
    this.#adapter = adapter;
    this.origin = adapter.origin || randomUUID();
  }
  static github(
    repo: string,
    {
      baseURL = 'https://api.github.com',
      fetch: request = globalThis.fetch,
    }: { baseURL?: string; fetch?: typeof fetch } = {},
  ) {
    const url = new URL(baseURL);
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      pathParts(repo).length !== 2 ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    )
      throw new UserError('Expected an HTTPS GitHub API and owner/repository.');
    const base = url.href.replace(/\/$/, '') + '/repos/' + repo + '/';
    async function get(path: string, signal?: AbortSignal, maxBytes?: number) {
      return JSON.parse(
        decode(
          await readResponse(
            await request(base + path, {
              redirect: 'error',
              signal: signal ?? AbortSignal.timeout(30000),
            }),
            maxBytes,
          ),
        ),
      );
    }
    return new GitSource({
      origin: fingerprint(base),
      resolve: async (ref, signal) =>
        (await get('commits/' + encodeURIComponent(ref), signal)).sha,
      fetch: async (sha, path, signal, resources) => {
        const commit = await get('git/commits/' + sha, signal);
        if (commit.sha !== sha) throw new Error();
        let tree = objectId(commit.tree.sha);
        type Row = {
          path: string;
          type: string;
          sha: string;
          mode: string;
          size?: number;
        };
        async function entries(recursive = false): Promise<Row[]> {
          const result = await get(
            'git/trees/' + tree + (recursive ? '?recursive=1' : ''),
            signal,
            MAX_GITHUB_OBJECT_BYTES,
          );
          if (result.sha !== tree || result.truncated !== false)
            throw new Error();
          return result.tree;
        }
        if (path)
          for (const part of pathParts(path)) {
            const child = (await entries()).find(
              (e) => e.path === part && e.type === 'tree',
            );
            if (!child) throw new Error();
            tree = objectId(child.sha);
          }
        const rows = await entries(true);
        if (rows.length > MAX_FILES) throw new Error();
        const files: Files = new Map();
        let remaining = MAX_BYTES;
        for (const row of rows) {
          const name = row.path;
          pathParts(name);
          if (/^skills\/[^/]+$/.test(name) && row.type === 'blob') {
            files.set(name, new Uint8Array());
            continue;
          }
          if (row.type === 'tree') {
            files.set(name + '/', new Uint8Array());
            continue;
          }
          if (
            row.type !== 'blob' ||
            !['100644', '100755'].includes(row.mode) ||
            files.has(name)
          )
            throw new Error();
          if (
            !/^(skills|SKILL\.md|plugin\.json|mcp\.json|hooks\.json|skills\/[^/]+\/SKILL\.md)$/.test(
              name,
            ) &&
            !(
              resources && attachment.test(name.replace(/^skills\/[^/]+\//, ''))
            )
          )
            continue;
          // Skip the request when even the unwrapped Base64 cannot fit.
          if (
            row.size !== undefined &&
            (row.size > remaining ||
              4 * Math.ceil(row.size / 3) > MAX_GITHUB_OBJECT_BYTES)
          )
            throw new Error();
          const blob = await get(
            'git/blobs/' + objectId(row.sha),
            signal,
            MAX_GITHUB_OBJECT_BYTES,
          );
          if (
            blob.sha !== row.sha ||
            blob.encoding !== 'base64' ||
            typeof blob.content !== 'string'
          )
            throw new Error();
          const data = decodeBlob(blob.content, remaining);
          remaining -= data.length;
          files.set(name, data);
        }
        return files;
      },
    });
  }
  /** @internal */
  async load(
    marker: string,
    { ref, subpath = '', signal }: GitOptions,
    resources: boolean,
  ) {
    if (subpath) pathParts(subpath);
    try {
      if (!ref || ref === '.' || ref === '..') throw new Error();
      signal?.throwIfAborted();
      const revision = objectId(await this.#adapter.resolve(ref, signal));
      signal?.throwIfAborted();
      if (
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref) &&
        revision !== ref.toLowerCase()
      )
        throw new Error();
      const result = await this.#adapter.fetch(
        revision,
        subpath,
        signal,
        resources,
      );
      const files =
        result instanceof Uint8Array
          ? (await unzip(result, marker, {})).files
          : new Map(
              [...validateTree(result)].map(([path, bytes]) => [
                path,
                new Uint8Array(bytes),
              ]),
            );
      signal?.throwIfAborted();
      return {
        files,
        revision,
        origin: fingerprint('git', this.origin, subpath),
      };
    } catch {
      signal?.throwIfAborted();
      throw new UserError('Could not fetch the pinned Git package.');
    }
  }
}

export type OpenAISkillOptions = {
  client?: OpenAI;
  version?: string;
  signal?: AbortSignal;
};
let defaultClient: (() => OpenAI | undefined) | undefined;
export function setSkillClientProvider(provider: () => OpenAI | undefined) {
  defaultClient = provider;
}

export async function openaiSkill(
  id: string,
  { client, version = 'default', signal }: OpenAISkillOptions,
) {
  try {
    if (!id.trim()) throw new Error();
    const api =
      client ?? defaultClient?.() ?? new (await import('openai')).default();
    const account = () =>
      fingerprint(api.baseURL, api.organization, api.project);
    const original = account();
    if (version === 'default' || version === 'latest') {
      const root = await api.skills.retrieve(id, { signal });
      if (root.id !== id || account() !== original) throw new Error();
      version =
        version === 'latest' ? root.latest_version : root.default_version;
    }
    if (!/^\d+$/.test(version)) throw new Error();
    const meta = await api.skills.versions.retrieve(
      version,
      { skill_id: id },
      { signal },
    );
    if (
      meta.skill_id !== id ||
      meta.version !== version ||
      account() !== original
    )
      throw new Error();
    const data = await readResponse(
      await api.skills.versions.content.retrieve(
        version,
        { skill_id: id },
        { signal },
      ),
    );
    if (account() !== original) throw new Error();
    const source = await unzip(data, 'SKILL.md', {
      origin: fingerprint('openai', original, id),
    });
    signal?.throwIfAborted();
    if (account() !== original) throw new Error();
    return { ...source, revision: version, meta };
  } catch {
    signal?.throwIfAborted();
    throw new UserError('Could not load the pinned OpenAI skill.');
  }
}
