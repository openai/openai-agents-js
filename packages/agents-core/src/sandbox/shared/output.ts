import { randomUUID } from '@openai/agents-core/_shims';

const APPROX_BYTES_PER_TOKEN = 4;
const MAX_ACTIVE_PROCESS_OUTPUT_CHARS = 1024 * 1024;

export function appendBoundedOutput(
  output: string,
  droppedChars: number,
  chunk: string,
): { output: string; droppedChars: number } {
  let cut = output.length + chunk.length - MAX_ACTIVE_PROCESS_OUTPUT_CHARS;
  if (cut <= 0) {
    return { output: output + chunk, droppedChars };
  }

  // Check both sides of the cut without joining the entire unbounded chunk.
  const codeUnitAt = (index: number) =>
    index < output.length
      ? output.charCodeAt(index)
      : chunk.charCodeAt(index - output.length);
  const before = codeUnitAt(cut - 1);
  const after = codeUnitAt(cut);
  if (
    before >= 0xd800 &&
    before <= 0xdbff &&
    after >= 0xdc00 &&
    after <= 0xdfff
  ) {
    cut++;
  }

  return {
    output:
      cut >= output.length
        ? chunk.slice(cut - output.length)
        : output.slice(cut) + chunk,
    droppedChars: droppedChars + cut,
  };
}

export function truncateOutput(
  output: string,
  maxOutputTokens?: number,
): { text: string; originalTokenCount?: number } {
  if (maxOutputTokens == null) {
    return { text: output };
  }

  const maxBytes = Math.max(0, maxOutputTokens) * APPROX_BYTES_PER_TOKEN;
  const source = new TextEncoder().encode(output);
  const outputBytes = source.byteLength;
  if (outputBytes <= maxBytes) {
    return { text: output };
  }

  const originalTokenCount = approximateTokenCountFromBytes(outputBytes);
  const totalLines = countLines(output);
  const fullMarker = formatTruncationMarker(originalTokenCount);
  let lineCountPrefix = `Total output lines: ${totalLines}\n\n`;
  let preservedNotice = getPreservedLeadingNotice(output);
  // The ASCII process notice stays separate from the body even if it cannot fit.
  const body = source.subarray(preservedNotice.length);
  const markerBytes = byteLength(fullMarker);

  if (preservedNotice.length > maxBytes) {
    preservedNotice = '';
  }
  if (
    byteLength(lineCountPrefix) + preservedNotice.length + markerBytes >
    maxBytes
  ) {
    lineCountPrefix = '';
  }

  const prefixBytes = byteLength(lineCountPrefix) + preservedNotice.length;
  if (prefixBytes + markerBytes > maxBytes) {
    return {
      text: `${lineCountPrefix}${preservedNotice}${truncateUtf8(
        fullMarker,
        maxBytes - prefixBytes,
      )}`,
      originalTokenCount,
    };
  }

  const bodyBudget = maxBytes - prefixBytes - markerBytes;
  const truncatedBody = truncateWithByteBudget(body, bodyBudget);
  const retainedBytes = preservedNotice.length + truncatedBody.retainedBytes;
  const marker = formatTruncationMarker(
    approximateTokenCountFromBytes(outputBytes - retainedBytes),
  );

  return {
    text: `${lineCountPrefix}${preservedNotice}${truncatedBody.prefix}${marker}${truncatedBody.suffix}`,
    originalTokenCount,
  };
}

export function formatExecResponse(args: {
  output: string;
  wallTimeSeconds: number;
  sessionId?: number;
  exitCode?: number | null;
  originalTokenCount?: number;
}): string {
  const lines = [
    `Chunk ID: ${randomUUID().replace(/-/g, '').slice(0, 6)}`,
    `Wall time: ${args.wallTimeSeconds.toFixed(4)} seconds`,
  ];

  if (typeof args.sessionId === 'number') {
    lines.push(`Process running with session ID ${args.sessionId}`);
  } else if (typeof args.exitCode === 'number') {
    lines.push(`Process exited with code ${args.exitCode}`);
  }

  if (typeof args.originalTokenCount === 'number') {
    lines.push(`Original token count: ${args.originalTokenCount}`);
  }

  lines.push('Output:');
  lines.push(args.output);
  return lines.join('\n');
}

export function elapsedSeconds(start: number): number {
  return (Date.now() - start) / 1000;
}

function truncateWithByteBudget(
  bytes: Uint8Array,
  maxBytes: number,
): { prefix: string; suffix: string; retainedBytes: number } {
  const leftBudget = Math.floor(maxBytes / 2);
  const rightBudget = maxBytes - leftBudget;
  const totalBytes = bytes.byteLength;

  // Move each cut toward the retained end past UTF-8 continuation bytes.
  let prefixEnd = Math.min(leftBudget, totalBytes);
  while (prefixEnd < totalBytes && (bytes[prefixEnd] & 0xc0) === 0x80) {
    prefixEnd--;
  }
  let suffixStart = Math.max(prefixEnd, Math.ceil(totalBytes - rightBudget));
  while (suffixStart < totalBytes && (bytes[suffixStart] & 0xc0) === 0x80) {
    suffixStart++;
  }

  const decoder = new TextDecoder();
  return {
    prefix: decoder.decode(bytes.subarray(0, prefixEnd)),
    suffix: decoder.decode(bytes.subarray(suffixStart)),
    retainedBytes: prefixEnd + totalBytes - suffixStart,
  };
}

function formatTruncationMarker(tokens: number): string {
  return `...${tokens} tokens truncated...`;
}

function truncateUtf8(output: string, maxBytes: number): string {
  let byteIndex = 0;
  let stringIndex = 0;
  for (const character of output) {
    const characterBytes = byteLength(character);
    if (byteIndex + characterBytes > maxBytes) {
      break;
    }
    byteIndex += characterBytes;
    stringIndex += character.length;
  }
  return output.slice(0, stringIndex);
}

function getPreservedLeadingNotice(output: string): string {
  const match = output.match(
    /^\[\.\.\.\d+ characters truncated from process output\.\.\.\]\n/u,
  );
  return match?.[0] ?? '';
}

function countLines(output: string): number {
  const lines = output.split(/\r\n|\r|\n/);
  return lines.at(-1) === '' ? lines.length - 1 : lines.length;
}

function byteLength(output: string): number {
  return new TextEncoder().encode(output).byteLength;
}

function approximateTokenCountFromBytes(bytes: number): number {
  if (bytes <= 0) {
    return 0;
  }
  return Math.ceil(bytes / APPROX_BYTES_PER_TOKEN);
}
