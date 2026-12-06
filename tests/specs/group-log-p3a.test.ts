/**
 * The group log, its design rules and the server's bounds, through
 * the group-log world (real builder, applier, writer, reach over the TS double of the Go
 * functions):
 *
 * - a light rekey carries each member's `box_pub` beside its key hash, so a device that anchored
 *   on a light checkpoint can box a co-member it holds only hashes of;
 * - at most four full checkpoints land a UTC day per log: past them a promotion's rekey is light,
 *   the debt is kept (`full_owed`), and the first rekey after the day turns is full;
 * - the double answers as the functions do: an old-generation slot put is GLOG_STALE, a read of a
 *   gone log GLOG_GONE with its final entry, an owner call with tokens VALIDATION_FAILED, the
 *   index's claim, duplicate, daily bound and prune.
 */
import { decodeClearBody, decodeClearWire, hexOf, slotMessage } from "@/data/crypto/v2/glogWire";
import {
  ed25519PublicKey,
  ed25519Sign,
  glogRecoveryKeys,
  randomBytes,
  sha256,
} from "@/data/crypto/core";
import { indexClaimMessage, indexIdOf, indexPruneMessage } from "@/data/crypto/v2/glogMember";
import {
  GlogGoneError,
  GlogStaleError,
  GlogTooLargeError,
  GroupIndexUnknownError,
} from "@/infrastructure/grouplog/transport";
import { GLOG_FULL_CHECKPOINTS_PER_DAY } from "@/infrastructure/grouplog/GroupLogBuilder";

import { accountOf, CONV, World } from "../helpers/groupLogWorld";

const DAY = 86_400_000;

function fullRekeysOn(w: World, day: number): number {
  return w.double
    .entriesOf(w.logId!)
    .filter(e => {
      const c = decodeClearBody(decodeClearWire(e.clear).body);
      return !!c.set && !!c.full && e.rev > 0;
    })
    .filter(e => w.double.dayOf(w.logId!, e.rev) === day).length;
}

async function groupWith(w: World, ...users: Array<"m1" | "m2" | "m3" | "adm">): Promise<void> {
  await w.create();
  for (const u of users) {
    await w.invite("own", u);
    await w.quiesce();
    await w.deliver(u);
    await w.accept(u);
    await w.quiesce();
  }
}

describe("a light rekey carries box_pub", () => {
  it("a member anchored on a light checkpoint holds every co-member's box_pub, equal to the record's", async () => {
    // MUTATION: dropping `boxPub` from the light member leaves an anchor reader no key to box with
    // (`GroupLogStore.memberKeys` throws GroupLogMemberKeysRowError for a row with neither).
    const w = new World({ fullEvery: 64 });
    await groupWith(w, "m1", "m2");
    const own = w.devices.get("own")!;
    const m2 = w.devices.get("m2")!;
    const ownKeys = await own.db.runInTransaction(tx => own.store.memberKeys(CONV, tx));
    const m2Keys = await m2.db.runInTransaction(tx => m2.store.memberKeys(CONV, tx));
    const s = await m2.db.runInTransaction(tx => m2.store.load(CONV, tx));
    expect(s?.head).not.toBeNull();
    let lightOnly = 0;
    for (const [account, k] of m2Keys) {
      const truth = ownKeys.get(account)!;
      expect(truth.record).not.toBeNull();
      expect(hexOf(k.boxPub)).toBe(hexOf(truth.record!.boxPub));
      if (k.record === null) lightOnly++;
    }
    // The joiner anchored on a light checkpoint: at least one co-member is known by hash only.
    expect(lightOnly).toBeGreaterThan(0);
  });
});

describe("four full checkpoints a UTC day per log (server bound)", () => {
  it("writes a promotion's rekey light once the day's four landed, and the next day's first rekey full", async () => {
    // MUTATION: dropping `full_owed` leaves the rekey after the day turns light, and the admin
    // promoted on a spent day never receives every member's publics. (A builder that ignored
    // `fullsToday` would be refused GLOG_BUDGET full_checkpoints by the double and healed by the
    // writer's light rebuild, at the cost of one refused round: the count below holds either way.)
    const w = new World({ fullEvery: 64 });
    await groupWith(w, "m1", "m2", "m3");
    const today = Math.floor(w.clock / DAY);
    expect(fullRekeysOn(w, today)).toBe(0);
    const own = w.devices.get("own")!;
    // Five promotions in one day (each demoted again, a light rekey): four full, the fifth light.
    for (let i = 0; i < 5; i++) {
      await w.role("own", "m1", "ADMIN");
      await w.quiesce();
      await w.role("own", "m1", "MEMBER");
      await w.quiesce();
      if (i === 3) {
        const s4 = await own.db.runInTransaction(tx => own.store.load(CONV, tx));
        expect(s4!.fullOwed).toBe(false);
      }
    }
    expect(fullRekeysOn(w, today)).toBe(GLOG_FULL_CHECKPOINTS_PER_DAY);
    const after = await own.db.runInTransaction(tx => own.store.load(CONV, tx));
    expect(after!.fullOwed).toBe(true);
    expect(after!.fullsToday).toEqual({ day: today, count: GLOG_FULL_CHECKPOINTS_PER_DAY });
    // The day turns: the first rekey is full and pays the debt.
    w.tick(DAY);
    await w.role("own", "m1", "ADMIN");
    await w.quiesce();
    expect(fullRekeysOn(w, today + 1)).toBe(1);
    const settled = await own.db.runInTransaction(tx => own.store.load(CONV, tx));
    expect(settled!.fullOwed).toBe(false);
    const admins = settled!.head!.link.members.filter(m => m.role === "ADMIN").map(m => m.userId);
    expect(admins).toContain(accountOf("m1"));
  });
});

