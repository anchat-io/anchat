/**
 * A co-member's card key read from the group's rows BEFORE a want is mailed to
 * that member's devices — the real `GroupCards` over real SQLite, with REAL
 * crypto end to end: cards sealed by `sealGroupCard` under real archive keys with
 * real account signatures, opened by `openGroupCard` against the keys this device
 * holds and the account keys it pinned.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of `GroupCards.ts`
 * (`resolve` never rejects and answers true only when a NEWER key was stored;
 * only what was asked for is stored; the epoch a card was SIGNED with must be the
 * one it was served with; a row whose archive key is on its way waits a bounded
 * time; asks of one moment are one read a group) or of
 * `ProfileDistribution.onKeyMissing` (the group is read first, for the card tier
 * only, and the want goes for what that did not give).
 */
import { ed25519KeyPairFromSeed } from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { mintArchiveKey, type ArchiveKey } from "@/data/crypto/v2/archiveKey";
import { openGroupCard, sealGroupCard } from "@/data/crypto/v2/groupCard";
import { MAIL_KIND_PROFILE_WANT } from "@/data/crypto/v2/profileGrant";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import type { MemberCardOpened } from "@/infrastructure/crypto/GroupMessageCrypto";
import {
  GROUP_CARD_KEY_WAIT_MS,
  GROUP_CARD_RESOLVE_GATHER_MS,
  GROUP_CARDS_FETCH_BATCH,
  GROUP_CARDS_FETCH_OP,
} from "@/infrastructure/profile/GroupCards";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import {
  makeCardServer,
  makeCardsDevice,
  type CardServer,
  type CardsDevice,
} from "../helpers/groupCardsHarness";
import { makeHarness, type Harness } from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

const ME = "user-me";
const G = "group-1";

const keyOf = (fill: number, groupId = G): ArchiveKey =>
  mintArchiveKey({ groupId, key: new Uint8Array(32).fill(fill) });
const idOf = (key: ArchiveKey) => toBase64(key.keyId);
const K1 = keyOf(0x31);
const K2 = keyOf(0x32);

/** A member of the group: an account key, a profile root, a device. */
interface Member {
  userId: string;
  account: { publicKey: Uint8Array; secretKey: Uint8Array };
  root: Uint8Array;
  cardKey: (epoch: number) => Uint8Array;
}
let memberSeed = 0;
function memberOf(userId: string): Member {
  memberSeed += 1;
  const root = new Uint8Array(32).fill(0x40 + memberSeed);
  return {
    userId,
    account: ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x80 + memberSeed)),
    root,
    cardKey: epoch => deriveProfileKey(root, PROFILE_TIER_CARD, userId, epoch),
  };
}

let nonceCounter = 0;
/** A member's card for a group, as its own device seals it. */
function sealedBy(
  m: Member,
  epoch: number,
  over: Partial<{ key: ArchiveKey; signingSecretKey: Uint8Array; ownerUserId: string }> = {},
): string {
  nonceCounter += 1;
  return toBase64(
    sealGroupCard({
      archiveKey: over.key ?? K1,
      ownerUserId: over.ownerUserId ?? m.userId,
      ownerDeviceId: `dev-${m.userId}-1`,
      epoch,
      cardKey: m.cardKey(epoch),
      signingSecretKey: over.signingSecretKey ?? m.account.secretKey,
      nonce: new Uint8Array(24).fill(nonceCounter % 251),
    }),
  );
}

