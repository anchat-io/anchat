/**
 * What the status slot of an outgoing message draws, and the slot's one size.
 * Pure: the component draws it, the spec holds it.
 *
 * The slot used to size itself to what it held: the clock alone was `size`
 * square, the clock in its upload ring `size + 6` square (the clock shrunk to
 * `size - 2` inside it), a single check `size` wide and a double check
 * `2 * size - 6`. Every change between them — the first file starting, the last
 * one stored, a collage's ring appearing — grew or shrank the slot and moved the
 * time beside it. Now every mark is drawn inside one box whose size depends on
 * `size` alone, and the ring is `size` across whatever the progress.
 */
import type { UploadPhase } from "@/shared/uploadProgress";

export type MessageReceiptStatus =
  "SENDING" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "PARKED" | "SUSPENDED";

/** How far the second check of a double check overlaps the first. */
export const DOUBLE_CHECK_OVERLAP = 6;

export interface StatusSlot {
  width: number;
  height: number;
  /** The upload ring's outer diameter: the slot's height, never the progress. */
  ring: number;
}

/** The slot, wide enough for the widest mark (the double check), for every state. */
export function statusSlotOf(size: number): StatusSlot {
  return { width: 2 * size - DOUBLE_CHECK_OVERLAP, height: size, ring: size };
}

export type StatusMark =
  | { kind: "upload-ring"; progress: number; label: string }
  | { kind: "upload-spinner"; label: string }
  | { kind: "clock"; label: string }
  | { kind: "parked"; label: string }
  | { kind: "suspended"; label: string }
  | { kind: "failed"; label: string }
  | { kind: "check"; label: string }
  | { kind: "double-check"; read: boolean; label: string };

/**
 * The status decides first: a parked or refused message keeps its own mark
 * whatever its files say. Only a message on its way (SENDING) shows its upload:
 * a ring while its files go up, the clock once they are stored and the send is
 * queued.
 */
export function statusMarkOf(status: MessageReceiptStatus, upload: UploadPhase): StatusMark {
  switch (status) {
    case "SENDING":
      if (upload.kind === "known") {
        return {
          kind: "upload-ring",
          progress: upload.progress,
          label: `Uploading ${Math.round(upload.progress * 100)}%`,
        };
      }
      if (upload.kind === "unknown") return { kind: "upload-spinner", label: "Uploading" };
      return { kind: "clock", label: "Sending" };
    case "PARKED":
      return { kind: "parked", label: "Waiting to send" };
    case "SUSPENDED":
      return { kind: "suspended", label: "Not sent — your account is suspended" };
    case "FAILED":
      return { kind: "failed", label: "Not sent" };
    case "SENT":
      return { kind: "check", label: "Sent" };
    case "DELIVERED":
      return { kind: "double-check", read: false, label: "Delivered" };
    case "READ":
      return { kind: "double-check", read: true, label: "Read" };
  }
}

/**
 * A read message's double check on the own bubble (#0081FF): a light teal, bright
 * enough to stand out on the blue (the theme's #00ced1 did not).
 */
export const READ_TICK_ON_OWN_BUBBLE = "#7CFFF2";
