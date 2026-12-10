/**
 * The write path, local-first.
 *
 * An edit writes the local row and queues its outbox rows in ONE transaction and
 * returns; the network is the flusher's, later. Real SQLite, the real
 * repositories and use cases, and — for the last block — the REAL OutboxFlusher
 * with a scripted publisher.
 *
 * RULE FOR THIS FILE: every assertion traces to one of these rules:
 * a row names fields, never values or ciphertext; the two halves of a flag are
 * queued together; "don't accept calls" never reaches a profile; a rename
 * precedes the publish that carries it.
 */
import {
  toggleCallsDisabledGlobal,
  toggleIncognito,
  toggleScreenshotBlock,
  updateProfile,
} from "@/core/use-cases/settings";
import {
  PROFILE_PUBLISH_OP,
  USERNAME_SET_OP,
  mintOwnProfileRoot,
  queueProfilePublish,
  readProfilePublishPayload,
} from "@/core/use-cases/profile/publishProfile";
import { replaceOwnAvatar } from "@/core/use-cases/profile/ownAvatar";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { UserRepository, UserSettingsRepository } from "@/data/repositories/UserRepositories";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { fakeSealer } from "../helpers/profileFixture";

const ME = "me";
let f: LocalDbFixture;
let outbox: OutboxRepository;
let userRepo: UserRepository;
let settingsRepo: UserSettingsRepository;
let keys: ProfileKeyRepository;
let flusher: OutboxFlusher | null = null;

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  userRepo = new UserRepository(f.db as never);
  settingsRepo = new UserSettingsRepository(f.db as never);
  keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  f.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at)
       VALUES (?, 'Me', 'Me', 1, 'OFFLINE', 't', 't')`,
    )
    .run(ME);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
});

interface OutboxRowRaw {
  outbox_id: string;
  op: string;
  payload: string;
  order_key: string | null;
  parent_outbox_id: string | null;
  status: string;
  terminal: number;
}
const rows = () =>
  f.raw
    .prepare(
      `SELECT outbox_id, op, payload, order_key, parent_outbox_id, status, terminal FROM outbox ORDER BY enqueued_at, rowid`,
    )
    .all() as unknown as OutboxRowRaw[];
const ops = () => rows().map(r => r.op);
const userRow = () =>
  f.raw.prepare(`SELECT * FROM users WHERE user_id = ?`).get(ME) as Record<string, unknown>;

const deps = () => ({ db: f.db, userRepo, outbox });

describe("an edit is one local transaction and one outbox row", () => {
  it("writes the row, queues ONE profile.publish naming the field — never its value, never a ciphertext", async () => {
    await updateProfile({ userId: ME, changes: { display_name: "Marta the Great" } }, deps());

    expect(userRow().display_name).toBe("Marta the Great");
    expect(ops()).toEqual([PROFILE_PUBLISH_OP]);
    const [r] = rows();
    expect(readProfilePublishPayload(r.payload)).toEqual({
      user_id: ME,
      fields: ["display_name"],
      rotate: false,
      rotate_from: null,
      // When the person set it: a later edit on another device outranks it.
      set_at: expect.any(Number),
      // Typed by the person: published whatever the server holds.
      if_unpublished: false,
    });
    expect(r.payload).not.toContain("Marta the Great");
    // Ordered per account (outboxOrder FAMILIES).
    expect(r.order_key).toBe(`profile:${ME}`);
  });

  it("an avatar change names the avatar field, once, and goes through replaceOwnAvatar", async () => {
    await replaceOwnAvatar(
      { userId: ME, choice: { kind: "url", url: "https://nft/img.png" } },
      { db: f.db, userRepo, outbox, discardPendingFiles: async () => {} },
    );
    expect(readProfilePublishPayload(rows()[0].payload).fields).toEqual(["avatar"]);
    expect(rows()).toHaveLength(1);
  });

  it("a rename queues username.set FIRST and the publish as its child: a name the server refused never reaches a profile", async () => {
    await updateProfile({ userId: ME, changes: { username: "NewName", bio: "hi" } }, deps());

    expect(ops()).toEqual([USERNAME_SET_OP, PROFILE_PUBLISH_OP]);
    const [rename, publish] = rows();
    // `held_username`: the name the server holds before this rename, for the refusal to give back.
    expect(JSON.parse(rename.payload)).toEqual({
      user_id: ME,
      username: "NewName",
      held_username: "Me",
    });
    expect(rename.order_key).toBe(`username:${ME}`);
    expect(publish.parent_outbox_id).toBe(rename.outbox_id);
    expect(readProfilePublishPayload(publish.payload).fields).toEqual(["username", "bio"]);
  });

  it("two edits in the same instant are two rows, not one ignored", async () => {
    await Promise.all([
      updateProfile({ userId: ME, changes: { bio: "one" } }, deps()),
      updateProfile({ userId: ME, changes: { display_name: "two" } }, deps()),
    ]);
    expect(ops()).toEqual([PROFILE_PUBLISH_OP, PROFILE_PUBLISH_OP]);
  });

  it("a failure while queueing rolls the local write back with it", async () => {
    const failing = {
      ...deps(),
      outbox: {
        enqueue: async () => {
          throw new Error("outbox down");
        },
      },
    };
    await expect(
      updateProfile({ userId: ME, changes: { display_name: "Lost" } }, failing as never),
    ).rejects.toThrow("outbox down");
    expect(userRow().display_name).toBe("Me");
    expect(rows()).toEqual([]);
  });

  it("refuses a publish that names neither a field nor a rotation, and a payload that is not one", async () => {
    await expect(
      f.db.runInTransaction(tx => queueProfilePublish({ userId: ME, fields: [] }, { outbox }, tx)),
    ).rejects.toThrow(/names a field or a rotation/);
    expect(() =>
      readProfilePublishPayload(JSON.stringify({ user_id: ME, fields: ["bio"] })),
    ).toThrow();
    expect(() =>
      readProfilePublishPayload(JSON.stringify({ user_id: ME, fields: ["tier"], rotate: false })),
    ).toThrow();
  });
});

describe("the three flags", () => {
  it.each([
    ["Ghost Trail", toggleIncognito, "ghost_trail_enabled"],
    ["Screenshot Block", toggleScreenshotBlock, "screenshot_block_enabled"],
  ] as const)(
    "%s: ONE act, the local row and BOTH halves — the server's copy and the profile — in one transaction",
    async (_name, toggle, flag) => {
      await toggle({ userId: ME, enabled: true }, deps());

      expect(userRow()[flag]).toBe(1);
      expect(ops().sort()).toEqual([PROFILE_PUBLISH_OP, "user-settings.update"].sort());
      const settings = rows().find(r => r.op === "user-settings.update")!;
      expect(JSON.parse(settings.payload).changes).toEqual({ [flag]: 1 });
      const publish = rows().find(r => r.op === PROFILE_PUBLISH_OP)!;
      // The profile row names the flag; its value is read from the local row when it flushes.
      expect(readProfilePublishPayload(publish.payload).fields).toEqual([flag]);
      expect(publish.payload).not.toContain('"enabled"');
    },
  );

  it("turning a flag off after on queues the SAME shape, so a retry of either half converges on the local value", async () => {
    await toggleIncognito({ userId: ME, enabled: true }, deps());
    await toggleIncognito({ userId: ME, enabled: false }, deps());
    expect(userRow().ghost_trail_enabled).toBe(0);
    expect(rows().filter(r => r.op === PROFILE_PUBLISH_OP).length).toBe(2);
  });

  it("'don't accept calls' is the account's own record and the mailboxes' flag, no profile row (peers must never learn it)", async () => {
    // The `calls-off` record (its projection is the settings row) and
    // `mailbox.rings-off`; the server's settings row no longer carries it.
    const put = jest.fn(async () => undefined);
    await toggleCallsDisabledGlobal(
      { enabled: true },
      { db: f.db, records: { put, read: async () => null }, outbox },
    );

    expect(put).toHaveBeenCalledWith("calls-off", "self", { off: true }, expect.anything());
    expect(ops()).toEqual(["mailbox.rings-off"]);
    expect(JSON.parse(rows()[0].payload)).toEqual({ off: true });
    // MUTATION: a profile row for it would tell every contact; a settings row the server refuses.
    expect(ops()).not.toContain(PROFILE_PUBLISH_OP);
    expect(ops()).not.toContain("user-settings.update");
    expect(Object.keys(userRow())).not.toContain("calls_disabled_global");
  });
});

describe("the profile root is minted once, at signup", () => {
  beforeAll(() => runRngHealthCheck());

  it("mints epoch 1 sealed, and a second mint keeps the first (a resumed signup)", async () => {
    expect(await f.db.runInTransaction(tx => mintOwnProfileRoot(ME, { keys }, tx))).toEqual({
      minted: true,
    });
    const first = await keys.getOwnFresh(ME);
    expect(first).toMatchObject({ epoch: 1, version: 0, dirty: false });
    expect(first!.root.length).toBe(32);
    expect(await f.db.runInTransaction(tx => mintOwnProfileRoot(ME, { keys }, tx))).toEqual({
      minted: false,
    });
    expect(Buffer.from((await keys.getOwnFresh(ME))!.root).equals(Buffer.from(first!.root))).toBe(
      true,
    );
  });

  it("the signup's transaction holds the root AND the first publish, or neither", async () => {
    await expect(
      f.db.runInTransaction(async tx => {
        await mintOwnProfileRoot(ME, { keys }, tx);
        await queueProfilePublish(
          { userId: ME, fields: ["username", "display_name", "avatar"] },
          { outbox },
          tx,
        );
        throw new Error("the signup failed afterwards");
      }),
    ).rejects.toThrow();
    expect(await keys.getOwnFresh(ME)).toBeNull();
    expect(rows()).toEqual([]);
  });
});

describe("the flusher sends a profile.publish through the publisher, and settles it by its own rules", () => {
  /**
   * Runs the flusher until `settled` reads the whole outcome, against a deadline of wall time.
   * Never until the row leaves PENDING: that is its claim, and the settle comes after it.
   */
  async function run(
    publishProfile: (row: unknown) => Promise<unknown>,
    settled: (failed: unknown[]) => boolean,
    queue = true,
  ) {
    if (queue) await updateProfile({ userId: ME, changes: { bio: "x" } }, deps());
    const { deps: base } = makeDeps(makeOutbox([]), async () => ({}));
    const failed: unknown[] = [];
    f.emitter.on("outbox_op_failed", (p?: unknown) => failed.push(p));
    flusher = OutboxFlusher.create(
      {
        ...base,
        outbox,
        db: f.db,
        emitter: f.emitter,
        sentCallCount: (() => {
          let n = 0;
          return () => n++;
        })(),
        publishProfile,
        rpc: {
          invoke: async () => {
            throw new Error("profile.publish must not go through rpc.invoke");
          },
          subscribe: () => () => {},
          onStateChange: () => () => {},
          getConnectionState: () => "connected",
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    const deadline = Date.now() + 3_000;
    while (!settled(failed) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    // A beat for what must not follow (a second refusal said) to show.
    await new Promise(r => setTimeout(r, 30));
    return failed;
  }

  it("success: the row is SYNCED and nothing went through rpc.invoke", async () => {
    const sent: unknown[] = [];
    await run(
      async row => {
        sent.push(row);
        return { version: 1, epoch: 1, rotated: false };
      },
      () => rows()[0]?.status === "SYNCED",
    );
    expect(sent.length).toBe(1);
    expect(rows()[0].status).toBe("SYNCED");
  });

  it("a refusal that names the request as the fault is FINAL (terminal), said once", async () => {
    const failed = await run(
      async () => {
        throw new RpcError({
          code: "VALIDATION_FAILED",
          message: "bio too long",
          retryable: false,
        });
      },
      said => rows()[0]?.status === "FAILED" && said.length > 0,
    );
    expect(rows()[0]).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ op: PROFILE_PUBLISH_OP, code: "VALIDATION_FAILED" });
  });

  it("a retryable failure (the compare-and-set lost five times in one flush) backs off and is NOT terminal", async () => {
    let tries = 0;
    // Tried, then PENDING again: the claim (INFLIGHT) came between, so this is the retry's write.
    const failed = await run(
      async () => {
        tries++;
        throw new RpcError({
          code: "CONFLICT",
          message: "lost the race",
          retryable: true,
          details: { reason: "profile_version" },
        });
      },
      () => tries > 0 && rows()[0]?.status === "PENDING",
    );
    expect(rows()[0].terminal).toBe(0);
    expect(rows()[0].status).toBe("PENDING");
    expect(failed).toEqual([]);
  });
});
