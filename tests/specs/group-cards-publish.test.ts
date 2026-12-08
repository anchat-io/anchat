/**
 * A member's own card row in each public group: when one is owed, and what the
 * row that is sent does — the real `GroupCards` over real SQLite, against a
 * server that models the membership gate, the hidden gate, the epoch gate and the
 * compare-and-set.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of `GroupCards.ts` —
 * one row a group, naming only the group, queued only when one of three inputs
 * moved; read, decide, seal, compare-and-set when sent; hidden writes only over
 * a row the server keeps and never takes one down; never sealed under a key of a
 * closed era; two devices of one account
 * converge on one row and never take turns overwriting each other.
 */
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { mintArchiveKey, type ArchiveKey } from "@/data/crypto/v2/archiveKey";
import { GROUP_CARD_SEALED_BYTES } from "@/data/crypto/v2/groupCard";
import { PROFILE_TIER_CARD, deriveProfileKey } from "@/data/crypto/v2/profileKeys";
import type { GroupCardInputs } from "@/data/repositories/GroupCardRepository";
import type { CardSealingKey } from "@/infrastructure/crypto/GroupMessageCrypto";
import {
  GROUP_CARD_PUBLISH_OP,
  GROUP_CARDS_FETCH_OP,
  GroupCardWaitingError,
  MAX_GROUP_CARD_CAS_ATTEMPTS,
  decideCard,
  owesRow,
} from "@/infrastructure/profile/GroupCards";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import {
  makeCardServer,
  makeCardsDevice,
  type CardServer,
  type CardsDevice,
} from "../helpers/groupCardsHarness";

const ME = "user-me";
const G = "group-1";
const ROOT = new Uint8Array(32).fill(7);

const keyOf = (fill: number, groupId = G): ArchiveKey =>
  mintArchiveKey({ groupId, key: new Uint8Array(32).fill(fill) });
const idOf = (key: ArchiveKey) => toBase64(key.keyId);
const K1 = keyOf(0x31);
const K2 = keyOf(0x32);

/** The archive side of one device: what its chain says, and the keys it holds by era. */
function makeArchive(marker: number) {
  const a = {
    chain: "verified" as "verified" | "unverified" | "not-a-member",
    /** The newest key of a writable era this device holds. */
    writable: K1 as ArchiveKey | null,
    /** Every key this device holds, by id: whether its era may still write. */
    held: new Map<string, "writable" | "closed">([[idOf(K1), "writable"]]),
    sealFails: null as Error | null,
    asked: [] as Array<{ groupId: string; storedKeyId: string | null }>,
    sealed: [] as Array<{ keyId: string; epoch: number; cardKey: Uint8Array }>,
    /** What this device's sealing returns: the fixed size, filled with its own byte. */
    bytes: new Uint8Array(GROUP_CARD_SEALED_BYTES).fill(marker),
    cardSealingKey: async (
      groupId: string,
      storedKeyId: string | null,
    ): Promise<CardSealingKey> => {
      a.asked.push({ groupId, storedKeyId });
      if (a.chain === "unverified") return { kind: "unverified", chain: "stale" };
      if (a.chain === "not-a-member") return { kind: "not-a-member" };
      return {
        kind: "verified",
        writable: a.writable,
        stored: storedKeyId === null ? null : (a.held.get(storedKeyId) ?? "not-held"),
      };
    },
    sealOwnCard: async (input: { key: ArchiveKey; epoch: number; cardKey: Uint8Array }) => {
      if (a.sealFails) throw a.sealFails;
      a.sealed.push({ keyId: idOf(input.key), epoch: input.epoch, cardKey: input.cardKey });
      return a.bytes;
    },
    openMemberCard: async () => {
      throw new Error("this spec opens no member's card");
    },
    wantArchiveKeys: async () => {
      throw new Error("this spec asks for no archive key");
    },
  };
  return a;
}

let server: CardServer;
const open: CardsDevice[] = [];

async function device(
  over: {
    deviceId?: string;
    marker?: number;
    epoch?: number | null;
    ghostTrail?: boolean;
    keyId?: string | null;
  } = {},
) {
  const archive = makeArchive(over.marker ?? 0xa1);
  const d = await makeCardsDevice({
    self: ME,
    deviceId: over.deviceId ?? "dev-me-1",
    rpc: server.as(ME),
    archive: archive as never,
  });
  open.push(d);
  d.user(over.ghostTrail ?? false);
  d.group(G);
  if (over.keyId !== null) d.holdKey(G, over.keyId ?? idOf(K1));
  if (over.epoch !== null) await d.giveRoot(over.epoch ?? 3, ROOT);
  return { d, archive };
}

