/**
 * A profile signed by a device that has not published its keys yet is a wait,
 * never a refusal.
 *
 * A new account's first publish landed; the next one read the server's blob
 * back, and resolving its signer (this very device) asked `prekeys.fetch`,
 * which answers `NOT_FOUND` / `no_signed_prekey` until the device's prekeys
 * land a moment later. The `RpcError` went up as it came — NOT_FOUND, not
 * retryable — so the outbox closed the publish for good, and the restore that
 * followed failed on the same read: two profile changes of a brand new account
 * lost.
 *
 * Now the resolver names it (`ProfileSignerNotPublishedError`, an `OutboxWait`):
 * the outbox holds the row without an attempt, rechecks at a growing floor, and a
 * reader asks again.
 */

import {
  makeSignerKeyResolver,
  PROFILE_SIGNER_NOT_PUBLISHED,
  ProfileSignerNotPublishedError,
} from "@/infrastructure/profile/profileSigner";
import { logger } from "@/infrastructure/logger";
import { OutboxWait, RpcError } from "@/infrastructure/sync/types";
import { waitOf } from "@/infrastructure/sync/outboxWait";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { PROFILE_PUBLISH_OP } from "@/core/use-cases/profile/publishProfile";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";

const USER = "u-1";
const DEVICE = "ios-new";

function resolverFailingWith(err: unknown, ownKey: Uint8Array | null = null) {
  const fetchCredential = jest.fn(async () => {
    throw err;
  });
  const refreshTrust = jest.fn(async () => undefined);
  const resolve = makeSignerKeyResolver({
    trustOf: async () =>
      ({
        accountPublicKey: new Uint8Array(32),
        roster: { rosterVersion: 1, devices: [{ deviceId: DEVICE }] },
      }) as never,
    refreshTrust,
    fetchCredential,
    nowMs: () => Date.now(),
    ownDeviceKey: async (_u, deviceId) => (deviceId === DEVICE ? ownKey : null),
  });
  return { resolve, fetchCredential, refreshTrust };
}

beforeEach(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("the signer resolver", () => {
  it.each(["no_signed_prekey", "no_credential"])(
    "names a listed device whose keys are not published (%s) as a wait",
    async reason => {
      const { resolve } = resolverFailingWith(
        new RpcError({ code: "NOT_FOUND", message: reason, retryable: false, details: { reason } }),
      );
      // MUTATION: rethrowing the RpcError as it came makes this a NOT_FOUND the outbox
      // closes for good.
      const err = await resolve(USER, DEVICE).catch(e => e);
      expect(err).toBeInstanceOf(ProfileSignerNotPublishedError);
      expect(err).not.toBeInstanceOf(RpcError);
      expect(err.detail).toBe(reason);
    },
  );

  it("any other NOT_FOUND, or another failure, goes on as it came", async () => {
    const other = new RpcError({
      code: "NOT_FOUND",
      message: "x",
      retryable: false,
      details: { reason: "something_else" },
    });
    const { resolve } = resolverFailingWith(other);
    await expect(resolve(USER, DEVICE)).rejects.toBe(other);
  });

  it("a lapsed device still signs for nobody (null, not a wait)", async () => {
    const { resolve } = resolverFailingWith(
      new RpcError({ code: "PEER_DEVICE_EXPIRED", message: "lapsed", retryable: false }),
    );
    expect(await resolve(USER, DEVICE)).toBeNull();
  });
});

describe("this device's own blob", () => {
  it("is verified with the key this device holds, never fetched", async () => {
    const own = new Uint8Array(32).fill(7);
    const { resolve, fetchCredential, refreshTrust } = resolverFailingWith(
      new RpcError({
        code: "NOT_FOUND",
        message: "no_signed_prekey",
        retryable: false,
        details: { reason: "no_signed_prekey" },
      }),
      own,
    );
    // MUTATION: dropping the ownDeviceKey check fetches, and the new account's
    // second publish waits for its prekeys.
    expect(await resolve(USER, DEVICE)).toBe(own);
    expect(fetchCredential).not.toHaveBeenCalled();
    expect(refreshTrust).not.toHaveBeenCalled();
  });
});

describe("the outbox waits for it", () => {
  let f: LocalDbFixture;
  let flusher: OutboxFlusher | null = null;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
    await f.close();
  });

  it("is an OutboxWait, classified by the one waitOf the log and the row both ask", () => {
    const err = new ProfileSignerNotPublishedError(USER, DEVICE, "no_signed_prekey");
    expect(err).toBeInstanceOf(OutboxWait);
    expect(err).not.toBeInstanceOf(RpcError);
    expect(waitOf(err, { op: "profile.publish", sentCalls: 0 })).toBe(err);
    expect(err.growing).toBe(true);
  });

  it("holds the publish without spending an attempt, named, and says no failure", async () => {
    const outbox = new OutboxRepository(f.db as never, "me");
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: PROFILE_PUBLISH_OP,
        idempotency_key: "p-1",
        payload: { user_id: USER },
      }),
    );
    const { deps } = makeDeps(makeOutbox([]), async () => ({}));
    let tries = 0;
    flusher = OutboxFlusher.create(
      {
        ...deps,
        outbox,
        db: f.db,
        publishProfile: async () => {
          tries++;
          throw new ProfileSignerNotPublishedError(USER, DEVICE, "no_signed_prekey");
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    const rowOf = () =>
      f.raw
        .prepare(`SELECT status, attempts, failed_reason, terminal FROM outbox WHERE outbox_id = ?`)
        .get(outbox_id) as {
        status: string;
        attempts: number;
        failed_reason: string;
        terminal: number;
      };
    for (let i = 0; i < 400 && !(tries > 0 && rowOf().status === "PENDING"); i++) {
      await new Promise(r => setTimeout(r, 5));
    }
    // MUTATION: the old generic path — the unknown-error retry spends an attempt and logs
    // `outbox.failed`.
    expect(rowOf()).toMatchObject({
      status: "PENDING",
      attempts: 0,
      terminal: 0,
      failed_reason: PROFILE_SIGNER_NOT_PUBLISHED,
    });
    expect(
      (logger.warn as jest.Mock).mock.calls.filter(c => c[0] === "outbox.failed"),
    ).toHaveLength(0);
  });
});
