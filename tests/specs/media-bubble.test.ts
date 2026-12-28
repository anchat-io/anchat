/**
 * The media of a message: why it did not load, how it is drawn, and what the
 * bubble asks of the network (D7 below).
 *
 *   D5  a picture or a video in the retired file format is refused by the core
 *       (`LegacyEnvelope`) and was shown as the same bare icon as a missing key,
 *       a timeout or no session — and downloaded again on every JWT refresh and
 *       reconnect. Each failure has a kind (`classifyMediaLoadFailure`), only
 *       some kinds are re-armed and by which event (`rearms`), and the older
 *       build's file is named on screen.
 *   D6  each mount decrypts to a new plaintext name, so expo-image's memory cache
 *       never hit and pictures flickered: `SealedImage` keys the cache and the
 *       recycled view by the sealed path (`sealedImageKeys`; the suite renders
 *       no JSX, so the component's use of it is read from its source).
 *   D7  the thumbnail read binds the session first; the sender's own pending
 *       video draws its own thumbnail; the viewer saves a video as a video.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { SealedFileError } from "@/data/crypto/core/files";
import { StorageSessionMissingError } from "@/auth/sessionMissing";
import { FetchCapsWantedError } from "@/data/crypto/v2/fetchCaps";
import { PlainMediaError } from "@/shared/plainMedia";
import {
  classifyMediaLoadFailure,
  classifySealedRenderFailure,
  MediaKeyMissingError,
  MediaLoadTimeoutError,
  rearms,
  type MediaLoadFailureKind,
} from "@/shared/mediaLoadFailure";
import { sealedImageKeys } from "@/ui/SealedImage/sealedImageKeys";
import { uploadPhaseOf } from "@/shared/uploadProgress";
import {
  DOUBLE_CHECK_OVERLAP,
  statusMarkOf,
  statusSlotOf,
} from "@/ui/MessageStatusIndicator/statusMark";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("each failure has its kind", () => {
  it("names the retired envelope as an older build's, from the gate or from the core", () => {
    // MUTATION: the reason read from nowhere — an older build's file is "damaged".
    expect(
      classifyMediaLoadFailure(
        new PlainMediaError("media.unseal_failed", "x (LegacyEnvelope)", "LegacyEnvelope"),
      ).kind,
    ).toBe("older_version");
    expect(classifyMediaLoadFailure(new SealedFileError("LegacyEnvelope", {})).kind).toBe(
      "older_version",
    );
    // Format version 1 is an older build's file too, never "damaged".
    expect(classifyMediaLoadFailure(new SealedFileError("FileVersionRetired", {})).kind).toBe(
      "older_version",
    );
    expect(
      classifySealedRenderFailure({ error: "media.unseal_failed", reason: "FileVersionRetired" })
        ?.kind,
    ).toBe("older_version");
  });

  it("tells a damaged file, no session, a missing key and a failed download apart", () => {
    expect(
      classifyMediaLoadFailure(new PlainMediaError("media.unseal_failed", "x", "ChunkTampered"))
        .kind,
    ).toBe("damaged");
    expect(classifyMediaLoadFailure(new SealedFileError("Truncated", {})).kind).toBe("damaged");
    expect(classifyMediaLoadFailure(new StorageSessionMissingError("no_live_jwt")).kind).toBe(
      "no_session",
    );
    expect(classifyMediaLoadFailure(new MediaKeyMissingError(3)).kind).toBe("missing_key");
    // FETCH_CAPS_WANTED: its own kind, not a lost connection.
    expect(classifyMediaLoadFailure(new FetchCapsWantedError("a", "absent")).kind).toBe(
      "caps_wanted",
    );
    expect(classifyMediaLoadFailure(new MediaLoadTimeoutError(30000)).kind).toBe("no_connection");
    expect(classifyMediaLoadFailure(new Error("HTTP 504")).kind).toBe("no_connection");
  });

  it("a cached copy in the retired format is named; any other render failure is re-downloaded", () => {
    expect(
      classifySealedRenderFailure({ error: "media.unseal_failed", reason: "LegacyEnvelope" })?.kind,
    ).toBe("older_version");
    expect(
      classifySealedRenderFailure({ error: "media.unseal_failed", reason: "Truncated" }),
    ).toBeNull();
    expect(classifySealedRenderFailure({ error: "decode failed" })).toBeNull();
  });
});

describe("only what an event can change is tried again by it", () => {
  const table: Array<[MediaLoadFailureKind, boolean, boolean]> = [
    // kind, re-armed by a JWT mint, re-armed by a reconnect
    ["older_version", false, false],
    ["damaged", false, false],
    ["failed", false, false],
    ["no_session", true, true],
    ["no_connection", false, true],
    // A file the network has not served yet.
    ["not_yet_available", false, true],
    ["missing_key", false, true],
    ["caps_wanted", false, true],
  ];
  it.each(table)("%s: JWT %s, reconnect %s", (kind, jwt, reconnect) => {
    // MUTATION: every kind re-armed (the old `if (error) setError(null)`).
    expect(rearms(kind, "jwt_refreshed")).toBe(jwt);
    expect(rearms(kind, "reconnected")).toBe(reconnect);
    // Only the caps' own failure is re-armed by their arrival.
    expect(rearms(kind, "caps_arrived")).toBe(kind === "caps_wanted");
  });

  it("the bubble re-arms through `rearms` and draws the older build's file by name", () => {
    const bubble = read("src/ui/AttachmentBubble/AttachmentBubble.tsx");
    expect(bubble).toMatch(/rearms\(errorRef\.current\.kind, "reconnected"\)/);
    expect(bubble).toMatch(/rearms\(errorRef\.current\.kind, "jwt_refreshed"\)/);
    expect(bubble).toMatch(/error\.kind === "older_version"[\s\S]{0,200}mediaFromOlderVersion/);
    // A failure is a kind, never a free string again.
    expect(bubble).not.toMatch(/setError\("/);
  });
});

describe("SealedImage keys expo-image by the sealed path", () => {
  it("names the picture by the sealed path, whatever this mount's copy is called", () => {
    const sealed = "file:///cache/accounts/alice/attachment-flicker.jpg";
    const first = sealedImageKeys(sealed, "file:///cache/plain/ab12-1.jpg");
    const second = sealedImageKeys(sealed, "file:///cache/plain/ab12-2.jpg");
    // MUTATION: keyed by the copy — the cache key changes with every mount.
    expect(first.source.cacheKey).toBe(sealed);
    expect(second.source.cacheKey).toBe(sealed);
    expect(first.recyclingKey).toBe(sealed);
    // What is read is this mount's copy.
    expect(first.source.uri).toBe("file:///cache/plain/ab12-1.jpg");
  });

  it("SealedImage hands expo-image those keys, from memory only", () => {
    const source = read("src/ui/SealedImage/SealedImage.tsx");
    expect(source).toMatch(/\{\.\.\.sealedImageKeys\(uri as string, readCopy\)\}/);
    expect(source).toMatch(/cachePolicy="memory"/);
    expect(source).not.toMatch(/source=\{\{ uri: state\.uri \}\}/);
  });
});

describe("what the bubble and the viewer ask", () => {
  it("reads the thumbnail relayed with its caps, never with the session", () => {
    const bubble = read("src/ui/AttachmentBubble/AttachmentBubble.tsx");
    // The bubble and the eager read on receipt share one reader.
    expect(bubble).toMatch(/await loadVideoThumbnail\(/);
    const reader = read("src/services/videoThumbnail.ts");
    // MUTATION: the thumbnail read back on /v1/storage/get with the bearer.
    expect(reader).toMatch(/await downloadThumbnailBytes\(attachment\)/);
    for (const src of [bubble, reader]) {
      expect(src).not.toMatch(/httpClient\.getBinary\(/);
      expect(src).not.toMatch(/ensureStorageReadSession/);
    }
  });

  it("a thumbnail the network released is drawn without one, and without a warning", () => {
    const bubble = read("src/ui/AttachmentBubble/AttachmentBubble.tsx");
    const load = bubble.slice(bubble.indexOf("const loadThumbnail = async"));
    const caught = load.slice(load.indexOf("} catch (error) {"), load.indexOf("loadThumbnail();"));
    // MUTATION: warned — every mount of a released video says so again.
    expect(caught).toMatch(/if \(error instanceof AttachmentReleasedError\) return;/);
    expect(caught.indexOf("AttachmentReleasedError")).toBeLessThan(caught.indexOf("console.warn"));
  });

  it("draws the sender's own thumbnail while its video waits to upload", () => {
    const bubble = read("src/ui/AttachmentBubble/AttachmentBubble.tsx");
    expect(bubble).toMatch(/const videoThumbnailUri = thumbnailUri \?\? ownThumbnailUri;/);
    expect(bubble).toMatch(/<SealedImage\s*uri=\{videoThumbnailUri\}/);
    expect(bubble).toMatch(/sentThumbnailPath\(attachment\.attachment_id\)/);
    const manager = read("src/data/attachments/AttachmentManager.ts");
    // MUTATION: the own thumbnail not kept — the pending video is a bare icon.
    expect(manager).toMatch(
      // With the vault closed it is made when the own copy is paid (`owedOwnCopies.ts`).
      /if \(options\.type === "video" && mediaKeyHeldFor\(accountId\)\) \{\s*await this\.keepOwnThumbnail\(accountId, attachmentId, thumbnailUri\);/,
    );
    expect(manager).toMatch(
      /await this\.discard\(sentThumbnailPathFor\(accountId, sealed\.id\)\);/,
    );
    expect(read("src/core/use-cases/conversations/wipeFiles.ts")).toMatch(
      /sentThumbnailPathFor\(accountId, row\.attachment_id\)/,
    );
  });

  it("a sent photo or video is one element from the tap to the stored file, with no veil", () => {
    // It was drawn by a branch of its own while it waited or uploaded (a View),
    // then by the stored branch (a Pressable): the element remounted when the
    // upload landed, opened the sealed file again and faded in once more.
    const bubble = read("src/ui/AttachmentBubble/AttachmentBubble.tsx");
    // MUTATION: an own-copy branch back (`if (ownCopy && isVideo) {` or `if (ownCopy) {`).
    expect(bubble).not.toMatch(/if \(ownCopy[^)]*\) \{/);
    expect(bubble).toMatch(/const shownUri = imageUri \?\? ownCopy;/);
    expect(bubble).toMatch(/<SealedImage\s*uri=\{shownUri\}/);
    expect(bubble).not.toMatch(/<SealedImage\s*uri=\{attachment\.local_uri\}/);
    // Waiting or uploading draws nothing over it: the clock says it.
    // MUTATION: the uploading spinner back over the file.
    expect(bubble).toMatch(/const refusedOverlay = uploadFailed \? \(/);
    const refused = bubble.slice(
      bubble.indexOf("const refusedOverlay"),
      bubble.indexOf(") : null;", bubble.indexOf("const refusedOverlay")),
    );
    expect(refused).not.toMatch(/ActivityIndicator|upload_progress/);
    expect(bubble).not.toMatch(/\{uploadOverlay\}|uploadFailed \|\| isUploading \?/);
    // Nothing about the upload is drawn on the file: the ring is the clock's.
    expect(bubble).not.toMatch(/UploadProgressRing/);
    expect(read("src/ui/DocumentBubble/DocumentBubble.tsx")).not.toMatch(/UploadProgressRing/);
    // The loading placeholder never covers an own copy that can be drawn.
    // An own copy still owed draws the same loading state as an upload.
    expect(bubble).toMatch(
      /if \(!shownUri && \(isLoading \|\| \(isFromUser && \(isUploading \|\| ownCopyOwed\)\)\)\)/,
    );
  });

  it("a collage tile this device sent is its own copy at once, with nothing over it while it uploads", () => {
    const grid = read("src/ui/AttachmentGrid/AttachmentGrid.tsx");
    // MUTATION: the tile waits for its load behind a spinner.
    expect(grid).toMatch(/const imageUri = loadedUri \?\? ownCopy;/);
    // An own copy still owed (`owedOwnCopies.ts`) draws loading too.
    expect(grid).toMatch(
      /const isLoading = !imageUri && \(tile\?\.kind === "loading" \|\| ownCopyOwed\);/,
    );
    // MUTATION: the clock or the spinner back on a tile.
    expect(grid).not.toMatch(/upload_status === "PENDING" && \(/);
    expect(grid).not.toMatch(/ActivityIndicator color="#FFFFFF"/);
    expect(grid).not.toMatch(/upload_status === "UPLOADING" && \(/);
    expect(grid).toMatch(/upload_status === "FAILED" && \(/);
  });

  it("the upload phase of a message's files: none, unknown, or how far", () => {
    // Nothing on its way: no files, all stored, or refused (the status says that).
    expect(uploadPhaseOf([])).toEqual({ kind: "none" });
    expect(uploadPhaseOf([{ upload_status: "UPLOADED" }])).toEqual({ kind: "none" });
    expect(uploadPhaseOf([{ upload_status: "UPLOADED" }, { upload_status: "COMPLETE" }])).toEqual({
      kind: "none",
    });
    expect(uploadPhaseOf([{ upload_status: "FAILED" }, { upload_status: "UPLOADED" }])).toEqual({
      kind: "none",
    });
    // On its way, how far not known: before any file started (sealing, waiting for
    // the network), or the one file UPLOADING with no report yet. The ring spins.
    // MUTATION: a waiting file read as "none" (the clock) or as 0 % (an empty ring).
    expect(uploadPhaseOf([{ upload_status: "PENDING" }])).toEqual({ kind: "unknown" });
    expect(uploadPhaseOf([{ upload_status: "UPLOADING" }])).toEqual({ kind: "unknown" });
    // Between two files of a collage (one stored, the next reserving) it stands.
    // MUTATION: unknown when no file is UPLOADING.
    expect(uploadPhaseOf([{ upload_status: "UPLOADED" }, { upload_status: "PENDING" }])).toEqual({
      kind: "known",
      progress: 0.5,
    });
    expect(uploadPhaseOf([{ upload_status: "UPLOADING", upload_progress: 0.4 }])).toEqual({
      kind: "known",
      progress: 0.4,
    });
    expect(uploadPhaseOf([{ upload_status: "UPLOADING", upload_progress: 0 }])).toEqual({
      kind: "known",
      progress: 0,
    });
    // A collage: the mean, a stored file whole, a waiting one nothing.
    // MUTATION: only the uploading file counted (0.5), or stored ones as 0.
    expect(
      uploadPhaseOf([
        { upload_status: "UPLOADED" },
        { upload_status: "UPLOADING", upload_progress: 0.5 },
        { upload_status: "PENDING" },
        { upload_status: "COMPLETE" },
      ]),
    ).toEqual({ kind: "known", progress: 0.625 });
    // The bubble hands the indicator the message's files.
    expect(read("src/ui/MessageBubble/MessageBubble.tsx")).toMatch(
      /upload=\{uploadPhaseOf\(\(message as any\)\.attachments \?\? \[\]\)\}/,
    );
  });

  it("the status slot: a ring while uploading, the clock once queued, then the ticks", () => {
    const known = { kind: "known", progress: 0.4 } as const;
    const unknown = { kind: "unknown" } as const;
    const none = { kind: "none" } as const;
    // No clock while the files go up.
    // MUTATION: the clock kept inside the ring.
    expect(statusMarkOf("SENDING", known)).toEqual({
      kind: "upload-ring",
      progress: 0.4,
      label: "Uploading 40%",
    });
    expect(statusMarkOf("SENDING", unknown)).toEqual({
      kind: "upload-spinner",
      label: "Uploading",
    });
    expect(statusMarkOf("SENDING", none)).toEqual({ kind: "clock", label: "Sending" });
    expect(statusMarkOf("SENT", none).label).toBe("Sent");
    expect(statusMarkOf("DELIVERED", none)).toEqual({
      kind: "double-check",
      read: false,
      label: "Delivered",
    });
    expect(statusMarkOf("READ", none)).toEqual({ kind: "double-check", read: true, label: "Read" });
    // A parked or refused message keeps its own mark whatever its files say.
    // MUTATION: the upload phase read before the status.
    expect(statusMarkOf("PARKED", known).kind).toBe("parked");
    expect(statusMarkOf("FAILED", unknown).kind).toBe("failed");
  });

  it("every state is drawn in one slot whose size depends on the mark size alone", () => {
    // The slot sized itself to its content: the clock `size` square, the clock in
    // its ring `size + 6`, a double check `2 * size - 6` wide. Each change moved
    // the time beside it — the ring growing and shrinking the owner saw.
    for (const size of [12, 14]) {
      const slot = statusSlotOf(size);
      // Wide enough for the widest mark, the double check; the ring fits its height.
      expect(slot.width).toBe(2 * size - DOUBLE_CHECK_OVERLAP);
      expect(slot.height).toBe(size);
      expect(slot.ring).toBe(size);
      expect(slot.ring).toBeLessThanOrEqual(slot.width);
    }
    const indicator = read("src/ui/MessageStatusIndicator/MessageStatusIndicator.tsx");
    // ONE container for every mark, with the slot's width and height.
    // MUTATION: an early return per status with its own container back.
    expect(indicator.match(/<View\s+style=\{\[styles\.slot/g)).toHaveLength(1);
    expect(indicator).toMatch(
      /style=\{\[styles\.slot, \{ width: slot\.width, height: slot\.height \}\]\}/,
    );
    // The ring is the slot's ring size for a known and an unknown progress alike,
    // and wraps nothing: no clock inside it.
    expect(indicator).toMatch(
      /<UploadProgressRing progress=\{mark\.progress\} color=\{p\.color\} size=\{p\.ring\} \/>/,
    );
    expect(indicator).toMatch(
      /<UploadProgressRing progress=\{null\} color=\{p\.color\} size=\{p\.ring\} \/>/,
    );
    expect(indicator).not.toMatch(/size=\{size \+|size=\{size -|size=\{p\.size [+-]/);
    // The failed and parked marks take the theme's colours.
    expect(indicator).toMatch(/p\.theme\.colors\.error/);
    expect(indicator).toMatch(/p\.theme\.colors\.warning/);
  });

  it("the ring's box is its size at every progress; only the stroke is animated", () => {
    const ring = read("src/ui/UploadProgressRing/UploadProgressRing.tsx");
    // MUTATION: a size or a scale tied to the progress.
    expect(ring).toMatch(/style=\{\[\{ width: size, height: size \}, turnStyle\]\}/);
    expect(ring).not.toMatch(/\bscale\b\s*:|\{ scale/);
    expect(ring).not.toMatch(/width: [^s]|height: [^s]/);
    // The fill glides between reports on the dash offset; an unknown progress spins.
    expect(ring).toMatch(/withTiming\(target/);
    expect(ring).toMatch(/strokeDashoffset: circumference \* \(1 - filled\.value\)/);
    expect(ring).toMatch(/withRepeat\(withTiming\(360/);
    // It draws no child (the clock left it).
    expect(ring).not.toMatch(/children/);
  });

  it("saves and shares a video as a video", () => {
    const { isVideoItem } = jest.requireActual("@/ui/MediaViewer/isVideoItem") as {
      isVideoItem(item: { mimeType?: string | null }): boolean;
    };
    expect(isVideoItem({ mimeType: "video/mp4" })).toBe(true);
    expect(isVideoItem({ mimeType: "image/jpeg" })).toBe(false);
    expect(isVideoItem({ mimeType: null })).toBe(false);
    const viewer = read("src/ui/MediaViewer/MediaViewer.tsx");
    // MUTATION: `saveMediaToPhotos(item.uri, false)` back.
    expect(viewer).toMatch(/saveMediaToPhotos\(item\.uri, isVideoItem\(item\)\)/);
    expect(viewer).not.toMatch(/saveMediaToPhotos\(item\.uri, false\)/);
  });
});
