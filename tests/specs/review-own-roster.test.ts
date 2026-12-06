/**
 * Comparing this account's roster against what this device last saw.
 *
 * This ran only at launch until the account topic began announcing roster
 * changes live. Moving it out of the boot path is what lets a device that
 * joined thirty seconds ago be questioned now rather than at the next launch,
 * and it introduced the one hazard worth pinning down in tests: the write
 * emits, the emit is what the live caller listens for, so a write that happens
 * unconditionally calls itself forever.
 *
 * The roster is a chain and this review walks it from the head it
 * recorded, through the real `refreshOwnRoster`. Every roster here is
 * a real signed chain served by a fake `roster.chain`, so a test that passes
 * passes on links the chain rule actually accepted — or refused.
 */

import {
  OWN_PRIMARY_MOVED,
  reviewOwnRoster,
} from "@/core/use-cases/deviceIdentity/reviewOwnRoster";
import {
  OWN_ROSTER_LOST_DEVICE,
  OWN_ROSTER_RECORDED,
  ownRosterTopic,
} from "@/data/crypto/v2/ownRosterDiff";
import { recordedPrimaryDeviceId } from "@/core/use-cases/deviceIdentity/ownDeviceFacts";
import { describePrimaryMove } from "@/features/settings/services/ownDeviceText";
import { rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import type { OwnRosterSeenRow } from "@/data/repositories/OwnRosterRepository";
import {
  genesis,
  next,
  testAccount,
  testDevice,
  wireOf,
  type TestDevice,
  SERVER_NOW_MS,
  serverClockAt,
  renewed,
} from "../helpers/rosterChain";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x07);
const USER = alice.userId;
const self = testDevice(alice, "ios-SELF", 0x51);
const other = testDevice(alice, "android-OTHER", 0x52);
const ghost = testDevice(alice, "ios-GHOST", 0x53);
const thief = testDevice(alice, "android-THIEF", 0x66);
const SELF = self.deviceId;
const OTHER = other.deviceId;
const NOW = "2026-09-04T10:00:00.000Z";
/** When `next` revokes a device. */
const REVOKED_AT = "2026-09-25T12:00:00.000Z";

/** This device recorded `link` of the chain rooted at `root`. */
function seenAt(
  link: SignedRoster,
  root: SignedRoster,
  over: Partial<OwnRosterSeenRow> = {},
): OwnRosterSeenRow {
  return {
    user_id: USER,
    roster_version: link.rosterVersion,
    device_ids: link.devices
      .map(d => d.deviceId)
      .sort()
      .join(","),
    seen_at: "2026-09-03T10:00:00.000Z",
    pending_device_ids: "",
    self_revoked_at: null,
    self_displaced_at: null,
    contested_device_ids: "",
    account_vanished_at: null,
    ...wireOf(link),
    root_hash: toBase64(rosterLinkHash(root)),
    ...over,
  };
}

/**
 * `ownKeys` is the device whose credential THIS device recorded with its keys —
 * `self` unless a test puts another key in the slot this device thinks is its.
 */
function harness(
  seen: OwnRosterSeenRow | null,
  served: SignedRoster[] = [],
  ownKeys: TestDevice = self,
  /** What the server's clock says when it answers. */
  serverNowMs: number = SERVER_NOW_MS,
) {
  const emitted: string[] = [];
  /** Statements the review ran itself (the wallet ledger's clear). */
  const executed: string[] = [];
  const owed: Array<{ groups: string[]; after: number }> = [];
  const kept: string[][] = [];
  const revokedEver = new Set<string>();
  /** Why each device left, as the review recorded it (migration 0107). */
  const departed: Array<{ deviceId: string; kind: string }> = [];
  /** The keys each was listed under in the link before (migration 0159), by device id. */
  const departedKeys = new Map<string, string>();
  for (const l of served) {
    if (seen && l.rosterVersion <= seen.roster_version) {
      for (const r of l.revoked) revokedEver.add(r.deviceId);
    }
  }
  let stored = seen;
  let links = served;
  let replay = false;
  const invoke = jest.fn(async (_op: string, req: { after_version: number }) => {
    const page = replay ? links : links.filter(l => l.rosterVersion > req.after_version);
    return {
      links: page.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
      latest_version: links.length
        ? Math.max(...links.map(l => l.rosterVersion))
        : req.after_version,
      account_public_key: toBase64(alice.identity.publicKey),
      server_now_ms: serverNowMs,
      succession_version: 1,
    };
  });
  return {
    emitted,
    executed,
    /** Re-keys this device came to owe. */
    owed,
    departed,
    departedKeys,
    /** The device lists sessions were kept for — every other one was dropped. */
    kept,
    invoke,
    get stored() {
      return stored;
    },
    serve(page: SignedRoster[], asReplay = false) {
      links = page;
      replay = asReplay;
    },
    deps: {
      db: {
        runInTransaction: async <T>(fn: (tx: never) => Promise<T>) =>
          fn({
            emit: (t: string) => emitted.push(t),
            execute: async (sql: string) => {
              executed.push(sql);
            },
          } as never),
      },
      ownRoster: {
        find: async () => stored,
        record: async (row: OwnRosterSeenRow) => {
          stored = { ...row, root_hash: stored?.root_hash ?? row.root_hash };
          return true;
        },
        markSelfRevoked: async (_u: string, at: string) => {
          stored = { ...(stored as OwnRosterSeenRow), self_revoked_at: at };
        },
        contestDevice: async (_u: string, id: string) => {
          const cur = stored as OwnRosterSeenRow;
          const add = (csv: string) =>
            [...new Set([...csv.split(",").filter(Boolean), id])].sort().join(",");
          stored = {
            ...cur,
            contested_device_ids: add(cur.contested_device_ids),
            pending_device_ids: add(cur.pending_device_ids),
          };
        },
        acknowledgeDevice: async (_u: string, id: string) => {
          const cur = stored as OwnRosterSeenRow;
          stored = {
            ...cur,
            pending_device_ids: cur.pending_device_ids
              .split(",")
              .filter(x => x && x !== id)
              .join(","),
          };
        },
        markSelfLapsed: async (_u: string, at: string) => {
          stored = {
            ...(stored as OwnRosterSeenRow),
            self_lapsed_at: stored?.self_lapsed_at ?? at,
          };
        },
        markSelfDisplaced: async (_u: string, at: string) => {
          stored = {
            ...(stored as OwnRosterSeenRow),
            self_displaced_at: stored?.self_displaced_at ?? at,
          };
        },
      },
      rpc: { invoke },
      revokedIds: {
        list: async () => new Set(revokedEver),
        addAll: async (_u: string, ids: Iterable<string>) => {
          for (const id of ids) revokedEver.add(id);
        },
        recordDepartures: async (
          _u: string,
          ds: ReadonlyArray<{ deviceId: string; kind: string; keysHash: Uint8Array }>,
        ) => {
          for (const d of ds) {
            departed.push({ deviceId: d.deviceId, kind: d.kind });
            departedKeys.set(d.deviceId, toBase64(d.keysHash));
          }
        },
      },
      sessions: {
        deleteForPeerExcept: async (_user: string, keep: readonly string[]) => {
          kept.push([...keep]);
          return 0;
        },
      },
      ownCredential: {
        find: async (deviceId: string) =>
          deviceId === SELF
            ? {
                device_id: SELF,
                user_id: USER,
                credential: toBase64(
                  encodeCredential(signDeviceCredential(ownKeys.credential, alice.identity)),
                ),
                recorded_at: ownKeys.credential.createdAt,
              }
            : null,
        adoptRenewal: async () => true,
      },
      clock: serverClockAt(new Date(serverNowMs).toISOString()),
      signRenewal: async (fields: Parameters<typeof signDeviceCredential>[0]) =>
        signDeviceCredential(fields, alice.identity),
      rekeyOwed: {
        owe: async (groups: readonly string[], _reason: string, after: number) => {
          owed.push({ groups: [...groups], after });
        },
      },
      activeGroupIds: async () => ["group-1"],
    } as unknown as Parameters<typeof reviewOwnRoster>[1],
  };
}

