import { UserError } from '../errors';
import { sha256 } from '../utils/sha256';

export type RunInputMessage = Readonly<{
  id: string;
  sequence: number;
  kind: 'input' | 'steer';
  text: string;
}>;

export type RunInputRecovery = {
  generation: number;
  revision: string;
  active: boolean;
  pending: RunInputMessage[];
  applying: RunInputMessage[];
  interrupted: RunInputMessage[];
};

export const encode = (value: string) => new TextEncoder().encode(value);
export const decode = (value: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
export function validId(id: string) {
  return (
    !!id &&
    id.length <= 128 &&
    encode(id).length <= 128 &&
    decode(encode(id)) === id
  );
}
export function digest(kind: RunInputMessage['kind'], text: string) {
  return sha256(kind + ':' + text);
}
export function checkCapacity(count: number, bytes: number, text: string) {
  if (typeof text !== 'string')
    throw new TypeError('Live input must be a string.');
  if (count >= 64 || text.length > 65536 || bytes + encode(text).length > 65536)
    throw new UserError(
      'Live input is limited to 64 messages and 64 KiB of UTF-8 text.',
    );
}