const publishes = () => server.of(GROUP_CARD_PUBLISH_OP);
/** Send the waiting row and answer why it waits; the row must stay waiting. */
async function waitingWhy(d: CardsDevice): Promise<string> {
  const err = await d.send().then(
    outcome => outcome,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GroupCardWaitingError);
  return (err as GroupCardWaitingError).why;
}
const fetches = () => server.of(GROUP_CARDS_FETCH_OP);
/** A message as this device holds it: placed by the server unless `seq` is null. */
function placed(d: CardsDevice, id: string, conv: string, sender: string, seq: number | null = 1) {
  d.db.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq)
       VALUES (?, ?, ?, 'x', 't', ?)`,
    )
    .run(id, conv, sender, seq);
}

beforeEach(() => {
  server = makeCardServer();
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "debug").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const d of open.splice(0)) await d.close();
  jest.restoreAllMocks();
});

// -----------------------------------------------------------------------------
// The two decisions, as tables
// -----------------------------------------------------------------------------

describe("whether a group's row must be looked at again", () => {
  const at = (visible: boolean, profileEpoch: number, newestKeyId: string | null) =>
    ({ visible, profileEpoch, newestKeyId }) satisfies GroupCardInputs;

  it("never settled: one look whenever there is a key to seal under, hidden or not", () => {
    expect(owesRow(null, at(true, 1, "k"))).toBe(true);
    // No archive key to seal under: nothing can be written yet.
    expect(owesRow(null, at(true, 1, null))).toBe(false);
    // Hidden: the server may keep a row this account wrote from another phone.
    // MUTATION: `now.visible &&` back — a recovered phone never refreshes its old row.
    expect(owesRow(null, at(false, 1, "k"))).toBe(true);
    expect(owesRow(null, at(false, 1, null))).toBe(false);
  });

  it("settled: owed exactly when one of the three inputs moved", () => {
    const settled = at(true, 3, "k1");
    expect(owesRow(settled, at(true, 3, "k1"))).toBe(false);
    // MUTATION: visibility not compared — Ghost Trail turned on queues nothing,
    // and the row that names the account stands.
    expect(owesRow(settled, at(false, 3, "k1"))).toBe(true);
    // MUTATION: the epoch not compared — a rotated profile key is never published.
    expect(owesRow(settled, at(true, 4, "k1"))).toBe(true);
    expect(owesRow(settled, at(true, 3, "k2"))).toBe(true);
    expect(owesRow(settled, at(true, 3, null))).toBe(true);
    // Settled hidden, still hidden, nothing moved.
    expect(owesRow(at(false, 3, "k1"), at(false, 3, "k1"))).toBe(false);
    expect(owesRow(at(false, 3, "k1"), at(true, 3, "k1"))).toBe(true);
    expect(owesRow(at(true, 3, null), at(true, 3, "k1"))).toBe(true);
    expect(owesRow(at(true, 3, null), at(true, 3, null))).toBe(false);
  });
});

describe("what a device does about the row that stands", () => {
  const stored = (epoch: number, key: "writable" | "closed" | "not-held") => ({ epoch, key });

  it("no row: put when there is a key to seal under", () => {
    expect(decideCard(null, 3, true)).toBe("put");
    expect(decideCard(null, 3, false)).toBe("no-writable-key");
  });

  it("an older epoch stands: put, whatever key it is under", () => {
    for (const key of ["writable", "closed", "not-held"] as const) {
      expect([key, decideCard(stored(2, key), 3, true)]).toEqual([key, "put"]);
      expect([key, decideCard(stored(2, key), 3, false)]).toEqual([key, "no-writable-key"]);
    }
  });

  it("a newer epoch stands: this device's root is behind, and it writes nothing", () => {
    for (const key of ["writable", "closed", "not-held"] as const) {
      for (const hasKey of [true, false]) {
        // MUTATION: the newer epoch not checked — a device behind its sibling's
        // rotation files the old card key over the new one.
        expect([key, hasKey, decideCard(stored(4, key), 3, hasKey)]).toEqual([
          key,
          hasKey,
          "root-behind",
        ]);
      }
    }
  });

  it("hidden: written only with no row, or over an older epoch; never at the same epoch", () => {
    expect(decideCard(null, 3, true, true)).toBe("put");
    expect(decideCard(stored(2, "writable"), 3, true, true)).toBe("put");
    expect(decideCard(stored(4, "writable"), 3, true, true)).toBe("root-behind");
    for (const key of ["writable", "closed", "not-held"] as const) {
      // MUTATION: the hidden rule dropped — a closed era moves a hidden member's row.
      expect([key, decideCard(stored(3, key), 3, true, true)]).toEqual([key, "hidden"]);
    }
  });

  it("the same epoch: put only over a key this device holds whose era is closed", () => {
    // MUTATION: `put` whenever the keys differ — two devices holding two keys of
    // one era overwrite each other's row at every pass.
    expect(decideCard(stored(3, "writable"), 3, true)).toBe("up-to-date");
    expect(decideCard(stored(3, "writable"), 3, false)).toBe("up-to-date");
    expect(decideCard(stored(3, "not-held"), 3, true)).toBe("sibling-key-not-held");
    expect(decideCard(stored(3, "not-held"), 3, false)).toBe("sibling-key-not-held");
    expect(decideCard(stored(3, "closed"), 3, true)).toBe("put");
    expect(decideCard(stored(3, "closed"), 3, false)).toBe("no-writable-key");
  });
});

// -----------------------------------------------------------------------------
// The reconcile
// -----------------------------------------------------------------------------

describe("the reconcile queues one row for each group that owes one", () => {
  it("one row a group, naming the account and the group and nothing else, on the account's lane", async () => {
    const { d } = await device();
    d.group("group-2");
    d.holdKey("group-2", "key-of-2");
    expect(await d.service.reconcile()).toBe(2);
    // MUTATION: the epoch or the key written in the row — a retry sends what was
    // true when it was queued, not what is true when it is sent.
    expect(d.publishRows()).toEqual([
      { status: "PENDING", payload: { user_id: ME, conversation_id: G }, conversation_id: null },
      {
        status: "PENDING",
        payload: { user_id: ME, conversation_id: "group-2" },
        conversation_id: null,
      },
    ]);
    const [first, second] = d.pending();
    expect(first.idempotency_key).not.toBe(second.idempotency_key);
    expect(first.idempotency_key.startsWith(`${ME}:group-card:${G}:`)).toBe(true);
  });

  it("a row of that group still waiting is the row: a second pass adds none", async () => {
    const { d } = await device();
    expect(await d.service.reconcile()).toBe(1);
    // MUTATION: not coalesced — every membership event, every foreground, adds a row.
    expect(await d.service.reconcile()).toBe(0);
    expect(d.publishRows()).toHaveLength(1);
  });

  it("nothing is queued when the inputs are what was settled", async () => {
    const { d } = await device();
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
    expect(d.ledger()).toEqual([
      { conversation_id: G, visible: 1, profile_epoch: 3, newest_key_id: idOf(K1) },
    ]);
    expect(await d.service.reconcile()).toBe(0);
    expect(d.pending()).toEqual([]);
  });

  it("nothing with no profile key on this device", async () => {
    const { d } = await device({ epoch: null });
    expect(await d.service.reconcile()).toBe(0);
    expect(d.publishRows()).toEqual([]);
  });

  it("a hidden group never settled gets one look; a group with no archive key held gets none", async () => {
    const { d } = await device({ ghostTrail: true });
    d.group("no-key");
    d.setExempt("no-key", true);
    expect(await d.service.reconcile()).toBe(1);
    expect(d.publishRows().map(r => r.payload)).toEqual([{ user_id: ME, conversation_id: G }]);
    // Nothing served: nothing written, and settled hidden, so no second look.
    expect(await d.send()).toEqual({ kind: "skipped", why: "hidden" });
    expect(publishes()).toEqual([]);
    expect(await d.service.reconcile()).toBe(0);
  });

  it("nothing for a private group, a room, or a group this account left", async () => {
    const { d } = await device({ keyId: null });
    d.leave(G);
    d.group("private", { cryptoModel: "sender-keys" });
    d.holdKey("private", "k-private");
    d.group("room", { type: "CHANNEL" });
    d.holdKey("room", "k-room");
    d.holdKey(G, idOf(K1));
    expect(await d.service.reconcile()).toBe(0);
  });

  it("an input that moved queues again: the profile epoch, the newest key, the visibility", async () => {
    const { d, archive } = await device();
    await d.service.reconcile();
    await d.send();

    await d.giveRoot(4, ROOT);
    server.profileEpoch.set(ME, 4);
    expect(await d.service.reconcile()).toBe(1);
    expect(await d.send()).toEqual({ kind: "published", epoch: 4 });
    expect(await d.service.reconcile()).toBe(0);

    d.holdKey(G, idOf(K2), "2026-11-03T00:00:00.000Z");
    archive.held.set(idOf(K2), "writable");
    expect(await d.service.reconcile()).toBe(1);
    // The row under the first key is as good as this device's own: nothing is written.
    expect(await d.send()).toEqual({ kind: "skipped", why: "up-to-date" });
    expect(await d.service.reconcile()).toBe(0);

    // Ghost Trail on: the server drops the row in the commit that hides the account.
    d.setGhostTrail(true);
    server.rows.clear();
    server.hidden.add(`${G}|${ME}`);
    expect(await d.service.reconcile()).toBe(1);
    expect(await d.send()).toEqual({ kind: "skipped", why: "hidden" });
    expect(await d.service.reconcile()).toBe(0);
    server.hidden.clear();

    d.setExempt(G, true);
    expect(await d.service.reconcile()).toBe(1);
    expect(await d.send()).toEqual({ kind: "published", epoch: 4 });
  });

  it("a request is not run on a device that does not act for its account, or on a stack that is ending", async () => {
    const { d } = await device();
    d.acts.value = false;
    d.service.requestReconcile("participants");
    await d.settle();
    expect(d.publishRows()).toEqual([]);
    d.acts.value = true;
    d.service.requestReconcile("participants");
    d.service.requestReconcile("foreground");
    await d.settle();
    expect(d.publishRows()).toHaveLength(1);
    // A stack that is ending starts nothing more.
    d.db.raw.prepare(`DELETE FROM outbox`).run();
    d.running.value = false;
    d.service.requestReconcile("participants");
    await d.settle();
    expect(d.publishRows()).toEqual([]);
  });

  it("a hidden account's own message placed in the group asks a pass, and its card is written", async () => {
    const { d } = await device({ ghostTrail: true });
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "hidden" });
    placed(d, "m-1", G, ME);
    d.service.writesChanged(G);
    await d.settle();
    // MUTATION: never asked — the first message of a hidden member writes no card.
    expect(d.pending()).toHaveLength(1);
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
    expect(d.ledger()[0].visible).toBe(1);
  });

  it("an own message placed in one of the group's rooms asks a pass too", async () => {
    const { d } = await device({ ghostTrail: true });
    d.db.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r-1', 'room-1', ?, 'room', 'owner', 't')`,
      )
      .run(G);
    await d.service.reconcile();
    await d.send();
    placed(d, "m-1", "room-1", ME);
    const asked = jest.spyOn(d.service, "requestReconcile");
    d.service.writesChanged("room-1");
    await d.settle();
    expect(asked).toHaveBeenCalledWith("own-write");
  });

  it("an own reaction placed in the group asks a pass; one still pending does not", async () => {
    const { d } = await device({ ghostTrail: true });
    await d.service.reconcile();
    await d.send();
    placed(d, "m-bob", G, "user-bob");
    const react = (status: string, seq: number | null) =>
      d.db.raw
        .prepare(
          `INSERT OR REPLACE INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at, client_status, server_seq)
           VALUES ('r-1', 'm-bob', ?, 'x', 't', ?, ?)`,
        )
        .run(ME, status, seq);
    const asked = jest.spyOn(d.service, "requestReconcile");
    react("PENDING", null);
    d.service.writesChanged(G);
    await d.settle();
    expect(asked).not.toHaveBeenCalled();
    react("SYNCED", 2);
    d.service.writesChanged(G);
    await d.settle();
    // MUTATION: reactions left out of the check — a member who only reacts writes no card.
    expect(asked).toHaveBeenCalledWith("own-write");
  });

  it("another member's message in a watched group, or a message not yet placed, asks nothing", async () => {
    const { d } = await device({ ghostTrail: true });
    await d.service.reconcile();
    await d.send();
    placed(d, "m-bob", G, "user-bob");
    placed(d, "m-mine", G, ME, null);
    const asked = jest.spyOn(d.service, "requestReconcile");
    d.service.writesChanged(G);
    await d.settle();
    // MUTATION: asked for any write — another member's message runs a pass.
    expect(asked).not.toHaveBeenCalled();
  });

  it("a conversation not watched is never read: not hidden, already shown, or no payload", async () => {
    const { d } = await device();
    await d.service.reconcile();
    await d.send();
    const read = jest.spyOn(d.cards, "ownPlacedWriteIn");
    d.service.writesChanged(G);
    d.service.writesChanged("some-dm");
    d.service.writesChanged(undefined);
    await d.settle();
    // MUTATION: not filtered — every message of every chat reads the database.
    expect(read).not.toHaveBeenCalled();
  });

  it("a burst of writes is read together: one check per run, the rest after it", async () => {
    const { d } = await device({ ghostTrail: true });
    await d.service.reconcile();
    await d.send();
    placed(d, "m-1", G, ME);
    const read = jest.spyOn(d.cards, "ownPlacedWriteIn");
    for (let i = 0; i < 50; i++) d.service.writesChanged(G);
    await d.settle();
    // MUTATION: a check per event — a catch-up of fifty messages reads fifty times.
    expect(read.mock.calls.length).toBeLessThanOrEqual(2);
    expect(d.pending()).toHaveLength(1);
  });

  it("a pass reads the profile key's epoch and never opens the sealed root", async () => {
    const { d } = await device();
    d.group("group-2");
    d.holdKey("group-2", "key-of-2");
    d.sealerOpens.count = 0;
    // A pass that queues, and passes that find nothing new.
    expect(await d.service.reconcile()).toBe(2);
    expect(await d.service.reconcile()).toBe(0);
    expect(await d.service.reconcile()).toBe(0);
    // MUTATION: the whole key read for its epoch — the root is unsealed at every
    // conversation change, for a number that is a column of its own.
    expect(d.sealerOpens.count).toBe(0);
    // The row that seals is the one that opens it.
    await d.send();
    expect(d.sealerOpens.count).toBeGreaterThan(0);
  });
});

