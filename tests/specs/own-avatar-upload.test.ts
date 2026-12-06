/**
 * The own avatar is sealed at the tap and uploaded by the outbox —
 * on real SQLite, through the production use cases, the upload step and the
 * flusher.
 *
 * The bug: the gateway was briefly "starting" when a new
 * account tapped Continue on the avatar step. The tap uploaded over HTTP, the
 * upload failed with "Error saving avatar", and the person picked the image
 * again, while the profile update itself (queued in the outbox) had survived.
 * The upload is the outbox's now, as an attachment's is.
 *
 * What is faked is the edge: the storage upload (scripted), the sealed files (a
 * set of ids standing for files on the disk), the connection (a controllable rpc)
 * and the profile publisher (it reads the users row when the row is sent, as the
 * real one does). What is real is everything that decides whether the picture
 * survives: the transaction, the two jobs and the link between them, the
 * flusher, the completion transaction, the take-back.
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 */
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  deleteAsync: jest.fn(async () => {}),
}));
jest.mock("expo-crypto", () => ({}));

import { replaceOwnAvatar, type OwnAvatarDeps } from "@/core/use-cases/profile/ownAvatar";
import { AVATAR_UPLOAD_OP, readAvatarUpload } from "@/core/use-cases/profile/queuedAvatarUpload";
import {
  failAvatarUpload,
  runAvatarUpload,
  type AvatarUploadDeps,
} from "@/core/use-cases/profile/runAvatarUpload";
import {
  PROFILE_PUBLISH_OP,
  readProfilePublishPayload,
} from "@/core/use-cases/profile/publishProfile";
import { refusalOfUpload } from "@/core/use-cases/attachments/queuedUploadJob";
import { OutgoingFileLostError } from "@/shared/attachmentErrors";
import { avatarUploadRefusal } from "@/shared/errorMessages";
import { ownAvatarOf } from "@/shared/ownAvatar";
import { ownAvatarCacheKey } from "@/shared/avatarCache";
import { orderKeyOf } from "@/infrastructure/sync/outboxOrder";
import { UserRepository } from "@/data/repositories/UserRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RequestNeverSentError } from "@/infrastructure/sync/types";
import {
  isErasablePath,
  outgoingFilePathFor,
  pendingAvatarCopyPathFor,
  setMediaAccount,
} from "@/shared/mediaPaths";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const OTHER = "other";
const NEVER_RETRY_MS = 3_600_000;
const OLD_CID = "bafyoldavatar";
const OLD_KEY = "ab".repeat(32);
const KEY_1 = "01".repeat(32);
const KEY_2 = "02".repeat(32);

let f: LocalDbFixture;
const wire = { calls: 0 };

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

// ── The edge, scripted ──────────────────────────────────────────────────────

/** The sealed files and own copies on the "disk": `${account}:${avatar id}`. */
const disk = new Set<string>();
const onDisk = (id: string, account = ME) => disk.has(`${account}:${id}`);
const cidOf = (id: string) => `bafy${id.replace(/-/g, "")}`;
/** The session signed in now: an upload goes out under its token. */
const session: { user: string | null } = { user: ME };
const uploads: string[] = [];
const remembered: Array<{ userId: string; cid: string; localPath: string }> = [];
const discardedFiles: string[] = [];
type UploadStep = (id: string, signal: AbortSignal) => Promise<{ cid: string }>;
const uploadScript: UploadStep[] = [];
/** What the profile publisher saw on the users row when the publish was SENT. */
const published: Array<{ fields: string[]; url: string | null; key: string | null }> = [];

const sdkError = (httpStatus: number | undefined, code: string) =>
  Object.assign(new Error(`storage said ${code}`), { httpStatus, code });

function holdUpload() {
  const held = { release: () => {}, started: false };
  uploadScript.push(
    id =>
      new Promise(resolve => {
        held.started = true;
        held.release = () => resolve({ cid: cidOf(id) });
      }),
  );
  return held;
}

