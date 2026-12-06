/**
 * The group send path.
 *
 * One question decides everything this path does: is the key in hand still the
 * right one for the group as it stands? The tests below are the three answers
 * and the two things that must NOT happen — a rotation that leaves the old key
 * on disk, and a distribution on every message.
 */
import { sendGroupMessage } from "@/core/use-cases/groups/sendGroupMessage";
import {
  decryptGroupMessage,
  mintSenderKey,
  type OwnSenderKey,
  type PeerSenderKey,
} from "@/data/crypto/v2/senderKey";
import {
  PRODUCTION_ROTATION,
  SENDER_KEY_MAX_AGE_MS,
  SENDER_KEY_MAX_MESSAGES,
  type SenderKeyRotationThresholds,
} from "@/data/crypto/v2/senderKeyRotation";
import type { Tx } from "@/infrastructure/db";

/** When a skipped key is kept; decrypt bounds kept keys by age. */
const NOW_MS = 1_758_700_000_000;

const GROUP = "group-1";
const ME = "alice";
const MY_DEVICE = "ios-alice";
const STATE = new Uint8Array(32).fill(0x5a);
const STATE_AFTER_CHANGE = new Uint8Array(32).fill(0x5b);
const NOW = "2026-09-21T12:00:00.000Z";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A store standing in for the sealed table: same contract, no SQLite. */
function store(epochFloor = 0) {
  let own: OwnSenderKey | null = null;
  let owed: { reason: string } | null = null;
  const retired: number[] = [];
  return {
    retired,
    owe: (reason: string) => void (owed = { reason }),
    current: () => own,
    seed(key: OwnSenderKey) {
      own = key;
    },
    api: {
      // The highest epoch this device minted before erasing the group (0091).
      ownEpochFloor: async () => epochFloor,
      // With the version it was read at, as the real store answers (0061).
      loadOwn: async () => (own ? { key: own, version: 1 } : null),
      // A rotation the group's log asked for (the real store clears it at the mint).
      rotationOwed: async () => owed,
      loadPeer: async () => null,
      save: async (stored: { role: string; key: OwnSenderKey }) => {
        own = stored.key;
      },
      rotateOwn: async (key: OwnSenderKey) => {
        // What the real store does: writes the new epoch and deletes every
        // epoch below it. The test records the boundary so a mint that forgets
        // to retire is visible.
        retired.push(key.epoch);
        own = key;
        owed = null;
        return 1;
      },
    },
  };
}

let material = 0;
function freshChainMaterial() {
  material += 1;
  return {
    chainKey: new Uint8Array(32).fill(material),
    signingSeed: new Uint8Array(32).fill(0x80 + material),
  };
}

const tx = {} as Tx;

function deps(s: ReturnType<typeof store>, rotation: SenderKeyRotationThresholds) {
  return {
    keys: s.api as never,
    selfUserId: ME,
    selfDeviceId: MY_DEVICE,
    freshChainMaterial,
    rotation,
  };
}

function send(
  s: ReturnType<typeof store>,
  text: string,
  groupStateHash = STATE,
  serverNowMs = NOW_MS,
  rotation: SenderKeyRotationThresholds = PRODUCTION_ROTATION,
) {
  return sendGroupMessage(
    {
      conversationId: GROUP,
      plaintext: enc.encode(text),
      groupStateHash,
      nowIso: NOW,
      serverNowMs,
    },
    deps(s, rotation),
  );
}

/** What a recipient is handed by the distribution, as a readable chain. */
function asPeer(d: NonNullable<Awaited<ReturnType<typeof send>>["distribution"]>): PeerSenderKey {
  return {
    groupId: d.groupId,
    senderUserId: d.senderUserId,
    senderDeviceId: d.senderDeviceId,
    epoch: d.epoch,
    chainKey: d.chainKey,
    signingPublicKey: d.signingPublicKey,
    messageNumber: d.messageNumber,
    skipped: [],
  };
}

