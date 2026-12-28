/**
 * An avatar file the storage network no longer holds is said at info, not as a failure.
 *
 * The storage's final 404 (`isStorageNotFound`) of a user's avatar is content that was reclaimed:
 * no wait changes it, so `downloadUserAvatar` says `attachment.avatar_gone` at info and throws the
 * answer as it came (the avatar view keeps it, avatar-gone-once.test.ts). Every other failure
 * keeps its warning.
 *
 * Only the SDK's storage read and the session it is bound to are faked.
 */
const mockGetBinary = jest.fn();
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => ({ storage: { httpClient: { getBinary: mockGetBinary } } }),
}));
jest.mock("@/data/attachments/storageAuth", () => ({ ensureStorageReadSession: async () => {} }));

import { logger } from "@/infrastructure/logger";
import { downloadUserAvatar } from "@/services/AttachmentService";

/** What the SDK throws for a gateway answer: its status, code and words. */
const answer = (httpStatus: number, code: string, message: string) =>
  Object.assign(new Error(message), { name: "NotFoundError", httpStatus, code });
const CID = "Qm".padEnd(46, "a");
const KEY = "00".repeat(32);

let infos: jest.SpyInstance;
let warns: jest.SpyInstance;
beforeEach(() => {
  mockGetBinary.mockReset();
  infos = jest.spyOn(logger, "info").mockImplementation(() => {});
  warns = jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

it("content the network reclaimed: one info line, no warning, the answer thrown as it came", async () => {
  const gone = answer(
    404,
    "NOT_FOUND",
    `content ${CID} is not stored in the cluster (never pinned, or unpinned and reclaimed)`,
  );
  mockGetBinary.mockRejectedValue(gone);
  await expect(downloadUserAvatar(CID, KEY)).rejects.toBe(gone);
  expect(infos.mock.calls).toEqual([["attachment.avatar_gone", { code: "NOT_FOUND" }]]);
  // MUTATION: warned — a contact's reclaimed avatar is a warning on every launch.
  expect(warns).not.toHaveBeenCalled();
});

it.each([
  ["a wait (a pin on its way)", answer(404, "CONTENT_NOT_YET_VISIBLE", "not yet visible")],
  ["a gateway that failed", answer(504, "HTTP_504", "gateway timeout")],
  ["an attestation refusal", answer(403, "ATTESTATION_REQUIRED", "attestation required")],
])("%s keeps its warning", async (_name, err) => {
  mockGetBinary.mockRejectedValue(err);
  await expect(downloadUserAvatar(CID, KEY)).rejects.toBe(err);
  expect(warns.mock.calls.map(call => call[0])).toEqual(["attachment.avatar_download_failed"]);
  expect(infos.mock.calls.map(call => call[0])).not.toContain("attachment.avatar_gone");
});
