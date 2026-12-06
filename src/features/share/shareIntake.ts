/**
 * What a share into the app is, and when it may be shown. Pure: no
 * React Native, no file system — the routing is decided here and held by a spec.
 *
 * The share sheet hands the app something at any moment: a cold start from
 * another app, a warm return, with the app locked, signed out, or between
 * sessions. What it hands is a PAYLOAD (files, or text), and the app owes the
 * person one thing: show the "Share to…" picker once the app is theirs to show
 * (App Lock passed, an account live and serving), and send nothing without their
 * tap. Until then the payload is HELD, not shown and not dropped.
 */

import type { ShareIntent } from "expo-share-intent";
import { sharedTextOf } from "@/shared/sharedText";

/** One shared file, as the module reports it (both platforms, one shape). */
export interface SharedFile {
  /** `file://` path (iOS: the App Group container; Android: the app's copy), or a `content://` URI. */
  path: string;
  fileName: string | null;
  mimeType: string | null;
  /** Bytes as the sender reported them; the file's real size is read after staging. */
  size: number | null;
  width: number | null;
  height: number | null;
  /** Milliseconds. */
  duration: number | null;
}

/** What arrived, as the app tells the facts apart. */
export type ReceivedShare =
  | { kind: "files"; files: SharedFile[]; text: string | null }
  /** A link or text: it goes into the chosen chat's composer, unsent (`sharedTextOf`). */
  | { kind: "text"; text: string }
  /** Something arrived that holds nothing readable: said, never an empty picker. */
  | { kind: "empty" };

/**
 * The module's payload, or null when nothing is held. Three facts, three
 * kinds: a file list with files, text or a link, and an arrival with neither
 * (text that is only blank is the third).
 *
 * Files and text can arrive together (Android: a caption in `EXTRA_TEXT` beside
 * the stream): the vendor patch of expo-share-intent keeps both. iOS's extension
 * reports one kind per share, so there it is one or the other.
 */
export function receivedShareOf(intent: ShareIntent): ReceivedShare | null {
  const files = intent.files;
  if (files && files.length > 0) {
    return {
      kind: "files",
      // A caption shared WITH the files (vendor patch of expo-share-intent): it
      // goes to the composer beside them, unsent.
      text: sharedTextOf(intent),
      files: files.map(file => ({
        path: file.path,
        fileName: file.fileName ?? null,
        mimeType: file.mimeType ?? null,
        size: file.size ?? null,
        width: file.width ?? null,
        height: file.height ?? null,
        duration: file.duration ?? null,
      })),
    };
  }
  const text = sharedTextOf(intent);
  if (text) return { kind: "text", text };
  // `files: []` is an arrival (the module sets the list), `files: null` with no
  // text is no arrival at all; a text of blanks is an arrival that holds nothing.
  return files || intent.text || intent.webUrl ? { kind: "empty" } : null;
}

/**
 * What an arrival is, for the log (`share.arrived`): its kind and counts, never a
 * file's name or path.
 */
export function shareArrivalFields(received: ReceivedShare): {
  kind: ReceivedShare["kind"];
  files: number;
  has_text: boolean;
} {
  if (received.kind === "files") {
    return { kind: "files", files: received.files.length, has_text: received.text !== null };
  }
  return { kind: received.kind, files: 0, has_text: received.kind === "text" };
}

/** The app lock's standing (shared/presenceGate.ts), the four facts it keeps apart. */
export type IntakeLockStanding = "no_lock" | "unlocked" | "locked" | "resolving";

export type HoldReason = "resolving" | "locked" | "not_serving";

export type IntakeVerdict =
  /** Nothing has been shared. */
  | { step: "idle" }
  /** Something is held; the app is not yet the person's to show it in. */
  | { step: "hold"; why: HoldReason }
  /** Show the "Share to…" picker, for files or for text. */
  | { step: "picker"; share: PickerShare }
  /** An arrival with nothing readable: refuse by name, drop it. */
  | { step: "refuse"; received: "empty" };

/** What the picker is choosing a chat for. */
export type PickerShare =
  | { kind: "files"; files: SharedFile[]; text: string | null }
  | { kind: "text"; text: string };

/**
 * Whether the app is the person's to speak in: no lock stands between them and
 * it (off, or passed) and the device serves an account. The picker, the
 * refusals and the hand-over errors all wait for this.
 */
export function appMayShow(lock: IntakeLockStanding, serving: boolean): boolean {
  return (lock === "no_lock" || lock === "unlocked") && serving;
}

/**
 * The one routing decision. A held share is shown only when no lock stands
 * between the person and the app (off, or passed) AND the device serves an
 * account (`useDeviceServing`: signed in, finished, a member of the roster).
 * Order of the reasons is the order of the facts: not knowing the lock yet is
 * not "unlocked", and a locked app is not "signed out".
 *
 * The refusal of an empty arrival waits too: nothing of the app speaks over a lock.
 */
export function decideIntake(input: {
  received: ReceivedShare | null;
  lock: IntakeLockStanding;
  serving: boolean;
}): IntakeVerdict {
  const { received, lock, serving } = input;
  if (!received) return { step: "idle" };
  if (lock === "resolving") return { step: "hold", why: "resolving" };
  if (lock === "locked") return { step: "hold", why: "locked" };
  if (!serving) return { step: "hold", why: "not_serving" };
  if (received.kind === "empty") return { step: "refuse", received: "empty" };
  return { step: "picker", share: received };
}

/**
 * How a shared file is typed in the composer: by its mime type, the same three
 * kinds the pickers produce. An unknown type is a FILE (the picker's default).
 */
export function sharedKindOf(mimeType: string | null): "IMAGE" | "VIDEO" | "FILE" {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.startsWith("image/")) return "IMAGE";
  if (mime.startsWith("video/")) return "VIDEO";
  return "FILE";
}

/**
 * A `file://` URI or path as a comparable path: percent-decoded, without the
 * scheme, and without iOS's `/private` before `/var` (`standardizedFileURL`
 * drops it; the extension's `absoluteString` keeps it, and both name one file).
 */
export function comparablePath(uriOrPath: string): string {
  let path = uriOrPath.replace(/^file:\/\//, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // A path with a bare `%` is compared as it is written: it names no more than it says.
  }
  return path.replace(/^\/private(?=\/var\/)/, "");
}

/** Whether `uriOrPath` lies inside `directory` (a `file://` URI or path of a directory). */
export function isInside(directory: string, uriOrPath: string): boolean {
  const root = comparablePath(directory).replace(/\/+$/, "");
  const path = comparablePath(uriOrPath);
  return path.startsWith(`${root}/`) && !path.split("/").includes("..");
}

/**
 * What the share hook's error string means. The native module names a
 * share it could not read `share_unreadable: <class>` (an expired URI grant is a
 * SecurityException: Android restored a task whose launch intent was a share made
 * before an update); every other string is a broken hand-over. Two facts, two
 * values: the first says the item is gone, the second says to share again.
 */
export type ShareError = { kind: "unreadable"; cause: string } | { kind: "native"; error: string };

const UNREADABLE_PREFIX = "share_unreadable: ";

export function shareErrorOf(error: string): ShareError {
  if (!error.startsWith(UNREADABLE_PREFIX)) return { kind: "native", error };
  return { kind: "unreadable", cause: error.slice(UNREADABLE_PREFIX.length) || "unknown" };
}