// -----------------------------------------------------------------------------
// The row being sent
// -----------------------------------------------------------------------------

describe("a row sent when no row stands", () => {
  it("puts the card sealed under the writable key, at the device's own epoch, over nothing", async () => {
    const { d, archive } = await device();
    await d.service.reconcile();
    const row = d.pending()[0];
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });

    expect(fetches().map(c => c.payload)).toEqual([{ conversation_id: G, user_ids: [ME] }]);
    const [write] = publishes();
    expect(write.payload).toEqual({
      user_id: ME,
      nonce: write.payload.nonce,
      sender_device_id: "dev-me-1",
      conversation_id: G,
      expected: null,
      card: { archive_key_id: idOf(K1), profile_epoch: 3, sealed: toBase64(archive.bytes) },
    });
    // The request key is the row's, with a part of its own for this round.
    const nonce = write.payload.nonce as string;
    expect(nonce.startsWith(`${row.idempotency_key}:`)).toBe(true);
    expect(nonce.length).toBeGreaterThan(row.idempotency_key.length + 1);
    expect(write.idempotencyKey).toBe(nonce);
    // What the server takes: the fixed size, as base64.
    expect(fromBase64(server.row(G, ME)!.sealed).length).toBe(GROUP_CARD_SEALED_BYTES);
    // The CARD tier's key of this epoch is what was sealed, and no other.
    // MUTATION: the root or the full tier's key handed to the sealing — every
    // member of the group holds the account's whole profile.
    expect(archive.sealed).toEqual([
      {
        keyId: idOf(K1),
        epoch: 3,
        cardKey: deriveProfileKey(ROOT, PROFILE_TIER_CARD, ME, 3),
      },
    ]);
    expect(d.ledger()).toEqual([
      { conversation_id: G, visible: 1, profile_epoch: 3, newest_key_id: idOf(K1) },
    ]);
  });

  it("with no key of a writable era held: nothing is written, and that is settled", async () => {
    const { d, archive } = await device();
    archive.writable = null;
    archive.held.set(idOf(K1), "closed");
    await d.service.reconcile();
    // MUTATION: a put decided with no key of a writable era — the only key left
    // to seal under is one a member who left still holds.
    expect(await d.send()).toEqual({ kind: "skipped", why: "no-writable-key" });
    expect(publishes()).toEqual([]);
    expect(archive.sealed).toEqual([]);
    expect(d.ledger()).toHaveLength(1);
    expect(await d.service.reconcile()).toBe(0);
  });
});

