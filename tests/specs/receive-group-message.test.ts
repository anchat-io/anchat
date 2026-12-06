/**
 * Opening a group message.
 *
 * The receive path has a state the direct path never has: a message can arrive
 * BEFORE its key. The body is distributed once and the key travels per device,
 * so they race — and on a device that was away the key may be gone from the
 * queue entirely.
 *
 * These tests exist mostly to hold three failures APART. Collapsing them into
 * one "could not decrypt" is the bug this file is written to prevent: one of
 * them needs a single RPC, one will never succeed no matter how often it is
 * retried, and one means something is actually wrong.
 */
import { receiveGroupMessage } from "@/core/use-cases/groups/receiveGroupMessage";
import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import {
  encryptGroupMessage,
  mintSenderKey,
  senderKeyPublicHalf,
  type OwnSenderKey,
  type PeerSenderKey,
} from "@/data/crypto/v2/senderKey";
import type { Tx } from "@/infrastructure/db";

const GROUP = "group-1";
const SENDER = "bob";
const SENDER_DEVICE = "android-bob";
const STATE = new Uint8Array(32).fill(0x5a);
const NOW = "2026-09-21T12:00:00.000Z";

const enc = new TextEncoder();
const dec = new TextDecoder();
const tx = {} as Tx;

function senderKey(epoch = 1): OwnSenderKey {
  return mintSenderKey({
    groupId: GROUP,
    senderUserId: SENDER,
    senderDeviceId: SENDER_DEVICE,
    epoch,
    groupStateHash: STATE,
    chainKey: new Uint8Array(32).fill(epoch),
    signingSeed: new Uint8Array(32).fill(0x40 + epoch),
    mintedAtMs: 1_758_700_000_000,
  });
}

function asPeer(own: OwnSenderKey): PeerSenderKey {
  const pub = senderKeyPublicHalf(own);
  return {
    groupId: own.groupId,
    senderUserId: own.senderUserId,
    senderDeviceId: own.senderDeviceId,
    epoch: pub.epoch,
    chainKey: pub.chainKey,
    signingPublicKey: pub.signingPublicKey,
    messageNumber: pub.messageNumber,
    skipped: [],
  };
}

/** A store holding whatever chains the test says this device was given. */
function store(held: PeerSenderKey[] = []) {
  const saved: PeerSenderKey[] = [];
  return {
    saved,
    api: {
      loadPeer: async (_c: string, u: string, d: string, e: number) =>
        held.find(k => k.senderUserId === u && k.senderDeviceId === d && k.epoch === e) ?? null,
      latestEpochFor: async (_c: string, u: string, d: string) => {
        const mine = held.filter(k => k.senderUserId === u && k.senderDeviceId === d);
        return mine.length === 0 ? null : Math.max(...mine.map(k => k.epoch));
      },
      save: async (stored: { role: string; key: PeerSenderKey }) => {
        saved.push(stored.key);
      },
    } as never,
  };
}

function payloadFrom(own: OwnSenderKey, text: string): string {
  return encodeGroupPayload(encryptGroupMessage(own, enc.encode(text), STATE).message);
}

function receive(payload: string, s: ReturnType<typeof store>, conversationId = GROUP) {
  return receiveGroupMessage({ payload, conversationId, nowIso: NOW, tx }, { keys: s.api });
}

describe("receiving a group message", () => {
  it("refuses to commit in a transaction other than the one the chain was read in", async () => {
    // The chain's new position is written back by the commit. Read in one
    // transaction and written in another, a live apply stepping the same chain
    // in between would be written over — spent keys spendable again.
    const own = senderKey();
    const s = store([asPeer(own)]);
    const result = await receive(payloadFrom(own, "hello"), s);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    await expect(result.commit({} as Tx)).rejects.toThrow(/transaction the chain was read in/);
    expect(s.saved).toEqual([]);
  });

  it("opens it with the chain this device was given", async () => {
    const own = senderKey();
    const s = store([asPeer(own)]);

    const result = await receive(payloadFrom(own, "hello group"), s);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(dec.decode(result.plaintext)).toBe("hello group");
    // The authenticated answer to "who wrote this".
    expect(result.senderDeviceId).toBe(SENDER_DEVICE);
  });

  it("advances the chain it commits, so the next message opens too", async () => {
    const own = senderKey();
    const s = store([asPeer(own)]);

    const first = await receive(payloadFrom(own, "one"), s);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await first.commit(tx);

    expect(s.saved).toHaveLength(1);
    expect(s.saved[0].messageNumber).toBe(1);
  });
});

describe("the three ways it can fail to open", () => {
  it("says AWAITING-KEY when the chain has not arrived yet", async () => {
    const own = senderKey();
    // Nothing held: the body won the race against its own key.
    const result = await receive(payloadFrom(own, "before the key"), store());

    expect(result).toMatchObject({
      ok: false,
      reason: "awaiting-key",
      senderUserId: SENDER,
      senderDeviceId: SENDER_DEVICE,
      epoch: 1,
    });
    // Everything the pull needs is in the refusal — the caller should not have
    // to re-parse the payload to know what to ask for.
  });

  it("says RETIRED-EPOCH when it holds a later one from the same sender", async () => {
    const old = senderKey(1);
    // This device saw the sender rotate to epoch 2, so epoch 1 is gone from
    // the sender as well. No pull will ever produce it, and retrying
    // forever would be the only alternative to saying so.
    const s = store([asPeer(senderKey(2))]);

    expect(await receive(payloadFrom(old, "from before a rotation"), s)).toMatchObject({
      ok: false,
      reason: "retired-epoch",
      epoch: 1,
    });
  });

  it("says REFUSED when the ratchet rejects it", async () => {
    const own = senderKey();
    const s = store([asPeer(own)]);

    const payload = JSON.parse(payloadFrom(own, "tampered")) as Record<string, unknown>;
    const body = Buffer.from(payload.ciphertext as string, "base64");
    body[0] ^= 0x01;
    payload.ciphertext = body.toString("base64");

    expect(await receive(JSON.stringify(payload), s)).toMatchObject({
      ok: false,
      reason: "refused",
      detail: "bad-signature",
    });
  });

  it("keeps awaiting-key and retired-epoch apart for the SAME message", async () => {
    // The same bytes, judged differently by two devices: one has not been
    // given the key yet, the other has moved past it. A single "failed"
    // outcome would make these indistinguishable, and the app would either
    // retry forever or give up instantly — one of them always wrong.
    const old = senderKey(1);
    const payload = payloadFrom(old, "same bytes");

    expect(await receive(payload, store())).toMatchObject({ reason: "awaiting-key" });
    expect(await receive(payload, store([asPeer(senderKey(2))]))).toMatchObject({
      reason: "retired-epoch",
    });
  });
});

describe("what it refuses before looking for a key at all", () => {
  it("refuses a payload that names a different group", async () => {
    const own = senderKey();
    expect(await receive(payloadFrom(own, "elsewhere"), store(), "group-2")).toMatchObject({
      ok: false,
      reason: "wrong-group",
    });
  });

  it("refuses a payload it cannot read exactly", async () => {
    expect(await receive('{"type":"group","v":5}', store())).toMatchObject({
      ok: false,
      reason: "malformed",
    });
  });

  it("refuses a direct-message payload", async () => {
    expect(await receive('{"type":"direct","v":4,"to":{}}', store())).toMatchObject({
      ok: false,
      reason: "malformed",
    });
  });
});
