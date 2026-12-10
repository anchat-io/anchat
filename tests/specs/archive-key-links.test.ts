/**
 * Archive key links, on the device: which pairs of keys are linked, what is filed
 * and what is left as it stands, and the walk back from the newest key.
 *
 * RULE FOR THIS FILE: every assertion traces to one of these —
 *   - a link never points forward across two membership states, so a member who
 *     was removed reaches no key minted after it left;
 *   - a pair this device knows stands on the server costs no call, and a link that
 *     verifies there is as good as one of its own;
 *   - a holder of the newest key reaches every older key with nobody online, and
 *     only what the links did not give is asked of the members' devices;
 *   - nothing is stored that did not pass every check of `openArchiveKeyLink`.
 *
 * The adapter, the key store, the outbox, the keys, the links and the signatures
 * are the real ones (`archiveKeyLinksHarness`).
 */
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { mintArchiveKey, type ArchiveKey } from "@/data/crypto/v2/archiveKey";
import { openArchiveKeyLink, sealArchiveKeyLink } from "@/data/crypto/v2/archiveKeyLink";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  ARCHIVE_KEY_LINK_OP,
  ARCHIVE_KEY_LINKS_OP,
  ARCHIVE_KEY_WALK_MAX_KEYS,
  ARCHIVE_KEY_WALK_QUIET_MS,
  ArchiveKeyLinkWaitingError,
  archiveKeyLinkConversationOf,
  archiveKeyLinkPairs,
  queueArchiveKeyLink,
} from "@/core/use-cases/archive/archiveKeyLinks";
import { ARCHIVE_KEYS_COLLECTED } from "@/infrastructure/crypto/GroupMessageCrypto";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import {
  GROUP,
  account,
  archiveKey,
  chainOf,
  idOf,
  makeLinkServer,
  makeLinksDevice,
  stateId,
  type Account,
  type LinkServer,
  type LinksDevice,
} from "../helpers/archiveKeyLinksHarness";

beforeAll(() => runRngHealthCheck());

const ALICE = account("user-alice", 0x11);
const BOB = account("user-bob", 0x12);
/** A member of the first state only: removed by the link that made the second. */
const REMOVED = account("user-removed", 0x13);
const NEWCOMER = account("user-newcomer", 0x14);
/** Never named by the chain. */
const OUTSIDER = account("user-outsider", 0x15);

/**
 * Three membership states that each closed the one before (a removal, then a
 * revoked device), and a fourth that only added the newcomer.
 */
const CHAIN = () =>
  chainOf([ALICE, BOB, REMOVED], [ALICE, BOB], [ALICE, BOB], [ALICE, BOB, NEWCOMER]);
const K0 = archiveKey(0x30);
const K1 = archiveKey(0x31);
const K2 = archiveKey(0x32);

let server: LinkServer;
let devices: LinksDevice[];

beforeEach(() => {
  server = makeLinkServer();
  devices = [];
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  for (const d of devices) await d.close();
});

async function device(self: Account, chain: unknown = CHAIN()): Promise<LinksDevice> {
  const d = await makeLinksDevice({ self, server, chain });
  devices.push(d);
  return d;
}

/** A device of `self` holding the three keys, each with the state it was minted for. */
async function holder(self: Account = ALICE): Promise<LinksDevice> {
  const d = await device(self);
  await d.hold(K0, 0);
  await d.hold(K1, 1);
  await d.hold(K2, 2);
  return d;
}

/** A real link, sealed and signed by `signer`, as that member's device would file it. */
const link = (signer: Account, newer: ArchiveKey, older: ArchiveKey, fill = 0x61): string =>
  toBase64(
    sealArchiveKeyLink({
      conversationId: GROUP,
      newer,
      older,
      signerUserId: signer.userId,
      signerDeviceId: `dev-${signer.userId}-1`,
      signingSecretKey: signer.secretKey,
      nonce: new Uint8Array(24).fill(fill),
    }),
  );
const file = (signer: Account, newer: ArchiveKey, older: ArchiveKey) =>
  server.put({
    key_id: idOf(newer),
    prev_key_id: idOf(older),
    user_id: signer.userId,
    sealed: link(signer, newer, older),
  });
/** 489 bytes that are no link (under a suite this build reads), filed for a pair by `writer`. */
const junk = (writer: Account, newer: ArchiveKey, older: ArchiveKey, fill = 0x7a) => {
  const bytes = new Uint8Array(489).fill(fill);
  bytes[0] = CURRENT_SUITE.id;
  return server.put({
    key_id: idOf(newer),
    prev_key_id: idOf(older),
    user_id: writer.userId,
    sealed: toBase64(bytes),
  });
};