/** The archive side of the reading device: the keys it holds, the account keys it pinned. */
function makeArchive() {
  const a = {
    keys: new Map<string, ArchiveKey>(),
    signers: new Map<string, Uint8Array>(),
    wanted: [] as Array<{ conversationId: string; keyIds: string[] }>,
    wantFails: null as Error | null,
    hold: (key: ArchiveKey) => void a.keys.set(`${key.groupId}|${idOf(key)}`, key),
    pin: (m: Member) => void a.signers.set(m.userId, m.account.publicKey),
    cardSealingKey: async () => {
      throw new Error("this spec seals no card");
    },
    sealOwnCard: async () => {
      throw new Error("this spec seals no card");
    },
    openMemberCard: async (input: {
      groupId: string;
      ownerUserId: string;
      archiveKeyId: string;
      sealed: Uint8Array;
    }): Promise<MemberCardOpened> => {
      const archiveKey = a.keys.get(`${input.groupId}|${input.archiveKeyId}`);
      if (!archiveKey) return { ok: false, reason: "awaiting-key" };
      const signerPublicKey = a.signers.get(input.ownerUserId);
      if (!signerPublicKey) return { ok: false, reason: "unknown-signer" };
      return openGroupCard({
        archiveKey,
        ownerUserId: input.ownerUserId,
        sealed: input.sealed,
        signerPublicKey,
      });
    },
    wantArchiveKeys: async (conversationId: string, keyIds: readonly string[]) => {
      a.wanted.push({ conversationId, keyIds: [...keyIds] });
      if (a.wantFails) throw a.wantFails;
      return keyIds.length;
    },
  };
  return a;
}

let server: CardServer;
let archive: ReturnType<typeof makeArchive>;
let d: CardsDevice;
let bob: Member;
let carol: Member;

async function start(sleeps: "auto" | "manual" = "auto") {
  d = await makeCardsDevice({ self: ME, rpc: server.as(ME), archive: archive as never, sleeps });
  d.user();
  d.group(G);
  for (const m of [bob, carol]) {
    d.member(G, m.userId);
    archive.pin(m);
  }
  archive.hold(K1);
}

/** Put a member's card on the server as its own device would. */
function serve(m: Member, epoch: number, over: Parameters<typeof sealedBy>[2] = {}, group = G) {
  const key = over.key ?? (group === G ? K1 : keyOf(0x31, group));
  server.put(group, m.userId, {
    archive_key_id: idOf(key),
    profile_epoch: epoch,
    sealed: sealedBy(m, epoch, { ...over, key }),
  });
}

const fetches = () => server.of(GROUP_CARDS_FETCH_OP);
const held = async (m: Member) => {
  const k = await d.keys.getInboundFresh(m.userId, PROFILE_TIER_CARD);
  return k ? { epoch: k.epoch, key: toBase64(k.key) } : null;
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setImmediate(r));
  if (!check()) throw new Error("the condition never came true");
};

beforeEach(() => {
  memberSeed = 0;
  server = makeCardServer();
  archive = makeArchive();
  bob = memberOf("user-bob");
  carol = memberOf("user-carol");
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "error").mockImplementation(() => undefined);
  jest.spyOn(logger, "debug").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  await d?.close();
  jest.restoreAllMocks();
});

