import { sniffInlineImageMediaType } from '../sandbox/shared/media';
import { decodeBase64ToUint8Array, encodeUint8ArrayToBase64 } from './base64';

export function getInlineMediaType(
  value: Record<string, unknown>,
): string | undefined {
  if (typeof value.mediaType === 'string' && value.mediaType.length > 0) {
    return value.mediaType;
  }
  if (typeof value.mimeType === 'string' && value.mimeType.length > 0) {
    return value.mimeType;
  }
  return undefined;
}

export function formatInlineData(
  data: string | Uint8Array,
  mediaType?: string,
): string {
  if (typeof data === 'string' && data.startsWith('data:')) {
    return data;
  }
  const base64 =
    typeof data === 'string' ? data : encodeUint8ArrayToBase64(data);
  return mediaType ? `data:${mediaType};base64,${base64}` : base64;
}

/** Format standalone Base64 image data without decoding the entire image. */
export function formatBase64Image(image: string): string {
  // WebP needs twelve bytes. Check the prefix before scanning the rest.
  const prefix = image.slice(0, 16);
  if (image.length % 4 !== 0 || !/^[A-Za-z0-9+/]{16}$/.test(prefix)) {
    return image;
  }
  const type = sniffInlineImageMediaType(decodeBase64ToUint8Array(prefix));
  return type && /^[A-Za-z0-9+/]+={0,2}$/.test(image)
    ? formatInlineData(image, type)
    : image;
}