function makeRpc(initial: "connected" | "disconnected") {
  let state: string = initial;
  const listeners = new Set<(s: string) => void>();
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
  return {
    sent,
    setState(next: "connected" | "disconnected") {
      state = next;
      for (const l of listeners) l(next);
    },
    api: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (state !== "connected") throw new RequestNeverSentError("offline", true, "offline");
        wire.calls += 1;
        sent.push({ op, payload: { ...payload } });
        return {};
      },
      subscribe: () => () => {},
      onStateChange: (cb: (s: string) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      getConnectionState: () => state,
    },
  };
}

beforeEach(async () => {
  wire.calls = 0;
  disk.clear();
  uploads.length = 0;
  uploadScript.length = 0;
  remembered.length = 0;
  discardedFiles.length = 0;
  published.length = 0;
  session.user = ME;
  setMediaAccount(ME);
  f = await makeLocalDb();
  // The account's own row, holding the avatar the profile holds today.
  f.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, profile_picture_url, avatar_encryption_key, is_active, created_at, updated_at)
       VALUES (?, 'me', 'Me', ?, ?, 1, 't', 't')`,
    )
    .run(ME, OLD_CID, OLD_KEY);
});
afterEach(async () => {
  setMediaAccount(null);
  await f.close();
});

const userRepo = () => new UserRepository(f.db as never);
const outboxFor = (account = ME) => new OutboxRepository(f.db as never, account);

function ownAvatarDeps(): OwnAvatarDeps {
  return {
    db: f.db,
    userRepo: userRepo(),
    outbox: outboxFor(),
    discardPendingFiles: async (id, account) => {
      discardedFiles.push(id);
      disk.delete(`${account}:${id}`);
    },
  };
}

function uploadDeps(over: Partial<AvatarUploadDeps> = {}): AvatarUploadDeps {
  return {
    db: f.db,
    outbox: outboxFor(),
    userRepo: userRepo(),
    sessionAccount: () => session.user,
    upload: async input => {
      uploads.push(input.avatarId);
      if (!onDisk(input.avatarId, input.accountId)) throw new OutgoingFileLostError(input.avatarId);
      const step = uploadScript.shift();
      if (step) return step(input.avatarId, input.signal);
      return { cid: cidOf(input.avatarId) };
    },
    discardSealed: async (ids, account) => {
      for (const id of ids) disk.delete(`${account}:${id}`);
    },
    discardPendingFiles: async (id, account) => {
      discardedFiles.push(id);
      disk.delete(`${account}:${id}`);
    },
    rememberOwnCopy: async input => void remembered.push(input),
    ...over,
  };
}

/** The tap: the picture is sealed (on the disk), then the rows are written. */
async function pick(avatarId: string, keyHex: string) {
  disk.add(`${ME}:${avatarId}`);
  await replaceOwnAvatar(
    { userId: ME, choice: { kind: "upload", avatarId, keyHex } },
    ownAvatarDeps(),
  );
}

function startFlusher(
  rpc: ReturnType<typeof makeRpc>,
  opts: { maxAttempts?: number; avatar?: Partial<AvatarUploadDeps> } = {},
) {
  const { deps } = makeDeps(makeOutbox([]), rpc.api.invoke as never);
  const ad = uploadDeps(opts.avatar);
  const live = {
    ...deps,
    rpc: rpc.api,
    outbox: outboxFor(),
    emitter: f.emitter,
    db: f.db,
    sentCallCount: () => wire.calls,
    runAvatarUpload: (input: never) => runAvatarUpload(input, ad),
    failAvatarUpload: (input: never) => failAvatarUpload(input, ad),
    // The publisher reads the avatar from the users row WHEN IT SENDS (ProfilePublisher).
    publishProfile: async (row: { payload: string }) => {
      const u = userRow();
      published.push({
        fields: readProfilePublishPayload(row.payload).fields,
        url: u.profile_picture_url,
        key: u.avatar_encryption_key,
      });
      return { version: 1, epoch: 1, rotated: false };
    },
  };
  return OutboxFlusher.create(live as never, {
    backoffMs: [NEVER_RETRY_MS],
    kickDebounceMs: 1,
    maxAttempts: opts.maxAttempts ?? 8,
  });
}

const settle = async (cond: () => boolean) => {
  for (let i = 0; i < 6000 && !cond(); i++) await new Promise(r => setImmediate(r));
  if (!cond()) throw new Error("condition not reached");
};

interface OutboxRowShape {
  outbox_id: string;
  op: string;
  status: string;
  attempts: number;
  terminal: number;
  payload: string;
  failed_reason: string | null;
  parent_outbox_id: string | null;
  order_key: string | null;
  idempotency_key: string;
}
const jobs = (op: string) =>
  f.raw
    .prepare(`SELECT * FROM outbox WHERE op = ? ORDER BY enqueued_at`)
    .all(op) as unknown as OutboxRowShape[];
const job = (op: string) => jobs(op)[0];
const userRow = () =>
  f.raw.prepare(`SELECT * FROM users WHERE user_id = ?`).get(ME) as {
    profile_picture_url: string | null;
    avatar_encryption_key: string | null;
    avatar_pending_id: string | null;
    avatar_pending_key: string | null;
  };
const networkBack = () => f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL`).run();