describe("sending to a group", () => {
  it("mints a key on the first message, and publishes it", async () => {
    const s = store();
    const result = await send(s, "first ever");

    expect(result.distribution).not.toBeNull();
    expect(result.distribution!.epoch).toBe(1);

    // The published chain must open THIS message: taken after encrypting, it
    // would already be stepped past it.
    const read = decryptGroupMessage(asPeer(result.distribution!), result.message, NOW_MS);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(dec.decode(read.plaintext)).toBe("first ever");
  });

  it("does not distribute again on an ordinary message", async () => {
    const s = store();
    await (await send(s, "first")).commit(tx);

    const second = await send(s, "second");
    // O(1) send. Distributing per message would make it O(members × devices).
    expect(second.distribution).toBeNull();
  });

  it("mints a new epoch when the group state has moved", async () => {
    const s = store();
    await (await send(s, "before")).commit(tx);

    const after = await send(s, "after a member left", STATE_AFTER_CHANGE);
    expect(after.distribution).not.toBeNull();
    expect(after.distribution!.epoch).toBe(2);
    expect(decryptGroupMessage(asPeer(after.distribution!), after.message, NOW_MS).ok).toBe(true);
  });

  it("mints a new epoch when the group's log owes a rotation, whatever the key's age", async () => {
    const s = store();
    await (await send(s, "before")).commit(tx);
    // A co-member's device was revoked: the membership hash did not move, the key must.
    s.owe("glog.membership_or_keys");
    const after = await send(s, "after a revocation");
    // MUTATION: the owed rotation not read — the revoked device's copy of the epoch reads on.
    expect(after.mintReason).toBe("rotation-owed");
    expect(after.distribution!.epoch).toBe(2);
    await after.commit(tx);
    // Paid by the mint: the next send reuses the new key.
    expect((await send(s, "and on")).distribution).toBeNull();
  });

  it("retires everything below the new epoch, on every mint", async () => {
    const s = store();

    // The FIRST mint takes the same road as a rotation. There is nothing below
    // epoch 1 to delete, and that is the point: one path for minting means no
    // second path that forgets to retire.
    await (await send(s, "before")).commit(tx);
    expect(s.retired).toEqual([1]);

    await (await send(s, "after", STATE_AFTER_CHANGE)).commit(tx);
    // Keeping the old key "in case" would leave a leaked device holding what
    // opens the next message — rotation would buy nothing.
    expect(s.retired).toEqual([1, 2]);
  });

  it("does not reuse a key across a state change, even once", async () => {
    const s = store();
    const before = await send(s, "before");
    await before.commit(tx);

    const after = await send(s, "after", STATE_AFTER_CHANGE);
    // A removed member holds the pre-change key. One more message under it is
    // one more message they can read.
    expect(after.message.context.epoch).not.toBe(before.message.context.epoch);
  });

  it("keeps the epoch's counter moving within one epoch", async () => {
    const s = store();
    const first = await send(s, "one");
    await first.commit(tx);
    const second = await send(s, "two");

    expect(first.message.context.messageNumber).toBe(0);
    expect(second.message.context.messageNumber).toBe(1);
    expect(second.message.context.epoch).toBe(first.message.context.epoch);
  });

  it("counts a rotation as the NEXT epoch, never a fresh one", async () => {
    const s = store();
    s.seed(
      mintSenderKey({
        groupId: GROUP,
        senderUserId: ME,
        senderDeviceId: MY_DEVICE,
        epoch: 7,
        groupStateHash: STATE,
        chainKey: new Uint8Array(32).fill(1),
        signingSeed: new Uint8Array(32).fill(2),
        mintedAtMs: NOW_MS,
      }),
    );

    const rotated = await send(s, "after", STATE_AFTER_CHANGE);
    // Restarting at 1 would make a rotated key indistinguishable from the one
    // it replaced, and a recipient could not refuse the retired epoch.
    expect(rotated.distribution!.epoch).toBe(8);
  });
});

