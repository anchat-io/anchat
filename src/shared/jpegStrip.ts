/**
 * A JPEG with every metadata segment taken out: what a
 * report's screenshot is sent as.
 *
 * The phone re-encodes each screenshot first (longest side 1600 px, quality
 * about 0.7, `prepareScreenshot`), which already drops what the original held;
 * this is the guarantee on the bytes that are sealed, whatever the platform's
 * encoder writes: every APPn segment (EXIF, GPS, XMP, ICC, the camera makers'
 * own, JFIF) and every comment (COM) is removed, and the image data is left as
 * it is. Anything that is not a well-formed JPEG is refused by name, never sent
 * as it came.
 */

export class NotAJpegError extends Error {
  readonly code = "NOT_A_JPEG";
  constructor(why: string) {
    super(`not a JPEG: ${why}`);
    this.name = "NotAJpegError";
  }
}

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const COM = 0xfe;

/** An APPn (0xE0-0xEF) or a comment: metadata, never pixels. */
export const isMetadataMarker = (m: number): boolean => (m >= 0xe0 && m <= 0xef) || m === COM;

export function stripJpegMetadata(input: Uint8Array): Uint8Array {
  if (input.length < 4 || input[0] !== 0xff || input[1] !== SOI) throw new NotAJpegError("no SOI");
  const out: Uint8Array[] = [input.subarray(0, 2)];
  let i = 2;
  for (;;) {
    if (i + 4 > input.length) throw new NotAJpegError("a segment runs past the end");
    if (input[i] !== 0xff) throw new NotAJpegError(`no marker at ${i}`);
    // Fill bytes (0xFF repeated) before a marker.
    let m = input[i + 1];
    while (m === 0xff && i + 2 < input.length) {
      i++;
      m = input[i + 1];
    }
    if (m === EOI) {
      out.push(input.subarray(i, i + 2));
      break;
    }
    const len = (input[i + 2] << 8) | input[i + 3];
    if (len < 2 || i + 2 + len > input.length) throw new NotAJpegError(`a segment of ${len} bytes`);
    if (m === SOS) {
      // The scan and everything after it is image data, up to and with EOI.
      out.push(input.subarray(i));
      break;
    }
    if (!isMetadataMarker(m)) out.push(input.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  const size = out.reduce((n, b) => n + b.length, 0);
  const result = new Uint8Array(size);
  let at = 0;
  for (const b of out) {
    result.set(b, at);
    at += b.length;
  }
  return result;
}

/** The metadata markers left in a JPEG before its scan (for the spec, and a check before sealing). */
export function metadataMarkersOf(input: Uint8Array): number[] {
  const found: number[] = [];
  let i = 2;
  while (i + 4 <= input.length && input[i] === 0xff) {
    const m = input[i + 1];
    if (m === SOS || m === EOI) break;
    if (isMetadataMarker(m)) found.push(m);
    i += 2 + ((input[i + 2] << 8) | input[i + 3]);
  }
  return found;
}
