/**
 * The "New device on this contact" notice goes once the changed device list was seen.
 *
 * After the user verified a contact, a change of the contact's devices put a notice in their
 * chat. Tapping it opens the safety page; the notice stayed after the page was seen, until the
 * user confirmed. Seeing is not confirming: the verification never moves and every place that
 * offers to confirm still does. Only the chat's notice is not shown again for the list that was
 * seen, and it comes back by itself when the list changes again. A replaced identity is never
 * cleared by looking.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { derivePeerTrustStatus, peerTrustTopic } from "@/data/crypto/v2/peerTrust";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import { rosterCommitment } from "@/data/crypto/v2/safetyNumber";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { markRosterChangeSeen } from "@/core/use-cases/peerTrust/markRosterChangeSeen";
import { loadPeerTrust } from "@/core/use-cases/peerTrust/loadPeerTrust";
import { safetyBannerKind } from "@/features/chats/safetyBannerKind";
import { markNow, visitMayMark } from "@/features/profile/screens/safetyVisitMark";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { genesis, next, testAccount, testDevice } from "../helpers/rosterChain";

const PEER_ID = "22222222-2222-4222-8222-222222222222";
const peer = testAccount(PEER_ID, 0x11);
const phoneA = testDevice(peer, "a", 0x51);
const phoneB = testDevice(peer, "b", 0x52);
const phoneC = testDevice(peer, "c", 0x53);
const g = genesis(peer, phoneA);
const v2 = next(peer, g, { add: [phoneB], by: phoneA });
const v3 = next(peer, v2, { add: [phoneC], by: phoneA });
const KEY = toBase64(peer.identity.publicKey);
const rc = (r: SignedRoster) => toBase64(rosterCommitment(r).value);

describe("which notice the chat shows", () => {
  const roster = (seen: boolean) =>
    ({ kind: "roster-changed", verifiedAtVersion: 1, currentVersion: 2, seen }) as const;

  it("a changed device list not yet seen shows the notice; once seen, none", () => {
    expect(safetyBannerKind(roster(false))).toBe("new-device");
    // MUTATION: seen not asked — the notice stays after the page was seen.
    expect(safetyBannerKind(roster(true))).toBeNull();
  });

  it("a replaced identity always shows; verified, unverified and unknown never", () => {
    expect(safetyBannerKind({ kind: "account-key-changed" })).toBe("key-changed");
    expect(safetyBannerKind({ kind: "verified", verifiedAt: "x" })).toBeNull();
    expect(safetyBannerKind({ kind: "unverified" })).toBeNull();
    expect(safetyBannerKind({ kind: "unknown" })).toBeNull();
  });
});

describe("seeing the changed list on the safety page", () => {
  let db: TestDb;
  let repo: PeerTrustRepository;
  let emitted: string[];
  beforeEach(() => {
    db = makeTestDb();
    repo = new PeerTrustRepository(db);
    emitted = [];
  });
  afterEach(() => db.close());

  const deps = () => ({
    db: {
      runInTransaction: async <T>(fn: (tx: never) => Promise<T>): Promise<T> => {
        const tx = db.tx() as unknown as { emit: (n: string) => void };
        tx.emit = (n: string) => void emitted.push(n);
        return fn(tx as never);
      },
    },
    peerTrust: repo,
  });

  async function hold(r: SignedRoster) {
    await repo.acceptRoster(
      {
        peer_user_id: PEER_ID,
        roster_version: r.rosterVersion,
        roster_blob: serializeRosterBlob(r),
        account_sig: toBase64(r.accountSig),
        cosig: toBase64(r.cosig),
        expires_at: "2027-09-01T00:00:00.000Z",
        fetched_at: "2026-09-01T00:00:00.000Z",
      },
      db.tx() as never,
    );
  }

  async function verifiedAt(r: SignedRoster) {
    await repo.pinAccountIdentity(
      {
        peer_user_id: PEER_ID,
        account_public_key: KEY,
        succession_version: 0,
        first_seen_at: "2026-09-01T00:00:00.000Z",
        updated_at: "2026-09-01T00:00:00.000Z",
        root_hash: "root",
        recovery_pub: "rpub",
      },
      db.tx() as never,
    );
    await hold(r);
    await repo.recordVerification(
      {
        peer_user_id: PEER_ID,
        sn_value: "sn",
        rc_value: rc(r),
        rc_roster_version: r.rosterVersion,
        verified_at: "2026-09-01T00:00:00.000Z",
        peer_account_public_key: KEY,
      },
      db.tx() as never,
    );
  }

  const verification = () =>
    db.raw
      .prepare(
        `SELECT rc_value, rc_roster_version, verified_at, seen_rc_value FROM peer_verifications`,
      )
      .get() as {
      rc_value: string;
      rc_roster_version: number;
      verified_at: string;
      seen_rc_value: string | null;
    };
  const status = async () =>
    (await loadPeerTrust({ peerUserId: PEER_ID }, { peerTrust: repo } as never)).status;

  it("marks the list seen, and the verification stays what the user confirmed", async () => {
    await verifiedAt(g);
    await hold(v2);
    const before = verification();
    expect(await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 2 }, deps())).toBe(
      "marked",
    );
    // MUTATION: written into rc_value — a look becomes a verification.
    expect(verification()).toEqual({ ...before, seen_rc_value: rc(v2) });
    expect(await status()).toEqual({
      kind: "roster-changed",
      verifiedAtVersion: 1,
      currentVersion: 2,
      seen: true,
    });
    expect(emitted).toEqual([peerTrustTopic(PEER_ID)]);
  });

  it("the next change of the devices brings the notice back, with no write", async () => {
    await verifiedAt(g);
    await hold(v2);
    await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 2 }, deps());
    await hold(v3);
    const now = await status();
    expect(now.kind === "roster-changed" && now.seen).toBe(false);
  });

  it("a list the page did not draw is not marked", async () => {
    await verifiedAt(g);
    await hold(v3);
    // MUTATION: the version not compared — a list nobody saw is marked seen.
    expect(await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 2 }, deps())).toBe(
      "moved",
    );
    expect(verification().seen_rc_value).toBeNull();
    expect(emitted).toEqual([]);
  });

  it("nothing is marked for a verified contact, or one never verified", async () => {
    await verifiedAt(g);
    expect(await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 1 }, deps())).toBe(
      "not-roster-changed",
    );
    expect(verification().seen_rc_value).toBeNull();
    await repo.clearVerification(PEER_ID, db.tx() as never);
    expect(await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 1 }, deps())).toBe(
      "not-roster-changed",
    );
  });

  it("a replaced identity is never marked", async () => {
    await verifiedAt(g);
    await hold(v2);
    db.raw
      .prepare(
        `UPDATE peer_account_identities SET account_public_key = 'other' WHERE peer_user_id = ?`,
      )
      .run(PEER_ID);
    // MUTATION: any status marked — the red notice could be cleared by looking.
    expect(await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 2 }, deps())).toBe(
      "not-roster-changed",
    );
    expect(verification().seen_rc_value).toBeNull();
  });

  it("emits nothing when the list was already seen", async () => {
    await verifiedAt(g);
    await hold(v2);
    await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 2 }, deps());
    emitted = [];
    expect(await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 2 }, deps())).toBe(
      "already",
    );
    expect(emitted).toEqual([]);
  });

  it("the mark goes with the verification when the contact ends", async () => {
    await verifiedAt(g);
    await hold(v2);
    await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 2 }, deps());
    await repo.endVerification(PEER_ID, db.tx() as never);
    expect(
      db.raw.prepare(`SELECT COUNT(*) AS n FROM peer_verifications`).get() as { n: number },
    ).toEqual({ n: 0 });
  });

  it("a new verification starts with nothing seen", async () => {
    await verifiedAt(g);
    await hold(v2);
    await markRosterChangeSeen({ peerUserId: PEER_ID, shownRosterVersion: 2 }, deps());
    await verifiedAt(v2);
    expect(verification().seen_rc_value).toBeNull();
  });

  it("the trust status is judged the same way by the chat list's badges", () => {
    const s = derivePeerTrustStatus({
      current: { peerAccountPublicKey: KEY, roster: v2 },
      verified: {
        peerAccountPublicKey: KEY,
        rcValue: rc(g),
        rcRosterVersion: 1,
        verifiedAt: "x",
        seenRcValue: rc(v2),
      },
    }).status;
    // MUTATION: dropped when seen — the list loses "Confirm" although nothing was confirmed.
    expect(s.kind).toBe("roster-changed");
  });
});

describe("one visit marks only what it showed when its refresh ended", () => {
  const changed = (currentVersion: number, seen = false) =>
    ({ kind: "roster-changed", verifiedAtVersion: 1, currentVersion, seen }) as const;

  it("a changed list not seen is what the visit may mark; anything else, nothing", () => {
    expect(visitMayMark(changed(2))).toBe(2);
    expect(visitMayMark(changed(2, true))).toBeNull();
    expect(visitMayMark({ kind: "verified", verifiedAt: "x" })).toBeNull();
    expect(visitMayMark({ kind: "account-key-changed" })).toBeNull();
  });

  it("a device that arrives while the page stays open is not marked", () => {
    // The visit opened on a verified contact: it decided on nothing.
    const latched = visitMayMark({ kind: "verified", verifiedAt: "x" });
    // MUTATION: latched only on a mark — the change that landed meanwhile is marked seen.
    expect(markNow({ latched, cardDrawn: true, shownVersion: 2, marked: false })).toBe(false);
    // The visit opened on version 2: version 3 landing meanwhile is not marked either.
    expect(markNow({ latched: 2, cardDrawn: true, shownVersion: 3, marked: false })).toBe(false);
  });

  it("marks the decided version once, only while its card is drawn, never before the decision", () => {
    expect(markNow({ latched: 2, cardDrawn: true, shownVersion: 2, marked: false })).toBe(true);
    expect(markNow({ latched: 2, cardDrawn: true, shownVersion: 2, marked: true })).toBe(false);
    expect(markNow({ latched: 2, cardDrawn: false, shownVersion: 2, marked: false })).toBe(false);
    expect(markNow({ latched: undefined, cardDrawn: true, shownVersion: 2, marked: false })).toBe(
      false,
    );
  });
});

describe("the migration", () => {
  it("a database at the previous migration keeps its verification, with nothing seen", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_MIGRATIONS_DDL);
    for (const m of LOCAL_MIGRATIONS.filter(x => x.version < 373)) db.exec(m.sql);
    db.prepare(
      `INSERT INTO peer_verifications (peer_user_id, sn_value, rc_value, rc_roster_version, verified_at)
       VALUES ('p', 'sn', 'rc', 1, 't')`,
    ).run();
    for (const m of LOCAL_MIGRATIONS.filter(x => x.version >= 373)) db.exec(m.sql);
    expect(db.prepare(`SELECT rc_value, seen_rc_value FROM peer_verifications`).get()).toEqual({
      rc_value: "rc",
      seen_rc_value: null,
    });
  });
});

describe("the wiring", () => {
  const read = (p: string) => readFileSync(resolve(__dirname, "../..", p), "utf8");

  it("the banner and its visibility hook use the one rule", () => {
    const banner = read("src/features/chats/components/SafetyNumberBanner.tsx");
    expect(banner.match(/safetyBannerKind\(trust\.status\)/g)).toHaveLength(2);
    expect(banner).not.toMatch(/trust\.status\.kind === "roster-changed"/);
  });

  it("the safety page marks only after its opening refresh settled, never adds anything to the chat", () => {
    const page = read("src/features/profile/screens/SafetyNumberScreen.tsx");
    // MUTATION: marked before the refresh settled — a list never drawn is marked seen.
    expect(page).toMatch(
      /const cardDrawn =\s*openRefreshSettled &&\s*!scanning &&\s*!notShared &&\s*!reconnecting &&\s*!loading &&\s*safetyNumberDigits !== null &&/,
    );
    expect(page).toMatch(/visitLatchRef\.current = visitMayMark\(trust\.status\)/);
    expect(page).toMatch(/markRosterChangeSeen\(shownVersion\)/);
    const screen = read("src/features/chats/screens/ChatScreen.tsx");
    expect(screen).not.toMatch(/safetyBannerKind/);
  });
});
