/**
 * A picked image leaves the phone only as the JPEG the app encoded, never as the picked file.
 *
 * The re-encode is the privacy step, not only a size step: a picked file keeps the camera's
 * metadata (EXIF, the location; the Android picker copies it into its output) and may be HEIC,
 * PNG or TIFF. A small image can grow when re-encoded (16 KB became 46 KB): it is still the
 * re-encoded file that is sealed, declared as `image/jpeg`. An image that cannot be re-encoded
 * is not sent at all: the send is refused, what was sealed for it is discarded, nothing written.
 *
 * The REAL hook (`useSendWithAttachments`) and the REAL `AttachmentManager.compressImage`; the
 * image manipulator, the file sizes and the seal are doubles.
 *
 * MUTATIONS (each makes the named case fail):
 *   - the source passed through when smaller than the re-encoded file → "even when it is larger"
 *   - the picked name kept for the re-encoded JPEG                     → "named .jpg"
 *   - the picked file as the fallback of a failed re-encode            → "refused, never the picked file"
 */

jest.mock("react", () => {
  const actual = jest.requireActual("react");
  return {
    ...actual,
    useState: (initial: unknown) => [initial, () => undefined],
    useCallback: (fn: unknown) => fn,
    useRef: (initial: unknown) => ({ current: initial }),
  };
});
jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  Image: { getSize: (_uri: string, ok: (w: number, h: number) => void) => ok(400, 300) },
}));

const PICKED = "file:///picked/small.png";
const SECOND = "file:///picked/second.heic";
const REENCODED = "file:///cache/ImageManipulator/out.jpg";
const mockSizes: Record<string, number> = { [PICKED]: 16_000, [REENCODED]: 46_000 };
/** The picked files the manipulator cannot decode. */
const mockUndecodable = new Set<string>();
jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: async (uri: string) => ({ exists: true, size: mockSizes[uri] ?? 0 }),
}));
jest.mock("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg" },
  manipulateAsync: async (uri: string) => {
    if (mockUndecodable.has(uri)) throw new Error("Could not decode the image");
    return { uri: REENCODED, width: 400, height: 300 };
  },
}));

// The rest of the manager's module graph, not reached by an image's re-encode.
jest.mock("react-native-compressor", () => ({ Video: {} }));
jest.mock("expo-video-thumbnails", () => ({}));
jest.mock("@/infrastructure/sdk/client", () => ({ getClient: () => ({}) }));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({}),
}));
jest.mock("@/shared/persistentCache", () => ({ __esModule: true, default: {} }));
jest.mock("@/data/attachments/storageAuth", () => ({}));

const mockSealed: Array<{ uri: string; mimeType: string; filename: string }> = [];
const mockDiscarded: string[][] = [];
jest.mock("@/data/attachments/AttachmentManager", () => {
  const actual = jest.requireActual("@/data/attachments/AttachmentManager");
  const real = actual.getAttachmentManager();
  const manager = {
    compressImage: (uri: string) => real.compressImage(uri),
    sealForUpload: async (o: { uri: string; mimeType: string; filename: string }) => {
      mockSealed.push({ uri: o.uri, mimeType: o.mimeType, filename: o.filename });
      return {
        id: `att-${mockSealed.length}`,
        localUri: "file:///own/att-1",
        encryptionKey: "00",
        thumbnailEncryptionKey: null,
        hasThumbnail: false,
        size: 46_000,
        fileHash: "h",
        mimeType: o.mimeType,
        filename: "small.png",
        width: 400,
        height: 300,
      };
    },
    discardCompressed: async () => undefined,
    discardPicked: async () => undefined,
  };
  return { ...actual, getAttachmentManager: () => manager };
});
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    db: { getAll: async () => [{ total: 0 }] },
    directCrypto: { sealAttachmentKey: async () => "sealed-key" },
  }),
}));
jest.mock("@/features/subscription", () => ({
  subscriptionService: { resolveTier: async () => ({ tier: "FREE", subscription: null }) },
}));
jest.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: async () => undefined,
  deactivateKeepAwake: async () => undefined,
}));
jest.mock("@/shared/sendCapsules", () => ({ releaseTapCapsules: () => undefined }));
jest.mock("@/shared/presealedMemos", () => ({
  claimPresealedUploads: () => new Map(),
  releaseTakenPresealedUpload: async () => undefined,
}));
jest.mock("@/data/attachments/owedOwnCopies", () => ({ requestOwedPay: () => undefined }));
jest.mock("@/data/attachments/outgoingFiles", () => ({
  discardUnsentAttachments: async (attachments: Array<{ attachment_id: string }>) =>
    void mockDiscarded.push(attachments.map(a => a.attachment_id)),
}));

