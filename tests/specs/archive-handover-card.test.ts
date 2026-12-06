/**
 * The admitting member's own card rides the archive key it hands a newcomer.
 *
 * A newcomer was handed the group's key and no name: the member who let it in
 * stayed a placeholder until that member's phone ran again. The card now travels
 * inside the same sealed share, on an admission's row of the GROUP and on no
 * other row, and the receiver stores it only from the session's own peer.
 *
 * RULE FOR THIS FILE: every assertion traces to that — who hands a card
 * (`ProfileDistribution.cardForAdmission`: a profile key held, Ghost Trail or
 * not), what a receiver does with one (`receiveCardHandover`:
 * the session's peer and nobody else, never thrown, never lowering an epoch),
 * which shares yield one (`pullArchiveKeys`: accepted shares only) and which rows
 * carry one (the adapter's `prepareArchiveHandOver`).
 */
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import {
  LABEL_ARCHIVE_KEY_SHARE,
  LABEL_SESSION_CONFIRM,
  openLabelledText,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import {
  decodeProfileCardHandover,
  encodeProfileCardHandover,
  type ProfileCardHandover,
} from "@/data/crypto/v2/profileGrant";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import {
  decodeArchiveKeyShare,
  encodeArchiveKeyShare,
} from "@/core/use-cases/archive/answerArchiveWants";
import type { ArchiveHandOverRequest } from "@/core/use-cases/archive/handOverArchiveKey";
import { pullArchiveKeys } from "@/core/use-cases/archive/pullArchiveKeys";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import type { GrantOut } from "@/data/repositories/ProfileKeyRepository";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import {
  SELF,
  SELF_DEVICE,
  makeHarness,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

beforeEach(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const GROUP = "group-1";
const cardKeyBytes = (n: number) => new Uint8Array(32).fill(n);

// -----------------------------------------------------------------------------
// Who hands a card
// -----------------------------------------------------------------------------

describe("the card an admitting member hands a newcomer", () => {
  let h: Harness;
  afterEach(() => h.db.close());

  it("none with no profile key on this device", async () => {
    h = await makeHarness();
    expect(await h.dist.cardForAdmission()).toBeNull();
  });

  it("handed under Ghost Trail too: admitting someone is the member's own act", async () => {
    h = await makeHarness();
    const root = await h.giveRoot(3, 8);
    h.incognito.value = true;
    // MUTATION: withheld while Ghost Trail is on — the newcomer cannot tell who
    // let it in until that member's phone runs again.
    const card = await h.dist.cardForAdmission();
    expect(card).not.toBeNull();
    expect(toBase64(decodeProfileCardHandover(card!.bytes).key)).toBe(
      toBase64(deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 3)),
    );
  });

  it("its own card key of the current epoch, named as this device's, with the version it published", async () => {
    h = await makeHarness();
    const root = await h.giveRoot(3, 8);
    const card = await h.dist.cardForAdmission();
    expect(card?.epoch).toBe(3);
    const decoded = decodeProfileCardHandover(card!.bytes);
    expect(decoded).toEqual({
      ownerUserId: SELF,
      ownerDeviceId: SELF_DEVICE,
      epoch: 3,
      key: deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 3),
      versionHint: 8,
    });
    // MUTATION: the full tier's key, or the root — a stranger admitted to a
    // public group reads the whole profile, and with the root every epoch of it.
    expect(toBase64(decoded.key)).not.toBe(
      toBase64(deriveProfileKey(root, PROFILE_TIER_FULL, SELF, 3)),
    );
    expect(toBase64(decoded.key)).not.toBe(toBase64(root));
    // No grant is mailed and nothing is recorded by offering it: the sealing records.
    expect(h.mail()).toEqual([]);
    expect(h.deposits()).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// What a receiver does with one
// -----------------------------------------------------------------------------

describe("a card that rode an archive-key share", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
    // A device with a profile key of its own: one that can write its keyring.
    await h.giveRoot(1, 1);
  });
  afterEach(() => h.db.close());

  const handover = (over: Partial<ProfileCardHandover> = {}) =>
    encodeProfileCardHandover({
      ownerUserId: "bob",
      ownerDeviceId: "bob-1",
      epoch: 4,
      key: cardKeyBytes(9),
      versionHint: 2,
      ...over,
    });
  const bobSession = { userId: "bob", deviceId: "bob-1" };
  const receive = (bytes: Uint8Array, session = bobSession) =>
    h.db.runInTransaction(tx => h.dist.receiveCardHandover(bytes, session, tx));
  const heldCard = async (owner = "bob") => {
    const k = await h.keys.getInboundFresh(owner, PROFILE_TIER_CARD);
    return k ? { epoch: k.epoch, key: toBase64(k.key) } : null;
  };
  const keyringRows = () =>
    (
      h.db.raw.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE op = 'keyring.publish'`).get() as {
        n: number;
      }
    ).n;

  it("from the session's own peer: stored as that account's card key, the keyring write queued, the profile read after the commit", async () => {
    const stored = await receive(handover());
    expect(await heldCard()).toEqual({ epoch: 4, key: toBase64(cardKeyBytes(9)) });
    // The card tier and no other.
    expect(await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL)).toBeNull();
    expect(keyringRows()).toBe(1);
    // Nothing is read before the caller says the transaction committed.
    expect(h.profileReads).toEqual([]);
    stored.after();
    expect(h.profileReads).toEqual([{ ids: ["bob"], reason: "grant-stored" }]);
    // Nothing was read or written on the database outside the caller's transaction.
    expect(h.dbCallsInsideTx).toEqual([]);
  });

  it("is stored in the caller's transaction: rolled back with it, key and keyring write alike", async () => {
    await expect(
      h.db.runInTransaction(async tx => {
        await h.dist.receiveCardHandover(handover(), bobSession, tx);
        throw new Error("the key it rode with was not stored");
      }),
    ).rejects.toThrow("was not stored");
    // In a transaction of its own, a card would outlive the share that carried
    // it, from a session step that was never committed.
    expect(await heldCard()).toBeNull();
    expect(keyringRows()).toBe(0);
  });

  it("naming another account than the session's: stored for nobody, and not thrown", async () => {
    // MUTATION: the session not compared — the admitting member hands over a
    // "card key" for any account, and it is stored as that account's.
    const stored = await receive(handover({ ownerUserId: "carol" }));
    expect(await heldCard("carol")).toBeNull();
    expect(await heldCard("bob")).toBeNull();
    expect(keyringRows()).toBe(0);
    stored.after();
    expect(h.profileReads).toEqual([]);
  });

  it("naming another device than the session's: refused", async () => {
    const stored = await receive(handover({ ownerDeviceId: "bob-2" }));
    expect(await heldCard()).toBeNull();
    stored.after();
    expect(h.profileReads).toEqual([]);
  });

  it("naming this account itself, from one of its own devices: refused", async () => {
    await receive(handover({ ownerUserId: SELF, ownerDeviceId: "dev-me-2" }), {
      userId: SELF,
      deviceId: "dev-me-2",
    });
    expect(await heldCard(SELF)).toBeNull();
    expect(keyringRows()).toBe(0);
  });

  it("bytes that are no card hand-over: refused, and the caller's transaction goes on", async () => {
    let went = false;
    await h.db.runInTransaction(async tx => {
      // MUTATION: thrown — a damaged card rolls back the archive key it rode with.
      await h.dist.receiveCardHandover(new Uint8Array([1, 2, 3]), bobSession, tx);
      await h.dist.receiveCardHandover(new Uint8Array(0), bobSession, tx);
      await h.dist.receiveCardHandover(sealLabelled(LABEL_SESSION_CONFIRM, "", 1), bobSession, tx);
      went = true;
    });
    expect(went).toBe(true);
    expect(await heldCard()).toBeNull();
  });

  it("an epoch not above the one held is ignored: the key held stays", async () => {
    await receive(handover({ epoch: 4, key: cardKeyBytes(9) }));
    h.profileReads.length = 0;
    h.db.raw.prepare(`DELETE FROM outbox`).run();
    const same = await receive(handover({ epoch: 4, key: cardKeyBytes(1) }));
    const older = await receive(handover({ epoch: 2, key: cardKeyBytes(2) }));
    same.after();
    older.after();
    // A replayed share must not put back the key of an epoch the owner rotated
    // away from.
    expect(await heldCard()).toEqual({ epoch: 4, key: toBase64(cardKeyBytes(9)) });
    expect(keyringRows()).toBe(0);
    expect(h.profileReads).toEqual([]);
    // A newer one replaces it.
    await receive(handover({ epoch: 5, key: cardKeyBytes(3) }));
    expect(await heldCard()).toEqual({ epoch: 5, key: toBase64(cardKeyBytes(3)) });
    expect(keyringRows()).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// Which shares yield one
// -----------------------------------------------------------------------------

describe("the cards a pull of archive-key shares yields", () => {
  const KEY = new Uint8Array(32).fill(1);
  const KEY_ID = toBase64(archiveKeyId(KEY));
  const OTHER_ID = toBase64(archiveKeyId(new Uint8Array(32).fill(2)));
  const ERA = toBase64(new Uint8Array(32).fill(4));
  const CARD = new Uint8Array([7, 7, 7, 1]);

  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => db.close());

  const pull = (
    shares: Array<{ key_id: string; sender_user_id: string; plaintext: Uint8Array | null }>,
  ) => {
    let at = 0;
    return pullArchiveKeys(
      {
        conversationId: GROUP,
        shares: shares.map((s, i) => ({
          share_id: `share-${i}`,
          key_id: s.key_id,
          sender_user_id: s.sender_user_id,
          sealed_share: `sealed-${i}`,
        })),
        nowIso: "2026-11-02T12:00:00.000Z",
      },
      {
        keys: new ArchiveKeyRepository(db),
        openSealed: async senderUserId => {
          const share = shares[at++];
          return share.plaintext === null
            ? { ok: false as const, reason: "no-session" }
            : {
                ok: true as const,
                plaintext: share.plaintext,
                suite: 1,
                senderDeviceId: `${senderUserId}-device`,
                take: () => undefined,
              };
        },
        sealKey: key => toBase64(key),
        eraVouchedFor: async () => true,
      },
    );
  };
  const share = (keyId: string, key: Uint8Array, card?: Uint8Array) =>
    sealLabelled(LABEL_ARCHIVE_KEY_SHARE, encodeArchiveKeyShare(keyId, key, ERA, card), 1);

  it("an accepted share that carries a card yields it with the account it was opened as and the device its session proved", async () => {
    const out = await pull([
      { key_id: KEY_ID, sender_user_id: "alice", plaintext: share(KEY_ID, KEY, CARD) },
    ]);
    expect(out.accepted).toEqual([KEY_ID]);
    // The identity is the session's, never the card's own bytes: the receiver
    // judges a card against who sealed the share, not against what it claims.
    expect(out.cards).toEqual([
      { senderUserId: "alice", senderDeviceId: "alice-device", bytes: CARD },
    ]);
  });

  it("an accepted share with no card yields none", async () => {
    const out = await pull([
      { key_id: KEY_ID, sender_user_id: "alice", plaintext: share(KEY_ID, KEY) },
    ]);
    expect(out.accepted).toEqual([KEY_ID]);
    expect(out.cards).toEqual([]);
  });

  it("a share that is refused yields no card: filed under another id, not the key it names, not a share, not opened", async () => {
    const out = await pull([
      // Filed by the server under an id that is not the key's.
      { key_id: OTHER_ID, sender_user_id: "alice", plaintext: share(KEY_ID, KEY, CARD) },
      // Bytes that are not the key the share names.
      {
        key_id: KEY_ID,
        sender_user_id: "bob",
        plaintext: share(KEY_ID, new Uint8Array(32).fill(3), CARD),
      },
      // Another purpose's envelope filed as a share.
      {
        key_id: KEY_ID,
        sender_user_id: "carol",
        plaintext: sealLabelled(LABEL_SESSION_CONFIRM, "", 1),
      },
      { key_id: KEY_ID, sender_user_id: "dave", plaintext: null },
    ]);
    expect(out.accepted).toEqual([]);
    expect(out.rejected.map(r => r.reason)).toEqual([
      "id-mismatch",
      "id-mismatch",
      "malformed",
      "no-session",
    ]);
    // MUTATION: the card taken before the share is judged — a card from an
    // envelope this device refused is stored.
    expect(out.cards).toEqual([]);
  });

  it("each accepted share's card is its own sender's", async () => {
    const second = new Uint8Array(32).fill(5);
    const secondId = toBase64(archiveKeyId(second));
    const out = await pull([
      { key_id: KEY_ID, sender_user_id: "alice", plaintext: share(KEY_ID, KEY, CARD) },
      { key_id: OTHER_ID, sender_user_id: "mallory", plaintext: share(KEY_ID, KEY, CARD) },
      {
        key_id: secondId,
        sender_user_id: "bob",
        plaintext: share(secondId, second, new Uint8Array([9])),
      },
    ]);
    expect(out.cards.map(c => [c.senderUserId, c.senderDeviceId, [...c.bytes]])).toEqual([
      ["alice", "alice-device", [...CARD]],
      ["bob", "bob-device", [9]],
    ]);
  });
});

// -----------------------------------------------------------------------------
// Which rows carry one
// -----------------------------------------------------------------------------

describe("the rows whose sealed shares carry the card", () => {
  const ME = "user-me";
  const MY_PHONE = "ios-PHONE";
  const MY_TABLET = "android-TABLET";
  const NEWCOMER = "user-newcomer";
  const ROOM = "room-conv-1";
  const CARD = { bytes: new Uint8Array([4, 2, 4, 2]), epoch: 6 };
  const rawKey = (n: number) => new Uint8Array(32).fill(n);

  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => db.close());

  async function hold(conversationId: string, n: number): Promise<string> {
    const keyId = toBase64(archiveKeyId(rawKey(n)));
    await new ArchiveKeyRepository(db).save(
      {
        conversation_id: conversationId,
        key_id: keyId,
        sealed_key: toBase64(rawKey(n)),
        created_at: `2026-09-2${n % 10}T00:00:00.000Z`,
        group_state_hash: toBase64(new Uint8Array(32).fill(102)),
      },
      db.tx() as never,
    );
    return keyId;
  }

  function adapter(
    over: {
      card?: { bytes: Uint8Array; epoch: number } | null;
      /** Devices that take no session at the sealing. */
      unreachable?: string[];
    } = {},
  ) {
    const cardAsked: string[] = [];
    const shares: Array<{ devices: string[]; share: ReturnType<typeof decodeArchiveKeyShare> }> =
      [];
    const grants: GrantOut[][] = [];
    const order: string[] = [];
    const rosters: Record<string, string[]> = {
      [ME]: [MY_PHONE, MY_TABLET],
      [NEWCOMER]: ["new-1", "new-2"],
    };
    const config = {
      selfUserId: ME,
      selfDeviceId: MY_PHONE,
      serverTime: { nowMs: () => Date.parse("2026-09-26T12:00:00.000Z") },
      archiveKeys: new ArchiveKeyRepository(db),
      rooms: {
        getParentGroupId: async (conversationId: string) =>
          conversationId === ROOM ? GROUP : null,
      },
      archiveMessagesExist: async () => true,
      relationOf: async () => "account",
      openKeyBytes: (sealed: string) => fromBase64(sealed),
      db: { runInTransaction: async (fn: (tx: never) => Promise<unknown>) => fn(db.tx() as never) },
      direct: { commitSessions: async () => async () => {} },
      noteKeysPulledIn: async () => {},
      cardForAdmission: async () => {
        cardAsked.push("asked");
        return over.card === undefined ? CARD : over.card;
      },
      recordProfileGrants: async (recorded: readonly GrantOut[]) => {
        order.push("grants-recorded");
        grants.push([...recorded]);
      },
      sealTo: async (
        targets: { userId: string; deviceId: string }[],
        plaintext: (suite: number) => Uint8Array,
      ) => {
        const reached = targets.filter(t => !(over.unreachable ?? []).includes(t.deviceId));
        shares.push({
          devices: reached.map(t => t.deviceId),
          share: decodeArchiveKeyShare(openLabelledText(plaintext(1), LABEL_ARCHIVE_KEY_SHARE, 1)),
        });
        return {
          envelopes: new Map(reached.map(t => [t.deviceId, new Uint8Array([1])])),
          sessions: [],
          refused: targets
            .filter(t => !reached.includes(t))
            .map(t => ({ userId: t.userId, deviceId: t.deviceId, reason: "no-prekey" })),
        };
      },
    };
    const crypto = new GroupMessageCryptoAdapter(async () => config as never);
    const internals = crypto as unknown as Record<string, unknown>;
    const head = new Uint8Array(32).fill(102);
    const members = [{ userId: ME }, { userId: NEWCOMER }];
    internals.chainFor = async () => ({
      kind: "verified",
      head,
      hashes: [head],
      membersAt: [members],
      members,
    });
    internals.memberTrustOutcome = async (userId: string) => ({
      kind: "trust",
      trust: {
        userId,
        accountPublicKey: rawKey(8),
        roster: {
          rosterVersion: 2,
          devices: (rosters[userId] ?? []).map(deviceId => ({
            deviceId,
            credExpiresAt: "2027-01-01T00:00:00.000Z",
          })),
        },
      },
    });
    const prepare = (conversationId: string, request: ArchiveHandOverRequest) =>
      crypto.prepareArchiveHandOver({ conversationId, request }, async () => {
        order.push("envelopes-stored");
      });
    return { prepare, cardAsked, shares, grants, order };
  }

  it("an admission's row of the group: every share carries the card, and the grant is recorded for the devices sealed to", async () => {
    const keyId = await hold(GROUP, 1);
    const a = adapter();
    const prepared = await a.prepare(GROUP, { user_ids: [NEWCOMER], group_id: GROUP });
    expect(prepared).toMatchObject({ kind: "send", wire: { key_id: keyId } });
    expect(a.cardAsked).toEqual(["asked"]);
    expect(a.shares).toHaveLength(1);
    expect(a.shares[0].devices).toEqual(["new-1", "new-2"]);
    expect(a.shares[0].share.keyId).toBe(keyId);
    expect(a.shares[0].share.card).toEqual(CARD.bytes);
    // A grant like any other: a rotation hands these devices the next key.
    // MUTATION: not recorded — the newcomer keeps a card key that the next
    // rotation leaves behind, and no edit is ever told to it.
    expect(a.grants).toEqual([
      [
        {
          epoch: 6,
          recipientUserId: NEWCOMER,
          recipientDeviceId: "new-1",
          tier: PROFILE_TIER_CARD,
        },
        {
          epoch: 6,
          recipientUserId: NEWCOMER,
          recipientDeviceId: "new-2",
          tier: PROFILE_TIER_CARD,
        },
      ],
    ]);
    // In the transaction that stores the envelopes, after them.
    expect(a.order).toEqual(["envelopes-stored", "grants-recorded"]);
  });

  it("a device that took no session is recorded no grant: it was sealed nothing", async () => {
    await hold(GROUP, 1);
    const a = adapter({ unreachable: ["new-2"] });
    await a.prepare(GROUP, { user_ids: [NEWCOMER], group_id: GROUP });
    // MUTATION: every listed device recorded — the one that got no envelope is
    // held as granted, and is never sent the key.
    expect(a.grants).toEqual([
      [
        {
          epoch: 6,
          recipientUserId: NEWCOMER,
          recipientDeviceId: "new-1",
          tier: PROFILE_TIER_CARD,
        },
      ],
    ]);
  });

  it("this account's own other devices are recorded no grant of its own card", async () => {
    await hold(GROUP, 1);
    const a = adapter();
    await a.prepare(GROUP, { user_ids: [NEWCOMER, ME], group_id: GROUP });
    expect(a.shares[0].devices).toEqual(["new-1", "new-2", MY_TABLET]);
    expect(a.grants[0].map(g => g.recipientDeviceId)).toEqual(["new-1", "new-2"]);
  });

  it("an admitting member that shows no card there hands the key alone, and records nothing", async () => {
    const keyId = await hold(GROUP, 1);
    const a = adapter({ card: null });
    const prepared = await a.prepare(GROUP, { user_ids: [NEWCOMER], group_id: GROUP });
    // The key is owed whatever the card: hidden costs the name, never the admission.
    expect(prepared).toMatchObject({ kind: "send", wire: { key_id: keyId } });
    expect(a.shares[0].share.card).toBeNull();
    expect(a.grants).toEqual([]);
  });

  it("a key a send minted goes to every member with no card, and the card is not even asked for", async () => {
    const keyId = await hold(GROUP, 1);
    const a = adapter();
    const prepared = await a.prepare(GROUP, { user_ids: [NEWCOMER], minted_key_id: keyId });
    expect(prepared).toMatchObject({ kind: "send" });
    // MUTATION: offered on every row — a send that mints a key mails this
    // account's card to the whole group unasked.
    expect(a.cardAsked).toEqual([]);
    expect(a.shares[0].share.card).toBeNull();
    expect(a.grants).toEqual([]);
  });

  it("a device admission's row is this account's own: no card", async () => {
    const keyId = await hold(GROUP, 1);
    const a = adapter();
    const prepared = await a.prepare(GROUP, {
      user_ids: [ME],
      key_id: keyId,
      device_ids: [MY_TABLET],
      devices_listed_at: 2,
    });
    expect(prepared).toMatchObject({ kind: "send" });
    expect(a.cardAsked).toEqual([]);
    expect(a.shares[0].share.card).toBeNull();
    expect(a.grants).toEqual([]);
  });

  it("the admission's row of a room follows the group's and hands the same card no second time", async () => {
    await hold(GROUP, 1);
    const roomKey = await hold(ROOM, 2);
    const a = adapter();
    const prepared = await a.prepare(ROOM, { user_ids: [NEWCOMER], group_id: GROUP });
    expect(prepared).toMatchObject({ kind: "send", wire: { key_id: roomKey } });
    expect(a.cardAsked).toEqual([]);
    expect(a.shares[0].share.card).toBeNull();
    expect(a.grants).toEqual([]);
  });
});