describe("a row sent by an account that is hidden in the group", () => {
  it("keeps a row the server serves, and writes it again at a newer epoch, never a take-down", async () => {
    const { d, archive } = await device({ ghostTrail: true });
    // The server keeps this row: the account wrote here, from another phone.
    server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 2, sealed: "old" });
    await d.db.runInTransaction(tx =>
      d.cards.settle(G, { visible: true, profileEpoch: 2, newestKeyId: idOf(K1) }, tx),
    );
    expect(await d.service.reconcile()).toBe(1);
    // MUTATION: the old take-down — a phone that holds only part of the history takes
    // down the card a sibling wrote, and newcomers draw no name beside its messages.
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
    expect(publishes().map(c => c.payload.card)).toEqual([
      { archive_key_id: idOf(K1), profile_epoch: 3, sealed: toBase64(archive.bytes) },
    ]);
    expect(server.row(G, ME)?.profile_epoch).toBe(3);
    expect(d.ledger()).toEqual([
      { conversation_id: G, visible: 0, profile_epoch: 3, newest_key_id: idOf(K1) },
    ]);
    expect(await d.service.reconcile()).toBe(0);
  });

  it("a served row at the current epoch is left as it stands", async () => {
    const { d } = await device({ ghostTrail: true });
    server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 3, sealed: "kept" });
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "hidden" });
    expect(publishes()).toEqual([]);
    expect(server.row(G, ME)?.sealed).toBe("kept");
  });

  it("an era that closes while hidden rewrites nothing; the account's own rotation does", async () => {
    const { d, archive } = await device({ ghostTrail: true });
    server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 3, sealed: "kept" });
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "hidden" });
    // A removal closed K1's era and K2 is the newest: not a reason to move the row.
    archive.held.set(idOf(K1), "closed");
    archive.held.set(idOf(K2), "writable");
    archive.writable = K2;
    d.holdKey(G, idOf(K2), "2026-11-03T00:00:00.000Z");
    expect(await d.service.reconcile()).toBe(1);
    // MUTATION: the hidden rule dropped from `decideCard` — the row moves to K2 at the
    // moment this phone ran, a sample of its presence for any member who polls.
    expect(await d.send()).toEqual({ kind: "skipped", why: "hidden" });
    expect(publishes()).toEqual([]);
    expect(server.row(G, ME)?.archive_key_id).toBe(idOf(K1));
    // The account's own rotation: the row is written under the newest era.
    await d.giveRoot(4, ROOT);
    expect(await d.service.reconcile()).toBe(1);
    expect(await d.send()).toEqual({ kind: "published", epoch: 4 });
    expect(server.row(G, ME)).toMatchObject({ archive_key_id: idOf(K2), profile_epoch: 4 });
  });

  it("not hidden, an era that closes is rewritten under the newest key, as before", async () => {
    const { d, archive } = await device();
    server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 3, sealed: "old" });
    archive.held.set(idOf(K1), "closed");
    archive.held.set(idOf(K2), "writable");
    archive.writable = K2;
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
    expect(server.row(G, ME)?.archive_key_id).toBe(idOf(K2));
  });

  it("an exception for the group is not hidden: its era rule is the visible one", async () => {
    const { d, archive } = await device({ ghostTrail: true });
    d.setExempt(G, true);
    server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 3, sealed: "old" });
    archive.held.set(idOf(K1), "closed");
    archive.writable = K2;
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
  });

  it("refused card_hidden (its last message went meanwhile): settled hidden, not waiting", async () => {
    const { d } = await device({ ghostTrail: true });
    server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 2, sealed: "old" });
    await d.service.reconcile();
    server.beforePublish = () => void server.hidden.add(`${G}|${ME}`);
    // MUTATION: a wait for both — the row is parked and tried again for nothing.
    expect(await d.send()).toEqual({ kind: "skipped", why: "hidden" });
    expect(d.ledger()[0].visible).toBe(0);
    expect(await d.service.reconcile()).toBe(0);
  });

  it("with no row standing: nothing is written, and that is settled", async () => {
    const { d } = await device({ ghostTrail: true });
    await d.db.runInTransaction(tx =>
      d.cards.settle(G, { visible: true, profileEpoch: 3, newestKeyId: idOf(K1) }, tx),
    );
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "hidden" });
    expect(publishes()).toEqual([]);
    expect(d.ledger()[0].visible).toBe(0);
  });

  it("the server holds this account no member at the rewrite while this device does: the row waits, nothing settled", async () => {
    const { d } = await device({ ghostTrail: true });
    server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 2, sealed: "old" });
    await d.db.runInTransaction(tx =>
      d.cards.settle(G, { visible: true, profileEpoch: 2, newestKeyId: idOf(K1) }, tx),
    );
    await d.service.reconcile();
    server.beforePublish = () => void server.notMembers.add(`${G}|${ME}`);
    // MUTATION: the refusal thrown as it came — a refusal that is not retried
    // closes the row for good, on a state one of the two sides will leave.
    expect(await waitingWhy(d)).toBe("membership-not-on-server");
    expect(publishes()).toHaveLength(1);
    expect(d.ledger()[0].visible).toBe(1);
    expect(d.pending()).toHaveLength(1);
  });

  it("a conversation the server says is no group, at the rewrite: settled, never asked again", async () => {
    const { d } = await device({ ghostTrail: true });
    server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 2, sealed: "old" });
    await d.db.runInTransaction(tx =>
      d.cards.settle(G, { visible: true, profileEpoch: 2, newestKeyId: idOf(K1) }, tx),
    );
    await d.service.reconcile();
    server.notGroups.add(G);
    // MUTATION: thrown — the row fails for good and every pass queues another.
    expect(await d.send()).toEqual({ kind: "skipped", why: "not-a-group" });
    expect(d.ledger()[0].visible).toBe(0);
    expect(await d.service.reconcile()).toBe(0);
  });
});