describe("a co-member's card left for the group", () => {
  it("is opened, its key stored as a grant's is, the keyring write queued, and the profile read again", async () => {
    await start();
    serve(bob, 3);
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
    expect(fetches().map(c => c.payload)).toEqual([{ conversation_id: G, user_ids: [bob.userId] }]);
    // The key the member's own device derived, at the epoch it signed.
    expect(await held(bob)).toEqual({ epoch: 3, key: toBase64(bob.cardKey(3)) });
    // Never the full tier: a group holds no such key.
    expect(await d.keys.getInboundFresh(bob.userId, PROFILE_TIER_FULL)).toBeNull();
    expect(d.keyring.queued).toBe(1);
    expect(d.profileReads).toEqual([{ ids: [bob.userId], reason: "grant-stored" }]);
  });

  it("the key and the keyring write are one transaction: a keyring write that fails stores no key", async () => {
    await start();
    serve(bob, 3);
    d.keyring.fail = new Error("the keyring row could not be queued");
    // MUTATION: the keyring queued after the commit — the key is held on this
    // device and the account's other devices never learn it.
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
    expect(d.profileReads).toEqual([]);
  });

  it("a newer key replaces the one held", async () => {
    await start();
    serve(bob, 2);
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
    serve(bob, 5);
    expect(await d.service.resolve(bob.userId, 2)).toBe(true);
    expect(await held(bob)).toEqual({ epoch: 5, key: toBase64(bob.cardKey(5)) });
  });

  it("a key held at the served epoch or above: nothing found, nothing changed", async () => {
    await start();
    serve(bob, 3);
    await d.service.resolve(bob.userId, 0);
    d.profileReads.length = 0;
    // The same row again, and an older one.
    expect(await d.service.resolve(bob.userId, 3)).toBe(false);
    serve(bob, 2);
    expect(await d.service.resolve(bob.userId, 3)).toBe(false);
    expect(await held(bob)).toEqual({ epoch: 3, key: toBase64(bob.cardKey(3)) });
    expect(d.keyring.queued).toBe(1);
    expect(d.profileReads).toEqual([]);
  });

  it("each ask is answered against the epoch its asker held: found only when the key stored is above it", async () => {
    await start();
    serve(bob, 3);
    const answers = await Promise.all([
      d.service.resolve(bob.userId, 0),
      d.service.resolve(bob.userId, 3),
      d.service.resolve(bob.userId, 5),
      d.service.resolve(bob.userId, 2),
    ]);
    // MUTATION: "found" for every ask of an owner whose key was stored — an asker
    // whose profile is already past that epoch sends no want, and reads nothing.
    expect(answers).toEqual([true, false, false, true]);
    expect(fetches()).toHaveLength(1);
    expect(await held(bob)).toEqual({ epoch: 3, key: toBase64(bob.cardKey(3)) });
  });

  it("a member with no row there: nothing found", async () => {
    await start();
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(fetches()).toHaveLength(1);
    expect(d.profileReads).toEqual([]);
  });
});

describe("asks are gathered into one read a group", () => {
  it("asks of one moment are one call naming them all", async () => {
    await start("manual");
    serve(bob, 3);
    serve(carol, 4);
    const asks = [
      d.service.resolve(bob.userId, 0),
      d.service.resolve(carol.userId, 0),
      d.service.resolve(bob.userId, 0),
    ];
    await until(() => d.sleeps.length === 1);
    expect(d.sleeps[0].ms).toBe(GROUP_CARD_RESOLVE_GATHER_MS);
    // Nothing is read before the window ends.
    expect(fetches()).toEqual([]);
    d.sleeps[0].release();
    expect(await Promise.all(asks)).toEqual([true, true, true]);
    // MUTATION: one read an ask — a group of a thousand members is a thousand calls.
    expect(fetches().map(c => c.payload)).toEqual([
      { conversation_id: G, user_ids: [bob.userId, carol.userId] },
    ]);
    expect(d.profileReads).toEqual([{ ids: [bob.userId, carol.userId], reason: "grant-stored" }]);
  });

  it("an ask made while another account's row waits for its key is read at once, not after that wait", async () => {
    await start("manual");
    serve(bob, 3, { key: K2 });
    serve(carol, 4);
    const first = d.service.resolve(bob.userId, 0);
    await until(() => d.sleeps.length === 1);
    d.sleeps[0].release();
    // The first read is over; its one row waits for an archive key.
    await until(() => d.sleeps.length === 2);
    expect(d.sleeps[1].ms).toBe(GROUP_CARD_KEY_WAIT_MS);
    const second = d.service.resolve(carol.userId, 0);
    await until(() => d.sleeps.length === 3);
    expect(d.sleeps[2].ms).toBe(GROUP_CARD_RESOLVE_GATHER_MS);
    d.sleeps[2].release();
    // MUTATION: the wait for a key held inside the read — every ask made in the
    // next twenty seconds, and its want, waits behind one member's missing key.
    expect(await second).toBe(true);
    expect(fetches().map(c => c.payload.user_ids)).toEqual([[bob.userId], [carol.userId]]);
    // The first is still waiting, and is answered when its bound passes.
    d.sleeps[1].release();
    expect(await first).toBe(false);
  });

  it(`more than ${GROUP_CARDS_FETCH_BATCH} accounts of one group are read ${GROUP_CARDS_FETCH_BATCH} a call`, async () => {
    await start();
    const many = Array.from({ length: 230 }, (_, i) =>
      memberOf(`user-${String(i).padStart(3, "0")}`),
    );
    for (const m of many) {
      d.member(G, m.userId);
      archive.pin(m);
    }
    // One in each page has left its card.
    for (const at of [5, 150, 229]) serve(many[at], 2);
    const answers = await Promise.all(many.map(m => d.service.resolve(m.userId, 0)));
    // MUTATION: one call naming all 230 — the server refuses a call over its bound.
    expect(fetches().map(c => (c.payload.user_ids as string[]).length)).toEqual([100, 100, 30]);
    expect(new Set(fetches().flatMap(c => c.payload.user_ids as string[])).size).toBe(230);
    expect(answers.filter(Boolean)).toHaveLength(3);
    expect(answers[5] && answers[150] && answers[229]).toBe(true);
  });

  it("accounts of different groups are one call a group", async () => {
    await start();
    d.group("group-2");
    const dave = memberOf("user-dave");
    d.member("group-2", dave.userId);
    archive.pin(dave);
    archive.hold(keyOf(0x31, "group-2"));
    serve(bob, 3);
    serve(dave, 3, {}, "group-2");
    expect(
      await Promise.all([d.service.resolve(bob.userId, 0), d.service.resolve(dave.userId, 0)]),
    ).toEqual([true, true]);
    expect(fetches().map(c => c.payload)).toEqual([
      { conversation_id: G, user_ids: [bob.userId] },
      { conversation_id: "group-2", user_ids: [dave.userId] },
    ]);
  });
});