describe("a re-join after the conversation was erased here", () => {
  it("starts above the epoch it had reached — the others still hold that chain", async () => {
    // This device had minted up to epoch 3, then erased the group; its own chain
    // is gone, the members it re-joins still hold epoch 3 of it.
    const s = store(3);
    const first = await send(s, "back again");
    expect(first.mintReason).toBe("no-existing-key");
    expect(first.epoch).toBe(4);
    expect(first.distribution?.epoch).toBe(4);
  });

  it("a first send with nothing erased starts at 1", async () => {
    const first = await send(store(), "hello");
    expect(first.epoch).toBe(1);
  });
});

/** A key minted at `mintedAtMs` that has sealed `sealed` messages, standing in the store. */
function seedKey(
  s: ReturnType<typeof store>,
  opts: { mintedAtMs: number | null; sealed: number; epoch?: number },
) {
  s.seed({
    ...mintSenderKey({
      groupId: GROUP,
      senderUserId: ME,
      senderDeviceId: MY_DEVICE,
      epoch: opts.epoch ?? 4,
      groupStateHash: STATE,
      chainKey: new Uint8Array(32).fill(0x21),
      signingSeed: new Uint8Array(32).fill(0x22),
      mintedAtMs: 0,
    }),
    mintedAtMs: opts.mintedAtMs,
    messageNumber: opts.sealed,
  });
}

