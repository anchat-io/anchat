/**
 * A video's thumbnail is read ON RECEIPT, while its caps are good: the row that lands with
 * caps (or gets fresh ones) raises
 * `ATTACHMENT_THUMBNAIL_READABLE` after its commit, and `prefetchThumbnail` reads it once.
 * A chat opened a week later draws the frame from this device and asks the author nothing.
 * A thumbnail the storage no longer holds is its own outcome, `released`, never a failure.
 */
import {
  ATTACHMENT_THUMBNAIL_READABLE,
  AttachmentRepository,
  type AttachmentRow,
} from "@/data/repositories/AttachmentRepository";
import { prefetchThumbnail } from "@/core/use-cases/attachments/prefetchThumbnail";
import { AttachmentReleasedError } from "@/shared/storageAvailability";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ATT = "11111111-2222-4333-8444-555555555555";
const ME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PEER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAPS = JSON.stringify({ caps: ["a.b"], thumb_caps: ["c.d"], caps_expire_min: 1 });

let f: LocalDbFixture;
let readable: string[];

beforeEach(async () => {
  f = await makeLocalDb();
  readable = [];
  f.emitter.on(ATTACHMENT_THUMBNAIL_READABLE, p =>
    readable.push((p as { attachmentId: string }).attachmentId),
  );
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES ('c', 'DIRECT', 'ACTIVE', ?, 't', 't')`,
    )
    .run(PEER);
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES ('m-1', 'c', ?, 'sealed', '2026-11-01T10:00:00.000Z')`,
    )
    .run(PEER);
});
afterEach(async () => {
  await f.close();
});

const row = (over: Partial<AttachmentRow>) =>
  ({
    attachment_id: ATT,
    message_id: "m-1",
    attachment_type: "VIDEO",
    file_name: "v.mp4",
    encrypted_file_url: "ipfs://QmFile",
    encryption_key: "k",
    file_size: 1,
    mime_type: "video/mp4",
    thumbnail_url: "QmThumb",
    metadata: JSON.stringify({ thumbnail_encryption_key: "tk" }),
    uploaded_at: "t",
    file_hash: null,
    server_seq: null,
    fetch_caps: CAPS,
    ...over,
  }) as AttachmentRow;

describe("receipt raises the read", () => {
  it("a row with a thumbnail and caps is readable after its commit; without either it is not", async () => {
    const repo = new AttachmentRepository(f.db as never);
    await f.db.runInTransaction(tx => repo.upsertFromSync(row({ thumbnail_url: null }), tx));
    await f.db.runInTransaction(tx => repo.upsertFromSync(row({ fetch_caps: null }), tx));
    expect(readable).toEqual([]);
    // MUTATION: the event dropped — the thumbnail waits for the chat, with caps a week old.
    await f.db.runInTransaction(tx => repo.upsertFromSync(row({}), tx));
    expect(readable).toEqual([ATT]);
    // Fresh caps from the author: read again now.
    await f.db.runInTransaction(tx => repo.setFetchCaps(ATT, CAPS, tx));
    expect(readable).toEqual([ATT, ATT]);
  });
});

describe("prefetchThumbnail", () => {
  const deps = (r: AttachmentRow | null, author: string | null, held: string | null) => {
    const loads: string[] = [];
    return {
      loads,
      deps: {
        findById: async () => r,
        selfUserId: ME,
        authorOf: async () => author,
        held: async () => held,
        load: async (a: { thumbnail_url: string; thumbnail_encryption_key?: string }) => {
          loads.push(`${a.thumbnail_url}:${a.thumbnail_encryption_key}`);
          return "/p";
        },
      },
    };
  };

  it("reads a peer's thumbnail once, with its own key, and nothing it holds or has no thumbnail for", async () => {
    const a = deps(row({}), PEER, null);
    expect(await prefetchThumbnail(ATT, a.deps)).toBe("fetched");
    expect(a.loads).toEqual(["QmThumb:tk"]);
    const held = deps(row({}), PEER, "/held");
    expect(await prefetchThumbnail(ATT, held.deps)).toBe("held");
    expect(held.loads).toEqual([]);
    expect(await prefetchThumbnail(ATT, deps(row({ thumbnail_url: null }), PEER, null).deps)).toBe(
      "no-thumbnail",
    );
    expect(await prefetchThumbnail(ATT, deps(null, PEER, null).deps)).toBe("gone");
    expect(
      await prefetchThumbnail(ATT, deps(row({ client_local_path: "/own" }), ME, null).deps),
    ).toBe("own");
  });

  describe("a read the storage refused", () => {
    /** What the SDK throws for a gateway answer: its status, code and words. */
    const answer = (httpStatus: number, code: string, message: string) =>
      Object.assign(new Error(message), { name: "NotFoundError", httpStatus, code });
    const failing = (err: unknown) => ({
      ...deps(row({}), PEER, null).deps,
      load: async () => {
        throw err;
      },
    });

    it("the final 404 is `released`, returned and not thrown, by its answer or by name", async () => {
      // MUTATION: thrown — the prefetch logs an ERROR for a thumbnail the network released.
      await expect(
        prefetchThumbnail(ATT, failing(answer(404, "NOT_FOUND", "no such file"))),
      ).resolves.toBe("released");
      await expect(prefetchThumbnail(ATT, failing(new AttachmentReleasedError()))).resolves.toBe(
        "released",
      );
    });

    it("a wait, a gateway failure and anything else are still thrown to the caller", async () => {
      const wait = answer(404, "CONTENT_NOT_YET_VISIBLE", "was pinned moments ago");
      await expect(prefetchThumbnail(ATT, failing(wait))).rejects.toBe(wait);
      const server = answer(500, "SERVER_ERROR", "internal");
      await expect(prefetchThumbnail(ATT, failing(server))).rejects.toBe(server);
      const other = new Error("no key");
      await expect(prefetchThumbnail(ATT, failing(other))).rejects.toBe(other);
    });
  });
});