describe("where a card is looked for", () => {
  it("an account that shares no public group with this one: nothing found, and nothing asked of the server", async () => {
    await start();
    const stranger = memberOf("user-stranger");
    d.group("private", { cryptoModel: "sender-keys" });
    d.member("private", stranger.userId);
    expect(await d.service.resolve(stranger.userId, 0)).toBe(false);
    expect(server.calls).toEqual([]);
  });

  it("this account itself is never read from a group", async () => {
    await start();
    expect(await d.service.resolve(ME, 0)).toBe(false);
    expect(server.calls).toEqual([]);
  });

  it("not found in the first group shared, it is looked for in the next", async () => {
    await start();
    d.group("group-2");
    d.member("group-2", bob.userId);
    const other = keyOf(0x55, "group-2");
    archive.hold(other);
    serve(bob, 3, { key: other }, "group-2");
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
    expect(fetches().map(c => c.payload.conversation_id)).toEqual([G, "group-2"]);
    expect(await held(bob)).toEqual({ epoch: 3, key: toBase64(bob.cardKey(3)) });
  });

  it("found in the first group, the next is not asked", async () => {
    await start();
    d.group("group-2");
    d.member("group-2", bob.userId);
    serve(bob, 3);
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
    expect(fetches().map(c => c.payload.conversation_id)).toEqual([G]);
  });

  it("at most three groups are tried for one account", async () => {
    await start();
    for (const id of ["group-2", "group-3", "group-4"]) {
      d.group(id);
      d.member(id, bob.userId);
    }
    const last = keyOf(0x56, "group-4");
    archive.hold(last);
    serve(bob, 3, { key: last }, "group-4");
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(fetches().map(c => c.payload.conversation_id)).toEqual([G, "group-2", "group-3"]);
  });

  it("the server does not hold this account a member of that group: nothing found, the next group still read", async () => {
    await start();
    d.group("group-2");
    d.member("group-2", bob.userId);
    const other = keyOf(0x55, "group-2");
    archive.hold(other);
    serve(bob, 3);
    serve(bob, 3, { key: other }, "group-2");
    server.notMembers.add(`${G}|${ME}`);
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
    expect(fetches().map(c => c.payload.conversation_id)).toEqual([G, "group-2"]);
  });

  it("refused as no member everywhere: nothing found", async () => {
    await start();
    serve(bob, 3);
    server.notMembers.add(`${G}|${ME}`);
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
  });
});