const pair = (newer: ArchiveKey, older: ArchiveKey) => ({
  key_id: idOf(newer),
  prev_key_id: idOf(older),
});
const byKey = <T extends { key_id: string; prev_key_id: string }>(rows: T[]): T[] =>
  [...rows].sort((a, b) =>
    `${a.key_id}>${a.prev_key_id}` < `${b.key_id}>${b.prev_key_id}` ? -1 : 1,
  );
const reads = () => server.of(ARCHIVE_KEY_LINKS_OP);
const writes = () => server.of(ARCHIVE_KEY_LINK_OP);
const wants = () => server.of("archivekey.want");

// -----------------------------------------------------------------------------
// Which pairs are linked
// -----------------------------------------------------------------------------

describe("the pairs a device links", () => {
  const row = (key: ArchiveKey, state: number | null, createdAt = "2026-11-02T12:00:00.000Z") => ({
    key_id: idOf(key),
    group_state_hash: state === null ? null : stateId(state),
    created_at: createdAt,
  });
  const hashes = [0, 1, 2, 3].map(stateId);
  const named = (pairs: ReturnType<typeof archiveKeyLinkPairs>) =>
    pairs.map(p => `${p.keyId}>${p.prevKeyId}`);
  const p = (newer: ArchiveKey, older: ArchiveKey) => `${idOf(newer)}>${idOf(older)}`;

  it("across membership states: each key seals the key of the state before it, and never the reverse", () => {
    const pairs = named(archiveKeyLinkPairs([row(K0, 0), row(K1, 1), row(K2, 2)], hashes));
    expect(pairs).toEqual([p(K1, K0), p(K2, K1)]);
    // MUTATION: a pair the other way round — the removed member, holding the key
    // of the first state, opens the link to the second, then to the third.
    expect(pairs).not.toContain(p(K0, K1));
    expect(pairs).not.toContain(p(K1, K2));
    expect(pairs).not.toContain(p(K0, K2));
  });

  it("the order is the chain's, not the order the keys arrived in", () => {
    // The oldest key was collected last (a want answered late), the newest first.
    const pairs = named(
      archiveKeyLinkPairs(
        [
          row(K2, 2, "2026-11-01T00:00:00.000Z"),
          row(K1, 1, "2026-11-02T00:00:00.000Z"),
          row(K0, 0, "2026-11-03T00:00:00.000Z"),
        ],
        hashes,
      ),
    );
    // MUTATION: ordered by `created_at` — every pair is filed forward.
    expect(pairs).toEqual([p(K1, K0), p(K2, K1)]);
  });

  it("two keys of one state are linked both ways, and each side still only backwards to the state before", () => {
    const twin = archiveKey(0x41);
    const pairs = named(
      archiveKeyLinkPairs(
        [
          row(K0, 0),
          row(K1, 1, "2026-11-02T12:00:00.000Z"),
          row(twin, 1, "2026-11-02T12:00:01.000Z"),
        ],
        hashes,
      ),
    );
    expect(pairs).toEqual([p(K1, K0), p(twin, K1), p(K1, twin)]);
    expect(pairs).not.toContain(p(K0, K1));
    expect(pairs).not.toContain(p(K0, twin));
  });

  it("a key whose state is unknown, or is not in the chain, is linked in neither direction", () => {
    const unplaced = archiveKey(0x42);
    const elsewhere = { ...row(archiveKey(0x43), 0), group_state_hash: stateId(77) };
    const pairs = named(
      archiveKeyLinkPairs([row(K0, 0), row(unplaced, null), elsewhere, row(K2, 2)], hashes),
    );
    // MUTATION: an unplaced key ordered by its date — a key that arrived by a
    // want, of a state nobody vouched for, is sealed under or over its neighbours.
    expect(pairs).toEqual([p(K2, K0)]);
  });

  it("one key, or none placed, owes nothing", () => {
    expect(archiveKeyLinkPairs([row(K2, 2)], hashes)).toEqual([]);
    expect(archiveKeyLinkPairs([row(K0, null), row(K1, null)], hashes)).toEqual([]);
    expect(archiveKeyLinkPairs([], hashes)).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// Filing
// -----------------------------------------------------------------------------

describe("filing a conversation's links", () => {
  it("files each older key under the next newer one, signed, in the server's shape, and records the pairs", async () => {
    const d = await holder();
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-key")).toEqual({ filed: 2, known: 0 });

    expect(writes()).toHaveLength(1);
    const call = writes()[0];
    expect(call.payload).toMatchObject({ conversation_id: GROUP, sender_device_id: d.deviceId });
    // The request key is made from the outbox row's, and is the call's nonce.
    expect(call.payload.nonce).toBe(call.idempotencyKey);
    expect(String(call.payload.nonce).startsWith("row-key:")).toBe(true);
    expect(byKey(server.rows.map(r => ({ key_id: r.key_id, prev_key_id: r.prev_key_id })))).toEqual(
      byKey([pair(K1, K0), pair(K2, K1)]),
    );
    // MUTATION: a forward pair filed — a row whose `key_id` is the older key.
    expect(server.rows.some(r => r.key_id === idOf(K0))).toBe(false);
    // What stands opens for a holder of the newer key, to the older key, as Alice's.
    for (const [newer, older] of [
      [K1, K0],
      [K2, K1],
    ]) {
      const stored = server.rows.find(r => r.key_id === idOf(newer))!;
      expect(
        openArchiveKeyLink({
          conversationId: GROUP,
          newer,
          prevKeyId: older.keyId,
          sealed: Buffer.from(stored.sealed, "base64"),
          signerKeysOf: userId => (userId === ALICE.userId ? [ALICE.publicKey] : []),
        }),
      ).toMatchObject({ ok: true, signerUserId: ALICE.userId });
    }
    expect(d.ledger()).toEqual(byKey([pair(K1, K0), pair(K2, K1)]));
    // The account key was unsealed once for the signatures, and zeroed after them.
    expect(d.signingKeys).toHaveLength(1);
    expect(d.signingKeys[0].every(b => b === 0)).toBe(true);
    // Filing announces nothing: no key arrived.
    expect(d.emits).toEqual([]);
  });

  it("a pair known to stand costs no call at all on a later pass", async () => {
    const d = await holder();
    await d.crypto.linkArchiveKeys(GROUP, "row-1");
    const before = server.calls.length;
    // MUTATION: the ledger not read — the server is asked again on every pass.
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-2")).toEqual({ filed: 0, known: 2 });
    expect(server.calls.length).toBe(before);
  });

  it("fewer than two keys with a known state: nothing is read, not even the chain", async () => {
    const d = await device(ALICE);
    await d.hold(K2, 2);
    await d.hold(K0, null);
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 0, known: 0 });
    expect(server.calls).toEqual([]);
    expect(d.chain.asked).toBe(0);
  });

  it("a link another member filed, that verifies, is not filed again and is remembered", async () => {
    file(BOB, K1, K0);
    file(BOB, K2, K1);
    const d = await holder();
    // MUTATION: what stands not read — every member files every pair, and the
    // table holds a row per member per pair for nothing.
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 0, known: 2 });
    expect(writes()).toEqual([]);
    expect(d.ledger()).toEqual(byKey([pair(K1, K0), pair(K2, K1)]));
    // No signature was made: the account key was never unsealed.
    expect(d.signingKeys).toEqual([]);
    const before = server.calls.length;
    await d.crypto.linkArchiveKeys(GROUP, "row-2");
    expect(server.calls.length).toBe(before);
  });

  it("only the pairs with no valid link are filed", async () => {
    file(BOB, K2, K1);
    const d = await holder();
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 1, known: 1 });
    expect(writes()[0].payload.links).toMatchObject([pair(K1, K0)]);
  });

  it("junk filed for a pair by another member does not stand for it", async () => {
    // Not a link at all; a link signed by an account the chain never named; a
    // real link of another pair filed under this one.
    junk(BOB, K1, K0);
    server.put({ ...pair(K1, K0), user_id: OUTSIDER.userId, sealed: link(OUTSIDER, K1, K0) });
    server.put({ ...pair(K2, K1), user_id: BOB.userId, sealed: link(BOB, K1, K0) });
    const d = await holder();
    // MUTATION: a served row counted without opening it — the pair is recorded
    // as standing, nothing is filed, and nobody ever walks through it.
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 2, known: 0 });
    expect(server.rows.filter(r => r.user_id === ALICE.userId)).toHaveLength(2);
  });

  it("a link signed by a member who has since left still stands", async () => {
    // Filed while it was a member: a link is the group's, and outlives its writer.
    file(REMOVED, K1, K0);
    const d = await device(ALICE);
    await d.hold(K0, 0);
    await d.hold(K1, 1);
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 0, known: 1 });
  });

  it("at most eight links a call, each call under its own request key", async () => {
    // Eleven states, a key each: ten pairs.
    const everyone = Array.from({ length: 11 }, () => [ALICE, BOB]);
    const d = await device(ALICE, chainOf(...everyone));
    for (let at = 0; at < 11; at++) await d.hold(archiveKey(0x50 + at), at);
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 10, known: 0 });
    // MUTATION: one call for all — the server refuses it whole (`links_required`).
    expect(writes().map(c => (c.payload.links as unknown[]).length)).toEqual([8, 2]);
    expect(new Set(writes().map(c => c.payload.nonce)).size).toBe(2);
    expect(d.ledger()).toHaveLength(10);
    // Every link was sealed under its own nonce.
    const nonces = server.rows.map(r =>
      Buffer.from(r.sealed, "base64").subarray(1, 25).toString("hex"),
    );
    expect(new Set(nonces).size).toBe(10);
  });

  it("a later call that fails leaves the earlier call's pairs recorded, and the retry files only the rest", async () => {
    const everyone = Array.from({ length: 11 }, () => [ALICE, BOB]);
    const d = await device(ALICE, chainOf(...everyone));
    for (let at = 0; at < 11; at++) await d.hold(archiveKey(0x50 + at), at);
    const down = new RpcError({ code: "NOT_CONNECTED", message: "socket closed", retryable: true });
    // The first write goes; the second fails.
    const original = server.write.bind(server);
    let writesSeen = 0;
    server.write = (caller, body) => {
      if (++writesSeen === 2) throw down;
      return original(caller, body);
    };
    await expect(d.crypto.linkArchiveKeys(GROUP, "row-1")).rejects.toBe(down);
    expect(d.ledger()).toHaveLength(8);
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 2, known: 8 });
    expect(d.ledger()).toHaveLength(10);
  });

  it("the member's budget of links is spent: the row settles, nothing is recorded, nothing is thrown", async () => {
    const warn = logger.warn as jest.Mock;
    server.budget.set(ALICE.userId, 0);
    const d = await holder();
    // MUTATION: thrown — the outbox retries a write the server will refuse for
    // good, until the row is parked.
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 0, known: 0 });
    expect(d.ledger()).toEqual([]);
    expect(warn).toHaveBeenCalledWith("archiveCrypto.link_budget", {
      conversationId: GROUP,
      filed: 0,
      unfiled: 2,
    });
  });

  it("a membership this device cannot judge now is a wait, by name", async () => {
    const why = async (run: Promise<unknown>) => {
      const err = await run.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ArchiveKeyLinkWaitingError);
      return (err as ArchiveKeyLinkWaitingError).why;
    };
    const unverified = await holder();
    unverified.chain.verdict = { kind: "empty" };
    // MUTATION: answered as nothing to file — the row settles, and the links are
    // never filed once the chain verifies.
    expect(await why(unverified.crypto.linkArchiveKeys(GROUP, "r"))).toBe("chain-unverified");

    const notNamed = await holder(OUTSIDER);
    expect(await why(notNamed.crypto.linkArchiveKeys(GROUP, "r"))).toBe("not-in-chain");

    server.notMembers.add(ALICE.userId);
    const behind = await holder();
    expect(await why(behind.crypto.linkArchiveKeys(GROUP, "r"))).toBe("membership-not-on-server");
    expect(writes()).toEqual([]);
    for (const d of [unverified, notNamed, behind]) expect(d.ledger()).toEqual([]);
  });

  it("a locked device's error goes up unchanged, and nothing is written or recorded", async () => {
    class DeviceLocked extends Error {}
    const d = await holder();
    d.locked.error = new DeviceLocked("the account key is locked");
    await expect(d.crypto.linkArchiveKeys(GROUP, "row-1")).rejects.toBe(d.locked.error);
    expect(writes()).toEqual([]);
    expect(d.ledger()).toEqual([]);
    d.locked.error = null;
    expect(await d.crypto.linkArchiveKeys(GROUP, "row-1")).toEqual({ filed: 2, known: 0 });
  });

  it("nothing of a key or a link is logged", async () => {
    const d = await holder();
    await d.crypto.linkArchiveKeys(GROUP, "row-1");
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    await n.crypto.walkArchiveKeys(GROUP, [idOf(K0)]);
    const said = JSON.stringify([
      ...(logger.info as jest.Mock).mock.calls,
      ...(logger.warn as jest.Mock).mock.calls,
    ]);
    for (const key of [K0, K1, K2]) expect(said).not.toContain(toBase64(key.key));
    for (const stored of server.rows) expect(said).not.toContain(stored.sealed);
  });
});