// A key is replaced when it is 7
// days old by the SERVER's clock or has sealed 1000 messages, asked at send.
describe("periodic sender-key rotation", () => {
  const WEEK = SENDER_KEY_MAX_AGE_MS;

  it("keeps the key one message short of 1000, and replaces it at 1000", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: NOW_MS, sealed: SENDER_KEY_MAX_MESSAGES - 1 });
    const reused = await send(s, "the 1000th");
    expect(reused.mintReason).toBeNull();
    expect(reused.distribution).toBeNull();
    expect(reused.message.context.messageNumber).toBe(999);
    await reused.commit(tx);

    // The key has now sealed 1000: the next send is under a new one.
    const rotated = await send(s, "the 1001st");
    expect(rotated.mintReason).toBe("rotation-messages");
    expect(rotated.epoch).toBe(5);
    expect(rotated.message.context.messageNumber).toBe(0);
    expect(rotated.rotated).toEqual({ messages: 1000, ageMs: 0 });
  });

  it("keeps the key a millisecond short of 7 days, and replaces it at 7 days", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: NOW_MS - WEEK + 1, sealed: 3 });
    expect((await send(s, "just under")).mintReason).toBeNull();

    const rotated = await send(s, "a week", STATE, NOW_MS + 1);
    expect(rotated.mintReason).toBe("rotation-age");
    expect(rotated.epoch).toBe(5);
    expect(rotated.rotated).toEqual({ messages: 3, ageMs: WEEK });
  });

  it("is evaluated at send only: a stale key is not touched until someone sends", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: NOW_MS - 30 * 24 * 60 * 60 * 1000, sealed: 5 });
    // Nothing runs on a timer: with no send, nothing is minted or retired.
    await Promise.resolve();
    expect(s.current()!.epoch).toBe(4);
    expect(s.retired).toEqual([]);

    const rotated = await send(s, "first words in a month");
    expect(rotated.mintReason).toBe("rotation-age");
    await rotated.commit(tx);
    expect(s.retired).toEqual([5]);
  });

  it("measures the age by the time it is given, not by the device clock", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: NOW_MS, sealed: 1 });
    // A device clock a year ahead changes nothing: the use case never reads it.
    const realNow = Date.now;
    Date.now = () => NOW_MS + 365 * 24 * 60 * 60 * 1000;
    try {
      expect((await send(s, "device clock far ahead")).mintReason).toBeNull();
    } finally {
      Date.now = realNow;
    }
    // And the server's time moving on is what ages it.
    expect((await send(s, "server a week on", STATE, NOW_MS + WEEK)).mintReason).toBe(
      "rotation-age",
    );
  });

  it("stamps the new key with the server time it was minted at", async () => {
    const s = store();
    const first = await send(s, "first", STATE, NOW_MS + 5);
    await first.commit(tx);
    expect(s.current()!.mintedAtMs).toBe(NOW_MS + 5);

    const rotated = await send(s, "later", STATE, NOW_MS + 5 + WEEK);
    await rotated.commit(tx);
    expect(s.current()!.mintedAtMs).toBe(NOW_MS + 5 + WEEK);
  });

  it("distributes a periodic rotation as it distributes a membership change's", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: NOW_MS, sealed: SENDER_KEY_MAX_MESSAGES });
    const rotated = await send(s, "new key");
    // The same mint: a distribution of the new epoch, bound to the same state,
    // that opens this very message — and the old epoch is retired with it.
    expect(rotated.distribution).not.toBeNull();
    expect(rotated.distribution!.epoch).toBe(5);
    expect(rotated.distribution!.groupStateHash).toEqual(STATE);
    const read = decryptGroupMessage(asPeer(rotated.distribution!), rotated.message, NOW_MS);
    expect(read.ok).toBe(true);
    await rotated.commit(tx);
    expect(s.retired).toEqual([5]);
  });

  it("leaves the messages already sealed under the old key readable to a member who holds it", async () => {
    const s = store();
    const first = await send(s, "before the rotation");
    await first.commit(tx);
    const memberHoldsOld = asPeer(first.distribution!);

    const rotated = await send(s, "after", STATE, NOW_MS + WEEK);
    expect(rotated.mintReason).toBe("rotation-age");
    // A member who also gets the new key: new messages open under it, and the
    // old epoch's chain they kept still opens the old message.
    expect(decryptGroupMessage(asPeer(rotated.distribution!), rotated.message, NOW_MS).ok).toBe(
      true,
    );
    const old = decryptGroupMessage(memberHoldsOld, first.message, NOW_MS);
    expect(old.ok).toBe(true);
    if (old.ok) expect(dec.decode(old.plaintext)).toBe("before the rotation");
  });

  it("replaces a key of unknown age (written before 4.2) once, under a reason that says so", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: null, sealed: 2 });
    const rotated = await send(s, "first since the update");
    expect(rotated.mintReason).toBe("rotation-age-unknown");
    // Not 0, not a guess: the age is not known.
    expect(rotated.rotated).toEqual({ messages: 2, ageMs: null });
    await rotated.commit(tx);
    expect(s.current()!.mintedAtMs).toBe(NOW_MS);

    // From then on it is judged like any other.
    expect((await send(s, "next")).mintReason).toBeNull();
  });

  it("calls a membership change by its own name when the key is also old", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: NOW_MS - WEEK, sealed: SENDER_KEY_MAX_MESSAGES });
    const sent = await send(s, "both", STATE_AFTER_CHANGE);
    expect(sent.mintReason).toBe("group-state-changed");
    expect(sent.rotated).toBeNull();
  });

  it("does not rotate a young key on a state it was minted for", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: NOW_MS - WEEK / 2, sealed: 500 });
    const sent = await send(s, "ordinary");
    expect(sent.mintReason).toBeNull();
    expect(sent.rotated).toBeNull();
  });

  it("honours lowered thresholds, as a development build passes them", async () => {
    const s = store();
    seedKey(s, { mintedAtMs: NOW_MS, sealed: 3 });
    const low = { maxAgeMs: WEEK, maxMessages: 3 };
    expect((await send(s, "x", STATE, NOW_MS, low)).mintReason).toBe("rotation-messages");
    seedKey(s, { mintedAtMs: NOW_MS - 60_000, sealed: 0 });
    expect(
      (await send(s, "y", STATE, NOW_MS, { maxAgeMs: 60_000, maxMessages: 1000 })).mintReason,
    ).toBe("rotation-age");
  });
});