describe("a row sent when nothing may be written from this device", () => {
  it("no longer a member: no call at all, and what was settled is forgotten", async () => {
    const { d } = await device();
    await d.service.reconcile();
    await d.db.runInTransaction(tx =>
      d.cards.settle(G, { visible: true, profileEpoch: 2, newestKeyId: idOf(K1) }, tx),
    );
    d.leave(G);
    expect(await d.send()).toEqual({ kind: "skipped", why: "not-a-member" });
    expect(server.calls).toEqual([]);
    // MUTATION: kept — the account returns to the group, the inputs equal what
    // was settled, and the row the server dropped at the departure is never written again.
    expect(d.ledger()).toEqual([]);
  });

  it("no profile key on this device: skipped, and nothing is settled", async () => {
    const { d } = await device();
    await d.service.reconcile();
    d.dropRoot();
    expect(await d.send()).toEqual({ kind: "skipped", why: "no-root" });
    expect(server.calls).toEqual([]);
    expect(d.ledger()).toEqual([]);
  });

  it("a chain this device cannot verify now: the row waits, nothing is settled, and the same row goes once it verifies", async () => {
    const { d, archive } = await device();
    archive.chain = "unverified";
    await d.service.reconcile();
    const [row] = d.pending();
    // MUTATION: settled — a member admitted a moment ago never writes its row.
    expect(await waitingWhy(d)).toBe("chain-unverified");
    expect(publishes()).toEqual([]);
    expect(d.ledger()).toEqual([]);
    // The row is still the one row of its group: no pass queues another beside it.
    // MUTATION: answered as skipped — the row is closed, and every conversation
    // change queues a new one that reads the server and the chain again.
    for (let pass = 0; pass < 5; pass++) expect(await d.service.reconcile()).toBe(0);
    expect(d.pending().map(r => r.outbox_id)).toEqual([row.outbox_id]);
    archive.chain = "verified";
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
  });

  it("a verified chain that does not name this account yet: the row waits, nothing written or settled", async () => {
    const { d, archive } = await device();
    archive.chain = "not-a-member";
    await d.service.reconcile();
    // MUTATION: skipped as no member — the link that admits this account lands a
    // moment later, and nothing writes the row until some other input moves.
    expect(await waitingWhy(d)).toBe("not-in-chain");
    expect(publishes()).toEqual([]);
    expect(d.ledger()).toEqual([]);
    expect(await d.service.reconcile()).toBe(0);
    expect(d.pending()).toHaveLength(1);
    archive.chain = "verified";
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
  });

  it("the server does not hold this account a member, at the read, while this device does: the row waits", async () => {
    const { d } = await device();
    server.notMembers.add(`${G}|${ME}`);
    await d.service.reconcile();
    expect(await waitingWhy(d)).toBe("membership-not-on-server");
    expect(fetches()).toHaveLength(1);
    expect(publishes()).toEqual([]);
    expect(d.ledger()).toEqual([]);
    expect(await d.service.reconcile()).toBe(0);
    expect(d.pending()).toHaveLength(1);
    // The admission reached the server's rows: the same row goes.
    server.notMembers.clear();
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
  });

  it("the removal reaches this device while the row waits: it finds no membership and ends by itself", async () => {
    const { d } = await device();
    server.notMembers.add(`${G}|${ME}`);
    await d.service.reconcile();
    expect(await waitingWhy(d)).toBe("membership-not-on-server");
    d.leave(G);
    const calls = server.calls.length;
    expect(await d.send()).toEqual({ kind: "skipped", why: "not-a-member" });
    expect(server.calls).toHaveLength(calls);
    expect(d.ledger()).toEqual([]);
    expect(await d.service.reconcile()).toBe(0);
  });

  it("the server does not hold this account a member, at the write, while this device does: the row waits", async () => {
    const { d } = await device();
    await d.service.reconcile();
    server.beforePublish = () => void server.notMembers.add(`${G}|${ME}`);
    expect(await waitingWhy(d)).toBe("membership-not-on-server");
    expect(publishes()).toHaveLength(1);
    expect(server.row(G, ME)).toBeNull();
    expect(d.ledger()).toEqual([]);
    expect(d.pending()).toHaveLength(1);
  });

  it("a conversation the server says is no group: settled, never asked again", async () => {
    const { d } = await device();
    server.notGroups.add(G);
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "not-a-group" });
    expect(await d.service.reconcile()).toBe(0);
  });
});