describe("a row that is not stored", () => {
  it("a row for an account that was not asked for", async () => {
    await start();
    serve(bob, 3);
    // The server answers with a second, valid row nobody asked for.
    server.alsoServe.push({
      user_id: carol.userId,
      archive_key_id: idOf(K1),
      profile_epoch: 4,
      sealed: sealedBy(carol, 4),
    });
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
    // MUTATION: every served row stored — the server decides whose keys this
    // device holds, and when.
    expect(await held(carol)).toBeNull();
    expect(d.profileReads).toEqual([{ ids: [bob.userId], reason: "grant-stored" }]);
  });

  it("the epoch it was signed with is not the epoch it was served with", async () => {
    await start();
    // A real card of epoch 3, filed under a higher number.
    server.put(G, bob.userId, {
      archive_key_id: idOf(K1),
      profile_epoch: 900,
      sealed: sealedBy(bob, 3),
    });
    // MUTATION: the served epoch trusted — the old key is stored at epoch 900 and
    // every later key of that member is ignored.
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
    // And filed under a lower one.
    server.put(G, bob.userId, {
      archive_key_id: idOf(K1),
      profile_epoch: 2,
      sealed: sealedBy(bob, 3),
    });
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
    expect(d.keyring.queued).toBe(0);
  });

  it("sealed by a member who holds the archive key, signed by an account that is not the owner's", async () => {
    await start();
    serve(bob, 0xfffffff0, { signingSecretKey: carol.account.secretKey });
    // MUTATION: the signature not checked — any member files a key for anyone at
    // an epoch nothing real will ever exceed.
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
    expect(d.profileReads).toEqual([]);
  });

  it("one member's real card served as another member's", async () => {
    await start();
    server.put(G, bob.userId, {
      archive_key_id: idOf(K1),
      profile_epoch: 4,
      sealed: sealedBy(carol, 4),
    });
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
  });

  it("a card of another group, moved here", async () => {
    await start();
    const elsewhere = mintArchiveKey({ groupId: "group-9", key: K1.key });
    server.put(G, bob.userId, {
      archive_key_id: idOf(K1),
      profile_epoch: 3,
      sealed: sealedBy(bob, 3, { key: elsewhere }),
    });
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
  });

  it("an owner whose account key is not pinned on this device yet", async () => {
    await start();
    archive.signers.delete(bob.userId);
    serve(bob, 3);
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
    // Judged again at the next ask, once the key is pinned.
    archive.pin(bob);
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
  });

  it("bytes that are not the fixed size", async () => {
    await start();
    server.put(G, bob.userId, {
      archive_key_id: idOf(K1),
      profile_epoch: 3,
      sealed: toBase64(new Uint8Array(40)),
    });
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(await held(bob)).toBeNull();
  });

  it("one refused row costs no other row of the same read", async () => {
    await start();
    serve(bob, 3, { signingSecretKey: carol.account.secretKey });
    serve(carol, 4);
    expect(
      await Promise.all([d.service.resolve(bob.userId, 0), d.service.resolve(carol.userId, 0)]),
    ).toEqual([false, true]);
    expect(await held(carol)).toEqual({ epoch: 4, key: toBase64(carol.cardKey(4)) });
  });
});

