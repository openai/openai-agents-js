import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { UserError } from '../errors';

export type Files = Map<string, Uint8Array>;
export const MAX_BYTES = 16 * 1024 * 1024;
export const MAX_FILES = 1024;
// JSON parsing can expand a compact manifest well beyond its encoded size.
export const MAX_PLUGIN_MANIFEST_BYTES = 64 * 1024;
export const attachment = /^(?:assets|references|scripts)\//;

// Package storage and text sent to the model have different limits.
export function skillTextBytes(text: string, used = 0) {
  const limit = 64 * 1024;
  if (text.length <= limit - used) {
    const total = used + new TextEncoder().encode(text).byteLength;
    if (total <= limit) return total;
  }
  throw new UserError(
    'Skill document or catalog exceeds 64 KiB. Move details into resources or register fewer skills.',
  );
}

export function digest(data: Uint8Array | string) {
  return bytesToHex(
    sha256(typeof data === 'string' ? new TextEncoder().encode(data) : data),
  );
}

export function fingerprint(...parts: unknown[]) {
  return digest(JSON.stringify(parts));
}

export function pathParts(path: string) {
  const parts = path.split('/');
  if (
    path.length > 1024 ||
    parts.length > 64 ||
    /[\\:]/.test(path) ||
    Array.from(path).some((c) => c.charCodeAt(0) < 32) ||
    parts.some((part) => !part || /[. ]$/.test(part))
  ) {
    throw new UserError('Invalid relative package path.');
  }
  return parts;
}

export function decode(data?: Uint8Array) {
  if (data) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      /* Avoid retaining package bytes in errors. */
    }
  }
  throw new UserError('Expected a UTF-8 package document.');
}

const PAGE_SIZE = 4096;
type TextIndex = { pages: number[]; length: number };
// Snapshot bytes are private and immutable. Keep only one byte offset per page.
const indexes = new WeakMap<Uint8Array, TextIndex | null>();

export function resourceIndex(path: string, data?: Uint8Array) {
  if (
    !data ||
    !/\.(txt|md|csv|tsv|json|ya?ml|toml|xml|html|sql|py|sh|[cm]?js|ts|css|jinja2?|tmpl)$/i.test(
      path,
    )
  )
    return;
  if (!indexes.has(data)) indexes.set(data, indexText(data));
  return indexes.get(data) ?? undefined;
}

function indexText(data: Uint8Array): TextIndex | null {
  if (data.includes(0)) return null;
  // Reject an invalid suffix even if only the first page was requested.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunk = 16 * 1024;
  try {
    for (let i = 0; i < data.length; i += chunk)
      decoder.decode(data.subarray(i, i + chunk), { stream: true });
    decoder.decode();
  } catch {
    return null;
  }
  const pages: number[] = [];
  let length = 0;
  const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
  for (let i = bom ? 3 : 0; i < data.length; i++) {
    // Only leading bytes start code points in validated UTF-8.
    if ((data[i] & 0xc0) === 0x80) continue;
    if (length % PAGE_SIZE === 0) pages.push(i);
    length++;
  }
  return { pages, length };
}

function byteOffset(data: Uint8Array, index: TextIndex, offset: number) {
  if (offset >= index.length) return data.length;
  let i = index.pages[Math.floor(offset / PAGE_SIZE)];
  for (let n = offset % PAGE_SIZE; n > 0; n--) {
    i++;
    while ((data[i] & 0xc0) === 0x80) i++;
  }
  return i;
}

export function resourcePage(files: Files, path: string, offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0) return 'Invalid offset.';
  if (!path) {
    const names = [...files.keys()]
      .filter((key) => resourceIndex(key, files.get(key)) !== undefined)
      .sort();
    return JSON.stringify({
      paths: names.slice(offset, offset + 8),
      next_offset: offset + 8 < names.length ? offset + 8 : null,
    });
  }
  const data = files.get(path);
  const index = resourceIndex(path, data);
  if (!data || !index) return 'Resource unavailable.';
  const end = offset + PAGE_SIZE;
  const page = data.subarray(
    byteOffset(data, index, offset),
    byteOffset(data, index, end),
  );
  return JSON.stringify({
    text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(page),
    next_offset: end < index.length ? end : null,
  });
}

export async function readResponse(response: Response, maxBytes = MAX_BYTES) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new UserError('Package request failed.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes)
        throw new UserError('Package response exceeds the size limit.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data;
}