describe("a row sent when a row already stands", () => {
  const standing = (epoch: number, key: ArchiveKey, sealed = "sibling") =>
    server.put(G, ME, { archive_key_id: idOf(key), profile_epoch: epoch, sealed });

  it("an older epoch: put over exactly that row", async () => {
    const { d } = await device();
    standing(2, K1);
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
    expect(publishes()[0].payload.expected).toEqual({
      archive_key_id: idOf(K1),
      profile_epoch: 2,
    });
    expect(server.row(G, ME)!.profile_epoch).toBe(3);
  });

  it("a newer epoch: nothing is written, and this device asks for its own profile", async () => {
    const { d, archive } = await device();
    standing(5, K1);
    await d.service.reconcile();
    // MUTATION: put — a device behind its sibling's rotation files the old card
    // key over the new one, and a newcomer reads a key that opens nothing.
    expect(await d.send()).toEqual({ kind: "skipped", why: "root-behind" });
    expect(publishes()).toEqual([]);
    expect(archive.sealed).toEqual([]);
    expect(d.profileReads).toEqual([{ ids: [ME], reason: "sibling-updated" }]);
    expect(server.row(G, ME)!.sealed).toBe("sibling");
    expect(d.ledger()).toHaveLength(1);
  });

  it("the same epoch under a key of a writable era: nothing is written", async () => {
    const { d, archive } = await device();
    standing(3, K1);
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "up-to-date" });
    expect(archive.asked).toEqual([{ groupId: G, storedKeyId: idOf(K1) }]);
    expect(publishes()).toEqual([]);
    expect(d.profileReads).toEqual([]);
    expect(d.ledger()).toHaveLength(1);
  });

  it("the same epoch under a key this device does not hold: left to the device that holds it", async () => {
    const { d } = await device();
    standing(3, K2);
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "sibling-key-not-held" });
    expect(publishes()).toEqual([]);
    expect(server.row(G, ME)!.archive_key_id).toBe(idOf(K2));
  });

  it("the same epoch under a held key whose era is closed: put under the writable key", async () => {
    const { d, archive } = await device();
    archive.held.set(idOf(K1), "closed");
    archive.held.set(idOf(K2), "writable");
    archive.writable = K2;
    standing(3, K1);
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
    expect(publishes()[0].payload).toMatchObject({
      expected: { archive_key_id: idOf(K1), profile_epoch: 3 },
      card: { archive_key_id: idOf(K2), profile_epoch: 3 },
    });
  });

  it("the same epoch under a closed key, and no writable key held: nothing written, settled", async () => {
    const { d, archive } = await device();
    archive.held.set(idOf(K1), "closed");
    archive.writable = null;
    standing(3, K1);
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "no-writable-key" });
    expect(publishes()).toEqual([]);
    expect(await d.service.reconcile()).toBe(0);
  });
});

