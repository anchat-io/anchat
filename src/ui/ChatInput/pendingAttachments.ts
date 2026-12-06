/**
 * What a composer's pending attachment IS, built in one place.
 *
 * The attachment picker (library, camera, document) and the share sheet
 * both end in a `PendingAttachment` in the composer, and everything after that —
 * the strip, the seal at the tap, the queued upload — reads that one shape. Two
 * builders would be two ideas of what an IMAGE, a VIDEO and a FILE is: the type
 * mapping, the default mime types and the id prefixes live here, and the picker
 * and the share are two callers of the same functions.
 *
 * No React Native import: the share's routing is held to this by a spec.
 */

import { WIRE_MESSAGE_MAX_ATTACHMENTS } from "@/data/crypto/v2/wireSizes.gen";
import type { PendingAttachment } from "./MultiAttachmentPreview";

/**
 * Max attachments per message — the bound the message ceiling counts.
 * FIVE; why not more or fewer is in `useAttachmentPicker`.
 */
export const MAX_PENDING_ATTACHMENTS = WIRE_MESSAGE_MAX_ATTACHMENTS;

type PendingKind = "img" | "vid" | "file";

function newPendingId(kind: PendingKind): string {
  return `${kind}_${Date.now()}_${Math.random().toString(36).substring(7)}`;
}

/** A photo or a video from the library, the camera or the share sheet. */
export function pendingFromMedia(input: {
  uri: string;
  isVideo: boolean;
  mimeType: string | null | undefined;
  size: number;
  width?: number | null;
  height?: number | null;
  /** Milliseconds. */
  duration?: number | null;
}): PendingAttachment {
  const { isVideo } = input;
  return {
    id: newPendingId(isVideo ? "vid" : "img"),
    uri: input.uri,
    type: isVideo ? "VIDEO" : "IMAGE",
    mimeType: input.mimeType || (isVideo ? "video/mp4" : "image/jpeg"),
    size: input.size,
    width: input.width ?? undefined,
    height: input.height ?? undefined,
    duration: isVideo && input.duration ? input.duration : undefined,
  };
}

/** Any other file: a document from the picker, a PDF from the share sheet. */
export function pendingFromFile(input: {
  uri: string;
  mimeType: string | null | undefined;
  size: number;
  name: string | null | undefined;
}): PendingAttachment {
  return {
    id: newPendingId("file"),
    uri: input.uri,
    type: "FILE",
    mimeType: input.mimeType || "application/octet-stream",
    size: input.size,
    name: input.name ?? undefined,
  };
}

/**
 * How many of the files shared into a chat the composer's strip can take: the strip holds `MAX_PENDING_ATTACHMENTS` in all, and what is
 * already in it counts. Whatever does not fit is `refused` — the caller deletes
 * it and says so, never drops it silently. A composer that takes no attachments
 * (`blocked`: a blocked chat) takes none and refuses every one.
 */
export function fitSharedAttachments(input: {
  shared: readonly PendingAttachment[];
  alreadyPending: number;
  blocked: boolean;
}): { fitting: PendingAttachment[]; refused: PendingAttachment[]; blocked: boolean } {
  if (input.blocked) return { fitting: [], refused: [...input.shared], blocked: true };
  const room = Math.max(MAX_PENDING_ATTACHMENTS - input.alreadyPending, 0);
  return {
    fitting: input.shared.slice(0, room),
    refused: input.shared.slice(room),
    blocked: false,
  };
}