// ── The tap ─────────────────────────────────────────────────────────────────

describe("the tap queues the upload and touches no network", () => {
  it("offline: the row has a pending avatar, the upload job is queued with the publish as its child, nothing is sent", async () => {
    const rpc = makeRpc("disconnected");
    await pick("av-1", KEY_1);

    // MUTATION: the upload put back in the tap — it runs here and offline throws.
    expect(uploads).toEqual([]);
    expect(rpc.sent).toEqual([]);
    expect(wire.calls).toBe(0);

    // The pending avatar is on the row; the avatar the profile holds is untouched.
    expect(userRow()).toMatchObject({
      avatar_pending_id: "av-1",
      avatar_pending_key: KEY_1,
      profile_picture_url: OLD_CID,
      avatar_encryption_key: OLD_KEY,
    });
    expect(onDisk("av-1")).toBe(true);

    const upload = job(AVATAR_UPLOAD_OP);
    const publish = job(PROFILE_PUBLISH_OP);
    expect(upload).toMatchObject({ status: "PENDING", parent_outbox_id: null });
    expect(readAvatarUpload(upload.payload)).toEqual({ user_id: ME, avatar_id: "av-1" });
    // MUTATION: the parent link dropped — the publish would reach the server before the
    // picture is stored, and publish the avatar the profile held.
    expect(publish.parent_outbox_id).toBe(upload.outbox_id);
    expect(readProfilePublishPayload(publish.payload).fields).toEqual(["avatar"]);
    // Ordered per account's avatar.
    expect(upload.order_key).toBe(`avatar:${ME}`);
    expect(orderKeyOf(AVATAR_UPLOAD_OP, { user_id: ME })).toBe(`avatar:${ME}`);
  });

  it("keeps the key and every path out of the outbox", async () => {
    await pick("av-1", KEY_1);
    // The outbox table is not encrypted.
    for (const op of [AVATAR_UPLOAD_OP, PROFILE_PUBLISH_OP]) {
      const payload = job(op).payload;
      expect(payload).not.toContain(KEY_1);
      expect(payload).not.toContain("file://");
    }
  });

  it("a pending avatar leaves the avatar the profile holds alone: no picker file is named for a url that does not exist yet", async () => {
    const before = ownAvatarOf(userRow());
    await pick("av-1", KEY_1);
    // The picker mirror reads exactly this: the held url and key, never the pending ones.
    expect(ownAvatarOf(userRow())).toEqual(before);
    expect(before).toEqual({ avatarUrl: OLD_CID, avatarEncryptionKey: OLD_KEY });
  });

  it("writes nothing and removes the sealed files when the rows cannot be written", async () => {
    disk.add(`${ME}:av-1`);
    const deps = ownAvatarDeps();
    const failing = {
      ...deps,
      outbox: {
        ...deps.outbox,
        enqueue: async () => {
          throw new Error("disk full");
        },
        discardIf: deps.outbox.discardIf.bind(deps.outbox),
      },
    } as OwnAvatarDeps;
    await expect(
      replaceOwnAvatar(
        { userId: ME, choice: { kind: "upload", avatarId: "av-1", keyHex: KEY_1 } },
        failing,
      ),
    ).rejects.toThrow("disk full");
    expect(userRow().avatar_pending_id).toBeNull();
    expect(jobs(AVATAR_UPLOAD_OP)).toHaveLength(0);
    expect(jobs(PROFILE_PUBLISH_OP)).toHaveLength(0);
    expect(onDisk("av-1")).toBe(false);
  });

  it("removing the avatar, or choosing an external one, is a plain profile update: nothing to upload", async () => {
    await replaceOwnAvatar({ userId: ME, choice: { kind: "none" } }, ownAvatarDeps());
    expect(userRow()).toMatchObject({ profile_picture_url: null, avatar_encryption_key: null });
    expect(jobs(AVATAR_UPLOAD_OP)).toHaveLength(0);
    const publish = jobs(PROFILE_PUBLISH_OP);
    expect(publish).toHaveLength(1);
    expect(publish[0].parent_outbox_id).toBeNull();

    await replaceOwnAvatar(
      { userId: ME, choice: { kind: "url", url: "https://nft/img.png" } },
      ownAvatarDeps(),
    );
    expect(userRow()).toMatchObject({
      profile_picture_url: "https://nft/img.png",
      avatar_encryption_key: null,
    });
    expect(jobs(AVATAR_UPLOAD_OP)).toHaveLength(0);
  });
});