describe("a write the server refuses", () => {
  it("the row changed meanwhile: read again and decided again, within the same send", async () => {
    const { d } = await device();
    await d.service.reconcile();
    let raced = false;
    server.beforePublish = () => {
      if (raced) return;
      raced = true;
      server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 2, sealed: "sibling" });
    };
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
    expect(fetches()).toHaveLength(2);
    const [lost, won] = publishes();
    expect(lost.payload.expected).toBeNull();
    // MUTATION: the second write over nothing again — it loses for ever.
    expect(won.payload.expected).toEqual({ archive_key_id: idOf(K1), profile_epoch: 2 });
    // Each round is its own request: a replay of the first must not answer the second.
    expect(won.payload.nonce).not.toBe(lost.payload.nonce);
    expect(server.row(G, ME)!.profile_epoch).toBe(3);
  });

  it("the row changed to one as good as this device's: the send ends without writing again", async () => {
    const { d } = await device();
    await d.service.reconcile();
    let raced = false;
    server.beforePublish = () => {
      if (raced) return;
      raced = true;
      server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: 3, sealed: "sibling" });
    };
    expect(await d.send()).toEqual({ kind: "skipped", why: "up-to-date" });
    expect(publishes()).toHaveLength(1);
    expect(server.row(G, ME)!.sealed).toBe("sibling");
  });

  it(`lost ${MAX_GROUP_CARD_CAS_ATTEMPTS} times in one send: a conflict the outbox retries, and nothing settled`, async () => {
    const { d } = await device({ epoch: 9 });
    await d.service.reconcile();
    let n = 0;
    server.beforePublish = () => {
      n += 1;
      server.put(G, ME, { archive_key_id: idOf(K1), profile_epoch: n, sealed: `race-${n}` });
    };
    const err = await d.send().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RpcError);
    expect(err).toMatchObject({
      code: "CONFLICT",
      retryable: true,
      details: { reason: "card_changed" },
    });
    // MUTATION: more rounds than the bound — a server that always answers
    // "changed" holds the outbox's pass for as long as it likes.
    expect(publishes()).toHaveLength(MAX_GROUP_CARD_CAS_ATTEMPTS);
    expect(fetches()).toHaveLength(MAX_GROUP_CARD_CAS_ATTEMPTS);
    expect(d.ledger()).toEqual([]);
    expect(d.pending()).toHaveLength(1);
  });

  it("the account's profile is at a newer epoch than this device holds: settled as behind, own profile asked for", async () => {
    const { d } = await device();
    server.profileEpoch.set(ME, 5);
    await d.service.reconcile();
    expect(await d.send()).toEqual({ kind: "skipped", why: "root-behind" });
    expect(server.row(G, ME)).toBeNull();
    expect(d.profileReads).toEqual([{ ids: [ME], reason: "sibling-updated" }]);
    expect(d.ledger()).toHaveLength(1);
  });

  it("the account's profile has not reached this device's epoch yet: the row waits, and nothing is settled", async () => {
    const { d } = await device();
    server.profileEpoch.set(ME, 2);
    await d.service.reconcile();
    const err = await d.send().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GroupCardWaitingError);
    expect((err as GroupCardWaitingError).why).toBe("profile-behind");
    // MUTATION: settled as written — the profile publish lands a moment later
    // and no card of the new epoch is ever filed.
    expect(d.ledger()).toEqual([]);
    expect(d.pending()).toHaveLength(1);
    expect(d.profileReads).toEqual([]);
    // The publish landed: the same row goes.
    server.profileEpoch.set(ME, 3);
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
  });

  it("the server still holds the account hidden while this device shows it: the row waits", async () => {
    const { d } = await device();
    server.hidden.add(`${G}|${ME}`);
    await d.service.reconcile();
    const err = await d.send().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GroupCardWaitingError);
    expect((err as GroupCardWaitingError).why).toBe("hidden-on-server");
    expect(d.ledger()).toEqual([]);
    expect(server.row(G, ME)).toBeNull();
  });

  it("a refusal that is none of these is thrown as it came", async () => {
    const { d } = await device();
    await d.service.reconcile();
    const down = new RpcError({ code: "SERVER_ERROR", message: "down", retryable: true });
    server.failNext.set(GROUP_CARD_PUBLISH_OP, [down]);
    await expect(d.send()).rejects.toBe(down);
    expect(d.ledger()).toEqual([]);
    const readDown = new RpcError({ code: "SERVER_ERROR", message: "down", retryable: true });
    server.failNext.set(GROUP_CARDS_FETCH_OP, [readDown]);
    await expect(d.send()).rejects.toBe(readDown);
  });
});

describe("a sealing that cannot be made now", () => {
  it("a locked device's error goes up unchanged, nothing is sent and nothing settled", async () => {
    class DeviceLocked extends Error {}
    const { d, archive } = await device();
    const locked = new DeviceLocked("the account key is locked");
    archive.sealFails = locked;
    await d.service.reconcile();
    // MUTATION: caught and settled — the row is closed as written, and the card
    // is never filed after the unlock.
    await expect(d.send()).rejects.toBe(locked);
    expect(publishes()).toEqual([]);
    expect(d.ledger()).toEqual([]);
    expect(d.pending()).toHaveLength(1);
    archive.sealFails = null;
    expect(await d.send()).toEqual({ kind: "published", epoch: 3 });
  });
});

// -----------------------------------------------------------------------------
// Through the real outbox
// -----------------------------------------------------------------------------