const input = {
  userId: USER,
  deviceId: SELF,
  accountPublicKey: alice.identity.publicKey,
  nowIso: NOW,
};

// The shapes most tests start from.
const g = genesis(alice, self);
const withOther = next(alice, g, { add: [other], by: self });

describe("reviewOwnRoster", () => {
  it("reports a device that appeared and records it as outstanding", async () => {
    // Added by a link this device did not co-sign — here the recovery key's,
    // which is what a completed recovery looks like from a device it kept.
    const recovered = next(alice, g, { add: [other], by: "recovery" });
    const h = harness(seenAt(g, g), [g, recovered]);

    const { added } = await reviewOwnRoster(input, h.deps);

    expect(added).toEqual([OTHER]);
    expect(h.stored?.pending_device_ids).toBe(OTHER);
    // A recovery also makes its device the primary, and that move
    // was not this phone's: the owner is told of both.
    expect(h.emitted).toEqual([OWN_ROSTER_RECORDED, OWN_PRIMARY_MOVED, ownRosterTopic(USER)]);
  });

  it("does not ask about a device this device approved itself", async () => {
    // The approving device co-signed the link that lists it: asking "was this
    // you?" there asks the one device that already answered. The roster is
    // still recorded — only the question is not.
    const h = harness(seenAt(g, g), [g, withOther]);

    const { added } = await reviewOwnRoster(input, h.deps);

    expect(added).toEqual([]);
    expect(h.stored?.pending_device_ids).toBe("");
    expect(h.stored?.device_ids).toBe([OTHER, SELF].sort().join(","));
  });

  it("asks about a device another of our devices added", async () => {
    const gOther = genesis(alice, other);
    const withSelf = next(alice, gOther, { add: [self], by: other });
    const withGhost = next(alice, withSelf, { add: [ghost], by: other });
    const h = harness(seenAt(withSelf, gOther), [gOther, withSelf, withGhost]);

    const { added } = await reviewOwnRoster(input, h.deps);

    expect(added).toEqual([ghost.deviceId]);
    expect(h.stored?.pending_device_ids).toBe(ghost.deviceId);
  });

  it("finds itself displaced when its id is listed under a key that is not its own", async () => {
    // The approver listed SELF's id under a key of its own, and a link
    // co-signed from that slot adds THIEF. The id is
    // not this device's slot any more: it records that and stops — it neither
    // vouches for THIEF (the slot's co-signature is not its key) nor answers
    // for anything on the account.
    const impostor = testDevice(alice, SELF, 0x77);
    const gOther = genesis(alice, other);
    const withImpostor = next(alice, gOther, { add: [impostor], by: other });
    const withThief = next(alice, withImpostor, { add: [thief], by: impostor });
    const h = harness(seenAt(withImpostor, gOther), [gOther, withImpostor, withThief]);

    const { verdict, added } = await reviewOwnRoster(input, h.deps);

    expect(verdict).toEqual({ kind: "displaced", rosterVersion: 3 });
    expect(added).toEqual([]);
    expect(h.stored?.self_displaced_at).toBe(NOW);
    expect(h.stored?.pending_device_ids).toBe("");
    expect(h.emitted).not.toContain("own_device_registered");
  });

  it("records a displacement even when the walk accepts nothing new", async () => {
    const impostor = testDevice(alice, SELF, 0x77);
    const gOther = genesis(alice, other);
    const withImpostor = next(alice, gOther, { add: [impostor], by: other });
    const h = harness(seenAt(withImpostor, gOther), [gOther, withImpostor]);

    const { verdict } = await reviewOwnRoster(input, h.deps);

    expect(verdict.kind).toBe("displaced");
    expect(h.stored?.self_displaced_at).toBe(NOW);
    expect(h.emitted).toEqual([ownRosterTopic(USER)]);
  });

  it("keeps a contested device until the roster stops listing it", async () => {
    const gone = next(alice, withOther, { remove: [OTHER], by: self });
    const h = harness(seenAt(withOther, g, { contested_device_ids: OTHER }), [g, withOther, gone]);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.contested_device_ids).toBe("");
  });

  it("records nothing from a link that puts another key under this device's id", async () => {
    // The two-link rebind the security review described: another device
    // relists SELF under a key of its own, then co-signs from that slot. The
    // chain rule refuses the first link, so the second is never reached.
    const impostor = testDevice(alice, SELF, 0x77);
    const rekeyed = next(alice, withOther, { rekey: [impostor], by: other });
    const withThief = next(alice, rekeyed, { add: [thief], by: impostor });
    const h = harness(seenAt(withOther, g), [g, withOther, rekeyed, withThief]);

    const { verdict } = await reviewOwnRoster(input, h.deps);

    expect(verdict).toMatchObject({ kind: "refused", reason: "credential-replaced" });
    expect(h.stored?.device_ids).toBe([OTHER, SELF].sort().join(","));
  });

  it("does not ask about a device this device approved that another then removed", async () => {
    // Approved here, removed by the recovery key before this device reviewed:
    // never listed in either roster it compares, so only the came-and-went
    // path sees it — and the owner already answered for it by approving it.
    const came = next(alice, withOther, { add: [ghost], by: self });
    // Removed by another of our devices — never by this one. (A recovery link
    // always adds the recovering device and makes it primary.)
    const went = next(alice, came, { remove: [ghost.deviceId], by: other });
    const h = harness(seenAt(withOther, g), [g, withOther, came, went]);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.pending_device_ids).toBe("");
  });

  it("takes who added a device only from links the walk accepted", async () => {
    // A second, different link at the version the walk reached stops it as
    // equivocation. It names this device as the co-signer of the link listing
    // GHOST; the walk never accepted it, so it must not answer for GHOST.
    const came = next(alice, withOther, { add: [ghost], by: "recovery" });
    // Removed by another of our devices — never by this one. (A recovery link
    // always adds the recovering device and makes it primary.)
    const went = next(alice, came, { remove: [ghost.deviceId], by: other });
    const otherHistory = next(alice, came, { by: self, expiresAt: "2026-10-24T00:00:00.000Z" });
    const h = harness(seenAt(withOther, g), [g, withOther, came, went, otherHistory]);

    const { verdict } = await reviewOwnRoster(input, h.deps);

    expect(verdict).toMatchObject({ kind: "equivocation" });
    expect(h.stored?.pending_device_ids).toBe(ghost.deviceId);
  });

  it("walks from one read, and writes from what is recorded at the write", async () => {
    // Two different reads on purpose. The walk and its diff start from ONE
    // baseline. What is outstanding is read again inside the write: a review that recorded the same head meanwhile
    // has already asked about GHOST, and this one must neither ask again nor
    // undo that record.
    const came = next(alice, withOther, { add: [ghost], by: "recovery" });
    const h = harness(seenAt(withOther, g), [g, withOther, came]);
    const recordedMeanwhile = seenAt(came, g, {
      pending_device_ids: ghost.deviceId,
      seen_at: "2026-09-03T11:00:00.000Z",
    });
    let reads = 0;
    const deps = {
      ...h.deps,
      ownRoster: {
        ...h.deps.ownRoster,
        find: async () => (++reads === 1 ? seenAt(withOther, g) : recordedMeanwhile),
      },
    } as unknown as typeof h.deps;

    const { added } = await reviewOwnRoster(input, deps);

    expect(reads).toBe(2);
    expect(added).toEqual([]);
    expect(h.stored?.pending_device_ids).toBe(ghost.deviceId);
  });

  it("keeps a contest recorded while it was fetching", async () => {
    // An approval refused by key records a contest between this review's read
    // and its write. Writing from the stale read wiped it, and "That was me"
    // came back for a key the owner never confirmed.
    const impostor = testDevice(alice, "android-D", 0x7a);
    const listedByOther = next(alice, withOther, { add: [impostor], by: other });
    const h = harness(seenAt(withOther, g), [g, withOther, listedByOther]);
    const invoke = h.deps.rpc.invoke as unknown as (...a: unknown[]) => Promise<unknown>;
    (h.deps.rpc as { invoke: unknown }).invoke = async (...a: unknown[]) => {
      const answer = await invoke(...a);
      // The contest lands while the chain is in flight.
      await h.deps.ownRoster.contestDevice(USER, impostor.deviceId, {} as never);
      return answer;
    };

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.contested_device_ids).toBe(impostor.deviceId);
    expect(h.stored?.pending_device_ids).toContain(impostor.deviceId);
  });

  it("does not bring back an answer given while it was fetching", async () => {
    const h = harness(seenAt(withOther, g, { pending_device_ids: OTHER }), [g, withOther]);
    const gone = next(alice, withOther, { by: other, expiresAt: "2026-10-24T00:00:00.000Z" });
    h.serve([gone]);
    const invoke = h.deps.rpc.invoke as unknown as (...a: unknown[]) => Promise<unknown>;
    (h.deps.rpc as { invoke: unknown }).invoke = async (...a: unknown[]) => {
      const answer = await invoke(...a);
      // "That was me", answered while the chain is in flight.
      await h.deps.ownRoster.acknowledgeDevice(USER, OTHER, {} as never);
      return answer;
    };

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.pending_device_ids).toBe("");
  });

  it("keeps asking about a device that was removed by something other than this device", async () => {
    // Whoever holds the recovery phrase can add a device, read what it is
    // sent, and remove it before the owner looks. Dropping it
    // here would let them switch the warning off. Only this device removing it
    // answers for it — once that removal lands (below).
    // Removed by itself, not by this device. (A recovery link always adds the
    // recovering device and makes it primary, so it cannot be the
    // remover here.)
    const gone = next(alice, withOther, { remove: [OTHER], by: other });
    const h = harness(seenAt(withOther, g, { pending_device_ids: OTHER }), [g, withOther, gone]);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.pending_device_ids).toBe(OTHER);
    expect(h.stored?.device_ids).toBe(SELF);
  });

  it("settles a device when THIS device's removal of it lands", async () => {
    // Not when it was queued: a removal that then failed would have left no
    // warning behind. The link that removes it, co-signed under this device's
    // own key, is the answer.
    const gone = next(alice, withOther, { remove: [OTHER], by: self });
    const h = harness(seenAt(withOther, g, { pending_device_ids: OTHER }), [g, withOther, gone]);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.pending_device_ids).toBe("");
    expect(h.stored?.device_ids).toBe(SELF);
  });

  it("asks about a device that joined and was removed between two reviews", async () => {
    // Never listed in either roster, so the listed-device diff cannot see it;
    // the signed revoked set can.
    const came = next(alice, withOther, { add: [ghost], by: other });
    const went = next(alice, came, { remove: [ghost.deviceId], by: other });
    const h = harness(seenAt(withOther, g), [g, withOther, came, went]);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.pending_device_ids).toBe(ghost.deviceId);
  });

  it("does not write or emit when nothing moved, so the live caller cannot loop", async () => {
    // The hazard in one test. This use case runs on the emit its own write
    // produces; a write here would trigger another review, and another.
    const h = harness(seenAt(withOther, g, { pending_device_ids: OTHER }), [g, withOther]);

    await reviewOwnRoster(input, h.deps);

    expect(h.emitted).toEqual([]);
  });

  it("keeps the signed link itself, and the root it pins", async () => {
    // The list of ids answers "did a device appear?"; addressing a sibling
    // needs the signed roster its credential is checked against, and
    // extending the chain needs its co-signature and H(genesis).
    const h = harness(null, [g, withOther]);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored).toMatchObject({
      ...wireOf(withOther),
      root_hash: toBase64(rosterLinkHash(g)),
    });
  });

  it("completes a row that carries no chain once, and is quiet on the next pass", async () => {
    // `markSelfRevoked` can leave a row with no link and no root. The walk
    // starts from genesis, the row is completed — and the second pass must
    // not write again, because the live caller runs on this emit.
    const h = harness(
      {
        ...seenAt(withOther, g),
        roster_blob: null,
        account_sig: null,
        cosig: null,
        root_hash: null,
      },
      [g, withOther],
    );

    const { added } = await reviewOwnRoster(input, h.deps);
    expect(added).toEqual([]);
    expect(h.stored).toMatchObject({
      ...wireOf(withOther),
      root_hash: toBase64(rosterLinkHash(g)),
    });

    h.emitted.length = 0;
    await reviewOwnRoster(input, h.deps);
    expect(h.emitted).toEqual([]);
  });

  it("drops sessions with our own devices the roster no longer lists", async () => {
    // A removed phone must not keep receiving what this one says.
    const gone = next(alice, withOther, { remove: [OTHER], by: self });
    const h = harness(seenAt(withOther, g), [g, withOther, gone]);

    await reviewOwnRoster(input, h.deps);

    expect(h.kept).toEqual([[SELF]]);
  });

  it("asks for the chain after the version it last accepted", async () => {
    const h = harness(seenAt(withOther, g), [g, withOther]);

    await reviewOwnRoster(input, h.deps);

    expect(h.invoke.mock.calls[0][1]).toMatchObject({ after_version: 2 });
  });

  it("records nothing from an older link replayed at it", async () => {
    // The rollback guard: a gateway replaying an older roster would otherwise
    // quietly drop a sibling from every send.
    const h = harness(seenAt(withOther, g), [g, withOther]);
    h.serve([g], true);

    const { verdict } = await reviewOwnRoster(input, h.deps);

    expect(verdict).toEqual({ kind: "rolled-back", rosterVersion: 1, recordedVersion: 2 });
    expect(h.stored?.roster_version).toBe(2);
    expect(h.emitted).toEqual([]);
  });

  it("records nothing from a link a seed holder co-signed with its own device", async () => {
    // The seed-holder attack on our OWN view: I_acct is genuine, the co-signer
    // is not a device of the chain. Recording it would give the thief our
    // self-copies and our sender keys.
    const forged = next(alice, withOther, { add: [thief], by: thief });
    const h = harness(seenAt(withOther, g), [g, withOther, forged]);

    const { verdict, added } = await reviewOwnRoster(input, h.deps);

    expect(verdict).toEqual({ kind: "refused", rosterVersion: 3, reason: "cosigner-not-active" });
    expect(added).toEqual([]);
    expect(h.stored?.roster_version).toBe(2);
    expect(h.emitted).toEqual([]);
  });

  it("treats a first sighting as a baseline, not as an addition", async () => {
    // A device that has just been set up sees the whole account for the first
    // time. Warning about every one of them is how a warning becomes wallpaper.
    const h = harness(null, [g, withOther]);

    const { added } = await reviewOwnRoster(input, h.deps);

    expect(added).toEqual([]);
    expect(h.stored?.pending_device_ids).toBe("");
  });

  // The profile key is taken back by every device that sees the account lose one —
  // not only by the device that sent the removal (on a Forget, the one being erased).
  it("a head that lists fewer of the account's devices says a device was lost — whoever removed it", async () => {
    for (const by of [self, other]) {
      const without = next(alice, withOther, { remove: [OTHER], by });
      const h = harness(seenAt(withOther, g), [g, withOther, without]);
      await reviewOwnRoster(input, h.deps);
      // MUTATION: the emit removed (or gated on this device having signed the removal) — a
      // sibling of a Forgotten device never rotates the profile key.
      expect(h.emitted).toContain(OWN_ROSTER_LOST_DEVICE);
    }
  });

  it("an addition, the first sighting and this device's own removal say no device was lost", async () => {
    const added = harness(seenAt(g, g), [g, withOther]);
    await reviewOwnRoster(input, added.deps);
    expect(added.emitted).not.toContain(OWN_ROSTER_LOST_DEVICE);
    const first = harness(null, [g, withOther]);
    await reviewOwnRoster(input, first.deps);
    expect(first.emitted).not.toContain(OWN_ROSTER_LOST_DEVICE);
    const out = next(alice, withOther, { remove: [SELF], by: other });
    const removed = harness(seenAt(withOther, g), [g, withOther, out]);
    await reviewOwnRoster(input, removed.deps);
    expect(removed.emitted).not.toContain(OWN_ROSTER_LOST_DEVICE);
  });

  it("announces this device's registration when an approval first lists it", async () => {
    // A device waiting for approval becomes a device of its account
    // the moment a verified link lists it; sync, the outbox and push wait on
    // this emit.
    const gOther = genesis(alice, other);
    const approved = next(alice, gOther, { add: [self], by: other });
    const h = harness(seenAt(gOther, gOther), [gOther, approved]);

    await reviewOwnRoster(input, h.deps);

    expect(h.emitted).toContain("own_device_registered");
  });

  it("records its own removal and looks for nothing else", async () => {
    const out = next(alice, withOther, { remove: [SELF], by: other });
    const h = harness(seenAt(withOther, g), [g, withOther, out]);

    const { added } = await reviewOwnRoster(input, h.deps);

    // Asking "was this you?" about an account that has thrown this device out
    // is a question it can no longer answer.
    expect(added).toEqual([]);
    expect(h.stored?.self_revoked_at).toBe(REVOKED_AT);
    expect(h.stored?.pending_device_ids).toBe("");
    expect(h.emitted).toEqual([OWN_ROSTER_RECORDED, ownRosterTopic(USER)]);
  });

  it("records its removal when a roster that listed it drops it outside the revoked set", async () => {
    // "Clear from Removed" drops the revoked entry. The device
    // then finds itself merely missing — and wrote on as though nothing had
    // happened, while every peer read it as removed.
    const out = next(alice, withOther, { remove: [SELF], by: other });
    const cleared = next(alice, out, { clear: [SELF], by: other });
    const h = harness(seenAt(withOther, g), [g, withOther, out, cleared]);

    await reviewOwnRoster(input, h.deps);

    // At the date the removing link signed — carried by the walk — not this
    // phone's clock when it happened to look.
    // MUTATION: falling back to `nowIso` records NOW here.
    expect(h.stored?.self_revoked_at).toBe(out.issuedAt);
    expect(h.emitted).toEqual([OWN_ROSTER_RECORDED, ownRosterTopic(USER)]);
  });

  it("is removed when the walk carried its renewal before the removal — judged by the renewed window", async () => {
    // This phone renewed (to 2027-01-30) and never reviewed since; it was then
    // removed on 2027-01-01 — after its OLD window, inside the renewed one. A
    // removal, and the owner must be told so.
    // MUTATION: judging by the credential it still presents reads "lapsed".
    const laterOther = testDevice(alice, OTHER, 0x54, "2026-11-01T00:00:00.000Z");
    const both = next(alice, g, {
      add: [laterOther],
      by: self,
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const renewal = renewed(self, "2026-11-01T00:00:00.000Z");
    const selfRenewed = next(alice, both, {
      renew: renewal,
      by: self,
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const at = "2027-01-01T00:00:00.000Z";
    const out = next(alice, selfRenewed, { remove: [SELF], by: laterOther, issuedAt: at });
    const h = harness(seenAt(both, g), [g, both, selfRenewed, out], self, Date.parse(at));
    await reviewOwnRoster(input, h.deps);
    expect(h.stored?.self_revoked_at).toBe(at);
    expect(h.stored?.self_lapsed_at ?? null).toBeNull();

    // A later walk no longer holds the removing link, and this phone still
    // presents its old window: the removal is carried, never judged again.
    // MUTATION: re-deriving from the presented credential records it lapsed.
    const later = next(alice, out, { by: laterOther, issuedAt: "2027-01-01T00:01:00.000Z" });
    h.serve([g, both, selfRenewed, out, later]);
    await reviewOwnRoster(input, h.deps);
    expect(h.stored?.roster_version).toBe(5); // the main path, not the early one
    expect(h.stored?.self_revoked_at).toBe(at);
    expect(h.stored?.self_lapsed_at ?? null).toBeNull();
  });

  it("is lapsed, not removed, when a removal cleared before it looked came after its window", async () => {
    // Judged from the walk: the signed `revoked_at` against the window the
    // link before listed — never this phone's clock.
    const laterOther = testDevice(alice, OTHER, 0x53, "2026-11-01T00:00:00.000Z");
    const both = next(alice, g, {
      add: [laterOther],
      by: self,
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const at = "2027-01-01T00:00:00.000Z";
    const out = next(alice, both, { remove: [SELF], by: laterOther, issuedAt: at });
    const cleared = next(alice, out, { clear: [SELF], by: laterOther });
    const h = harness(seenAt(both, g), [g, both, out, cleared], self, Date.parse(at));
    await reviewOwnRoster(input, h.deps);
    expect(h.stored?.self_lapsed_at).toBe(at);
    expect(h.stored?.self_revoked_at).toBeNull();
  });

  it("does not take a different link at the SAME version for a removal", async () => {
    // Two of our devices signing version N at once, one
    // never stored — a gateway serving that loser must not switch this device
    // off. Under the chain it is equivocation, and nothing is learnt from it.
    const loser = next(alice, withOther, { remove: [SELF], by: other });
    const winner = next(alice, withOther, { by: self, expiresAt: "2026-10-24T00:00:00.000Z" });
    const h = harness(seenAt(winner, g), [g, withOther, winner]);
    h.serve([loser], true);

    const { verdict } = await reviewOwnRoster(input, h.deps);

    expect(verdict).toEqual({ kind: "equivocation", rosterVersion: 3 });
    expect(h.stored?.self_revoked_at).toBeNull();
  });

  it("does not take a new device's own missing entry for a removal", async () => {
    // Never listed yet: its approval is still on its way.
    const gOther = genesis(alice, other);
    const refreshed = next(alice, gOther, { by: other, expiresAt: "2026-10-24T00:00:00.000Z" });
    const h = harness(seenAt(gOther, gOther), [gOther, refreshed]);

    const { verdict } = await reviewOwnRoster(input, h.deps);

    expect(verdict).toEqual({ kind: "missing", rosterVersion: 2 });
    expect(h.stored?.self_revoked_at).toBeNull();
  });

  it("does not forget a removal it knows about when a later roster merely does not name it", async () => {
    // Removed, then the revoked entry cleared — the next review
    // found the device merely missing and wrote its removal away, and it went
    // back to sealing messages nobody could open.
    const out = next(alice, withOther, { remove: [SELF], by: other });
    const cleared = next(alice, out, { clear: [SELF], by: other });
    const h = harness(seenAt(out, g, { self_revoked_at: "2026-09-24T10:43:11.000Z" }), [
      g,
      withOther,
      out,
      cleared,
    ]);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.roster_version).toBe(4);
    expect(h.stored?.self_revoked_at).toBe("2026-09-24T10:43:11.000Z");
  });

  it("does not clear a removal on a link at the SAME version that lists it", async () => {
    const out = next(alice, withOther, { remove: [SELF], by: other });
    const stillThere = next(alice, withOther, { by: other, expiresAt: "2026-10-24T00:00:00.000Z" });
    const h = harness(seenAt(out, g, { self_revoked_at: "2026-09-24T10:43:11.000Z" }), [
      g,
      withOther,
      out,
    ]);
    h.serve([stillThere], true);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.self_revoked_at).toBe("2026-09-24T10:43:11.000Z");
  });

  it("clears a removal once a newer link lists this device again", async () => {
    // Not reachable through the chain rule any more: a device leaves only by
    // revocation (`dropped-without-revocation`) and a revoked id never returns.
    // Kept because a recorded head is not re-walked (`headFromStored`), so a
    // head recorded before that rule existed can still sit at such a drop.
    const dropped = next(alice, withOther, { drop: [SELF], by: other });
    const back = next(alice, dropped, { add: [self], by: other });
    const h = harness(seenAt(dropped, g, { self_revoked_at: "2026-09-24T10:43:11.000Z" }), [
      g,
      withOther,
      dropped,
      back,
    ]);

    await reviewOwnRoster(input, h.deps);

    expect(h.stored?.self_revoked_at).toBeNull();
  });

  it("does not re-record a removal it already knows about", async () => {
    const out = next(alice, withOther, { remove: [SELF], by: other });
    const h = harness(seenAt(out, g, { self_revoked_at: REVOKED_AT }), [g, withOther, out]);

    const { verdict } = await reviewOwnRoster(input, h.deps);

    expect(verdict.kind).toBe("revoked");
    expect(h.emitted).toEqual([]);
  });
});

describe("the primary role moving", () => {
  it("tells the owner when a link this phone did not sign moved the primary role", async () => {
    // A recovery makes its device primary: from this phone's side, exactly the
    // move a holder of the seed and the words would make.
    // MUTATION: dropping the emit leaves the owner untold.
    const recovered = next(alice, withOther, { add: [ghost], by: "recovery" });
    const h = harness(seenAt(withOther, g), [g, withOther, recovered]);
    await reviewOwnRoster(input, h.deps);
    expect(h.emitted).toContain(OWN_PRIMARY_MOVED);
    // The emit carries no payload — a sync's batch would drop it — so where
    // the role went is read from the head this review recorded.
    expect(await recordedPrimaryDeviceId(USER, { ownRoster: { find: async () => h.stored } })).toBe(
      recovered.primaryDeviceId,
    );
    expect(recovered.primaryDeviceId).toBe(ghost.deviceId);
  });

  it("says nothing about a move this phone made itself", async () => {
    const transferred = next(alice, withOther, { by: self, primary: other.deviceId });
    const h = harness(seenAt(withOther, g), [g, withOther, transferred]);
    await reviewOwnRoster(input, h.deps);
    expect(h.emitted).not.toContain(OWN_PRIMARY_MOVED);
  });
});

describe("who is told the primary role moved", () => {
  // A chain where OTHER is the genesis and the primary, and the role once moved
  // to GHOST — history a phone recovering the account walks on its first read.
  const g2 = genesis(alice, other);
  const withGhost = next(alice, g2, { add: [ghost], by: other });
  const movedOnce = next(alice, withGhost, { by: other, primary: ghost.deviceId });
  // The recovery (recovery.start → complete) lists THIS phone and makes it primary.
  const recovery = next(alice, movedOnce, { add: [self], by: "recovery" });

  it("tells a phone recovering the account nothing at its first read", async () => {
    // The history walked from genesis (GHOST's move) and the recovery's own move
    // to this phone: neither is a move this phone watched as a member.
    // MUTATION: dropping BOTH `held !== null` and `before.has(deviceId)` in
    // authorizersOfChanges (the older code) — "another of your devices
    // is now your primary" on the 12-words screen.
    expect(recovery.primaryDeviceId).toBe(SELF);
    const h = harness(null, [g2, withGhost, movedOnce, recovery]);
    await reviewOwnRoster(input, h.deps);
    expect(h.emitted).toContain("own_device_registered");
    expect(h.emitted).not.toContain(OWN_PRIMARY_MOVED);
  });

  it("tells a pending phone nothing for the recovery link that admits it and makes it primary", async () => {
    // It recorded the head while it waited (not listed), then the recovery lands.
    // MUTATION: dropping `before.has(deviceId)` reports the recovery's move, which
    // this phone did not co-sign, as another device taking the role.
    const h = harness(seenAt(movedOnce, g2), [g2, withGhost, movedOnce, recovery]);
    await reviewOwnRoster(input, h.deps);
    expect(h.emitted).toContain("own_device_registered");
    expect(h.emitted).not.toContain(OWN_PRIMARY_MOVED);
  });

  const members = next(alice, g2, { add: [self, ghost], by: other });

  it("is silent at any first read, even for a move made after this device was listed", async () => {
    // Approved, and the role moved before this phone first looked: it never
    // recorded the primary the role moved from.
    // MUTATION: dropping `held !== null` in authorizersOfChanges alerts here.
    const toGhost = next(alice, members, { by: other, primary: ghost.deviceId });
    const h = harness(null, [g2, members, toGhost]);
    await reviewOwnRoster(input, h.deps);
    expect(h.emitted).toContain("own_device_registered");
    expect(h.emitted).not.toContain(OWN_PRIMARY_MOVED);
  });

  it("tells a member that another device became the primary", async () => {
    // MUTATION: gating on `held === null` (or dropping the emit) leaves an
    // admitted device untold.
    const toGhost = next(alice, members, { by: other, primary: ghost.deviceId });
    const h = harness(seenAt(members, g2), [g2, members, toGhost]);
    await reviewOwnRoster(input, h.deps);
    expect(h.emitted).toContain(OWN_PRIMARY_MOVED);
    const to = await recordedPrimaryDeviceId(USER, { ownRoster: { find: async () => h.stored } });
    expect(describePrimaryMove(to, SELF).body).toMatch(/^Another of your devices is now/);
  });

  it("tells a member another device made it the primary in its own words", async () => {
    // The design's text for a transfer TO this phone:
    // "This phone is now your primary device", never "another of your devices".
    // MUTATION: comparing `to` with anything but this device's id in
    // describePrimaryMove gives this phone the "another device" text.
    const toSelf = next(alice, members, { by: other, primary: SELF });
    const h = harness(seenAt(members, g2), [g2, members, toSelf]);
    await reviewOwnRoster(input, h.deps);
    expect(h.emitted).toContain(OWN_PRIMARY_MOVED);
    const to = await recordedPrimaryDeviceId(USER, { ownRoster: { find: async () => h.stored } });
    expect(describePrimaryMove(to, SELF).title).toBe("This phone is now your primary device");
  });

  const clearsLedger = (h: { executed: string[] }) =>
    h.executed.some(sql => /DELETE FROM wallet_answers_sent/.test(sql));

  it("forgets the wallet answers it sent when the role comes (back) to this device", async () => {
    // A was primary and answered X; B took the role and answered Y; the role comes back to A.
    // MUTATION: no clear in the landed transaction — A's ledger still says X, its pass judges
    // "unchanged" and the contact keeps B's Y.
    const toSelf = next(alice, members, { by: other, primary: SELF });
    const h = harness(seenAt(members, g2), [g2, members, toSelf]);
    await reviewOwnRoster(input, h.deps);
    expect(clearsLedger(h)).toBe(true);
  });

  it("keeps the ledger when the role moves to another device", async () => {
    // MUTATION: clearing on any move — the ledger of a device that is not primary is not read,
    // but clearing it on every move hides which move the clear belongs to.
    const toGhost = next(alice, members, { by: other, primary: ghost.deviceId });
    const h = harness(seenAt(members, g2), [g2, members, toGhost]);
    await reviewOwnRoster(input, h.deps);
    expect(clearsLedger(h)).toBe(false);
  });
});

describe("a device of ours that left and pruned others on its way out", () => {
  it("leaves their re-key to this device, which stays", async () => {
    // The other phone forgets itself; the lapsed tablet goes with it, as every
    // link prunes a lapsed device. The phone that pruned it is wiping itself
    // and cannot retire the tablet's group keys: this device owes it.
    // MUTATION: dropping `prunedByLeaver` owes nothing, and a drawer tablet
    // keeps every group's current sender chain.
    const lapsedTablet = testDevice(alice, "android-LAPSED", 0x6a, "2026-07-01T10:00:00.000Z");
    const three = next(alice, g, { add: [other, lapsedTablet], by: self });
    const at = "2026-10-01T12:00:00.000Z";
    const leaves = next(alice, three, {
      remove: [other.deviceId, lapsedTablet.deviceId],
      by: other,
      issuedAt: at,
    });
    const h = harness(seenAt(three, g), [g, three, leaves], self, Date.parse(at));
    await reviewOwnRoster(input, h.deps);
    expect(h.owed).toEqual([{ groups: ["group-1"], after: 3 }]);
  });

  it("owes nothing when the device that left pruned no one", async () => {
    const leaves = next(alice, withOther, { remove: [other.deviceId], by: other });
    const h = harness(seenAt(withOther, g), [g, withOther, leaves]);
    await reviewOwnRoster(input, h.deps);
    expect(h.owed).toEqual([]);
  });
});

describe("this device pruned for disuse", () => {
  it("records itself lapsed — not removed, which says the account is compromised", async () => {
    // This phone (minted 09-25, so lapsed on 12-24) went unused; the other
    // device, renewed since, prunes it in a routine link and takes the role.
    // MUTATION: recording the revocation as a removal shows "someone else has
    // your recovery phrase" on a phone that was merely left in a drawer.
    const laterOther = testDevice(alice, OTHER, 0x52, "2026-11-01T00:00:00.000Z");
    const both = next(alice, g, {
      add: [laterOther],
      by: self,
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const at = "2027-01-01T00:00:00.000Z";
    const pruned = next(alice, both, { remove: [SELF], by: laterOther, issuedAt: at });
    const h = harness(seenAt(both, g), [g, both, pruned], self, Date.parse(at));
    await reviewOwnRoster(input, h.deps);
    expect(h.stored?.self_lapsed_at).toBe(at);
    expect(h.stored?.self_revoked_at).toBeNull();
  });

  it("is removed, as before, when a device revoked it while it was still valid", async () => {
    const revoked = next(alice, withOther, { remove: [SELF], by: other });
    const h = harness(seenAt(withOther, g), [g, withOther, revoked]);
    await reviewOwnRoster(input, h.deps);
    expect(h.stored?.self_revoked_at).toBe(revoked.issuedAt);
    expect(h.stored?.self_lapsed_at ?? null).toBeNull();
  });
});

describe("why another device of ours left", () => {
  it("records a device pruned after its window as lapsed, not removed", async () => {
    // My devices said "Removed" for a phone left unused, which is what tells
    // an owner to look for a compromise.
    // MUTATION: judging every revocation a removal records "removed" here.
    const at = "2027-01-01T00:00:00.000Z";
    const laterSelf = testDevice(alice, SELF, 0x51, "2026-11-01T00:00:00.000Z");
    const renewedSelf = next(alice, withOther, {
      renew: laterSelf,
      by: self,
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const pruned = next(alice, renewedSelf, { remove: [OTHER], by: laterSelf, issuedAt: at });
    const h = harness(
      seenAt(renewedSelf, g),
      [g, withOther, renewedSelf, pruned],
      laterSelf,
      Date.parse(at),
    );
    await reviewOwnRoster(input, h.deps);
    expect(h.departed).toEqual([{ deviceId: OTHER, kind: "lapsed" }]);
  });

  it("records a prune signed on the very day the window ends as lapsed", async () => {
    // Signed times round down to the day, so a prune on the day the window
    // ends carries exactly the window's end — the usual case, not an edge.
    // MUTATION: `>` for `>=` records "removed" here.
    const end = other.credential.expiresAt;
    const laterSelf = testDevice(alice, SELF, 0x51, "2026-11-01T00:00:00.000Z");
    const renewedSelf = next(alice, withOther, {
      renew: laterSelf,
      by: self,
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const pruned = next(alice, renewedSelf, { remove: [OTHER], by: laterSelf, issuedAt: end });
    const h = harness(
      seenAt(renewedSelf, g),
      [g, withOther, renewedSelf, pruned],
      laterSelf,
      Date.parse(end),
    );
    await reviewOwnRoster(input, h.deps);
    expect(h.departed).toEqual([{ deviceId: OTHER, kind: "lapsed" }]);
  });

  it("records a device that signed its own removal as having left, whatever its window", async () => {
    // A Forget on the other phone: "removed" there would send the owner
    // looking for a compromise over their own action. The lapsed tablet it
    // pruned on its way out stays lapsed.
    // MUTATION: dropping the signer check records the Forget as "removed".
    const lapsedTablet = testDevice(alice, "android-LAPSED", 0x6a, "2026-07-01T10:00:00.000Z");
    const three = next(alice, g, { add: [other, lapsedTablet], by: self });
    const at = "2026-10-01T12:00:00.000Z";
    const leaves = next(alice, three, {
      remove: [other.deviceId, lapsedTablet.deviceId],
      by: other,
      issuedAt: at,
    });
    const h = harness(seenAt(three, g), [g, three, leaves], self, Date.parse(at));
    await reviewOwnRoster(input, h.deps);
    expect(h.departed).toEqual([
      { deviceId: OTHER, kind: "left" },
      { deviceId: lapsedTablet.deviceId, kind: "lapsed" },
    ]);
  });

  it("records a device revoked while it was still valid as removed", async () => {
    const removed = next(alice, withOther, { remove: [OTHER], by: self });
    const h = harness(seenAt(withOther, g), [g, withOther, removed]);
    await reviewOwnRoster(input, h.deps);
    expect(h.departed).toEqual([{ deviceId: OTHER, kind: "removed" }]);
  });
});

describe("the keys a device of ours was listed under when a link took it off", () => {
  it("records them from the link before the one that took it off", async () => {
    // What a device ending the removed device's gateway session checks the
    // server's pairing against: the account's own listing, never the server's.
    // MUTATION: the head's entry (it no longer lists the device) or the
    // co-signer's keys recorded — no session of OTHER ever proves out, or one
    // of SELF's keys passes for OTHER's.
    const removed = next(alice, withOther, { remove: [OTHER], by: self });
    const h = harness(seenAt(withOther, g), [g, withOther, removed]);
    await reviewOwnRoster(input, h.deps);
    expect(h.departedKeys).toEqual(new Map([[OTHER, toBase64(deviceKeysHash(other.credential))]]));
  });

  it("records them on a first walk from genesis, as a device approved after the removal walks", async () => {
    // A device that joined after OTHER was removed walks the chain from
    // genesis, holding nothing yet, and still ends OTHER's session.
    // MUTATION: departures judged only against a recorded head — a first walk
    // records no keys, and that device can never prove an owed session.
    const removed = next(alice, withOther, { remove: [OTHER], by: self });
    const h = harness(null, [g, withOther, removed]);
    await reviewOwnRoster(input, h.deps);
    expect(h.departedKeys.get(OTHER)).toBe(toBase64(deviceKeysHash(other.credential)));
  });

  it("are the device's keys across a renewal: the window moves, the keys do not", async () => {
    // A renewal rotates the delivery key and keeps the three identity keys.
    const laterOther = renewed(other, "2026-11-01T00:00:00.000Z");
    const renewedOther = next(alice, withOther, {
      renew: laterOther,
      by: other,
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const at = "2026-11-02T00:00:00.000Z";
    const removed = next(alice, renewedOther, { remove: [OTHER], by: self, issuedAt: at });
    const h = harness(
      seenAt(withOther, g),
      [g, withOther, renewedOther, removed],
      self,
      Date.parse(at),
    );
    await reviewOwnRoster(input, h.deps);
    expect(h.departedKeys.get(OTHER)).toBe(toBase64(deviceKeysHash(other.credential)));
  });
});

describe("a removal this device sees late", () => {
  it("is a removal, never a lapse, when no signed date for it is known", async () => {
    // The walk starts past the removing link and nothing was recorded: the
    // only date left is this phone's clock, which says nothing about disuse,
    // and the record it holds no longer lists this device. A removal.
    const out = next(alice, withOther, { remove: [SELF], by: other });
    const cleared = next(alice, out, { clear: [SELF], by: other });
    const h = harness(seenAt(out, g), [g, withOther, out, cleared]);
    const late = "2027-02-01T00:00:00.000Z";
    await reviewOwnRoster({ ...input, nowIso: late }, h.deps);
    expect(h.stored?.self_lapsed_at ?? null).toBeNull();
    expect(h.stored?.self_revoked_at).toBe(late);
  });

  it("is recorded when it was approved, removed and cleared before it ever looked", async () => {
    // It never reviewed a roster listing it: the walk that did carries it.
    // MUTATION: requiring the earlier record to list it leaves it "waiting
    // for approval" for good, on a device its account threw out.
    const gOther = genesis(alice, other);
    const approved = next(alice, gOther, { add: [self], by: other });
    const out = next(alice, approved, { remove: [SELF], by: other });
    const cleared = next(alice, out, { clear: [SELF], by: other });
    const h = harness(seenAt(gOther, gOther), [gOther, approved, out, cleared]);
    await reviewOwnRoster(input, h.deps);
    expect(h.stored?.self_revoked_at).toBe(out.issuedAt);
  });

  it("raises nothing more once stopped, though this walk does not show why", async () => {
    // A companion its own maintenance recorded lapsed, still listed until a
    // valid device prunes it. A device added meanwhile is no question for it.
    // MUTATION: judging "stopped" from this walk alone asks "was this you?".
    const stranger = testDevice(alice, "ios-STRANGER", 0x5c);
    const added = next(alice, withOther, { add: [stranger], by: other });
    const h = harness(seenAt(withOther, g, { self_lapsed_at: "2026-09-25T13:00:00.000Z" }), [
      g,
      withOther,
      added,
    ]);
    const { added: newlyAdded } = await reviewOwnRoster(input, h.deps);
    expect(newlyAdded).toEqual([]);
    expect(h.stored?.pending_device_ids).toBe("");
  });
});
