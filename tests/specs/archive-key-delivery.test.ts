/**
 * Getting an archive key from the member who has it to the member who needs it.
 *
 * Two halves, and each has one invariant that carries the design:
 *   - answering: who gets sealed to is decided by the VERIFIED CHAIN, never by
 *     the wants the server handed us.
 *   - pulling: a key is accepted only if its bytes hash to the id it arrived
 *     under, which is what makes the v1 substitution bug unstateable.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant stated in
 * `answerArchiveWants.ts` / `pullArchiveKeys.ts`.
 */
import { heldSendLanes } from "@/data/crypto/v2/sessionSendLane";
import {
  LABEL_ARCHIVE_KEY_SHARE,
  LABEL_SESSION_CONFIRM,
  openLabelledText,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import {
  answerArchiveWants,
  decodeArchiveKeyShare,
  encodeArchiveKeyShare,
} from "@/core/use-cases/archive/answerArchiveWants";
import { pullArchiveKeys } from "@/core/use-cases/archive/pullArchiveKeys";
import {
  applyArchiveKeySignal,
  applySenderKeyDelivered,
  registerMessageApplyHandlers,
} from "@/infrastructure/sync/applyHandlers/messages";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

/** A credential window still open at the test clock. */
const VALID_UNTIL = "2026-12-24T10:00:00.000Z";
const CONV = "group-1";
const KEY = new Uint8Array(32).fill(1);
const KEY_ID = toBase64(archiveKeyId(KEY));
const HEAD = toBase64(new Uint8Array(32).fill(4));
const OTHER = new Uint8Array(32).fill(2);
const OTHER_ID = toBase64(archiveKeyId(OTHER));

let db: TestDb;
let keys: ArchiveKeyRepository;
beforeEach(() => {
  db = makeTestDb();
  keys = new ArchiveKeyRepository(db);
});
afterEach(() => db.close());

// Deterministic, and DISTINCT per call: two envelopes to one device must be two
// rows, so the generator that produces their ids must never repeat.
let shareIdCounter = 0;
const nextShareId = () => `share-${++shareIdCounter}`;
beforeEach(() => {
  shareIdCounter = 0;
});

const roster = (deviceId: string) => ({
  accountPublicKey: new Uint8Array(32).fill(8),
  roster: { devices: [{ deviceId, credExpiresAt: VALID_UNTIL }] },
});

const verifiedChain = (...userIds: string[]) =>
  ({ kind: "verified", members: userIds.map(userId => ({ userId })) }) as never;

function sealTo(captured: { targets: unknown[]; plaintext: Uint8Array[] }) {
  return async (targets: unknown[], plaintext: (suite: number) => Uint8Array) => {
    captured.targets.push(...targets);
    // Resolved for a suite-1 session: each envelope names its own session's suite.
    captured.plaintext.push(plaintext(1));
    const envelopes = new Map<string, Uint8Array>();
    for (const t of targets as { deviceId: string }[]) {
      envelopes.set(t.deviceId, new Uint8Array([1, 2, 3]));
    }
    return { envelopes, sessions: [], refused: [] };
  };
}

describe("answering a want", () => {
  it("commits and uploads each key's sealing before it seals the next", async () => {
    // SEALING RUNS A REAL RATCHET, and a device that asked for several keys is
    // sealed to once per key. Each sealing loads the session as STORED: with
    // the commits deferred to the end, every key after the first was sealed
    // from the same step and refused at save, and the whole answer failed again
    // on every reconcile — a new device waited for a public group's key
    // forever.
    const calls: string[] = [];
    const out = await answerArchiveWants(
      {
        conversationId: CONV,
        wants: [KEY_ID, OTHER_ID].map(keyId => ({
          conversationId: CONV,
          keyId,
          requesterDeviceId: "bob-phone",
          requesterUserId: "bob",
        })),
        chain: verifiedChain("alice", "bob"),
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async keyId => ({ key: keyId === KEY_ID ? KEY : OTHER, groupStateHash: HEAD }),
        sealTo: (async () => {
          calls.push("seal");
          return {
            envelopes: new Map([["bob-phone", new Uint8Array([1])]]),
            sessions: [{ peerUserId: "bob", peerDeviceId: "bob-phone" }],
            refused: [],
          };
        }) as never,
        inSendLanes: heldSendLanes,
        commitSealed: async sessions => {
          calls.push(`commit:${sessions.length}`);
        },
        upload: async distribution => {
          calls.push(`upload:${distribution.entries.length}`);
        },
        newShareId: nextShareId,
        trustFor: async () => roster("bob-phone") as never,
      },
    );
    // And each key goes out before the next is sealed: nothing committed is
    // left unsent behind a failure on a later key.
    expect(calls).toEqual(["seal", "commit:1", "upload:1", "seal", "commit:1", "upload:1"]);
    expect(out.distributions).toHaveLength(2);
  });

  it("seals the key to the device that asked", async () => {
    const captured = { targets: [] as unknown[], plaintext: [] as Uint8Array[] };
    const out = await answerArchiveWants(
      {
        conversationId: CONV,
        wants: [
          {
            conversationId: CONV,
            keyId: KEY_ID,
            requesterDeviceId: "bob-phone",
            requesterUserId: "bob",
          },
        ],
        chain: verifiedChain("alice", "bob"),
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async () => ({ key: KEY, groupStateHash: HEAD }),
        sealTo: sealTo(captured) as never,
        newShareId: nextShareId,
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async () => {},
        trustFor: async () => roster("bob-phone") as never,
      },
    );

    expect(out.distributions).toHaveLength(1);
    expect(out.distributions[0].keyId).toBe(KEY_ID);
    expect(out.distributions[0].entries[0].recipientDeviceId).toBe("bob-phone");
    // Every envelope names itself, and that id is what makes it a row of its
    // own rather than a replacement for the last one (migration 0054).
    expect(out.distributions[0].entries[0].shareId).toBe("share-1");
    // The key travels WITH its id, so the recipient can check the bytes.
    expect(
      decodeArchiveKeyShare(openLabelledText(captured.plaintext[0], LABEL_ARCHIVE_KEY_SHARE, 1))
        .keyId,
    ).toBe(KEY_ID);
  });

  it("gives two envelopes to the same device two different ids", async () => {
    // THE FAILURE THIS CLOSES. One row per (key, device) meant the second
    // answer REPLACED the first. The first seal to a device produces a
    // handshake and the second an ordinary ratchet message, so keeping only the
    // last handed the recipient a message for a session it had never been
    // introduced to — `no-session`, permanently, from a sender convinced it had
    // answered twice.
    const answer = async () =>
      answerArchiveWants(
        {
          conversationId: CONV,
          wants: [
            {
              conversationId: CONV,
              keyId: KEY_ID,
              requesterDeviceId: "bob-phone",
              requesterUserId: "bob",
            },
          ],
          chain: verifiedChain("alice", "bob"),
        },
        {
          selfUserId: "alice",
          selfDeviceId: "alice-phone",
          nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
          keyFor: async () => ({ key: KEY, groupStateHash: HEAD }),
          sealTo: sealTo({ targets: [], plaintext: [] }) as never,
          newShareId: nextShareId,
          inSendLanes: heldSendLanes,
          commitSealed: async () => {},
          upload: async () => {},
          trustFor: async () => roster("bob-phone") as never,
        },
      );
    const first = await answer();
    const second = await answer();
    expect(first.distributions[0].entries[0].shareId).not.toBe(
      second.distributions[0].entries[0].shareId,
    );
  });

  it("refuses a requester the verified chain does not contain", async () => {
    // THE ONE THAT MATTERS. The server produced this want, and the server is
    // not who decides who is a member. Sealing to it would hand the group's
    // archive to whoever the server nominated — the exact substitution the
    // membership chain exists to refuse.
    const captured = { targets: [] as unknown[], plaintext: [] as Uint8Array[] };
    const out = await answerArchiveWants(
      {
        conversationId: CONV,
        wants: [
          {
            conversationId: CONV,
            keyId: KEY_ID,
            requesterDeviceId: "mallory-phone",
            requesterUserId: "mallory",
          },
        ],
        chain: verifiedChain("alice", "bob"),
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async () => ({ key: KEY, groupStateHash: HEAD }),
        sealTo: sealTo(captured) as never,
        newShareId: nextShareId,
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async () => {},
        trustFor: async () => roster("mallory-phone") as never,
      },
    );

    expect(out.distributions).toHaveLength(0);
    expect(out.notMembers).toContain("mallory");
    expect(captured.targets).toHaveLength(0);
  });

  it("refuses a device the member's own verified roster does not list", async () => {
    const captured = { targets: [] as unknown[], plaintext: [] as Uint8Array[] };
    const out = await answerArchiveWants(
      {
        conversationId: CONV,
        wants: [
          {
            conversationId: CONV,
            keyId: KEY_ID,
            requesterDeviceId: "not-bobs",
            requesterUserId: "bob",
          },
        ],
        chain: verifiedChain("alice", "bob"),
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async () => ({ key: KEY, groupStateHash: HEAD }),
        sealTo: sealTo(captured) as never,
        newShareId: nextShareId,
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async () => {},
        trustFor: async () => roster("bob-phone") as never,
      },
    );
    expect(out.distributions).toHaveLength(0);
    expect(out.notMembers).toContain("bob:not-bobs");
  });

  it("reports a key it does not hold instead of failing", async () => {
    // Not an error and not ours to fix: another member has it. Named so a
    // diagnosis can tell "nobody has it" from "nobody was online".
    const out = await answerArchiveWants(
      {
        conversationId: CONV,
        wants: [
          {
            conversationId: CONV,
            keyId: OTHER_ID,
            requesterDeviceId: "bob-phone",
            requesterUserId: "bob",
          },
        ],
        chain: verifiedChain("alice", "bob"),
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async () => null,
        sealTo: sealTo({ targets: [], plaintext: [] }) as never,
        newShareId: nextShareId,
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async () => {},
        trustFor: async () => roster("bob-phone") as never,
      },
    );
    expect(out.notHeld).toEqual([OTHER_ID]);
    expect(out.distributions).toHaveLength(0);
  });

  it("counts this device's own want apart, never as a want it refused", async () => {
    // The asker logged `wants_seen: 1, answered: 0` —
    // its own want, which read exactly like a refusal to answer someone.
    const captured = { targets: [] as unknown[], plaintext: [] as Uint8Array[] };
    const own = {
      conversationId: CONV,
      keyId: KEY_ID,
      requesterDeviceId: "alice-phone",
      requesterUserId: "alice",
    };
    const deps = {
      selfUserId: "alice",
      selfDeviceId: "alice-phone",
      nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
      keyFor: async () => ({ key: KEY, groupStateHash: HEAD }),
      sealTo: sealTo(captured) as never,
      newShareId: nextShareId,
      inSendLanes: heldSendLanes,
      commitSealed: async () => {},
      upload: async () => {},
      trustFor: async () => roster("alice-phone") as never,
    };
    const out = await answerArchiveWants(
      { conversationId: CONV, wants: [own], chain: verifiedChain("alice") },
      deps,
    );
    expect(out.own).toBe(1);
    expect(out.distributions).toHaveLength(0);
    expect(out.notHeld).toEqual([]);
    expect(out.notMembers).toEqual([]);
    expect(captured.targets).toHaveLength(0);

    // An unverified chain answers nothing, and still says what this device asked.
    const unverified = await answerArchiveWants(
      { conversationId: CONV, wants: [own], chain: { kind: "empty" } as never },
      deps,
    );
    expect(unverified.own).toBe(1);
  });

  it("does nothing at all when the chain is not verified", async () => {
    const out = await answerArchiveWants(
      {
        conversationId: CONV,
        wants: [
          {
            conversationId: CONV,
            keyId: KEY_ID,
            requesterDeviceId: "bob-phone",
            requesterUserId: "bob",
          },
        ],
        chain: { kind: "empty" } as never,
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async () => ({ key: KEY, groupStateHash: HEAD }),
        sealTo: sealTo({ targets: [], plaintext: [] }) as never,
        newShareId: nextShareId,
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async () => {},
        trustFor: async () => roster("bob-phone") as never,
      },
    );
    expect(out.distributions).toHaveLength(0);
  });
});

describe("pulling what was handed to us", () => {
  /** How many opens were kept — their session step and prekey (`take`). */
  let taken = 0;
  beforeEach(() => {
    taken = 0;
  });
  const pull = (
    shares: { share_id?: string; key_id: string; sealed_share: string }[],
    opened: string | Uint8Array | null,
    vouched = true,
  ) =>
    pullArchiveKeys(
      {
        conversationId: CONV,
        shares: shares.map(s => ({ ...s, sender_user_id: "alice" })),
        nowIso: "2026-09-23T10:00:00.000Z",
      },
      {
        keys,
        openSealed: async () =>
          opened === null
            ? { ok: false as const, reason: "no-session" }
            : {
                ok: true as const,
                // A string is a share; bytes are whatever else was filed here.
                plaintext:
                  typeof opened === "string"
                    ? sealLabelled(LABEL_ARCHIVE_KEY_SHARE, opened, 1)
                    : opened,
                suite: 1,
                senderDeviceId: "alice-1",
                take: () => void (taken += 1),
              },
        sealKey: (k: Uint8Array) => toBase64(k),
        eraVouchedFor: async () => vouched,
      },
    );

  it("accepts and stores a key whose bytes match its id", async () => {
    const out = await pull(
      [{ key_id: KEY_ID, sealed_share: "x" }],
      encodeArchiveKeyShare(KEY_ID, KEY, HEAD),
    );
    expect(out.accepted).toEqual([KEY_ID]);
    expect(taken).toBe(1);
    await out.commit(db.tx() as never);
    expect(await keys.find(CONV, KEY_ID)).not.toBeNull();
  });

  it("keeps nothing an envelope did that is not a share — another message filed here", async () => {
    // The server files a message body sealed to this device as an archive share: it opens, and its label says it is not one.
    const out = await pull(
      [{ share_id: "s1", key_id: KEY_ID, sealed_share: "x" }],
      sealLabelled(LABEL_SESSION_CONFIRM, "", 1),
    );
    expect(out.rejected).toEqual([{ keyId: KEY_ID, reason: "malformed" }]);
    // MUTATION: the open kept anyway — the session stepped and the prekey spent
    // for the message it really is, which then never opens where it belongs.
    expect(taken).toBe(0);
    expect(out.acknowledge).toEqual(["s1"]);
  });

  it("keeps nothing for a genuine share filed under another key's id", async () => {
    const out = await pull(
      [{ share_id: "s1", key_id: "some-other-key", sealed_share: "x" }],
      encodeArchiveKeyShare(KEY_ID, KEY, HEAD),
    );
    expect(out.rejected).toEqual([{ keyId: "some-other-key", reason: "id-mismatch" }]);
    // MUTATION: kept — the real row of that share can never open again.
    expect(taken).toBe(0);
  });

  it("keeps the era a member of that state vouched for", async () => {
    const out = await pull(
      [{ key_id: KEY_ID, sealed_share: "x" }],
      encodeArchiveKeyShare(KEY_ID, KEY, HEAD),
    );
    await out.commit(db.tx() as never);
    expect((await keys.find(CONV, KEY_ID))?.group_state_hash).toBe(HEAD);
  });

  it("stores a key readable but never writable when its era is not vouched for", async () => {
    // A member about to leave can label a key with the state after their own
    // departure. Believed, everyone who stayed would write with a key the
    // leaver holds.
    const out = await pull(
      [{ key_id: KEY_ID, sealed_share: "x" }],
      encodeArchiveKeyShare(KEY_ID, KEY, HEAD),
      false,
    );
    expect(out.accepted).toEqual([KEY_ID]);
    await out.commit(db.tx() as never);
    const row = await keys.find(CONV, KEY_ID);
    expect(row).not.toBeNull();
    expect(row?.group_state_hash).toBeNull();
  });

  it("never relabels a key whose era it already knows", async () => {
    await keys.save(
      {
        conversation_id: CONV,
        key_id: KEY_ID,
        sealed_key: toBase64(KEY),
        created_at: "2026-09-23T09:00:00.000Z",
        group_state_hash: "earlier-state",
      },
      db.tx() as never,
    );
    const out = await pull(
      [{ key_id: KEY_ID, sealed_share: "x" }],
      encodeArchiveKeyShare(KEY_ID, KEY, HEAD),
    );
    await out.commit(db.tx() as never);
    expect((await keys.find(CONV, KEY_ID))?.group_state_hash).toBe("earlier-state");
  });

  it("refuses a key filed under an id that is not its hash", async () => {
    // A misfiled key, made unstateable. The server filed these bytes under a
    // different key's id; the hash does not match, and the recipient is the
    // only party that can tell.
    const out = await pull(
      [{ key_id: OTHER_ID, sealed_share: "x" }],
      encodeArchiveKeyShare(OTHER_ID, KEY, HEAD),
    );
    expect(out.accepted).toHaveLength(0);
    expect(out.rejected[0].reason).toBe("id-mismatch");
    await out.commit(db.tx() as never);
    expect(await keys.find(CONV, OTHER_ID)).toBeNull();
  });

  it("refuses a key whose carried id does not match where the server filed it", async () => {
    const out = await pull(
      [{ key_id: OTHER_ID, sealed_share: "x" }],
      encodeArchiveKeyShare(KEY_ID, KEY, HEAD),
    );
    expect(out.rejected[0].reason).toBe("id-mismatch");
  });

  it("carries the REASON a share could not be opened, not just that it could not", async () => {
    // "No session with that device", "the prekey is gone" and "the ratchet
    // refused it" are three different problems with three different fixes, and
    // one of them is an attack. Collapsed into one word they cost a device test:
    // the log said `unopenable` and the diagnosis had nowhere to go.
    const out = await pull([{ key_id: KEY_ID, sealed_share: "x" }], null);
    expect(out.rejected[0].reason).toBe("no-session");
  });

  it("rejects a malformed share without throwing", async () => {
    const out = await pull([{ key_id: KEY_ID, sealed_share: "x" }], "not json");
    expect(out.rejected[0].reason).toBe("malformed");
  });

  it("opens the envelope even when it already holds the key", async () => {
    // THE INVERSE OF WHAT THIS ONCE ASSERTED, and the reversal is the fix.
    //
    // Skipping looked like an obvious saving: the key is already stored, so why
    // open a pairwise envelope for it. Because holding the KEY says nothing
    // about the ENVELOPE. Envelopes from one device are an ordered ratchet
    // stream whose first message establishes the session; skip it because its
    // key arrived by another route and every later envelope from that device is
    // refused for a session that was never introduced. `no-session`, forever,
    // on a device that visibly had the key.
    let opens = 0;
    await keys.save(
      {
        conversation_id: CONV,
        key_id: KEY_ID,
        sealed_key: toBase64(KEY),
        created_at: "2026-09-23T09:00:00.000Z",
        group_state_hash: HEAD,
      },
      db.tx() as never,
    );
    const out = await pullArchiveKeys(
      {
        conversationId: CONV,
        shares: [{ share_id: "s1", key_id: KEY_ID, sender_user_id: "alice", sealed_share: "x" }],
        nowIso: "2026-09-23T10:00:00.000Z",
      },
      {
        keys,
        openSealed: async () => {
          opens += 1;
          return {
            ok: true as const,
            plaintext: sealLabelled(
              LABEL_ARCHIVE_KEY_SHARE,
              encodeArchiveKeyShare(KEY_ID, KEY, HEAD),
              1,
            ),
            suite: 1,
            senderDeviceId: "alice-1",
            take: () => {},
          };
        },
        sealKey: (k: Uint8Array) => toBase64(k),
        eraVouchedFor: async () => true,
      },
    );
    expect(opens).toBe(1);
    // Stored again is harmless: the row is keyed on the hash of the key
    // material, so a second write of the same key is the same row.
    expect(out.accepted).toEqual([KEY_ID]);
    expect(out.acknowledge).toEqual(["s1"]);
  });

  it("acks what it accepted, so the mailbox is drained", async () => {
    const out = await pull(
      [{ share_id: "s1", key_id: KEY_ID, sealed_share: "x" }],
      encodeArchiveKeyShare(KEY_ID, KEY, HEAD),
    );
    expect(out.acknowledge).toEqual(["s1"]);
  });

  it("does NOT ack a refusal this device may outgrow", async () => {
    // `no-session` is a fact about the RECEIVER's state, not about the
    // envelope: the handshake that establishes the session may still be sitting
    // in the same mailbox, or arrive from another holder. Acking it would
    // delete the one copy of a key this device could have opened a moment
    // later, and nothing afterwards could tell that from a key never sent.
    const out = await pull([{ share_id: "s1", key_id: KEY_ID, sealed_share: "x" }], null);
    expect(out.rejected[0].reason).toBe("no-session");
    expect(out.acknowledge).toEqual([]);
  });

  it("reports the member whose envelopes it cannot place", async () => {
    // THE DEADLOCK THIS BREAKS. A pairwise ratchet has no back-channel: a
    // sender whose session has moved past ours keeps sealing ciphertext that
    // will never open here, is never told, and re-answers the same want
    // forever. Only we can see it, so only we can say it — and saying it is
    // what makes their next answer a fresh handshake.
    const out = await pull([{ share_id: "s1", key_id: KEY_ID, sealed_share: "x" }], null);
    expect(out.rejected[0].reason).toBe("no-session");
    expect(out.unopenableFrom).toEqual(["alice"]);
  });

  it("does not report a refusal that is not about the session", async () => {
    // A malformed body is a fact about the ENVELOPE. Resetting a working
    // session over it would spend a prekey and a round trip to fix nothing,
    // and would make a corrupt row look like a broken peer.
    const out = await pull([{ share_id: "s1", key_id: KEY_ID, sealed_share: "x" }], "not json");
    expect(out.rejected[0].reason).toBe("malformed");
    expect(out.unopenableFrom).toEqual([]);
  });

  it("acks a refusal no future state can change", async () => {
    // The ratchet has consumed this message; re-serving it only ever produces
    // the same refusal. Left unacked it is re-read on every reconcile forever,
    // which is the loop this whole shape exists to end.
    const out = await pullArchiveKeys(
      {
        conversationId: CONV,
        shares: [{ share_id: "s1", key_id: KEY_ID, sender_user_id: "alice", sealed_share: "x" }],
        nowIso: "2026-09-23T10:00:00.000Z",
      },
      {
        keys,
        openSealed: async () => ({ ok: false as const, reason: "ratchet-refused:too-old" }),
        sealKey: (k: Uint8Array) => toBase64(k),
        eraVouchedFor: async () => true,
      },
    );
    expect(out.acknowledge).toEqual(["s1"]);
  });

  it("acks a share from an account that vanished, which will never open", async () => {
    // MUTATION: take `sender-purged` out of PERMANENT_REFUSALS.
    const out = await pullArchiveKeys(
      {
        conversationId: CONV,
        shares: [{ share_id: "s1", key_id: KEY_ID, sender_user_id: "alice", sealed_share: "x" }],
        nowIso: "2026-09-23T10:00:00.000Z",
      },
      {
        keys,
        openSealed: async () => ({ ok: false as const, reason: "sender-purged" }),
        sealKey: (k: Uint8Array) => toBase64(k),
        eraVouchedFor: async () => true,
      },
    );
    expect(out.acknowledge).toEqual(["s1"]);
    expect(out.unopenableFrom).toEqual([]);
  });

  it("writes nothing until the caller commits", async () => {
    await pull([{ key_id: KEY_ID, sealed_share: "x" }], encodeArchiveKeyShare(KEY_ID, KEY, HEAD));
    expect(await keys.find(CONV, KEY_ID)).toBeNull();
  });
});

describe("the signal that carries a report", () => {
  const signal = (data: Record<string, unknown>, self = "alice", accept = true) => {
    const noteUnopenable = jest.fn().mockReturnValue(accept);
    const requestKeyReconcile = jest.fn();
    const handler = applyArchiveKeySignal({
      noteUnopenable,
      requestKeyReconcile,
      selfUserId: () => self,
    });
    return {
      noteUnopenable,
      requestKeyReconcile,
      run: () =>
        handler(data, {} as never, { type: "archive-key.wanted" } as never) as Promise<void>,
    };
  };

  const report = {
    conversation_id: "conv-1",
    requester_user_id: "bob",
    requester_device_id: "bob-phone",
    unopenable_from: ["alice"],
  };

  it("records the report BEFORE asking for the reconcile that consumes it", async () => {
    // THE ORDER IS THE WHOLE POINT. The reconcile is what drops the session and
    // re-handshakes; a report recorded after it was requested is a report the
    // reconcile it was meant for has already run past, so the peer gets one
    // more unreadable envelope and the loop survives another round.
    const order: string[] = [];
    const s = signal(report);
    s.noteUnopenable.mockImplementation(() => {
      order.push("note");
      return true;
    });
    s.requestKeyReconcile.mockImplementation(() => order.push("reconcile"));
    await s.run();
    expect(order).toEqual(["note", "reconcile"]);
    expect(s.noteUnopenable).toHaveBeenCalledWith({
      conversationId: "conv-1",
      unopenableFrom: ["alice"],
      reporterUserId: "bob",
      reporterDeviceId: "bob-phone",
    });
  });

  it("ignores a report that names someone else", async () => {
    // Broadcast, but addressed. Only the member who SEALED the envelope holds
    // the session that has to be dropped — and in a group of five thousand,
    // acting on everyone else's reports would be five thousand reconciles for
    // one device's trouble.
    const s = signal(report, "carol");
    await s.run();
    expect(s.noteUnopenable).not.toHaveBeenCalled();
    expect(s.requestKeyReconcile).toHaveBeenCalledWith("conv-1", { immediate: false });
  });

  it("skips the ask floor for a report it accepted", async () => {
    // The floor exists because ASKING can loop. A report cannot sit under it:
    // the asker re-asks only when it reconciles, and it reconciles only when
    // answered, so a dropped report is a report never re-sent.
    const s = signal(report);
    await s.run();
    expect(s.requestKeyReconcile).toHaveBeenCalledWith("conv-1", { immediate: true });
  });

  it("falls back under the floor when the crypto layer refuses the report", async () => {
    // A repeat inside the reset cooldown. The peer's trouble is evidently not
    // the session, so the exchange drops back to the ordinary cadence instead
    // of re-handshaking at network speed.
    const s = signal(report, "alice", false);
    await s.run();
    expect(s.requestKeyReconcile).toHaveBeenCalledWith("conv-1", { immediate: false });
  });

  it("says nothing when the want carries no report", async () => {
    const s = signal({ conversation_id: "conv-1", requester_device_id: "bob-phone" });
    await s.run();
    expect(s.noteUnopenable).not.toHaveBeenCalled();
    expect(s.requestKeyReconcile).toHaveBeenCalled();
  });
});

describe("two sources naming the same recipient", () => {
  it("seals one envelope, not two", async () => {
    // The server's wants stopped being the only source: a device that ADMITS a
    // member expands that admission into this same shape, so a newcomer gets
    // the current key without waiting to ask and without waiting for a holder
    // to wake up. Both can name the same (key, device) in one pass.
    //
    // Two seals would be two ratchet steps to deliver one key — harmless since
    // each envelope became a row of its own, and pure waste in every case.
    const captured = { targets: [] as unknown[], plaintext: [] as Uint8Array[] };
    const out = await answerArchiveWants(
      {
        conversationId: CONV,
        wants: [
          {
            conversationId: CONV,
            keyId: KEY_ID,
            requesterDeviceId: "bob-phone",
            requesterUserId: "bob",
          },
          {
            conversationId: CONV,
            keyId: KEY_ID,
            requesterDeviceId: "bob-phone",
            requesterUserId: "bob",
          },
        ],
        chain: verifiedChain("alice", "bob"),
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async () => ({ key: KEY, groupStateHash: HEAD }),
        sealTo: sealTo(captured) as never,
        newShareId: nextShareId,
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async () => {},
        trustFor: async () => roster("bob-phone") as never,
      },
    );
    expect(out.distributions).toHaveLength(1);
    expect(out.distributions[0].entries).toHaveLength(1);
    expect(captured.targets).toHaveLength(1);
  });

  it("still seals to a second device of the same member", async () => {
    // The pair is (key, DEVICE), not (key, member). Two phones hold two
    // different sessions and neither can open the other's envelope.
    const captured = { targets: [] as unknown[], plaintext: [] as Uint8Array[] };
    const out = await answerArchiveWants(
      {
        conversationId: CONV,
        wants: [
          {
            conversationId: CONV,
            keyId: KEY_ID,
            requesterDeviceId: "bob-phone",
            requesterUserId: "bob",
          },
          {
            conversationId: CONV,
            keyId: KEY_ID,
            requesterDeviceId: "bob-tablet",
            requesterUserId: "bob",
          },
        ],
        chain: verifiedChain("alice", "bob"),
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async () => ({ key: KEY, groupStateHash: HEAD }),
        sealTo: sealTo(captured) as never,
        newShareId: nextShareId,
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async () => {},
        trustFor: async () =>
          ({
            accountPublicKey: new Uint8Array(32).fill(8),
            roster: {
              devices: [
                { deviceId: "bob-phone", credExpiresAt: VALID_UNTIL },
                { deviceId: "bob-tablet", credExpiresAt: VALID_UNTIL },
              ],
            },
          }) as never,
      },
    );
    expect(out.distributions[0].entries).toHaveLength(2);
  });
});

describe("a want names its own conversation", () => {
  it("refuses a want for a conversation this pass is not about", async () => {
    // A GROUP'S WANTS NOW ARRIVE WITH ITS ROOMS'. That is what lets one holder
    // serve a room nobody has open — a room's "somebody is waiting" signal
    // reaches only a device sitting in that exact room, which is nobody most of
    // the time, so a newcomer's room stayed shut until someone happened to open
    // it on a device that had the key.
    //
    // But the KEY is per conversation. This asserts the guard that keeps the
    // two apart: sealing is keyed on the conversation the WANT names, so a
    // room's want can never be answered with the group's key — an envelope
    // that opens nothing, indistinguishable at the receiver from a key it was
    // never sent.
    const captured = { targets: [] as unknown[], plaintext: [] as Uint8Array[] };
    const out = await answerArchiveWants(
      {
        conversationId: "room-1",
        wants: [
          {
            conversationId: "room-1",
            keyId: KEY_ID,
            requesterDeviceId: "bob-phone",
            requesterUserId: "bob",
          },
        ],
        chain: verifiedChain("alice", "bob"),
      },
      {
        selfUserId: "alice",
        selfDeviceId: "alice-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        // Holds the key for the GROUP only — nothing for the room.
        keyFor: async () => null,
        sealTo: sealTo(captured) as never,
        newShareId: nextShareId,
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async () => {},
        trustFor: async () => roster("bob-phone") as never,
      },
    );
    expect(out.distributions).toHaveLength(0);
    expect(out.notHeld).toEqual([KEY_ID]);
    // Nothing was sealed, so nothing was addressed with a key that cannot open
    // what it was asked for.
    expect(captured.targets).toHaveLength(0);
  });
});

describe("a sender key's delivery", () => {
  it("asks for the reconcile at once, for the conversation it names", async () => {
    // The message arrived before its key; nothing told the member the key had
    // landed, and it stayed shut until they left the chat and came back.
    const requestKeyReconcile = jest.fn();
    const handler = applySenderKeyDelivered({ requestKeyReconcile });
    await handler(
      { conversation_id: "conv-1" },
      {} as never,
      { type: "sender-key.delivered" } as never,
    );
    expect(requestKeyReconcile).toHaveBeenCalledWith("conv-1", { immediate: true });
  });

  it("is listened for by the sync engine", () => {
    const registered: string[] = [];
    registerMessageApplyHandlers(
      { registerHandler: (type: string) => void registered.push(type) } as never,
      {} as never,
    );
    expect(registered).toContain("sender-key.delivered");
  });
});
