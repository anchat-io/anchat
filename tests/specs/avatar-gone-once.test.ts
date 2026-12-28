/**
 * An avatar file the storage network no longer holds is asked for once per process.
 *
 * Its final 404 (`isStorageReleased`) does not change: `loadUserAvatarFile` keeps the answer for
 * the open account, and a view mounted again, the full-screen viewer, or a retry on the
 * connection coming back is answered `failed` at once with no download. A wait and a gateway
 * failure are asked again. The answer goes with the account's other stores when it is released.
 *
 * Only the download, the cache write, the media account and the connection are faked.
 */
const mockDownload = jest.fn();
jest.mock("@/services/AttachmentService", () => ({
  downloadUserAvatar: (...args: unknown[]) => mockDownload(...args),
}));
jest.mock("@/shared/avatarCache", () => ({
  cacheAvatarFromDataUri: async (key: string) => `file:///cache/accounts/acct/${key}`,
}));
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: { onRemoved: () => () => {} },
}));
jest.mock("@/shared/mediaPaths", () => ({
  ...jest.requireActual("@/shared/mediaPaths"),
  isOpenAccountFile: () => true,
  isLibraryMediaPath: () => false,
}));
jest.mock("@/infrastructure/infraSingleton", () => ({
  tryGetLocalFirstInfra: () => ({ rpc: { getConnectionState: () => "connected" } }),
}));

import { loadUserAvatarFile } from "@/ui/UserAvatar/avatarFetch";
import { releaseMediaAccount, setMediaAccount } from "@/shared/mediaPaths";
import { AttachmentReleasedError } from "@/shared/storageAvailability";

/** What the SDK throws for a gateway answer: its status, code and words. */
const answer = (httpStatus: number, code: string, message: string) =>
  Object.assign(new Error(message), { name: "NotFoundError", httpStatus, code });
const KEY = "00".repeat(32);
let n = 0;
/** An avatar of its own per case: the memory lasts for the process. */
const cid = () => `QmAvatar${++n}`;

beforeEach(() => {
  mockDownload.mockReset();
  setMediaAccount("acct");
});

it("a reclaimed avatar is downloaded once; every later load fails at once without asking", async () => {
  const url = cid();
  mockDownload.mockRejectedValue(answer(404, "NOT_FOUND", "is not stored in the cluster"));
  const failed = { kind: "failed", cause: "other" };
  expect(await loadUserAvatarFile(url, KEY, "user-1")).toEqual(failed);
  expect(await loadUserAvatarFile(url, KEY, "user-1")).toEqual(failed);
  // The same content drawn for another user (a shared picture) is the same answer.
  expect(await loadUserAvatarFile(url, KEY, "user-2")).toEqual(failed);
  // MUTATION: the answer not kept — every mount of the avatar asks the storage again.
  expect(mockDownload).toHaveBeenCalledTimes(1);
});

it("the answer is dropped when the account is released", async () => {
  const url = cid();
  mockDownload.mockRejectedValue(answer(404, "NOT_FOUND", "is not stored in the cluster"));
  await loadUserAvatarFile(url, KEY, "user-1");
  // MUTATION: kept for the process — a released account's answers outlive it.
  releaseMediaAccount("acct");
  setMediaAccount("acct");
  await loadUserAvatarFile(url, KEY, "user-1");
  expect(mockDownload).toHaveBeenCalledTimes(2);
});

it("the release by name is kept the same way", async () => {
  const url = cid();
  mockDownload.mockRejectedValue(new AttachmentReleasedError());
  await loadUserAvatarFile(url, KEY, "user-1");
  await loadUserAvatarFile(url, KEY, "user-1");
  expect(mockDownload).toHaveBeenCalledTimes(1);
});

it.each([
  ["a wait (a pin on its way)", answer(404, "CONTENT_NOT_YET_VISIBLE", "pinned moments ago")],
  ["a gateway that failed", answer(504, "HTTP_504", "gateway timeout")],
])("%s is asked again", async (_name, err) => {
  const url = cid();
  mockDownload.mockRejectedValue(err);
  await loadUserAvatarFile(url, KEY, "user-1");
  await loadUserAvatarFile(url, KEY, "user-1");
  // MUTATION: every 404 kept as gone — a fresh avatar stays initials until the next launch.
  expect(mockDownload).toHaveBeenCalledTimes(2);
});

it("another avatar is still read", async () => {
  mockDownload.mockRejectedValueOnce(answer(404, "NOT_FOUND", "no such file"));
  await loadUserAvatarFile(cid(), KEY, "user-1");
  mockDownload.mockResolvedValueOnce({ decryptedData: new Uint8Array([1, 2]) });
  expect(await loadUserAvatarFile(cid(), KEY, "user-1")).toMatchObject({ kind: "ready" });
});