// ── The outbox uploads, then publishes ──────────────────────────────────────

describe("the outbox uploads when it can, and publishes after", () => {
  it("offline: no attempt is spent and nothing is tried; online: upload, then the row holds the picture, then the publish reads it", async () => {
    const rpc = makeRpc("disconnected");
    await pick("av-1", KEY_1);
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job(AVATAR_UPLOAD_OP).failed_reason === "NOT_SENT");

    // The never-sent rule: waiting for the connection spends no attempt.
    // MUTATION: the connection not asked — the upload is tried offline and burns an attempt.
    expect(job(AVATAR_UPLOAD_OP)).toMatchObject({ status: "PENDING", attempts: 0 });
    expect(uploads).toEqual([]);
    expect(userRow().avatar_pending_id).toBe("av-1");
    expect(published).toEqual([]);

    rpc.setState("connected");
    await settle(() => job(PROFILE_PUBLISH_OP).status === "SYNCED");
    await flusher.stop();

    expect(uploads).toEqual(["av-1"]);
    // The row now HOLDS the picture, with the pending key, and nothing is pending.
    expect(userRow()).toEqual(
      expect.objectContaining({
        profile_picture_url: cidOf("av-1"),
        avatar_encryption_key: KEY_1,
        avatar_pending_id: null,
        avatar_pending_key: null,
      }),
    );
    // The publish was sent after the upload and read the NEW avatar from the row.
    // MUTATION: the publish sent first — it carries the avatar the profile held.
    expect(published).toEqual([{ fields: ["avatar"], url: cidOf("av-1"), key: KEY_1 }]);
    expect(job(AVATAR_UPLOAD_OP).status).toBe("SYNCED");
    // The sealed upload is spent; the phone's own copy is indexed under the content id.
    expect(onDisk("av-1")).toBe(false);
    expect(remembered).toEqual([
      {
        userId: ME,
        cid: cidOf("av-1"),
        localPath: pendingAvatarCopyPathFor(ME, "av-1"),
      },
    ]);
  });

  it("a gateway that answers 503 is retried, and the picture survives until it answers", async () => {
    const rpc = makeRpc("connected");
    await pick("av-1", KEY_1);
    uploadScript.push(async () => {
      throw sdkError(503, "SERVICE_UNAVAILABLE");
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job(AVATAR_UPLOAD_OP).attempts === 1);

    // A transient answer spends an attempt and fails nothing.
    expect(job(AVATAR_UPLOAD_OP)).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(userRow()).toMatchObject({ avatar_pending_id: "av-1", profile_picture_url: OLD_CID });
    expect(onDisk("av-1")).toBe(true);
    expect(published).toEqual([]);

    networkBack();
    flusher.kick();
    await settle(() => job(PROFILE_PUBLISH_OP).status === "SYNCED");
    await flusher.stop();
    expect(uploads).toEqual(["av-1", "av-1"]);
    expect(userRow().profile_picture_url).toBe(cidOf("av-1"));
  });

  it.each([
    ["a 404 (a node that lacks the route)", 404, "NOT_FOUND"],
    ["a 403 without a code of the account", 403, "FORBIDDEN"],
    ["a 500", 500, "INTERNAL"],
  ])("%s is retried, never final", async (_name, status, code) => {
    const err = sdkError(status, code);
    expect(refusalOfUpload(err)).toBeNull();
    const rpc = makeRpc("connected");
    await pick("av-1", KEY_1);
    uploadScript.push(async () => {
      throw err;
    });
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job(AVATAR_UPLOAD_OP).attempts === 1);
    await flusher.stop();
    expect(job(AVATAR_UPLOAD_OP)).toMatchObject({ status: "PENDING", terminal: 0 });
    expect(userRow().avatar_pending_id).toBe("av-1");
    expect(onDisk("av-1")).toBe(true);
  });

  it("a 413 is refused for good, by name: nothing is pending, the files are gone, the publish ends with its parent", async () => {
    const rpc = makeRpc("connected");
    await pick("av-1", KEY_1);
    // The SDK's own error for a 413 whose body names no code (`SDKError.fromResponse`).
    uploadScript.push(async () => {
      throw sdkError(413, "HTTP_413");
    });
    const failed: Array<Record<string, unknown>> = [];
    f.emitter.on("outbox_op_failed", p => void failed.push(p as Record<string, unknown>));
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job(AVATAR_UPLOAD_OP).status === "FAILED");
    await settle(() => job(PROFILE_PUBLISH_OP).status === "FAILED");
    await flusher.stop();

    // MUTATION: the 413 left to retry — the job spins for ever on a picture the storage will not take.
    expect(job(AVATAR_UPLOAD_OP)).toMatchObject({
      status: "FAILED",
      terminal: 1,
      failed_reason: "UPLOAD_REFUSED: rejected:HTTP_413",
    });
    expect(job(PROFILE_PUBLISH_OP)).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(job(PROFILE_PUBLISH_OP).failed_reason).toMatch(/^PARENT_FAILED/);
    // The row draws the avatar the profile holds again.
    expect(userRow()).toMatchObject({
      avatar_pending_id: null,
      avatar_pending_key: null,
      profile_picture_url: OLD_CID,
      avatar_encryption_key: OLD_KEY,
    });
    expect(onDisk("av-1")).toBe(false);
    expect(published).toEqual([]);
    // The person is told which fact: the picture's size.
    const refusal = failed.find(p => p.op === AVATAR_UPLOAD_OP)!;
    expect(refusal).toMatchObject({ code: "UPLOAD_REFUSED", reason: "rejected:HTTP_413" });
    expect(avatarUploadRefusal(refusal.reason as string)).toMatchObject({ code: "UPL-011" });
    expect(avatarUploadRefusal("attachment-file-lost")).toMatchObject({ code: "UPL-012" });
  });

  it("a sealed file that is no longer on the phone is refused for good", async () => {
    const rpc = makeRpc("connected");
    await pick("av-1", KEY_1);
    disk.delete(`${ME}:av-1`); // the OS took it back
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job(AVATAR_UPLOAD_OP).status === "FAILED");
    await flusher.stop();
    expect(job(AVATAR_UPLOAD_OP).failed_reason).toBe("UPLOAD_REFUSED: attachment-file-lost");
    expect(userRow().avatar_pending_id).toBeNull();
  });

  it("waits for its own account's session: another account's resident session uploads nothing and spends no attempt", async () => {
    const rpc = makeRpc("connected");
    await pick("av-1", KEY_1);
    session.user = OTHER;
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => job(AVATAR_UPLOAD_OP).failed_reason !== null);

    // MUTATION: the session not asked — the picture goes out under the other account's token.
    expect(uploads).toEqual([]);
    expect(job(AVATAR_UPLOAD_OP)).toMatchObject({ status: "PENDING", attempts: 0, terminal: 0 });
    expect(userRow().avatar_pending_id).toBe("av-1");
    expect(onDisk("av-1")).toBe(true);

    session.user = ME;
    networkBack();
    flusher.kick();
    await settle(() => job(PROFILE_PUBLISH_OP).status === "SYNCED");
    await flusher.stop();
    expect(uploads).toEqual(["av-1"]);
  });

  it("the completion is one transaction: a settle that fails leaves the row and the job as they were", async () => {
    const rpc = makeRpc("connected");
    await pick("av-1", KEY_1);
    const real = outboxFor();
    let failOnce = true;
    const flusher = startFlusher(rpc, {
      avatar: {
        outbox: {
          findById: real.findById.bind(real),
          discardTree: real.discardTree.bind(real),
          markSynced: async (id: string, tx?: never) => {
            if (failOnce) {
              failOnce = false;
              throw new Error("the settle failed");
            }
            return real.markSynced(id, tx);
          },
        },
      },
    });
    await flusher.start();
    await settle(() => job(AVATAR_UPLOAD_OP).attempts === 1);

    // MUTATION: the row written outside the transaction — the picture is on the row with
    // its job unsettled, and the next run uploads it again over a state that moved.
    expect(userRow()).toMatchObject({
      profile_picture_url: OLD_CID,
      avatar_encryption_key: OLD_KEY,
      avatar_pending_id: "av-1",
    });
    expect(job(AVATAR_UPLOAD_OP).status).toBe("PENDING");
    expect(published).toEqual([]);

    networkBack();
    flusher.kick();
    await settle(() => job(PROFILE_PUBLISH_OP).status === "SYNCED");
    await flusher.stop();
    expect(userRow()).toMatchObject({
      profile_picture_url: cidOf("av-1"),
      avatar_pending_id: null,
    });
  });

  it("a restart between the tap and the upload still uploads it once", async () => {
    const offline = makeRpc("disconnected");
    await pick("av-1", KEY_1);
    const first = startFlusher(offline);
    await first.start();
    await settle(() => job(AVATAR_UPLOAD_OP).failed_reason === "NOT_SENT");
    await first.stop();

    const online = makeRpc("disconnected");
    const second = startFlusher(online);
    await second.start();
    online.setState("connected");
    await settle(() => job(PROFILE_PUBLISH_OP).status === "SYNCED");
    await second.stop();
    expect(uploads).toEqual(["av-1"]);
    expect(published).toHaveLength(1);
  });
});

