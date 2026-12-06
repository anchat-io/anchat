/**
 * A contact's roster, fetched from the party it is meant to be checked against — and what accepting a new one does to the sessions
 * this device holds with that contact's devices.
 *
 * A device dropped from a verified roster was removed by its account. Keeping
 * the session with it would keep sealing messages to a phone its owner threw
 * out, and keep believing what it writes.
 */
import { refreshPeerTrust } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { PEER_ROSTER_ADVANCED } from "@/data/crypto/v2/peerTrust";
import { hexOf } from "@/data/crypto/v2/glogWire";
import { rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { toBase64 } from "@/data/crypto/utils/encoding";
import {
  genesis,
  next,
  testAccount,
  testDevice,
  wireOf,
  type TestAccount,
  SERVER_NOW,
  SERVER_NOW_MS,
  serverClockAt,
} from "../helpers/rosterChain";

const PEER = "22222222-2222-4222-8222-222222222222";
const NOW = "2026-09-24T12:00:00.000Z";
const peer = testAccount(PEER, 3);
// Another key served under the peer's id: the substitution attack.
const stranger = testAccount(PEER, 4);

const android1 = testDevice(peer, "android-1", 0x31);
const androidOld = testDevice(peer, "android-old", 0x32);
const thief = testDevice(peer, "android-evil", 0x66);

// The peer's real chain: v1 genesis, v2 adds the old phone, v3 removes it.
const g = genesis(peer, android1);
const v2 = next(peer, g, { add: [androidOld], by: android1 });
const v3 = next(peer, v2, { remove: [androidOld.deviceId], by: android1 });
const CHAIN = [g, v2, v3];

/**
 * `held`: the links this device already accepted (the last one is stored,
 * the root and the revoked ids beside it), or null for a first contact.
 */
function harness(held: SignedRoster[] | null) {
  const heldHead = held ? held[held.length - 1] : null;
  const state = {
    anchor: held
      ? {
          account_public_key: toBase64(peer.identity.publicKey),
          server_now_ms: SERVER_NOW_MS,
          succession_version: 1,
          root_hash: toBase64(rosterLinkHash(held[0])) as string | null,
          recovery_pub: toBase64(peer.recovery.publicKey) as string | null,
        }
      : null,
    roster: heldHead
      ? {
          peer_user_id: PEER,
          roster_version: heldHead.rosterVersion,
          ...wireOf(heldHead),
          announced_version: heldHead.rosterVersion,
        }
      : null,
    revokedEver: new Set(held ? held.flatMap(l => l.revoked.map(r => r.deviceId)) : []),
    kept: [] as string[][],
    /** The account is in this device's vanish tombstone. */
    purged: false,
    /** What the refresh's transaction emitted, in order. */
    emitted: [] as Array<{ topic: string; payload?: unknown }>,
    /** The re-announce debts written in the refresh's commit (`group_log_recovery_owed`). */
    owed: [] as unknown[][],
  };
  let served: {
    links: SignedRoster[];
    key: TestAccount;
    succession: number;
    /** Serve the links as given, whatever version was asked after: a replay. */
    replay: boolean;
  } | null = null;
  const deps = {
    db: {
      runInTransaction: async <T>(fn: (tx: never) => Promise<T>) =>
        fn({
          emit: (topic: string, payload?: unknown) => void state.emitted.push({ topic, payload }),
          execute: async (sql: string, args: unknown[]) => {
            if (sql.includes("group_log_recovery_owed")) state.owed.push(args.slice(0, 2));
            return { rowsAffected: 1 };
          },
          get: async () => (state.purged ? { user_id: PEER } : null),
        } as never),
    },
    rpc: {
      // `roster.chain`: every served link after the version asked for.
      invoke: async (_op: string, req: { after_version: number }) => {
        const all = served!.links;
        const links = served!.replay ? all : all.filter(l => l.rosterVersion > req.after_version);
        return {
          links: links.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
          latest_version: all.length
            ? Math.max(...all.map(l => l.rosterVersion))
            : req.after_version,
          account_public_key: toBase64(served!.key.identity.publicKey),
          server_now_ms: SERVER_NOW_MS,
          succession_version: served!.succession,
        };
      },
    },
    peerTrust: {
      findAccountIdentity: async () => state.anchor,
      findRoster: async () => state.roster,
      pinAccountIdentity: async (row: NonNullable<typeof state.anchor>) => {
        state.anchor = { ...row };
      },
      pinChainRoot: async (_peer: string, root: string, recovery: string) => {
        if (state.anchor && !state.anchor.root_hash) {
          state.anchor = { ...state.anchor, root_hash: root, recovery_pub: recovery };
        }
      },
      acceptRoster: async (row: {
        roster_version: number;
        roster_blob: string;
        account_sig: string;
        cosig: string;
      }) => {
        state.roster = { ...row, peer_user_id: PEER, announced_version: row.roster_version };
        return true;
      },
    },
    clock: serverClockAt(SERVER_NOW),
    revokedIds: {
      list: async () => new Set(state.revokedEver),
      addAll: async (_peer: string, ids: Iterable<string>) => {
        for (const id of ids) state.revokedEver.add(id);
      },
    },
    sessions: {
      deleteForPeerExcept: async (_peer: string, keep: readonly string[]) => {
        state.kept.push([...keep]);
        return 1;
      },
    },
  };
  return {
    state,
    serve: (links: SignedRoster[], key = peer, succession = 1) => {
      served = { links, key, succession, replay: false };
    },
    replay: (links: SignedRoster[]) => {
      served = { links, key: peer, succession: 1, replay: true };
    },
    run: (nowIso = NOW) => refreshPeerTrust({ peerUserId: PEER, nowIso }, deps as never),
  };
}

describe("A full recovery is named when the roster advances", () => {
  const recovered = testDevice(peer, "android-new", 0x41);
  // Every device lost; the 6 words admit a new one: a link authorized by the recovery key.
  const v4 = next(peer, v3, { remove: [android1.deviceId], add: [recovered], by: "recovery" });

  it("names the newest recovery link of the accepted links, so a co-member re-announces", async () => {
    const h = harness(CHAIN);
    h.serve([...CHAIN, v4]);
    expect((await h.run()).roster).toBe("accepted");
    // MUTATION: the payload without `recoveryLink` — a member back from a full loss whose
    // index entry never landed is never told of its group again.
    expect(h.state.emitted).toContainEqual({
      topic: PEER_ROSTER_ADVANCED,
      payload: expect.objectContaining({ userId: PEER, recoveryLink: hexOf(rosterLinkHash(v4)) }),
    });
    // The debt is written in the commit that accepted the roster, so it outlives the event.
    expect(h.state.owed).toEqual([[PEER, hexOf(rosterLinkHash(v4))]]);
  });

  it("a first sight walks the whole chain: an old recovery in it is no news", async () => {
    const h = harness(null);
    h.serve([...CHAIN, v4]);
    expect((await h.run()).roster).toBe("accepted");
    // MUTATION: the whole walk read — a recovery long ago spends a pool door per shared group.
    const advanced = h.state.emitted.find(e => e.topic === PEER_ROSTER_ADVANCED);
    expect(advanced?.payload).toMatchObject({ userId: PEER });
    expect(advanced?.payload).not.toHaveProperty("recoveryLink");
    expect(h.state.owed).toEqual([]);
  });

  it("an advance by a device names no recovery", async () => {
    const h = harness([g, v2]);
    h.serve(CHAIN);
    await h.run();
    const advanced = h.state.emitted.find(e => e.topic === PEER_ROSTER_ADVANCED);
    expect(advanced?.payload).toMatchObject({ userId: PEER });
    expect(advanced?.payload).not.toHaveProperty("recoveryLink");
  });
});

describe("refreshPeerTrust", () => {
  it("drops the sessions of a device the accepted roster no longer lists", async () => {
    const h = harness([g, v2]);
    h.serve(CHAIN);

    const result = await h.run();

    expect(result.roster).toBe("accepted");
    expect(h.state.kept).toEqual([["android-1"]]);
    expect(result.droppedSessions).toBe(1);
    // The id is remembered as revoked beyond the roster that says so.
    expect([...h.state.revokedEver]).toEqual([androidOld.deviceId]);
  });

  it("touches no session when the roster did not change", async () => {
    const h = harness(CHAIN);
    h.serve(CHAIN);

    expect((await h.run()).roster).toBe("unchanged");
    expect(h.state.kept).toEqual([]);
  });

  it("touches no session when the roster is rolled back", async () => {
    // A rolled-back roster is the gateway suppressing a change; acting on it
    // would let the gateway choose which of a contact's phones we talk to.
    const h = harness(CHAIN);
    h.replay([v2]);

    const result = await h.run();
    expect(result.roster).toBe("rolled-back");
    expect(h.state.kept).toEqual([]);
    expect(h.state.roster?.roster_version).toBe(3);
  });

  it("stores nothing and touches no session when the anchor was substituted", async () => {
    const h = harness([g, v2]);
    h.serve([genesis(stranger, thief)], stranger);

    const result = await h.run();
    expect(result.anchor).toBe("substituted");
    expect(h.state.kept).toEqual([]);
    expect(h.state.roster?.roster_version).toBe(2);
  });

  it("refuses a different key however high the succession number it is served with", async () => {
    // A bigger `succession_version` beside a new key was
    // taken as an identity change — pin moved, verification deleted — with
    // nothing proving the old key agreed. The number is the gateway's to write.
    const h = harness([g, v2]);
    h.serve([genesis(stranger, thief)], stranger, 99);

    const result = await h.run();
    expect(result.anchor).toBe("substituted");
    expect(h.state.kept).toEqual([]);
    expect(h.state.roster?.roster_version).toBe(2);
    expect(h.state.anchor?.account_public_key).toBe(toBase64(peer.identity.publicKey));
  });

  it("pins nothing for an account this device recorded as vanished", async () => {
    // A vanish is the gateway's word, and the purge
    // removes the pin. A contact searched for and messaged afterwards was then
    // pinned at first sight — whatever key the gateway chose.
    const h = harness(null);
    h.state.purged = true;
    h.serve([genesis(stranger, thief)], stranger);

    const result = await h.run();
    expect(result.anchor).toBe("purged");
    expect(h.state.anchor).toBeNull();
    expect(h.state.roster).toBeNull();
  });

  it("refuses a device added by a link no device of the peer co-signed", async () => {
    // The seed-holder's move: v4 carries a genuine I_acct signature and
    // the thief's own co-signature. Accepting it would seal to the thief.
    const h = harness(CHAIN);
    h.serve([...CHAIN, next(peer, v3, { add: [thief], by: thief })]);

    const result = await h.run();
    expect(result).toMatchObject({
      roster: "refused",
      refusal: "cosigner-not-active",
      rosterVersion: 3,
    });
    expect(h.state.roster?.roster_version).toBe(3);
    expect(h.state.kept).toEqual([]);
  });

  it("keeps the genuine links before a refused one, and still reports the refusal", async () => {
    const h = harness([g, v2]);
    h.serve([...CHAIN, next(peer, v3, { add: [thief], by: thief })]);

    const result = await h.run();
    expect(result).toMatchObject({
      roster: "refused",
      refusal: "cosigner-not-active",
      rosterVersion: 3,
    });
    expect(h.state.roster?.roster_version).toBe(3);
    expect(h.state.kept).toEqual([["android-1"]]);
  });

  it("walks a first contact from genesis and pins its root and recovery key", async () => {
    const h = harness(null);
    h.serve(CHAIN);

    const result = await h.run();
    expect(result).toMatchObject({ anchor: "pinned", roster: "accepted", rosterVersion: 3 });
    expect(h.state.anchor).toMatchObject({
      account_public_key: toBase64(peer.identity.publicKey),
      root_hash: toBase64(rosterLinkHash(g)),
      recovery_pub: toBase64(peer.recovery.publicKey),
    });
    expect([...h.state.revokedEver]).toEqual([androidOld.deviceId]);
  });

  it("refuses a different genesis for a peer whose root is pinned", async () => {
    // The stored roster is gone but the pin is not: a gateway holding the seed
    // must not get a fresh history accepted as a first sight.
    const h = harness(CHAIN);
    h.state.roster = null;
    h.serve([genesis(peer, thief)]);

    const result = await h.run();
    expect(result).toMatchObject({
      anchor: "matched",
      roster: "refused",
      refusal: "root-substituted",
    });
    expect(h.state.roster).toBeNull();
  });

  it("warns when the newest roster it holds is past its expiry", async () => {
    // A stall is what a withheld revocation looks like from outside.
    const h = harness(CHAIN);
    h.serve(CHAIN);

    expect((await h.run("2026-10-26T00:00:00.000Z")).stalled).toBe(true);
    expect((await h.run()).stalled).toBeUndefined();
  });

  it("does not report a pin it never wrote when the first chain it sees is refused", async () => {
    // First contact, and the gateway serves a genesis whose co-signature is not
    // its device's. Nothing is stored — correctly — but the verdict must not
    // say "pinned" ("First sight — pinned now") for a pin that does not exist:
    // the log line is how a human learns what happened to this contact, and
    // "pinned + refused" reads as "we trust this key, the roster was odd".
    const h = harness(null);
    const forged = { ...g, cosig: next(peer, g, { by: android1 }).cosig };
    h.serve([forged]);

    const result = await h.run();
    expect(result.roster).toBe("refused");
    expect(h.state.anchor).toBeNull();
    expect(result.anchor).not.toBe("pinned");
  });
});
