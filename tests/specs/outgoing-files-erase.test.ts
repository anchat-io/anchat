/**
 * The sealed file of a queued attachment is named by the same functions that
 * write it, upload it and erase it, and the tap's tier read never
 * goes to the network.
 *
 * - `outgoing/` is under the account's directory, so the account's erase takes
 *   it whole; and a conversation's erase names it from the attachment id that
 *   its rows already carry — a row owed before the id was read (an older
 *   `file_erase_owed.row_json`) names nothing, and nothing it names is missed.
 * - `resolveTier` for the account's OWN user answers from the local database. A
 *   tap that asked the server for it would be a tap that fails offline.
 */
const mockDeleted: string[] = [];
const mockRpcCalls: string[] = [];
let mockRows: Array<{ user_id: string; preferences: string | null }> = [];

jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  deleteAsync: jest.fn(async (path: string) => void mockDeleted.push(path)),
}));
jest.mock("expo-crypto", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    db: {
      getAll: async (sql: string) => (sql.includes("FROM users") ? mockRows : []),
    },
    rpc: {
      invoke: async (op: string) => {
        mockRpcCalls.push(op);
        throw new Error("the network is not available");
      },
    },
    selfUserId: () => "me",
    isThisDeviceMember: () => true,
  }),
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));

import { filesOfAttachment } from "@/core/use-cases/conversations/wipeFiles";
import { discardSealedFiles, discardUnsentAttachments } from "@/data/attachments/outgoingFiles";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import {
  outgoingFilePathFor,
  outgoingRootFor,
  outgoingThumbnailPathFor,
  setMediaAccount,
} from "@/shared/mediaPaths";

beforeEach(() => {
  mockDeleted.length = 0;
  mockRpcCalls.length = 0;
  mockRows = [];
  setMediaAccount("alice");
});

const row = (over: Record<string, unknown> = {}) => ({
  attachment_id: "att-1",
  message_id: "m-1",
  attachment_type: "IMAGE",
  file_name: "photo.jpg",
  encrypted_file_url: "",
  mime_type: "image/jpeg",
  thumbnail_url: null,
  file_hash: "h",
  client_local_path: "file:///cache/accounts/alice/attachments/att-1_photo.jpg",
  ...over,
});

describe("a conversation's erase finds the sealed file from the row", () => {
  it("names the sealed file and the sealed thumbnail, besides the sender's own copy", () => {
    const files = filesOfAttachment(row() as never, "alice");
    // MUTATION: the sealed file not named — an erased conversation leaves
    // ciphertext nothing else names.
    expect(files.message.paths).toEqual(
      expect.arrayContaining([
        outgoingFilePathFor("alice", "att-1"),
        outgoingThumbnailPathFor("alice", "att-1"),
      ]),
    );
    expect(files.message.paths).toContain(row().client_local_path);
    expect(files.refused).toBe(0);
  });

  it("names nothing for a row owed before the id was read", () => {
    const { attachment_id: _omitted, ...older } = row();
    const files = filesOfAttachment(older as never, "alice");
    expect(files.message.paths.some(p => p.includes("/outgoing/"))).toBe(false);
  });

  it("never lets an id that a sender chose leave the directory", () => {
    const files = filesOfAttachment(row({ attachment_id: "../../other/x" }) as never, "alice");
    const outgoing = files.message.paths.filter(p => p.includes("/outgoing/"));
    // The sealed file and thumbnail, and an owed own copy's source, record and thumbnail (`owed/`).
    expect(outgoing).toHaveLength(5);
    // One file name inside the directory: no segment of its own to climb with.
    for (const p of outgoing) {
      expect(p.startsWith(outgoingRootFor("alice"))).toBe(true);
      expect(p.slice(outgoingRootFor("alice").length).replace(/^owed\//, "")).not.toContain("/");
    }
  });
});

describe("removing sealed files", () => {
  it("deletes the file and the thumbnail of each attachment, idempotently", async () => {
    await discardSealedFiles(["a", "b"], "alice");
    expect(mockDeleted).toEqual([
      outgoingFilePathFor("alice", "a"),
      outgoingThumbnailPathFor("alice", "a"),
      outgoingFilePathFor("alice", "b"),
      outgoingThumbnailPathFor("alice", "b"),
    ]);
  });

  it("removes the files of the account that owns them, not the active one", async () => {
    // "alice" is the open account (beforeEach); the job is bob's.
    await discardSealedFiles(["a"], "bob");
    expect(mockDeleted).toEqual([
      outgoingFilePathFor("bob", "a"),
      outgoingThumbnailPathFor("bob", "a"),
    ]);
  });

  it("for a send that was not written also removes the sender's own copy", async () => {
    await discardUnsentAttachments(
      [{ attachment_id: "a", local_uri: "file:///own/a.jpg" }],
      "alice",
    );
    expect(mockDeleted).toContain("file:///own/a.jpg");
    expect(mockDeleted).toContain(outgoingFilePathFor("alice", "a"));
  });
});

describe("the tier read at the tap is local", () => {
  it("resolves the account's own tier from the database, and asks the server nothing", async () => {
    mockRows = [{ user_id: "me", preferences: null }];
    const { tier } = await subscriptionService.resolveTier("me");
    // MUTATION: the self read routed through the server — a tap offline fails here.
    expect(tier).toBe("FREE");
    expect(mockRpcCalls).toEqual([]);
  });
});
