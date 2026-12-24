/**
 * `profile-owner-key-lost` ends. An account
 * with no profile root on this device and no profile row on the server (it never published) — or a
 * row whose epoch no key opens — reaches the NAMED state and its restore banner, and the publish
 * that found it out ENDS: closed for good with its own reason, never a throw the flusher retries
 * for ever. While the account's other devices are still being asked for the root the row backs off
 * like any other and is parked after its attempts.
 *
 * Real SQLite throughout; the server and the roster lookup are scripted.
 */
import { relationsBy } from "../helpers/profileFixture";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { PROFILE_PUBLISH_OP } from "@/core/use-cases/profile/publishProfile";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import {
  ProfileOwnerKeyLostError,
  ProfilePublisher,
} from "@/infrastructure/profile/ProfilePublisher";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { PROFILE_OWNER_KEY_LOST } from "@/infrastructure/profile/ProfileDistribution";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeHarness, SELF, SELF_DEVICE } from "../helpers/profileDistributionHarness";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { fakeSealer, makeOwner } from "../helpers/profileFixture";

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const)
    jest.spyOn(console, m).mockImplementation(() => undefined);
});

const row = (): OutboxRow =>
  ({
    outbox_id: "ob-1",
    op: PROFILE_PUBLISH_OP,
    idempotency_key: "k-1",
    payload: JSON.stringify({ user_id: SELF, fields: ["username"], rotate: false }),
    status: "INFLIGHT",
    attempts: 0,
    conversation_id: null,
    parent_outbox_id: null,
    user_id: SELF,
  }) as never;

describe("the publisher asks what became of the root, and says it by name", () => {
  it("never published, no root, no other device: the state is set, a root of epoch 1 is minted, the publish ENDS as `lost`", async () => {
    const h = await makeHarness({
      rpc: (op: string) => {
        if (op !== "profile.fetch") throw new Error(`unscripted ${op}`);
        return { profiles: [{ user_id: SELF, status: "not_published" }] };
      },
    });
    h.setDevices(SELF, []);
    h.db.raw
      .prepare(
        `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at) VALUES (?, 'Me', 'Me', 1, 'OFFLINE', 't', 't')`,
      )
      .run(SELF);
    const publisher = new ProfilePublisher({
      rpc: {
        invoke: (async (op: string) => {
          throw new Error(`nothing may be sent: ${op}`);
        }) as never,
      },
      db: h.db as never,
      outbox: { updatePayload: async () => 1, unsettledOrParkedPayloads: async () => [] },
      keys: h.keys,
      keyring: h.keyring,
      escrow: { sealFor: async () => ({ kind: "no-recovery-key" }) },
      rosterVersion: async () => 1,
      refreshOwnRoster: async () => undefined,
      requestRecordsPull: () => undefined,
      signerKey: async () => null,
      deviceId: async () => SELF_DEVICE,
      ownerKeyMissing: u => h.dist.ownerKeyMissing(u),
      signer: async () => {
        throw new Error("nothing may be signed");
      },
      // The change notices of an ordinary publish are profile-changed-notice.test.ts's.
      queueChangeNotices: async () => undefined,
      changeNoticeTargets: async () => [],
      regrantNewEpoch: async () => undefined,
    });
    const err = await publisher.publish(row()).catch(e => e);
    expect(err).toBeInstanceOf(ProfileOwnerKeyLostError);
    // MUTATION: a publisher that throws without asking leaves no state and no banner, for ever.
    expect((err as ProfileOwnerKeyLostError).outcome).toBe("lost");
    expect(h.ownState).toEqual([PROFILE_OWNER_KEY_LOST]);
    expect((await h.keys.getOwnFresh(SELF))?.epoch).toBe(1);
    await h.db.close();
  });

  it("with another device left it is `waiting`: the root is asked for, nothing is declared lost", async () => {
    const h = await makeHarness({
      rpc: () => ({ profiles: [{ user_id: SELF, status: "not_published" }] }),
    });
    h.setDevices(SELF, ["dev-me-2"]);
    expect(await h.dist.ownerKeyMissing(SELF)).toBe("waiting");
    expect(h.ownState).toEqual([]);
    expect(await h.keys.getOwnFresh(SELF)).toBeNull();
    await h.db.close();
  });

  it("a second asker while the first is answering is told `waiting`, not given a second mint", async () => {
    const h = await makeHarness({
      rpc: () => ({ profiles: [{ user_id: SELF, status: "not_published" }] }),
    });
    h.setDevices(SELF, []);
    const [a, b] = await Promise.all([h.dist.ownerKeyMissing(SELF), h.dist.ownerKeyMissing(SELF)]);
    expect([a, b].sort()).toEqual(["lost", "waiting"]);
    expect(h.ownState).toEqual([PROFILE_OWNER_KEY_LOST]);
    await h.db.close();
  });
});