// -----------------------------------------------------------------------------
// The walk
// -----------------------------------------------------------------------------

describe("walking back from the keys held", () => {
  it("a holder of only the newest key reaches every older key with nobody asked, and keeps them readable only", async () => {
    const a = await holder();
    await a.crypto.linkArchiveKeys(GROUP, "row-1");
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);

    const stored = await n.crypto.walkArchiveKeys(GROUP, [idOf(K0), idOf(K1)]);
    expect([...stored].sort()).toEqual([idOf(K0), idOf(K1)].sort());
    expect(wants()).toEqual([]);
    const held = new Map(n.held().map(r => [r.key_id, r.group_state_hash]));
    expect(held.get(idOf(K2))).toBe(stateId(2));
    // MUTATION: stored with a state — a walked key becomes one to write with, or
    // to link from, on the word of whoever filed the link.
    expect(held.get(idOf(K1))).toBeNull();
    expect(held.get(idOf(K0))).toBeNull();
    // The bytes stored are the keys themselves.
    const row = await n.keys.find(GROUP, idOf(K0));
    expect(row?.sealed_key).toBe(toBase64(K0.key));
    // The links it walked through are known to stand.
    expect(n.ledger()).toEqual(byKey([pair(K1, K0), pair(K2, K1)]));
    // Said once, for the whole walk.
    expect(n.emits).toEqual([
      { topic: ARCHIVE_KEYS_COLLECTED, payload: { conversationId: GROUP } },
    ]);
  });

  it("stops as soon as everything wanted is held", async () => {
    const a = await holder();
    await a.crypto.linkArchiveKeys(GROUP, "row-1");
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([idOf(K1)]);
    // MUTATION: walked to the end whatever was wanted — every reconcile that
    // misses one key reads, and stores, the group's whole history of keys.
    expect(reads().filter(c => c.caller === NEWCOMER.userId)).toHaveLength(1);
    expect(n.held().map(r => r.key_id)).not.toContain(idOf(K0));
  });

  it("nothing wanted, or everything wanted already held: no read", async () => {
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    expect(await n.crypto.walkArchiveKeys(GROUP, [])).toEqual([]);
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K2)])).toEqual([]);
    expect(server.calls).toEqual([]);
    expect(n.emits).toEqual([]);
  });

  it("a device holding only an old key reaches nothing newer", async () => {
    const a = await holder();
    await a.crypto.linkArchiveKeys(GROUP, "row-1");
    // Whoever lacks the newer key cannot make a link that carries it: these are
    // the rows it can file under the key it does hold.
    junk(REMOVED, K0, K1);
    server.put({
      ...pair(K0, K1),
      user_id: REMOVED.userId,
      // A real link, signed by the removed member, carrying a key that is not K1.
      sealed: toBase64(
        sealArchiveKeyLink({
          conversationId: GROUP,
          newer: K0,
          older: archiveKey(0x66),
          signerUserId: REMOVED.userId,
          signerDeviceId: "dev-removed-1",
          signingSecretKey: REMOVED.secretKey,
          nonce: new Uint8Array(24).fill(3),
        }),
      ),
    });
    const r = await device(REMOVED);
    await r.hold(K0, 0);
    // MUTATION: a pair filed forward by the honest holder — this walk opens it
    // and stores every key minted since the member left.
    expect(await r.crypto.walkArchiveKeys(GROUP, [idOf(K1), idOf(K2)])).toEqual([]);
    expect(r.held().map(k => k.key_id)).toEqual([idOf(K0)]);
    expect(r.emits).toEqual([]);
    expect(r.ledger()).toEqual([]);
  });

  it("a junk row is passed over and the valid row beside it for the same pair is used", async () => {
    // Filed first, so served first.
    junk(BOB, K2, K1);
    server.put({ ...pair(K2, K1), user_id: OUTSIDER.userId, sealed: link(OUTSIDER, K2, K1) });
    file(ALICE, K2, K1);
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    // MUTATION: the first row of a pair decides — one junk row from any member
    // closes the history to every newcomer.
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([idOf(K1)]);
    const info = logger.info as jest.Mock;
    expect(info).toHaveBeenCalledWith("archiveCrypto.walked", {
      conversationId: GROUP,
      stored: 1,
      still_wanted: 0,
      refused: "bad-body:1,unknown-signer:1",
    });
  });

  it("a link whose signer the chain never named is not taken, even though it opens and carries the right key", async () => {
    server.put({ ...pair(K2, K1), user_id: OUTSIDER.userId, sealed: link(OUTSIDER, K2, K1) });
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    // MUTATION: the signature not checked — a row from anyone who ever got hold
    // of the newer key puts keys among this conversation's.
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([]);
    expect(n.held().map(k => k.key_id)).toEqual([idOf(K2)]);
  });

  it("a link signed with the key a member had before its account key changed is taken", async () => {
    const before = account(BOB.userId, 0x21);
    const chain = chainOf([ALICE, before], [ALICE, before], [ALICE, BOB]);
    server.put({ ...pair(K1, K0), user_id: BOB.userId, sealed: link(before, K1, K0) });
    const n = await device(ALICE, chain);
    await n.hold(K1, 1);
    // MUTATION: only the head's keys accepted — history linked before a member's
    // key changed is closed to everyone who joins after.
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K0)])).toEqual([idOf(K0)]);
  });

  it("follows the server's pages to the end", async () => {
    // Two rows filed before the real one for the pair, and one row a page.
    junk(BOB, K2, K1);
    junk(BOB, K2, K1, 0x7b);
    file(ALICE, K2, K1);
    server.pageSize = 1;
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    // MUTATION: `more` not followed — only the first page is read, and it is junk.
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([idOf(K1)]);
    // Each page is asked for from the place the one before it ended.
    expect(reads().map(c => c.payload.after_seq ?? null)).toEqual([null, 1, 2]);
  });

  it("a walk that reached all it could is not repeated while the keys held are the same", async () => {
    let now = Date.parse("2026-11-02T12:00:00.000Z");
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    // Nobody filed a link: K1 cannot be reached.
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([]);
    expect(reads()).toHaveLength(1);
    // MUTATION: no memory of it — every reconcile of a group whose history is
    // not linked yet reads the server again.
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([]);
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1), idOf(K0)])).toEqual([]);
    expect(reads()).toHaveLength(1);

    // The window passes: a link may have been filed since.
    now += ARCHIVE_KEY_WALK_QUIET_MS - 1;
    await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)]);
    expect(reads()).toHaveLength(1);
    now += 1;
    // MUTATION: never forgotten — a link filed an hour later is never read.
    await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)]);
    expect(reads()).toHaveLength(2);

    // A key arrived: there is a new place to walk from, at once.
    await n.hold(archiveKey(0x44), 3);
    await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)]);
    expect(reads()).toHaveLength(3);
  });

  it("a walk that found what it wanted leaves no such memory", async () => {
    file(ALICE, K2, K1);
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([idOf(K1)]);
    file(ALICE, K1, K0);
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K0)])).toEqual([idOf(K0)]);
  });

  it("a chain this device cannot verify: nothing is read and nothing judged", async () => {
    file(ALICE, K2, K1);
    const n = await device(NEWCOMER, { kind: "empty" });
    await n.hold(K2, 2);
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([]);
    expect(server.calls).toEqual([]);
    // And no memory of a walk that never ran: verified, it reads.
    n.chain.verdict = CHAIN();
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([idOf(K1)]);
  });

  it("the server does not hold this account a member: none, and not thrown", async () => {
    file(ALICE, K2, K1);
    server.notMembers.add(NEWCOMER.userId);
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([]);
    // Not remembered as hopeless: the membership may land a moment later.
    server.notMembers.clear();
    expect(await n.crypto.walkArchiveKeys(GROUP, [idOf(K1)])).toEqual([idOf(K1)]);
  });

  it("a read that fails is thrown, and what an earlier round stored is kept and announced", async () => {
    const a = await holder();
    await a.crypto.linkArchiveKeys(GROUP, "row-1");
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    const down = new RpcError({ code: "NOT_CONNECTED", message: "socket closed", retryable: true });
    // The first read answers; the second (the links under K1) fails.
    const original = server.read.bind(server);
    let readsSeen = 0;
    server.read = (caller, body) => {
      if (++readsSeen === 2) throw down;
      return original(caller, body);
    };
    await expect(n.crypto.walkArchiveKeys(GROUP, [idOf(K0)])).rejects.toBe(down);
    expect(n.held().map(k => k.key_id)).toContain(idOf(K1));
    // MUTATION: announced only at a clean end — a row waiting for K1 sits out a
    // backoff though the key is here.
    expect(n.emits).toEqual([
      { topic: ARCHIVE_KEYS_COLLECTED, payload: { conversationId: GROUP } },
    ]);
  });

  it("stores no more keys in one walk than its bound, whatever is filed under a key", async () => {
    // One member files more valid links under the newest key than a history has.
    const extra = ARCHIVE_KEY_WALK_MAX_KEYS + 4;
    for (let at = 0; at < extra; at++) {
      const bytes = new Uint8Array(32).fill(1);
      bytes[0] = at & 0xff;
      bytes[1] = at >> 8;
      const older = mintArchiveKey({ groupId: GROUP, key: bytes });
      server.put({ ...pair(K2, older), user_id: BOB.userId, sealed: link(BOB, K2, older) });
    }
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    // MUTATION: no bound — a member makes every newcomer store as many keys as
    // the server will take from it.
    const stored = await n.crypto.walkArchiveKeys(GROUP, [idOf(K0)]);
    expect(stored).toHaveLength(ARCHIVE_KEY_WALK_MAX_KEYS);
    expect(n.held()).toHaveLength(ARCHIVE_KEY_WALK_MAX_KEYS + 1);
  });
});