// ── A newer choice takes the older back ─────────────────────────────────────

describe("a newer avatar takes the pending one back", () => {
  it("removes the older job, its publish and its files in the transaction of the newer pick", async () => {
    await pick("av-1", KEY_1);
    await pick("av-2", KEY_2);

    // Exactly one job and one publish remain, and they are the newer pick's.
    expect(jobs(AVATAR_UPLOAD_OP).map(j => readAvatarUpload(j.payload).avatar_id)).toEqual([
      "av-2",
    ]);
    expect(jobs(PROFILE_PUBLISH_OP)).toHaveLength(1);
    expect(jobs(PROFILE_PUBLISH_OP)[0].parent_outbox_id).toBe(job(AVATAR_UPLOAD_OP).outbox_id);
    expect(userRow()).toMatchObject({ avatar_pending_id: "av-2", avatar_pending_key: KEY_2 });
    // MUTATION: the older files left behind.
    expect(onDisk("av-1")).toBe(false);
    expect(onDisk("av-2")).toBe(true);
    expect(discardedFiles).toEqual(["av-1"]);
  });

  it("removing the avatar, or choosing an NFT, takes a pending picture back too", async () => {
    await pick("av-1", KEY_1);
    await replaceOwnAvatar({ userId: ME, choice: { kind: "none" } }, ownAvatarDeps());
    expect(jobs(AVATAR_UPLOAD_OP)).toHaveLength(0);
    expect(userRow()).toMatchObject({
      avatar_pending_id: null,
      profile_picture_url: null,
    });
    expect(jobs(PROFILE_PUBLISH_OP)).toHaveLength(1);
    expect(onDisk("av-1")).toBe(false);
  });

  it("an upload in flight for the older pick ends moot: it never lands over the newer one", async () => {
    const rpc = makeRpc("connected");
    await pick("av-1", KEY_1);
    const held = holdUpload();
    const flusher = startFlusher(rpc);
    await flusher.start();
    await settle(() => held.started);
    expect(job(AVATAR_UPLOAD_OP).status).toBe("INFLIGHT");

    // The newer pick commits while the older upload is in the air.
    await pick("av-2", KEY_2);
    held.release();
    await settle(() => job(PROFILE_PUBLISH_OP)?.status === "SYNCED");
    await flusher.stop();

    // MUTATION: the completion not conditional on the pending avatar — the older cid
    // lands on the row (or the older key opens the newer cid).
    expect(userRow()).toMatchObject({
      profile_picture_url: cidOf("av-2"),
      avatar_encryption_key: KEY_2,
      avatar_pending_id: null,
    });
    expect(uploads).toEqual(["av-1", "av-2"]);
    expect(published).toEqual([{ fields: ["avatar"], url: cidOf("av-2"), key: KEY_2 }]);
  });
});

