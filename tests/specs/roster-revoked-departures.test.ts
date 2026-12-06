/**
 * Why a device of our own account left (migration 0107), on real SQLite with
 * the real local schema. The review records it once, from the verified link
 * that took the device off; My devices reads it back to say "signed out" for a
 * phone pruned for disuse and "removed" only for a removal.
 */
import { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
let repo: RosterRevokedIdRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  repo = new RosterRevokedIdRepository(f.db as never);
});
afterEach(async () => {
  await f.close();
});

const USER = "user-1";
/** When the review accepted the link (migration 0162 dates the set from it). */
const SEEN = "2026-10-01T00:00:00.000Z";
/** A `keys_hash` the link before listed a device under: 32 bytes of `b`. */
const keys = (b: number) => new Uint8Array(32).fill(b);

describe("RosterRevokedIdRepository departures", () => {
  it("records why a device left, beside the revoked id the review adds", async () => {
    await f.db.runInTransaction(async tx => {
      await repo.addAll(USER, ["dev-A", "dev-B"], tx, SEEN);
      await repo.recordDepartures(
        USER,
        [
          { deviceId: "dev-A", kind: "lapsed", keysHash: keys(1) },
          { deviceId: "dev-B", kind: "removed", keysHash: keys(2) },
        ],
        tx,
      );
    });
    expect(await repo.departures(USER, "fresh")).toEqual(
      new Map([
        ["dev-A", "lapsed"],
        ["dev-B", "removed"],
      ]),
    );
    expect(await repo.list(USER, "fresh")).toEqual(new Set(["dev-A", "dev-B"]));
  });

  it("keeps the first judgement — a later walk cannot turn a removal into a prune", async () => {
    // A later walk no longer holds the link that took the device off.
    // MUTATION: dropping the `stop_kind IS NULL` guard lets it overwrite.
    await f.db.runInTransaction(tx =>
      repo.recordDepartures(USER, [{ deviceId: "dev-A", kind: "removed", keysHash: keys(1) }], tx),
    );
    await f.db.runInTransaction(tx =>
      repo.recordDepartures(USER, [{ deviceId: "dev-A", kind: "lapsed", keysHash: keys(9) }], tx),
    );
    expect(await repo.departures(USER, "fresh")).toEqual(new Map([["dev-A", "removed"]]));
    // The keys too: what a device ending its session checks the server's
    // pairing against is the listing of the link that took it off, never a
    // later walk's.
    expect(await repo.revokedRecord(USER, "dev-A", "fresh")).toEqual({ listedKeysHash: keys(1) });
  });

  it("does not report a device it never judged", async () => {
    // A row from before the reason was kept is neither fact.
    await f.db.runInTransaction(tx => repo.addAll(USER, ["dev-OLD"], tx, SEEN));
    expect(await repo.departures(USER, "fresh")).toEqual(new Map());
  });

  it("refuses a reason that is neither fact", async () => {
    await expect(
      f.db.runInTransaction(tx =>
        repo.recordDepartures(
          USER,
          [{ deviceId: "dev-A", kind: "gone" as never, keysHash: keys(1) }],
          tx,
        ),
      ),
    ).rejects.toThrow(/CHECK/);
  });
});

describe("RosterRevokedIdRepository listed keys", () => {
  it("keeps, beside why it left, the keys the link before listed the device under", async () => {
    await f.db.runInTransaction(async tx => {
      await repo.addAll(USER, ["dev-A"], tx, SEEN);
      await repo.recordDepartures(
        USER,
        [{ deviceId: "dev-A", kind: "removed", keysHash: keys(7) }],
        tx,
      );
    });
    // MUTATION: the keys not written — no session of a removed device can
    // ever be proved, and none is ever ended.
    expect(await repo.revokedRecord(USER, "dev-A", "fresh")).toEqual({ listedKeysHash: keys(7) });
  });

  it("tells a revoked id without its keys from an id never revoked", async () => {
    // A removal recorded before the keys were kept (0159), and a peer's
    // revoked id: revoked, keys unknown. An id no link took off: absent.
    // MUTATION: both read as null — "our roster lags" and "our roster cannot
    // prove it" are one fact, and the device waits for a walk that never comes.
    await f.db.runInTransaction(tx => repo.addAll(USER, ["dev-OLD"], tx, SEEN));
    expect(await repo.revokedRecord(USER, "dev-OLD", "fresh")).toEqual({ listedKeysHash: null });
    expect(await repo.revokedRecord(USER, "dev-NEVER", "fresh")).toBeNull();
  });

  it("fills the keys of a row the cumulative set wrote first, and only of this account", async () => {
    await f.db.runInTransaction(async tx => {
      await repo.addAll(USER, ["dev-A"], tx, SEEN);
      await repo.addAll("user-2", ["dev-A"], tx, SEEN);
      await repo.recordDepartures(
        USER,
        [{ deviceId: "dev-A", kind: "left", keysHash: keys(3) }],
        tx,
      );
    });
    expect(await repo.revokedRecord(USER, "dev-A", "fresh")).toEqual({ listedKeysHash: keys(3) });
    expect(await repo.revokedRecord("user-2", "dev-A", "fresh")).toEqual({ listedKeysHash: null });
  });
});