describe("the outbox flusher sends the row through the service", () => {
  let flusher: OutboxFlusher | null = null;
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
  });

  const only = (d: CardsDevice) =>
    d.db.raw
      .prepare(`SELECT status, terminal, attempts FROM outbox WHERE op = ? ORDER BY rowid`)
      .all(GROUP_CARD_PUBLISH_OP) as Array<{ status: string; terminal: number; attempts: number }>;

  async function drive(
    d: CardsDevice,
    options: { maxAttempts: number; backoffMs: number[] },
    until: () => boolean,
  ) {
    const base = makeDeps(makeOutbox([]), async () => {
      throw new Error("the row must go through the service, not a plain call");
    }).deps;
    flusher = OutboxFlusher.create(
      {
        ...base,
        outbox: d.outbox,
        db: d.db.db,
        emitter: d.db.emitter,
        sentCallCount: () => 0,
        publishGroupCard: (row: OutboxRow) => d.service.publish(row),
      } as never,
      { ...options, kickDebounceMs: 1, idleIntervalMs: 10 } as never,
    );
    await flusher.start();
    for (let i = 0; i < 200 && !until(); i++) await new Promise(r => setTimeout(r, 5));
  }

  it("a row the service settles is SYNCED after one send", async () => {
    const { d } = await device();
    await d.service.reconcile();
    await drive(d, { maxAttempts: 8, backoffMs: [1] }, () => only(d)[0].status === "SYNCED");
    expect(only(d)).toEqual([{ status: "SYNCED", terminal: 0, attempts: 0 }]);
    expect(publishes()).toHaveLength(1);
    expect(await d.service.reconcile()).toBe(0);
  });

  it("a row that waits stays PENDING in the outbox, and no pass queues another while it does", async () => {
    const { d, archive } = await device();
    archive.chain = "unverified";
    await d.service.reconcile();
    // A long backoff: the row was tried, and waits for its next try.
    await drive(d, { maxAttempts: 8, backoffMs: [60_000] }, () => only(d)[0].attempts > 0);
    // MUTATION: the wait answered as an outcome — the flusher marks the row
    // SYNCED, and every trigger queues a fresh one: a storm of reads for a
    // state that only time changes.
    expect(only(d)).toEqual([{ status: "PENDING", terminal: 0, attempts: 1 }]);
    for (let pass = 0; pass < 5; pass++) expect(await d.service.reconcile()).toBe(0);
    expect(only(d)).toHaveLength(1);
    expect(archive.asked).toHaveLength(1);
  });

  it("a row that keeps waiting is parked after its attempts: not final, and not tried for ever", async () => {
    const { d, archive } = await device();
    archive.chain = "unverified";
    await d.service.reconcile();
    await drive(
      d,
      { maxAttempts: 3, backoffMs: [1, 1, 1, 1] },
      () => only(d)[0].status === "FAILED",
    );
    expect(only(d)).toMatchObject([{ status: "FAILED", terminal: 0 }]);
    expect(archive.asked.length).toBeLessThanOrEqual(3);
    expect(publishes()).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// Two devices of one account
// -----------------------------------------------------------------------------

describe("two devices of one account", () => {
  /** Every device looks again and sends what it queued, `rounds` times over. */
  async function passes(devices: CardsDevice[], rounds: number) {
    for (let i = 0; i < rounds; i++) {
      for (const d of devices) {
        await d.service.reconcile();
        while (d.pending().length > 0) await d.send();
      }
    }
  }

  it("holding two keys of one era: the first writes, the second leaves it, and neither writes again", async () => {
    const a = await device({ deviceId: "dev-a", marker: 0xa1 });
    const b = await device({ deviceId: "dev-b", marker: 0xb2 });
    // The second holds both keys and would seal under the other one.
    b.d.holdKey(G, idOf(K2), "2026-11-03T00:00:00.000Z");
    b.archive.held.set(idOf(K2), "writable");
    b.archive.writable = K2;

    await passes([a.d, b.d], 4);
    // MUTATION: `put` whenever the keys differ — the two take turns for ever:
    // eight writes here instead of one.
    expect(publishes()).toHaveLength(1);
    expect(publishes()[0].payload.sender_device_id).toBe("dev-a");
    expect(server.row(G, ME)).toEqual({
      archive_key_id: idOf(K1),
      profile_epoch: 3,
      sealed: toBase64(a.archive.bytes),
    });
  });

  it("the second does not hold the first's key: it leaves the row, however often it looks", async () => {
    const a = await device({ deviceId: "dev-a", marker: 0xa1 });
    const b = await device({ deviceId: "dev-b", marker: 0xb2, keyId: idOf(K2) });
    b.archive.held.clear();
    b.archive.held.set(idOf(K2), "writable");
    b.archive.writable = K2;

    await passes([a.d, b.d], 3);
    expect(publishes()).toHaveLength(1);
    expect(server.row(G, ME)!.sealed).toBe(toBase64(a.archive.bytes));
  });

  it("one rotated the profile key: it writes the new epoch once, and the one behind never writes it back", async () => {
    const a = await device({ deviceId: "dev-a", marker: 0xa1 });
    const b = await device({ deviceId: "dev-b", marker: 0xb2 });
    await passes([a.d, b.d], 2);
    expect(publishes()).toHaveLength(1);

    await b.d.giveRoot(4, ROOT);
    server.profileEpoch.set(ME, 4);
    await passes([a.d, b.d], 3);
    expect(
      publishes().map(c => [
        c.payload.sender_device_id,
        (c.payload.card as { profile_epoch: number }).profile_epoch,
      ]),
    ).toEqual([
      ["dev-a", 3],
      ["dev-b", 4],
    ]);
    expect(server.row(G, ME)!.profile_epoch).toBe(4);

    // Something moves on the device that is behind: it looks, finds the newer
    // row, and leaves it.
    a.d.holdKey(G, idOf(K2), "2026-11-03T00:00:00.000Z");
    await passes([a.d, b.d], 2);
    expect(publishes()).toHaveLength(2);
    expect(a.d.profileReads).toEqual([{ ids: [ME], reason: "sibling-updated" }]);
  });

  it("a removal closed the era: the device holding the new key writes under it once, the other leaves it", async () => {
    const a = await device({ deviceId: "dev-a", marker: 0xa1 });
    const b = await device({ deviceId: "dev-b", marker: 0xb2 });
    await passes([a.d, b.d], 1);
    expect(publishes()).toHaveLength(1);

    // The era of the first key is closed on both; only the second device holds the new key.
    a.archive.held.set(idOf(K1), "closed");
    a.archive.writable = null;
    b.archive.held.set(idOf(K1), "closed");
    b.archive.held.set(idOf(K2), "writable");
    b.archive.writable = K2;
    b.d.holdKey(G, idOf(K2), "2026-11-03T00:00:00.000Z");

    await passes([a.d, b.d], 3);
    expect(publishes()).toHaveLength(2);
    expect(server.row(G, ME)).toEqual({
      archive_key_id: idOf(K2),
      profile_epoch: 3,
      sealed: toBase64(b.archive.bytes),
    });
  });
});
