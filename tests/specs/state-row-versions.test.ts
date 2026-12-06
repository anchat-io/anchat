/**
 * A send saves ratchet state only if nothing moved it since the send loaded it
 * (migration 0061).
 *
 * Two sends that loaded one session stepped one chain key: two messages under
 * one key and one nonce, and the later save silently overwrote the earlier.
 * These run against real SQLite, because the guarantee is a property of the
 * statement that writes the row, not of anything a fake could stand in for.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import {
  ConcurrentStateWrite,
  retryOnConcurrentStateWrite,
} from "@/data/repositories/ConcurrentStateWrite";
import type { Tx } from "@/infrastructure/db";

const session = (sealed: string) => ({
  peer_user_id: "bob",
  peer_device_id: "android-1",
  sealed_state: sealed,
  sealed_header_keys: `keys-${sealed}`,
  send_highwater: 1,
  updated_at: "2026-09-24T12:00:00.000Z",
  session_id: "s-1",
  handshake_id: null,
});

let fixture: LocalDbFixture;
beforeEach(async () => {
  fixture = await makeLocalDb();
});
afterEach(async () => {
  await fixture.close();
});

const inTx = <T>(fn: (tx: Tx) => Promise<T>) => fixture.db.runInTransaction(fn);

describe("ratchet session saves", () => {
  it("refuse a send whose loaded version is no longer the row's", async () => {
    const repo = new RatchetSessionRepository(fixture.db as never);
    await inTx(tx => repo.saveSend(session("v0"), "absent", tx));
    const loaded = await repo.find("bob", "android-1", "fresh");

    // Another send lands first.
    await inTx(tx => repo.saveSend(session("other"), { version: loaded!.row_version }, tx));

    await expect(
      inTx(tx => repo.saveSend(session("stale"), { version: loaded!.row_version }, tx)),
    ).rejects.toBeInstanceOf(ConcurrentStateWrite);
    expect((await repo.find("bob", "android-1", "fresh"))!.sealed_state).toBe("other");
  });

  it("refuse a first handshake when a session became active meanwhile", async () => {
    const repo = new RatchetSessionRepository(fixture.db as never);
    await inTx(tx => repo.saveSend(session("theirs"), "absent", tx));
    await expect(
      inTx(tx => repo.saveSend({ ...session("mine"), session_id: "s-2" }, "absent", tx)),
    ).rejects.toBeInstanceOf(ConcurrentStateWrite);
  });

  it("move the version on every write, receives included", async () => {
    const repo = new RatchetSessionRepository(fixture.db as never);
    await inTx(tx => repo.saveSend(session("a"), "absent", tx));
    const first = (await repo.find("bob", "android-1", "fresh"))!.row_version;
    await inTx(tx => repo.saveReceived(session("b"), { sessionId: "s-1", version: first }, tx));
    expect((await repo.find("bob", "android-1", "fresh"))!.row_version).toBe(first + 1);
  });

  it("refuse a send on a session a receive has just replaced as the active one", async () => {
    // A receive on another session makes THAT one active: a send still
    // holding the previous one must start over on the new, not save over it.
    const repo = new RatchetSessionRepository(fixture.db as never);
    await inTx(tx => repo.saveSend(session("mine"), "absent", tx));
    const loaded = (await repo.find("bob", "android-1", "fresh"))!;
    await inTx(async tx => {
      await repo.saveReceived({ ...session("theirs"), session_id: "s-2" }, "new", tx);
      await repo.activate("bob", "android-1", "s-2", tx);
    });
    await expect(
      inTx(tx => repo.saveSend(session("stale"), { version: loaded.row_version }, tx)),
    ).rejects.toBeInstanceOf(ConcurrentStateWrite);
  });
});

describe("own sender chain saves", () => {
  const chain = (sealed: string, epoch = 1) => ({
    conversation_id: "g-1",
    sender_user_id: "me",
    sender_device_id: "ios-me",
    epoch,
    sealed_state: sealed,
    updated_at: "2026-09-24T12:00:00.000Z",
  });

  it("refuse two sends stepping the same iteration", async () => {
    const repo = new SenderKeyRepository(fixture.db as never);
    await inTx(tx => repo.save(chain("n0"), tx, "absent"));
    const loaded = await repo.findCurrent("g-1", "me", "ios-me", "fresh");

    await inTx(tx => repo.save(chain("n1"), tx, { version: loaded!.row_version }));
    await expect(
      inTx(tx => repo.save(chain("n1-again"), tx, { version: loaded!.row_version })),
    ).rejects.toBeInstanceOf(ConcurrentStateWrite);
  });

  it("refuse two sends minting the same epoch", async () => {
    const repo = new SenderKeyRepository(fixture.db as never);
    await inTx(tx => repo.save(chain("mint-a", 2), tx, "absent"));
    await expect(inTx(tx => repo.save(chain("mint-b", 2), tx, "absent"))).rejects.toBeInstanceOf(
      ConcurrentStateWrite,
    );
  });
});

describe("retryOnConcurrentStateWrite", () => {
  it("starts a send over when it lost the race, and returns what the retry produced", async () => {
    let attempts = 0;
    const retried: number[] = [];
    const out = await retryOnConcurrentStateWrite(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new ConcurrentStateWrite("session");
        return "sent";
      },
      (_err, n) => retried.push(n),
    );
    expect(out).toBe("sent");
    expect(retried).toEqual([1]);
  });

  it("does not retry anything else", async () => {
    let attempts = 0;
    await expect(
      retryOnConcurrentStateWrite(
        async () => {
          attempts += 1;
          throw new Error("offline");
        },
        () => {},
      ),
    ).rejects.toThrow("offline");
    expect(attempts).toBe(1);
  });

  it("gives up after its bound — a send that keeps losing is broken, not racing", async () => {
    await expect(
      retryOnConcurrentStateWrite(
        async () => {
          throw new ConcurrentStateWrite("session");
        },
        () => {},
        3,
      ),
    ).rejects.toBeInstanceOf(ConcurrentStateWrite);
  });
});