// ── The erase and the names ────────────────────────────────────────────────

describe("the files are the account's, named once", () => {
  it("the sealed upload and the phone's own copy are erasable account files", () => {
    // `eraseAccountFiles` deletes `outgoingRootFor(account)` and the account's media directory.
    expect(isErasablePath(outgoingFilePathFor(ME, "av-1"), ME)).toBe(true);
    expect(isErasablePath(pendingAvatarCopyPathFor(ME, "av-1"), ME)).toBe(true);
    expect(isErasablePath(pendingAvatarCopyPathFor(ME, "av-1"), OTHER)).toBe(false);
  });

  it("the cache key the upload indexes the copy under is the one the readers look up", () => {
    // avatarFetch's `userAvatarCacheKey` (which UserAvatar reaches through avatarFetch's
    // `resolveAvatarCacheKey`) and the picker mirror's `accountCacheKey` spell it
    // `user_avatar_<user>_<url>`; the UI modules cannot be loaded under Node, so the spelling is
    // held here and read off them by the source check below.
    expect(ownAvatarCacheKey(ME, "bafyx")).toBe(`user_avatar_${ME}_bafyx`);
    for (const file of [
      "src/ui/UserAvatar/avatarFetch.ts",
      "src/features/auth/services/pickerAvatarMirror.ts",
    ]) {
      expect(readFileSync(resolve(__dirname, "../..", file), "utf8")).toContain(
        "`user_avatar_${userId}_${avatarUrl}`",
      );
    }
    // UserAvatar spells no key of its own: the one function names what it stores and draws.
    const userAvatar = readFileSync(
      resolve(__dirname, "../..", "src/ui/UserAvatar/UserAvatar.tsx"),
      "utf8",
    );
    expect(userAvatar).toContain("resolveAvatarCacheKey,");
    expect(userAvatar).not.toContain("user_avatar_");
  });
});