// -----------------------------------------------------------------------------
// Before anyone is asked
// -----------------------------------------------------------------------------

describe("the walk runs before a key is asked of anyone", () => {
  it("in a reconcile, the want names only what the walk could not reach", async () => {
    const a = await holder();
    await a.crypto.linkArchiveKeys(GROUP, "row-1");
    const unlinked = archiveKey(0x45);
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    n.waiting.push(
      { keyId: idOf(K0), senderId: BOB.userId },
      { keyId: idOf(K1), senderId: BOB.userId },
      { keyId: idOf(unlinked), senderId: ALICE.userId },
    );
    await n.crypto.reconcile(GROUP);
    // MUTATION: the want posted first, or with what was missing before the walk —
    // members' phones are woken for keys this device already reached.
    expect(wants()).toHaveLength(1);
    expect(wants()[0].payload).toMatchObject({
      conversation_id: GROUP,
      key_ids: [idOf(unlinked)],
      holders: [ALICE.userId],
    });
    // The rows the walked keys open are reopened before the want: once after the
    // pull, once after the walk.
    expect(n.reopens.count).toBe(2);
    expect(
      n
        .held()
        .map(k => k.key_id)
        .sort(),
    ).toEqual([idOf(K0), idOf(K1), idOf(K2)].sort());
  });

  it("in a reconcile, a walk that reached everything posts no want at all", async () => {
    const a = await holder();
    await a.crypto.linkArchiveKeys(GROUP, "row-1");
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    n.waiting.push({ keyId: idOf(K0), senderId: BOB.userId });
    await n.crypto.reconcile(GROUP);
    expect(wants()).toEqual([]);
  });

  it("in a reconcile, a walk that reached nothing reopens nothing again and asks for everything", async () => {
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    n.waiting.push({ keyId: idOf(K0), senderId: BOB.userId });
    await n.crypto.reconcile(GROUP);
    expect(n.reopens.count).toBe(1);
    expect(wants()[0].payload).toMatchObject({ key_ids: [idOf(K0)] });
  });

  it("in a reconcile, a walk that throws still lets the want go", async () => {
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    n.waiting.push({ keyId: idOf(K0), senderId: BOB.userId });
    server.failNext.set(ARCHIVE_KEY_LINKS_OP, [
      new RpcError({ code: "NOT_CONNECTED", message: "socket closed", retryable: true }),
    ]);
    // MUTATION: not caught at the call — the reconcile rejects before the want,
    // and the rows wait for a key nobody was asked for.
    await n.crypto.reconcile(GROUP);
    expect(wants()).toHaveLength(1);
    expect(wants()[0].payload).toMatchObject({ key_ids: [idOf(K0)] });
    expect(logger.warn).toHaveBeenCalledWith("archiveCrypto.walk_failed", {
      conversationId: GROUP,
      error: "socket closed",
    });
  });

  it("a key asked for by id is walked to first, and only the rest is asked of the group", async () => {
    const a = await holder();
    await a.crypto.linkArchiveKeys(GROUP, "row-1");
    const unlinked = archiveKey(0x45);
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    // MUTATION: the want posted without the walk — a card row sealed under an
    // older key waits for a member's phone though the link is on the server.
    expect(await n.crypto.wantArchiveKeys(GROUP, [idOf(K1), idOf(unlinked), idOf(K2)])).toBe(1);
    expect(wants()).toHaveLength(1);
    expect(wants()[0].payload).toEqual({
      conversation_id: GROUP,
      device_id: n.deviceId,
      key_ids: [idOf(unlinked)],
    });
    // Reached by the walk: asked of nobody.
    expect(await n.crypto.wantArchiveKeys(GROUP, [idOf(K0)])).toBe(0);
    expect(wants()).toHaveLength(1);
  });

  it("a key asked for by id: a walk that throws still lets the want go", async () => {
    const n = await device(NEWCOMER);
    await n.hold(K2, 2);
    server.failNext.set(ARCHIVE_KEY_LINKS_OP, [new Error("the read failed")]);
    expect(await n.crypto.wantArchiveKeys(GROUP, [idOf(K1)])).toBe(1);
    expect(wants()[0].payload).toMatchObject({ key_ids: [idOf(K1)] });
  });
});