import {
  ImageReencodeFailedError,
  useSendWithAttachments,
} from "@/features/chats/hooks/useSendWithAttachments";
import { logger } from "@/infrastructure/logger";
import { humanizeUploadError } from "@/shared/errorMessages";

beforeEach(() => {
  mockSealed.length = 0;
  mockDiscarded.length = 0;
  mockUndecodable.clear();
});

function hook() {
  const sendMessage = jest.fn(async () => ({ message_id: "m-1" }));
  const h = useSendWithAttachments({
    sendMessage: sendMessage as never,
    conversationId: "c-1",
    userId: "u-1",
  });
  return { h, sendMessage };
}

describe("a picked image is sent re-encoded", () => {
  it("seals the re-encoded JPEG even when it is larger than the picked file", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { h } = hook();
    await h.sendMultipleAttachments(
      [
        { uri: PICKED, type: "IMAGE", name: "small.png", mimeType: "image/png", size: 16_000 },
      ] as never,
      undefined,
      {},
      () => undefined,
    );
    // MUTATION (source passed through when smaller): the picked PNG is sealed.
    expect(mockSealed).toEqual([{ uri: REENCODED, mimeType: "image/jpeg", filename: "small.jpg" }]);
    expect(info).toHaveBeenCalledWith("attachment.image_reencoded", {
      from_bytes: 16_000,
      to_bytes: 46_000,
    });
    info.mockRestore();
  });

  it("is refused, never the picked file, when one of two images cannot be re-encoded", async () => {
    mockUndecodable.add(SECOND);
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { h, sendMessage } = hook();
    await expect(
      h.sendMultipleAttachments(
        [
          { uri: PICKED, type: "IMAGE", name: "small.png", mimeType: "image/png", size: 16_000 },
          { uri: SECOND, type: "IMAGE", name: "second.heic", mimeType: "image/heic", size: 9_000 },
        ] as never,
        undefined,
        {},
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(ImageReencodeFailedError);
    // MUTATION (fallback to the picked file): the second is sealed from its picked uri.
    expect(mockSealed.map(x => x.uri)).toEqual([REENCODED]);
    // The first image's sealed file is discarded, and no message is written.
    expect(mockDiscarded).toEqual([["att-1"]]);
    expect(sendMessage).not.toHaveBeenCalled();
    // The alert stays the existing generic one.
    expect(humanizeUploadError(new ImageReencodeFailedError(new Error("x")))).toMatchObject({
      message: "Couldn't send attachment. Try again.",
      code: "UPL-001",
    });
    warn.mockRestore();
  });

  it("is named .jpg whatever the picked file was called", async () => {
    const { h } = hook();
    await h.sendMultipleAttachments(
      [
        { uri: PICKED, type: "IMAGE", name: "IMG_0001.HEIC", mimeType: "image/heic", size: 1 },
        { uri: PICKED, type: "IMAGE", name: "scan", mimeType: "image/png", size: 1 },
        { uri: PICKED, type: "IMAGE", name: "a.b.tiff", mimeType: "image/tiff", size: 1 },
      ] as never,
      undefined,
      {},
      () => undefined,
    );
    // MUTATION (the picked name kept): IMG_0001.HEIC, scan, a.b.tiff.
    expect(mockSealed.map(x => x.filename)).toEqual(["IMG_0001.jpg", "scan.jpg", "a.b.jpg"]);
  });
});