describe("a card under an archive key that is not here yet", () => {
  const waiting = () => d.sleeps.find(s => s.ms === GROUP_CARD_KEY_WAIT_MS);

  it("the key is asked for by id, and when it arrives in time the row is judged again and stored", async () => {
    await start();
    serve(bob, 3, { key: K2 });
    const ask = d.service.resolve(bob.userId, 0);
    await until(() => waiting() !== undefined);
    expect(archive.wanted).toEqual([{ conversationId: G, keyIds: [idOf(K2)] }]);
    expect(await held(bob)).toBeNull();
    // The admission's hand-over lands.
    archive.hold(K2);
    d.service.keyArrived(G);
    // MUTATION: not judged again — the newcomer's own key arrives a moment after
    // its member rows, and every name waits for a want.
    expect(await ask).toBe(true);
    expect(await held(bob)).toEqual({ epoch: 3, key: toBase64(bob.cardKey(3)) });
    expect(d.profileReads).toEqual([{ ids: [bob.userId], reason: "grant-stored" }]);
  });

  it("a key of another conversation arriving releases nothing", async () => {
    await start();
    serve(bob, 3, { key: K2 });
    const ask = d.service.resolve(bob.userId, 0);
    await until(() => waiting() !== undefined);
    archive.hold(K2);
    d.service.keyArrived("another-conversation");
    await new Promise(r => setImmediate(r));
    expect(await held(bob)).toBeNull();
    waiting()!.release();
    expect(await ask).toBe(false);
  });

  it("past the bound: nothing found, so the owner is asked directly; a key arriving later reads those owners again", async () => {
    await start();
    serve(bob, 3, { key: K2 });
    const ask = d.service.resolve(bob.userId, 0);
    await until(() => waiting() !== undefined);
    waiting()!.release();
    // MUTATION: no bound — a name waits on a key for ever, and no want is sent.
    expect(await ask).toBe(false);
    expect(d.profileReads).toEqual([]);

    archive.hold(K2);
    d.service.keyArrived(G);
    expect(d.profileReads).toEqual([{ ids: [bob.userId], reason: "want-answered" }]);
    // The read it asked for comes back here, and now the row opens.
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
    // Once: a second arrival asks for nobody.
    d.profileReads.length = 0;
    d.service.keyArrived(G);
    await d.settle();
    expect(d.profileReads).toEqual([]);
  });

  it("the key that arrived is not the one the row names: still nothing found, and still owed", async () => {
    await start();
    serve(bob, 3, { key: K2 });
    const ask = d.service.resolve(bob.userId, 0);
    await until(() => waiting() !== undefined);
    d.service.keyArrived(G);
    expect(await ask).toBe(false);
    expect(await held(bob)).toBeNull();
    // Asked for once in this read, never in a loop.
    expect(archive.wanted).toHaveLength(1);
    archive.hold(K2);
    d.service.keyArrived(G);
    expect(d.profileReads).toEqual([{ ids: [bob.userId], reason: "want-answered" }]);
  });

  it("a want for the key that fails does not fail the read: the key may still be on its way", async () => {
    await start();
    archive.wantFails = new RpcError({ code: "NOT_CONNECTED", message: "offline" });
    serve(bob, 3, { key: K2 });
    const ask = d.service.resolve(bob.userId, 0);
    await until(() => waiting() !== undefined);
    archive.hold(K2);
    d.service.keyArrived(G);
    expect(await ask).toBe(true);
  });

  it("a row that opens is stored and answered at once, while the one beside it waits for its key", async () => {
    await start();
    serve(bob, 3, { key: K2 });
    serve(carol, 4);
    const bobAsk = d.service.resolve(bob.userId, 0);
    const carolAsk = d.service.resolve(carol.userId, 0);
    // MUTATION: answered when the whole batch ends — every name of a group waits
    // twenty seconds for one member whose card is under a key not held.
    expect(await carolAsk).toBe(true);
    expect(await held(carol)).toEqual({ epoch: 4, key: toBase64(carol.cardKey(4)) });
    expect(d.profileReads).toEqual([{ ids: [carol.userId], reason: "grant-stored" }]);
    // The wait for the other's key has not ended: it is still held here.
    await until(() => waiting() !== undefined);
    let bobAnswered = false;
    void bobAsk.then(() => {
      bobAnswered = true;
    });
    await new Promise(r => setImmediate(r));
    expect(bobAnswered).toBe(false);
    // Its key arrives in time: stored, answered, and its profile read.
    archive.hold(K2);
    d.service.keyArrived(G);
    expect(await bobAsk).toBe(true);
    expect(d.profileReads).toEqual([
      { ids: [carol.userId], reason: "grant-stored" },
      { ids: [bob.userId], reason: "grant-stored" },
    ]);
  });

  it("found in the next group shared, a row that waits in the first starts no wait and asks for no key", async () => {
    await start();
    d.group("group-2");
    d.member("group-2", bob.userId);
    const other = keyOf(0x55, "group-2");
    archive.hold(other);
    serve(bob, 3, { key: K2 });
    serve(bob, 3, { key: other }, "group-2");
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
    await d.settle();
    // MUTATION: a wait started for every row that lacked its key — an archive key
    // is asked of the group for a card this device already read elsewhere.
    expect(waiting()).toBeUndefined();
    expect(archive.wanted).toEqual([]);
    expect(fetches().map(c => c.payload.conversation_id)).toEqual([G, "group-2"]);
  });

  it("a stack that begins to end during the read still answers the ask whose row waits for a key", async () => {
    await start();
    serve(bob, 3, { key: K2 });
    server.beforeFetch = () => {
      d.running.value = false;
    };
    // MUTATION: the wait handed to a stack that starts no more work — the ask is
    // never answered, and the job that made it never ends.
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(archive.wanted).toEqual([]);
    expect(d.sleeps).toEqual([]);
  });

  it("a stack that ends during the wait for a key answers the ask, and judges nothing again", async () => {
    await start();
    serve(bob, 3, { key: K2 });
    const ask = d.service.resolve(bob.userId, 0);
    await until(() => waiting() !== undefined);
    // The stack's own wait ends with the stack.
    archive.hold(K2);
    d.running.value = false;
    waiting()!.release();
    expect(await ask).toBe(false);
    expect(await held(bob)).toBeNull();
  });

  it("a key that arrives on a device that no longer acts for its account stores nothing", async () => {
    await start();
    serve(bob, 3, { key: K2 });
    const ask = d.service.resolve(bob.userId, 0);
    await until(() => waiting() !== undefined);
    archive.hold(K2);
    d.acts.value = false;
    d.service.keyArrived(G);
    expect(await ask).toBe(false);
    expect(await held(bob)).toBeNull();
  });
});