// -----------------------------------------------------------------------------
// The outbox row
// -----------------------------------------------------------------------------

describe("the row that files a conversation's links", () => {
  const queue = (d: LinksDevice, conversationId = GROUP) =>
    d.db.runInTransaction(tx => queueArchiveKeyLink(tx, conversationId, d.outbox));

  it("names the conversation and nothing else, and rides the account's lane", async () => {
    const d = await holder();
    expect(await queue(d)).toBe(true);
    const rows = d.linkRows();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload)).toEqual({ conversation_id: GROUP });
    // MUTATION: `conversation_id` on the row — a link that waits stands in front
    // of every message of the group.
    expect(rows[0].conversation_id).toBeNull();
    // Not a child of anything: it does not end with a message that was refused.
    expect(rows[0].parent_outbox_id).toBeNull();
    expect(archiveKeyLinkConversationOf(rows[0])).toBe(GROUP);
  });

  it("is not queued with fewer than two keys whose state is known: there is no pair", async () => {
    const d = await device(NEWCOMER);
    await d.hold(K2, 2);
    await d.hold(K1, null);
    // A newcomer handed the one key, a group just created, a key that was walked to.
    expect(await queue(d)).toBe(false);
    expect(d.linkRows()).toEqual([]);
    await d.hold(K0, 0);
    expect(await queue(d)).toBe(true);
  });

  it("one waiting row covers the conversation; one in flight does not cover what moved since", async () => {
    const d = await holder();
    expect(await queue(d)).toBe(true);
    // MUTATION: not coalesced — every key that arrives queues another row.
    expect(await queue(d)).toBe(false);
    expect(d.linkRows()).toHaveLength(1);
    d.db.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT'`).run();
    expect(await queue(d)).toBe(true);
    expect(d.linkRows()).toHaveLength(2);
  });

  it("a row that names no conversation is refused when it is read", () => {
    expect(() => archiveKeyLinkConversationOf({ payload: "{}" })).toThrow("names no conversation");
  });

  describe("through the real outbox flusher", () => {
    let flusher: OutboxFlusher | null = null;
    afterEach(async () => {
      await flusher?.stop();
      flusher = null;
    });
    const only = (d: LinksDevice) =>
      d.db.raw
        .prepare(`SELECT status, terminal, attempts FROM outbox WHERE op = ? ORDER BY rowid`)
        .all(ARCHIVE_KEY_LINK_OP) as Array<{ status: string; terminal: number; attempts: number }>;

    async function drive(d: LinksDevice, until: () => boolean) {
      const plain: string[] = [];
      const base = makeDeps(makeOutbox([]), async (op: string) => {
        plain.push(op);
        throw new Error("the row must go through the adapter, not a plain call");
      }).deps;
      flusher = OutboxFlusher.create(
        {
          ...base,
          outbox: d.outbox,
          db: d.db.db,
          emitter: d.db.emitter,
          sentCallCount: () => 0,
          linkArchiveKeys: (row: OutboxRow) =>
            d.crypto.linkArchiveKeys(archiveKeyLinkConversationOf(row), row.idempotency_key),
        } as never,
        { maxAttempts: 8, backoffMs: [60_000], kickDebounceMs: 1, idleIntervalMs: 10 } as never,
      );
      await flusher.start();
      // A deadline of wall time: a count of 200 sleeps ran out before the real chain's writes on
      // a loaded run.
      const deadline = Date.now() + 3_000;
      while (!until() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
      return plain;
    }

    it("the row is sent through the adapter and settles once the links are filed", async () => {
      const d = await holder();
      await queue(d);
      // MUTATION: the dispatch dropped — the row goes to the server as a plain
      // call with a payload that names no link, and is refused for good.
      const plain = await drive(d, () => only(d)[0].status === "SYNCED");
      expect(plain).toEqual([]);
      expect(only(d)).toEqual([{ status: "SYNCED", terminal: 0, attempts: 0 }]);
      expect(server.rows).toHaveLength(2);
      // Each write's request key is made from the row's own.
      expect(String(writes()[0].payload.nonce).startsWith(`archive-key-link:${GROUP}:`)).toBe(true);
    });

    it("a row with nothing to file settles with no call to the server", async () => {
      const d = await holder();
      await d.crypto.linkArchiveKeys(GROUP, "earlier");
      server.calls.length = 0;
      await queue(d);
      await drive(d, () => only(d)[0].status === "SYNCED");
      expect(only(d)).toEqual([{ status: "SYNCED", terminal: 0, attempts: 0 }]);
      expect(server.calls).toEqual([]);
    });

    it("a row that waits stays in the outbox for its next try", async () => {
      const d = await holder();
      d.chain.verdict = { kind: "empty" };
      await queue(d);
      await drive(d, () => only(d)[0].attempts > 0);
      // MUTATION: the wait answered as an outcome — the row is settled, and the
      // links are never filed once the chain verifies.
      expect(only(d)).toEqual([{ status: "PENDING", terminal: 0, attempts: 1 }]);
      expect(server.calls).toEqual([]);
    });
  });
});