describe("the flusher: `lost` ends the row, `waiting` is bounded", () => {
  let f: LocalDbFixture;
  let outbox: OutboxRepository;
  let flusher: OutboxFlusher | null = null;
  beforeEach(async () => {
    f = await makeLocalDb();
    outbox = new OutboxRepository(f.db as never, SELF);
    await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: PROFILE_PUBLISH_OP,
        idempotency_key: "k-1",
        payload: { user_id: SELF, fields: ["username"], rotate: false },
      }),
    );
  });
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
    await f.close();
  });
  const only = () =>
    f.raw
      .prepare(`SELECT status, terminal, attempts, failed_reason FROM outbox WHERE op = ?`)
      .get(PROFILE_PUBLISH_OP) as {
      status: string;
      terminal: number;
      attempts: number;
      failed_reason: string;
    };

  /**
   * Runs the flusher until the row has ended and been said (`outbox_op_failed`, written after the
   * row), against a deadline of wall time; then a beat for a try that must not follow. A fixed
   * time ran out mid-settle under the full suite's load.
   */
  async function drive(outcome: "lost" | "waiting", maxAttempts: number) {
    const base = makeDeps(makeOutbox([]), async () => ({})).deps;
    const failed: unknown[] = [];
    f.emitter.on("outbox_op_failed", (p?: unknown) => failed.push(p));
    let calls = 0;
    flusher = OutboxFlusher.create(
      {
        ...base,
        outbox,
        db: f.db,
        emitter: f.emitter,
        sentCallCount: () => 0,
        publishProfile: async () => {
          calls += 1;
          throw new ProfileOwnerKeyLostError(SELF, outcome);
        },
      } as never,
      { maxAttempts, kickDebounceMs: 1, idleIntervalMs: 10, backoffMs: [1, 1, 1, 1] } as never,
    );
    await flusher.start();
    const deadline = Date.now() + 3_000;
    while (!(only().status === "FAILED" && failed.length > 0) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5));
    }
    await new Promise(r => setTimeout(r, 30));
    return { failed, calls: () => calls };
  }

  it("`lost`: tried ONCE, closed for good, said with its own reason", async () => {
    const { failed, calls } = await drive("lost", 8);
    expect(calls()).toBe(1);
    expect(only()).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(only().failed_reason).toContain("PROFILE_OWNER_KEY_LOST");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      op: PROFILE_PUBLISH_OP,
      code: "PROFILE_OWNER_KEY_LOST",
      reason: "profile-owner-key-lost",
    });
  });

  it("`waiting`: backs off and is PARKED after its attempts — not terminal, not retried without end", async () => {
    const { calls } = await drive("waiting", 3);
    // MUTATION: treating it as `lost` ends it at once; treating it as always-retry never parks it.
    expect(calls()).toBeLessThanOrEqual(3);
    expect(only()).toMatchObject({ status: "FAILED", terminal: 0 });
  });
});

describe("ProfileSync: an account that never published and has no root is in the named state", () => {
  const me = makeOwner(SELF);
  let f: LocalDbFixture;
  let keys: ProfileKeyRepository;
  beforeEach(async () => {
    f = await makeLocalDb();
    keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  });
  afterEach(async () => {
    await f.close();
  });
  const sync = (missing: unknown[]) =>
    new ProfileSync({
      selfUserId: () => SELF,
      acts: () => true,
      // Nobody here is a contact: every profile is the account plane's.
      readRelationsOf: relationsBy(() => "account"),
      doorProfiles: {
        read: async () => {
          throw new Error("no contact here");
        },
      },
      rpc: {
        invoke: (async () => ({ profiles: [{ user_id: SELF, status: "not_published" }] })) as never,
      },
      db: f.db,
      keys,
      signerKey: async () => null,
      carriedFields: async () => [],
      queueKeyring: async () => undefined,
      onKeyMissing: e => void missing.push(e),
      run: () => undefined,
      isRunning: () => true,
    });

  it("asks what became of the root (and only then)", async () => {
    const missing: unknown[] = [];
    const s = sync(missing);
    s.request([SELF], "profile-screen");
    s.start();
    await s.pass();
    // MUTATION: dropping the call leaves such an account with no state and no banner.
    expect(missing).toEqual([
      { ownerUserId: SELF, tier: PROFILE_TIER_FULL, heldEpoch: 0, reason: "grant-missing" },
    ]);
    // With a root present nothing is asked.
    await f.db.runInTransaction(tx =>
      keys.saveOwn({ userId: SELF, epoch: 1, root: me.root, version: 0, dirty: false }, tx),
    );
    const none: unknown[] = [];
    const s2 = sync(none);
    s2.request([SELF], "profile-screen");
    s2.start();
    await s2.pass();
    expect(none).toEqual([]);
  });
});