describe("a read that cannot be made", () => {
  it("a network failure is nothing found, never a rejection", async () => {
    await start();
    serve(bob, 3);
    server.failNext.set(GROUP_CARDS_FETCH_OP, [
      new RpcError({ code: "NOT_CONNECTED", message: "the socket closed" }),
    ]);
    // MUTATION: thrown at the asker — the want, which is the fallback, never goes.
    await expect(d.service.resolve(bob.userId, 0)).resolves.toBe(false);
    expect(await held(bob)).toBeNull();
    // The next ask reads again.
    expect(await d.service.resolve(bob.userId, 0)).toBe(true);
  });

  it("an answer that is not a list of cards is nothing found", async () => {
    await start();
    server.failNext.set(GROUP_CARDS_FETCH_OP, [new Error("unreadable answer")]);
    await expect(d.service.resolve(bob.userId, 0)).resolves.toBe(false);
  });

  it("a stack that is ending answers at once and starts nothing", async () => {
    await start("manual");
    serve(bob, 3);
    d.running.value = false;
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(d.sleeps).toEqual([]);
    expect(server.calls).toEqual([]);
  });

  it("a stack that ends during the gather window answers every ask and reads nothing", async () => {
    await start("manual");
    serve(bob, 3);
    const asks = [d.service.resolve(bob.userId, 0), d.service.resolve(carol.userId, 0)];
    await until(() => d.sleeps.length === 1);
    d.running.value = false;
    d.sleeps[0].release();
    expect(await Promise.all(asks)).toEqual([false, false]);
    expect(server.calls).toEqual([]);
  });

  it("a device that does not act for its account reads nothing", async () => {
    await start();
    serve(bob, 3);
    d.acts.value = false;
    expect(await d.service.resolve(bob.userId, 0)).toBe(false);
    expect(server.calls).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// The want is the fallback
// -----------------------------------------------------------------------------

describe("a missing card key is read from the group before its owner is asked", () => {
  let h: Harness;
  let resolved: Array<{ ownerUserId: string; heldEpoch: number }>;
  let answer: boolean;

  beforeEach(async () => {
    resolved = [];
    answer = false;
    h = await makeHarness({
      groupCards: {
        resolve: async (ownerUserId, heldEpoch) => {
          resolved.push({ ownerUserId, heldEpoch });
          return answer;
        },
      },
    });
    h.setDevices("bob", ["bob-1", "bob-2"]);
  });
  afterEach(() => h.db.close());

  const wants = () => h.mail().filter(m => m.kind === MAIL_KIND_PROFILE_WANT);

  it("found in the group: no want is mailed to the owner's devices", async () => {
    answer = true;
    h.dist.onKeyMissing({
      ownerUserId: "bob",
      tier: PROFILE_TIER_CARD,
      heldEpoch: 2,
      reason: "key-stale",
    });
    await h.settle();
    expect(resolved).toEqual([{ ownerUserId: "bob", heldEpoch: 2 }]);
    // MUTATION: the want sent first — every member of a group a newcomer joins is
    // mailed a want, and its name waits for that member's phone.
    expect(wants()).toEqual([]);
    // Nothing recorded as asked: a later miss may still ask.
    expect(await h.keys.wantedOutAt("bob", PROFILE_TIER_CARD, 2)).toBeNull();
  });

  it("not found in the group: the want goes to each of the owner's devices, as before", async () => {
    answer = false;
    h.dist.onKeyMissing({
      ownerUserId: "bob",
      tier: PROFILE_TIER_CARD,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
    expect(resolved).toEqual([{ ownerUserId: "bob", heldEpoch: 0 }]);
    // MUTATION: the want dropped whenever the group was asked — a member who
    // left no row (an older build, hidden, never ran) stays a placeholder.
    expect(wants().map(m => [m.recipientDeviceId, m.profile])).toEqual([
      ["bob-1", { owner_user_id: "bob", tier: PROFILE_TIER_CARD, epoch_held: 0 }],
      ["bob-2", { owner_user_id: "bob", tier: PROFILE_TIER_CARD, epoch_held: 0 }],
    ]);
  });

  it("the full tier is never asked of a group: the want alone", async () => {
    answer = true;
    h.dist.onKeyMissing({
      ownerUserId: "bob",
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
    // MUTATION: asked for every tier — a contact's full profile waits on a read
    // that can never give it.
    expect(resolved).toEqual([]);
    expect(wants().map(m => m.profile.tier)).toEqual([PROFILE_TIER_FULL, PROFILE_TIER_FULL]);
  });

  it("this account's own missing key is never asked of a group", async () => {
    answer = true;
    h.setDevices("me", ["dev-me-2"]);
    h.dist.onKeyMissing({
      ownerUserId: "me",
      tier: PROFILE_TIER_CARD,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
    expect(resolved).toEqual([]);
  });

  it("with no group cards wired the want goes as before", async () => {
    const plain = await makeHarness();
    plain.setDevices("bob", ["bob-1"]);
    plain.dist.onKeyMissing({
      ownerUserId: "bob",
      tier: PROFILE_TIER_CARD,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await plain.settle();
    expect(plain.mail().map(m => m.kind)).toEqual([MAIL_KIND_PROFILE_WANT]);
    await plain.db.close();
  });
});
