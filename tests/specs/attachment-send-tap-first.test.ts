/**
 * The tap on a photo's send is drawn before anything it waits for.
 *
 * Seen on a busy phone: the composer showed nothing for up to 18 s after the tap,
 * because the first thing the send did was read the tier and the storage quota,
 * and only then marked itself as sending. The overlay now goes up at the tap;
 * the quota is still checked before anything is compressed or sealed, and the
 * tap and the end of the preparation are logged so a slow start can be measured.
 *
 * The REAL hook (`useSendWithAttachments`) and the REAL quota check, driven with
 * React's state hooks recorded rather than rendered; the attachment manager, the
 * infra and the keep-awake are doubles that count what was asked of them.
 *
 * MUTATIONS (each makes the named case fail):
 *   - `setIsUploading(true)` moved back after the quota read   → "drawn as sending at the tap"
 *   - the quota checked after the seal                         → "refused before anything is sealed"
 *   - `attachment.send_tapped` / `send_prepared` not logged    → "the tap and the preparation are logged"
 */

const mockStates: unknown[][] = [];
jest.mock("react", () => {
  const actual = jest.requireActual("react");
  return {
    ...actual,
    useState: (initial: unknown) => {
      const history = [initial];
      mockStates.push(history);
      return [initial, (next: unknown) => history.push(next)];
    },
    useCallback: (fn: unknown) => fn,
    useRef: (initial: unknown) => ({ current: initial }),
  };
});

const mockManager = {
  compressImage: jest.fn(async (uri: string) => ({ uri, width: 10, height: 10 })),
  compressVideo: jest.fn(),
  sealForUpload: jest.fn(async () => ({
    id: "att-1",
    localUri: "file:///own/att-1",
    encryptionKey: "00",
    thumbnailEncryptionKey: null,
    hasThumbnail: false,
    size: 10,
    fileHash: "h",
    mimeType: "image/jpeg",
    filename: "a.jpg",
    width: 10,
    height: 10,
  })),
  discardCompressed: jest.fn(async () => undefined),
  discardPicked: jest.fn(async () => undefined),
};
jest.mock("@/data/attachments/AttachmentManager", () => ({
  getAttachmentManager: () => mockManager,
}));

/** The quota read's answer: what the account already stores, or never. */
let mockQuotaRead: () => Promise<Array<{ total: number }>> = async () => [{ total: 0 }];
const mockQuotaReads: string[] = [];
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    db: {
      getAll: (sql: string) => {
        mockQuotaReads.push(sql);
        return mockQuotaRead();
      },
    },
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
  discardUnsentAttachments: async () => undefined,
}));

import { useSendWithAttachments } from "@/features/chats/hooks/useSendWithAttachments";
import { StorageQuotaExceededError } from "@/core/use-cases/attachments/storageQuota";
import { getStorageQuotaBytes } from "@/features/subscription/gates";
import { logger } from "@/infrastructure/logger";

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

const PHOTO = {
  uri: "file:///picked/a.jpg",
  type: "IMAGE",
  name: "a.jpg",
  mimeType: "image/jpeg",
  size: 1000,
} as never;

function useSendHook(sendMessage: jest.Mock = jest.fn(async () => ({ message_id: "m-1" }))) {
  mockStates.length = 0;
  const h = useSendWithAttachments({ sendMessage, conversationId: "c-1", userId: "u-1" });
  // useState order in the hook: isUploading, uploadProgress, error.
  const [isUploading] = mockStates;
  return { h, isUploading, sendMessage };
}

let info: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  mockQuotaReads.length = 0;
  mockQuotaRead = async () => [{ total: 0 }];
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(() => info.mockRestore());

describe("a send with attachments", () => {
  it("is drawn as sending at the tap, while the quota read still waits", async () => {
    mockQuotaRead = () => new Promise(() => undefined);
    const { h, isUploading } = useSendHook();
    void h.sendMultipleAttachments([PHOTO], undefined, {}, () => undefined);
    await settle();
    // The quota read was asked and has not answered.
    expect(mockQuotaReads).toHaveLength(1);
    // MUTATION (set after the quota read): still only the initial `false`.
    expect(isUploading).toEqual([false, true]);
    expect(mockManager.compressImage).not.toHaveBeenCalled();
    expect(mockManager.sealForUpload).not.toHaveBeenCalled();
  });

  it("is refused by the quota before anything is compressed or sealed, and stops drawing", async () => {
    const limit = getStorageQuotaBytes("FREE");
    if (limit === null) throw new Error("the FREE tier has a quota");
    mockQuotaRead = async () => [{ total: limit }];
    const { h, isUploading, sendMessage } = useSendHook();
    await expect(
      h.sendMultipleAttachments([PHOTO], undefined, {}, () => undefined),
    ).rejects.toBeInstanceOf(StorageQuotaExceededError);
    // MUTATION (quota after the seal): the photo was compressed and sealed first.
    expect(mockManager.compressImage).not.toHaveBeenCalled();
    expect(mockManager.sealForUpload).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(isUploading[isUploading.length - 1]).toBe(false);
  });

  it("logs the tap and the end of the preparation, before the message is written", async () => {
    const order: string[] = [];
    info.mockImplementation((event: string) => void order.push(event));
    const sendMessage = jest.fn(async () => {
      order.push("sendMessage");
      return { message_id: "m-1" };
    });
    const { h } = useSendHook(sendMessage);
    await h.sendMultipleAttachments([PHOTO, PHOTO], undefined, {}, () => undefined);
    // MUTATION (either log removed): the event is missing from the order.
    expect(order.filter(e => e.startsWith("attachment.send_") || e === "sendMessage")).toEqual([
      "attachment.send_tapped",
      "attachment.send_prepared",
      "sendMessage",
    ]);
    expect(info).toHaveBeenCalledWith("attachment.send_tapped", { count: 2 });
    const prepared = info.mock.calls.find(c => c[0] === "attachment.send_prepared");
    expect(typeof prepared?.[1].ms).toBe("number");
  });
});
