/**
 * Bring an encoded picture under its byte cap.
 *
 * A thumbnail (an image's, a video's first frame) and an avatar have caps that
 * are FACTS shared with the server (`THUMBNAIL_MAX_BYTES`, `AVATAR_MAX_BYTES`,
 * wireSizes.json): the server refuses a stored thumbnail past its cap, sealed.
 * So the encoder, not the server, is where a picture is made to fit: the first
 * encoding (what the encoder produced, at its own settings) is kept when it is
 * within the cap; otherwise it is encoded again from its source, first at lower
 * quality, then smaller, until one is within it. None within it, down to the
 * smallest size this allows, is `MediaOverCapError` by name — never a picture
 * sent past the cap, and never a silent drop.
 *
 * The ladder is a fact of this file; the encoding and the measuring are the
 * caller's (expo-image-manipulator and the file system), so this runs without
 * a device. Every encoding it does not keep is discarded: it is plaintext.
 */

export type CappedMediaKind = "thumbnail" | "avatar";

/** One encoding: a file, its pixel size, and its length in bytes. */
export interface Encoded {
  uri: string;
  width: number;
  height: number;
}

/** What to encode the source at: JPEG quality (0-1) and the pixel size. */
export interface EncodeStep {
  quality: number;
  width: number;
  height: number;
}

/** No step of the ladder brought the picture within its cap. */
export class MediaOverCapError extends Error {
  readonly kind: CappedMediaKind;
  readonly capBytes: number;
  /** The smallest encoding reached, in bytes. */
  readonly smallestBytes: number;
  constructor(kind: CappedMediaKind, capBytes: number, smallestBytes: number) {
    super(`the ${kind} is ${smallestBytes} bytes at its smallest, over its cap of ${capBytes}`);
    this.name = "MediaOverCapError";
    this.kind = kind;
    this.capBytes = capBytes;
    this.smallestBytes = smallestBytes;
  }
}

/** The qualities tried at the first encoding's size, in order. */
export const REENCODE_QUALITIES = [0.6, 0.5, 0.4] as const;
/** Then the size, each step this fraction of the one before, at this quality. */
export const REENCODE_SCALE = 0.75;
export const REENCODE_SCALED_QUALITY = 0.5;
/** The shortest long side a picture is scaled to, per kind. */
export const REENCODE_FLOOR_PX: Record<CappedMediaKind, number> = {
  // A bubble draws a thumbnail at about 250 points; smaller is not a thumbnail.
  thumbnail: 160,
  avatar: 256,
};

/**
 * The steps tried after the first encoding, for a picture of `width` x
 * `height`: the qualities at that size, then smaller at one quality, while the
 * long side stays at or above the kind's floor.
 */
export function reencodeLadder(kind: CappedMediaKind, width: number, height: number): EncodeStep[] {
  const steps: EncodeStep[] = REENCODE_QUALITIES.map(quality => ({ quality, width, height }));
  const floor = REENCODE_FLOOR_PX[kind];
  const long = Math.max(width, height);
  for (let scale = REENCODE_SCALE; Math.round(long * scale) >= floor; scale *= REENCODE_SCALE) {
    steps.push({
      quality: REENCODE_SCALED_QUALITY,
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
    });
  }
  return steps;
}

export interface EncodeUnderCapDeps {
  /** Encode the source at a step. */
  reencode: (step: EncodeStep) => Promise<Encoded>;
  /** The length of a file in bytes; throws when it cannot be measured. */
  sizeOf: (uri: string) => Promise<number>;
  /** Delete an encoding that is not kept. */
  discard: (uri: string) => Promise<void>;
}

/**
 * `first` if it is within `capBytes`, else the first step of the ladder that
 * is. Returns the encoding kept and its length.
 *
 * `first` stays the caller's, kept or not: it may be the very file the steps
 * encode from (a video's frame), so this never deletes it. Every encoding a
 * step made and this does not return is discarded, a failed measurement's too.
 */
export async function encodeUnderCap(
  kind: CappedMediaKind,
  capBytes: number,
  first: Encoded,
  deps: EncodeUnderCapDeps,
): Promise<Encoded & { bytes: number }> {
  const firstBytes = await deps.sizeOf(first.uri);
  if (firstBytes <= capBytes) return { ...first, bytes: firstBytes };
  let smallest = firstBytes;
  for (const step of reencodeLadder(kind, first.width, first.height)) {
    const next = await deps.reencode(step);
    let bytes: number;
    try {
      bytes = await deps.sizeOf(next.uri);
    } catch (err) {
      await deps.discard(next.uri);
      throw err;
    }
    if (bytes <= capBytes) return { ...next, bytes };
    smallest = Math.min(smallest, bytes);
    await deps.discard(next.uri);
  }
  throw new MediaOverCapError(kind, capBytes, smallest);
}