describe("the double answers as the Go functions do", () => {
  it("refuses a slot put for the previous generation GLOG_STALE, and a slot that is not 16 KiB GLOG_TOO_LARGE", async () => {
    // MUTATION: judging the membership before the generation answers GLOG_NOT_IN_SET, which the
    // reach reads as "left out of the set" instead of "read the log first".
    const w = new World();
    await groupWith(w, "m1");
    const seed = randomBytes(32);
    const blob = new Uint8Array(16 * 1024);
    const err = await w.double
      .slotPut({
        logId: w.logId!,
        setGen: 0,
        expectedPutCount: 0,
        blob,
        tokenSig: {
          tokenPub: ed25519PublicKey(seed),
          sig: ed25519Sign(seed, slotMessage(w.logId!, 0, 0, blob)),
        },
        writeTokens: w.double.issue(1),
      })
      .catch(x => x);
    expect(err).toBeInstanceOf(GlogStaleError);
    expect((err as GlogStaleError).tailRev).toBe(w.double.tailOf(w.logId!));
    await expect(
      w.double.slotPut({
        logId: w.logId!,
        setGen: 0,
        expectedPutCount: 0,
        blob: new Uint8Array(100),
        tokenSig: { tokenPub: ed25519PublicKey(seed), sig: randomBytes(64) },
        writeTokens: w.double.issue(1),
      }),
    ).rejects.toBeInstanceOf(GlogTooLargeError);
  });

  it("answers an owner call that carries tokens VALIDATION_FAILED, before anything is judged", async () => {
    const w = new World();
    await w.create();
    await w.quiesce();
    const e = w.double.entriesOf(w.logId!)[0];
    await expect(
      w.double.append({
        logId: w.logId!,
        rev: 0,
        prevHash: e.prevHash,
        entry: { clear: e.clear, sealed: e.sealed, removalSealed: null },
        ownerCall: { unixMinute: 0, counter: 0, sig: randomBytes(64) },
        writeTokens: w.double.issue(1),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "owner_call_with_tokens" },
    });
  });

  it("answers a read of a deleted log GLOG_GONE with its final entry, after spending the token", async () => {
    const w = new World();
    await w.create();
    await w.quiesce();
    w.double.endLog(w.logId!, "deleted");
    const [t] = w.double.issue(1);
    const err = await w.double.slotIndex({ logId: w.logId!, readToken: t }).catch(x => x);
    expect(err).toBeInstanceOf(GlogGoneError);
    expect((err as GlogGoneError).final).toMatchObject({ rev: 0 });
    // The token was spent: a second call with it is a budget refusal.
    await expect(w.double.slotIndex({ logId: w.logId!, readToken: t })).rejects.toMatchObject({
      code: "GLOG_BUDGET",
    });
  });

  it("pins an index to its first claim, answers a repeated entry as a duplicate, bounds 16 puts a day, and prunes to the index key", async () => {
    const w = new World();
    const r = glogRecoveryKeys(randomBytes(32));
    const indexId = indexIdOf(r.indexSign.public);
    w.double.indexCaller = "acct-index-owner";
    const claim = {
      indexSignPub: r.indexSign.public,
      sig: ed25519Sign(r.indexSign.seed, indexClaimMessage("acct-index-owner")),
    };
    await expect(
      w.double.indexPut({
        indexId,
        entry: randomBytes(1280),
        claim: { ...claim, sig: ed25519Sign(r.indexSign.seed, indexClaimMessage("someone-else")) },
      }),
    ).rejects.toMatchObject({ code: "AUTH_FORBIDDEN" });
    const first = randomBytes(1280);
    await w.double.indexPut({ indexId, entry: first, claim });
    await w.double.indexPut({ indexId, entry: first, claim }); // duplicate: lands nothing
    for (let i = 0; i < 15; i++) await w.double.indexPut({ indexId, entry: randomBytes(1280) });
    await expect(w.double.indexPut({ indexId, entry: randomBytes(1280) })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    const minute = Math.floor(w.clock / 60_000);
    const ids = [sha256(first)];
    const out = await w.double.indexPrune({
      indexId,
      entryIds: ids,
      unixMinute: minute,
      counter: 7,
      sig: ed25519Sign(r.indexSign.seed, indexPruneMessage(indexId, ids, minute, 7)),
    });
    expect(out).toEqual({ deleted: 1, count: 15 });
    await expect(
      w.double.indexPrune({
        indexId: randomBytes(32),
        entryIds: ids,
        unixMinute: minute,
        counter: 8,
        sig: randomBytes(64),
      }),
    ).rejects.toBeInstanceOf(GroupIndexUnknownError);
  });
});
