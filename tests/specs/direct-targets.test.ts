/**
 * Who a direct message is sealed to.
 *
 * An account is its set of devices. This list used to leave out our own other
 * devices, so a second phone never saw what the first one said — and the send
 * threw outright the moment the account had two. Every test here is about the
 * list: which devices are on it, which are not, and what happens when this
 * device does not know.
 */
import {
  deviceTarget,
  devicesOf,
  directTargets,
  DirectMessageCryptoError,
  NoDeviceSealedError,
  PeerRosterBehindError,
  PeerRosterNotPublishedError,
  PeerRosterNotYetError,
  PeerRosterUnverifiableError,
  RecipientInactiveError,
} from "@/infrastructure/crypto/directTargets";
import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { refusalOf } from "@/core/use-cases/messages/queuedSend";
import { LapsedCopyRechecks } from "@/infrastructure/crypto/LapsedCopyRechecks";
import { RecentRosterReads } from "@/infrastructure/crypto/RecentRosterReads";
import {
  OwnRosterNotRecorded,
  localMemberTrust,
} from "@/core/use-cases/deviceIdentity/memberTrust";
import { OwnRosterCorrupt, ownMemberTrust } from "@/core/use-cases/deviceIdentity/ownMemberTrust";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { logger } from "@/infrastructure/logger";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { RpcError } from "@/infrastructure/sync/types";
import { messageFailureNote } from "@/shared/errorMessages";
import type { OwnRosterSeenRow } from "@/data/repositories/OwnRosterRepository";
import { listing, testAccount, wireOf, type TestAccount } from "../helpers/rosterChain";

const SELF = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const THIS_PHONE = "ios-this";
const MY_TABLET = "ios-tablet";
const PEER_PHONE = "android-peer";

const self = testAccount(SELF, 1);
const peer = testAccount(PEER, 2);
const selfAccount = self.identity;
const peerAccount = peer.identity;

function ownRow(devices: string[], account: TestAccount = self): OwnRosterSeenRow {
  const head = listing({ ...account, userId: SELF }, devices);
  return {
    user_id: SELF,
    roster_version: head.rosterVersion,
    device_ids: [...devices].sort().join(","),
    seen_at: "2026-09-24T00:00:00.000Z",
    pending_device_ids: "",
    self_revoked_at: null,
    self_displaced_at: null,
    contested_device_ids: "",
    account_vanished_at: null,
    root_hash: null,
    ...wireOf(head),
  };
}

function harness(opts: {
  own: OwnRosterSeenRow | null;
  peerDevices?: string[];
  announced?: number;
  /** Server time; every test device's credential runs out on 2026-12-24. */
  nowMs?: number;
  /** The first roster refresh fails, as on a dead connection. */
  failFirstRefresh?: boolean;
  /** What a refresh that stored nothing answers. */
  refreshResult?: RefreshPeerTrustResult;
  /** The refresh stores the announced version, as one that verified does. */
  refreshAdvances?: boolean;
  /** The refresh fails with this, as on a dead connection. */
  refreshThrows?: Error;
  /** The reads a seal may lean on (a fresh, empty one unless a spec holds the clock). */
  recent?: RecentRosterReads;
}) {
  let own = opts.own;
  const calls = { peerRefresh: 0, ownRefresh: 0 };
  const peerHead = opts.peerDevices ? listing(peer, opts.peerDevices) : null;
  const peerRoster = peerHead
    ? {
        peer_user_id: PEER,
        roster_version: peerHead.rosterVersion,
        ...wireOf(peerHead),
        expires_at: peerHead.expiresAt,
        fetched_at: "2026-09-24T00:00:00.000Z",
        announced_version: opts.announced ?? peerHead.rosterVersion,
      }
    : null;
  const deps = {
    selfUserId: SELF,
    selfDeviceId: THIS_PHONE,
    selfAccountPublicKey: selfAccount.publicKey,
    peerTrust: {
      findAccountIdentity: async () =>
        peerRoster ? { account_public_key: toBase64(peerAccount.publicKey) } : null,
      findRoster: async () => peerRoster,
    },
    ownRoster: { find: async () => own },
    refreshPeerTrust: async () => {
      calls.peerRefresh += 1;
      if (opts.failFirstRefresh && calls.peerRefresh === 1) throw new Error("network down");
      if (opts.refreshThrows) throw opts.refreshThrows;
      if (opts.refreshAdvances && peerRoster)
        peerRoster.roster_version = peerRoster.announced_version;
      return (
        opts.refreshResult ??
        ({ anchor: "matched", roster: "unchanged", rosterVersion: null } as RefreshPeerTrustResult)
      );
    },
    refreshOwnRoster: async () => {
      calls.ownRefresh += 1;
    },
    serverTime: { nowMs: () => opts.nowMs ?? Date.parse("2026-09-26T00:00:00.000Z") },
    lapsedRechecks: new LapsedCopyRechecks(),
    recentRosterReads: opts.recent ?? new RecentRosterReads(),
  };
  return {
    calls,
    peerRoster,
    deps: deps as never as Parameters<typeof directTargets>[1],
    setOwn: (row: OwnRosterSeenRow) => {
      own = row;
    },
  };
}

describe("directTargets", () => {
  it("seals nothing to a lapsed device, and says 'not delivered' when the peer has no other", async () => {
    // Every device below was minted on 2026-09-25 for 90 days. A day after
    // that, none is valid: nothing is sealed to any of them, and a message
    // that reaches none of the peer's is refused — never shown as sent.
    // MUTATION: dropping the `liveDevices` filter on the peer seals to them.
    const h = harness({
      own: ownRow([THIS_PHONE, MY_TABLET]),
      peerDevices: [PEER_PHONE],
      nowMs: Date.parse("2026-12-25T00:00:00.000Z"),
    });
    await expect(directTargets(PEER, h.deps)).rejects.toBeInstanceOf(RecipientInactiveError);
    // Read again before it is believed: a renewal this phone missed while
    // offline reads exactly as a lapse.
    // MUTATION: trusting the stored copy refreshes nothing.
    expect(h.calls.peerRefresh).toBe(1);
    // Once per listed lapse: the next send believes the copy it just re-read
    // (a contact who is away keeps it listed forever).
    // MUTATION: re-reading on every send makes this 2.
    await expect(directTargets(PEER, h.deps)).rejects.toBeInstanceOf(RecipientInactiveError);
    expect(h.calls.peerRefresh).toBe(1);
  });

  it("counts a re-read of a lapsed copy only once it succeeded", async () => {
    // The first send after weeks offline, on a connection still coming up:
    // the re-read fails, the send fails with it — and the next send reads
    // again rather than believing the stale copy and saying "not delivered".
    // MUTATION: counting the re-read before it ran makes the retry refresh nothing.
    const h = harness({
      own: ownRow([THIS_PHONE, MY_TABLET]),
      peerDevices: [PEER_PHONE],
      nowMs: Date.parse("2026-12-25T00:00:00.000Z"),
      failFirstRefresh: true,
    });
    await expect(directTargets(PEER, h.deps)).rejects.toThrow("network down");
    await expect(directTargets(PEER, h.deps)).rejects.toBeInstanceOf(RecipientInactiveError);
    expect(h.calls.peerRefresh).toBe(2);
  });

  it("seals to every device of the peer and to our own other devices, not to this one", async () => {
    const h = harness({ own: ownRow([THIS_PHONE, MY_TABLET]), peerDevices: [PEER_PHONE] });

    const { targets, peerDevices } = await directTargets(PEER, h.deps);

    expect(targets.map(t => `${t.userId}:${t.deviceId}`).sort()).toEqual(
      [`${PEER}:${PEER_PHONE}`, `${SELF}:${MY_TABLET}`].sort(),
    );
    expect([...peerDevices]).toEqual([PEER_PHONE]);
    // Our own devices are anchored on OUR key, never on the peer's.
    const tablet = targets.find(t => t.deviceId === MY_TABLET)!;
    expect(Buffer.from(tablet.accountPublicKey)).toEqual(Buffer.from(selfAccount.publicKey));
  });

  it("with one device of our own, reaches only the peer", async () => {
    const h = harness({ own: ownRow([THIS_PHONE]), peerDevices: [PEER_PHONE] });
    const { targets } = await directTargets(PEER, h.deps);
    expect(targets.map(t => t.deviceId)).toEqual([PEER_PHONE]);
  });

  it("refreshes the peer first when the server announced a newer roster than the one verified", async () => {
    const h = harness({
      own: ownRow([THIS_PHONE]),
      peerDevices: [PEER_PHONE],
      announced: 3,
      refreshAdvances: true,
    });
    await directTargets(PEER, h.deps);
    expect(h.calls.peerRefresh).toBe(1);
  });

  it("does not refresh a peer whose verified roster is current", async () => {
    const h = harness({ own: ownRow([THIS_PHONE]), peerDevices: [PEER_PHONE] });
    await directTargets(PEER, h.deps);
    expect(h.calls.peerRefresh).toBe(0);
  });

  it("asks for our own roster once when it is not recorded, and refuses if it still is not", async () => {
    // "Not recorded" is not "no other devices": sending anyway would leave a
    // sibling without a copy and nobody would find out.
    const h = harness({ own: null, peerDevices: [PEER_PHONE] });
    await expect(directTargets(PEER, h.deps)).rejects.toBeInstanceOf(OwnRosterNotRecorded);
    expect(h.calls.ownRefresh).toBe(1);
  });

  it("treats a row written before the signed roster was kept as not recorded", async () => {
    const legacy = {
      ...ownRow([THIS_PHONE, MY_TABLET]),
      roster_blob: null,
      account_sig: null,
      cosig: null,
    };
    const h = harness({ own: legacy, peerDevices: [PEER_PHONE] });
    await expect(directTargets(PEER, h.deps)).rejects.toBeInstanceOf(OwnRosterNotRecorded);
  });
});

describe("why a peer has no verified roster after the refresh", () => {
  const noRoster = (refreshResult: RefreshPeerTrustResult) =>
    directTargets(PEER, harness({ own: ownRow([THIS_PHONE]), refreshResult }).deps);
  const result = (over: Partial<RefreshPeerTrustResult>): RefreshPeerTrustResult => ({
    anchor: "pinned",
    roster: "skipped",
    rosterVersion: null,
    ...over,
  });

  it("is a transient fact when the peer has published no roster yet (NOT_FOUND)", async () => {
    // The new contact's case: an account that has not finished device setup.
    // MUTATION: mapping it to the refused error makes the send a red FAILED.
    const err = await noRoster(result({ anchor: "absent", roster: "absent" })).catch(e => e);
    expect(err).toBeInstanceOf(PeerRosterNotPublishedError);
    expect(refusalOf(err)).toBeNull();
  });

  it("is a transient fact when the newest link is dated ahead of this clock", async () => {
    const err = await noRoster(result({ roster: "not-yet" })).catch(e => e);
    expect(err).toBeInstanceOf(PeerRosterNotYetError);
    expect(refusalOf(err)).toBeNull();
  });

  it.each(["refused", "equivocation", "rolled-back"] as const)(
    "is final when the roster served was %s",
    async roster => {
      const err = await noRoster(result({ roster })).catch(e => e);
      expect(err).toBeInstanceOf(PeerRosterUnverifiableError);
      expect(refusalOf(err)).toBe("roster-unverified");
    },
  );

  it("is final when the account key served is not the pinned one", async () => {
    const err = await noRoster(result({ anchor: "substituted" })).catch(e => e);
    expect(err).toBeInstanceOf(PeerRosterUnverifiableError);
    expect(refusalOf(err)).toBe("roster-unverified");
  });

  it("stays retried for a refresh this layer cannot call a verdict (a vanished account)", async () => {
    const err = await noRoster(result({ anchor: "purged" })).catch(e => e);
    expect(err).toBeInstanceOf(DirectMessageCryptoError);
    expect(err).not.toBeInstanceOf(PeerRosterUnverifiableError);
    expect(refusalOf(err)).toBeNull();
  });
});

describe("a send never seals from a roster the refresh left behind", () => {
  const behindHarness = (
    over: Parameters<typeof harness>[0] extends infer O ? Partial<O> : never,
  ) =>
    harness({
      own: ownRow([THIS_PHONE]),
      peerDevices: [PEER_PHONE],
      announced: 3,
      ...over,
    } as never);
  const answered = (over: Partial<RefreshPeerTrustResult>): RefreshPeerTrustResult => ({
    anchor: "matched",
    roster: "unchanged",
    rosterVersion: null,
    ...over,
  });

  it("waits, as its own transient fact, when the server served nothing newer than the copy", async () => {
    // The announcement said version 3, the refresh answered and the copy is
    // still older: exactly a revocation this device has not seen. Sealing from
    // the copy was the old behaviour.
    // MUTATION: dropping the post-refresh check seals to the stale roster.
    const h = behindHarness({ refreshResult: answered({ roster: "unchanged" }) });
    const err = await directTargets(PEER, h.deps).catch(e => e);
    expect(err).toBeInstanceOf(PeerRosterBehindError);
    expect(err).toMatchObject({ announcedVersion: 3 });
    expect(refusalOf(err)).toBeNull();
  });

  it("is final, as an unverifiable roster, when the refresh was refused and the copy stays behind", async () => {
    // MUTATION: mapping every behind to the transient error leaves a forged
    // chain waiting for ever instead of FAILED with its reason.
    const h = behindHarness({ refreshResult: answered({ roster: "refused" }) });
    const err = await directTargets(PEER, h.deps).catch(e => e);
    expect(err).toBeInstanceOf(PeerRosterUnverifiableError);
    expect(refusalOf(err)).toBe("roster-unverified");
  });

  it("is final when the account key served is not the pinned one", async () => {
    const h = behindHarness({
      refreshResult: answered({ anchor: "substituted", roster: "skipped" }),
    });
    const err = await directTargets(PEER, h.deps).catch(e => e);
    expect(err).toBeInstanceOf(PeerRosterUnverifiableError);
  });

  it("waits, as a roster dated ahead, when the newest link is past this clock", async () => {
    const h = behindHarness({ refreshResult: answered({ roster: "not-yet" }) });
    const err = await directTargets(PEER, h.deps).catch(e => e);
    expect(err).toBeInstanceOf(PeerRosterNotYetError);
    expect(refusalOf(err)).toBeNull();
  });

  it("seals when the refresh brought the copy level with the announcement", async () => {
    const h = behindHarness({
      refreshAdvances: true,
      refreshResult: answered({ roster: "accepted" }),
    });
    const { peerDevices } = await directTargets(PEER, h.deps);
    expect([...peerDevices]).toEqual([PEER_PHONE]);
  });

  it("names the stale roster in the log, apart from a refresh that never answered", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await directTargets(
        PEER,
        behindHarness({ refreshResult: answered({ roster: "unchanged" }) }).deps,
      ).catch(() => undefined);
      expect(warn).toHaveBeenCalledWith(
        "directTargets.roster_unusable",
        expect.objectContaining({ fact: "PeerRosterBehindError", held: 1, announced: 3 }),
      );
      expect(warn).not.toHaveBeenCalledWith("peerRoster.refresh_failed", expect.anything());
    } finally {
      warn.mockRestore();
    }
  });
});

describe("a refresh that never reached the network is its own transient fact", () => {
  it("rethrows the transport error untouched, so the outbox spends no attempt, and logs it by name", async () => {
    // Wrapping it would hide the RpcError the flusher reads (`spentNothing`):
    // a phone offline for a day would exhaust its attempts and lose the text.
    // MUTATION: wrapping the refresh error in DirectMessageCryptoError fails
    // the identity check below.
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const down = new RpcError({ code: "NOT_CONNECTED", message: "offline", retryable: true });
      const h = harness({
        own: ownRow([THIS_PHONE]),
        peerDevices: [PEER_PHONE],
        announced: 3,
        refreshThrows: down,
      });
      const err = await directTargets(PEER, h.deps).catch(e => e);
      expect(err).toBe(down);
      expect(refusalOf(err)).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        "peerRoster.refresh_failed",
        expect.objectContaining({
          peerUserId: PEER,
          why: "missing-or-behind",
          error: "NOT_CONNECTED",
        }),
      );
      expect(warn).not.toHaveBeenCalledWith("directTargets.roster_unusable", expect.anything());
    } finally {
      warn.mockRestore();
    }
  });

  it("says an account that shares no conversation as an answer at info, and rethrows it for the caller", async () => {
    // `peerRoster.refresh_failed` WARN carried `NoSharedConversationError`.
    // The caller (a send, an outbox wait) turns the rethrown error into its outcome.
    // MUTATION: dropping the instanceof branch logs the WARN and fails both expects.
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    const info = jest.spyOn(logger, "info").mockImplementation(() => {});
    try {
      const refusal = new NoSharedConversationError(PEER);
      const h = harness({
        own: ownRow([THIS_PHONE]),
        peerDevices: [PEER_PHONE],
        announced: 3,
        refreshThrows: refusal,
      });
      const err = await directTargets(PEER, h.deps).catch(e => e);
      expect(err).toBe(refusal);
      expect(info).toHaveBeenCalledWith(
        "peerRoster.not_shared",
        expect.objectContaining({ peerUserId: PEER, why: "missing-or-behind" }),
      );
      expect(warn).not.toHaveBeenCalledWith("peerRoster.refresh_failed", expect.anything());
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("names the lapsed-copy re-read when that is the refresh that failed", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const h = harness({
        own: ownRow([THIS_PHONE]),
        peerDevices: [PEER_PHONE],
        nowMs: Date.parse("2026-12-25T00:00:00.000Z"),
        refreshThrows: new Error("network down"),
      });
      await expect(directTargets(PEER, h.deps)).rejects.toThrow("network down");
      expect(warn).toHaveBeenCalledWith(
        "peerRoster.refresh_failed",
        expect.objectContaining({ why: "lapsed-copy", error: "Error" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("gives a verified roster with no device to seal to its own text, apart from one that did not verify", () => {
    // MUTATION: mapping no-device-sealable back to the shared text fails this.
    const unverified = messageFailureNote("roster-unverified");
    const unsealable = messageFailureNote("no-device-sealable");
    expect(unverified).toMatch(/MSG-013/);
    expect(unsealable).toMatch(/MSG-014/);
    expect(unsealable).not.toBe(unverified);
  });
});

describe("NoDeviceSealedError is final only for findings about the keys", () => {
  const refusal = (reason: string) => ({ userId: PEER, deviceId: "d", reason }) as never;
  const err = (...reasons: string[]) => new NoDeviceSealedError("none", reasons.map(refusal));

  it.each(["bad-credential-signature", "device-revoked", "credential-mismatch", "malformed"])(
    "is final when every refusal is %s",
    reason => {
      expect(refusalOf(err(reason))).toBe("no-device-sealable");
    },
  );

  it.each([
    ["a device that has not published", ["not-published"]],
    ["a credential at the edge of its window", ["credential-expired"]],
    ["a session this build could not read", ["session-unreadable"]],
    ["a bundle served garbled", ["unreadable"]],
    ["one finding and one device not published yet", ["device-revoked", "not-published"]],
    ["no refusal named at all", []],
  ])("stays retried for %s", (_name, reasons) => {
    // MUTATION: final for any refusal list turns these into red FAILED.
    expect(refusalOf(err(...reasons))).toBeNull();
  });
});

describe("ownMemberTrust", () => {
  it("is null — not an empty account — when nothing is recorded", () => {
    expect(ownMemberTrust(null, selfAccount.publicKey)).toBeNull();
  });

  it("refuses a stored roster our own key did not sign", () => {
    const forged = ownRow([THIS_PHONE, "ios-planted"], peer);
    expect(() => ownMemberTrust(forged, selfAccount.publicKey)).toThrow(OwnRosterCorrupt);
  });

  it("refuses a stored roster that names another account", () => {
    const row = {
      ...ownRow([THIS_PHONE]),
      ...wireOf(listing({ ...self, userId: PEER }, [THIS_PHONE])),
    };
    expect(() => ownMemberTrust(row, selfAccount.publicKey)).toThrow(/stored roster names/);
  });

  it("refuses a stored link whose co-signature was swapped", () => {
    // The v3 half of "our own key did not sign it": I_acct is genuine, the
    // co-signature is not the named device's. A row is a cache of a checkable
    // fact — both signatures are re-checked on read, not just the account's.
    const row = ownRow([THIS_PHONE, MY_TABLET]);
    const other = ownRow([THIS_PHONE]);
    expect(() => ownMemberTrust({ ...row, cosig: other.cosig }, selfAccount.publicKey)).toThrow(
      OwnRosterCorrupt,
    );
  });

  it("reads our own account through the same door as a peer's", async () => {
    const h = harness({ own: ownRow([THIS_PHONE, MY_TABLET]), peerDevices: [PEER_PHONE] });
    const own = await localMemberTrust(SELF, h.deps as never);
    expect(own?.roster.devices.map(d => d.deviceId).sort()).toEqual([MY_TABLET, THIS_PHONE].sort());
  });
});

describe("a seal leans on a peer roster verified a moment ago, and on nothing older", () => {
  const SECOND_PEER_PHONE = "android-peer-2";
  const START = Date.parse("2026-09-26T00:00:00.000Z");

  /** The peer's roster held one version behind the announcement: addressing it reads the chain. */
  function behind(clock: { ms: number }) {
    return harness({
      own: ownRow([THIS_PHONE]),
      peerDevices: [PEER_PHONE, SECOND_PEER_PHONE],
      announced: 3,
      refreshAdvances: true,
      recent: new RecentRosterReads(5_000, () => clock.ms),
    });
  }

  it("the mail addressed from a fresh read is sealed to each device without reading the chain again", async () => {
    const clock = { ms: START };
    const h = behind(clock);
    const devices = await devicesOf(PEER, h.deps);
    expect(devices.map(d => d.deviceId).sort()).toEqual([PEER_PHONE, SECOND_PEER_PHONE].sort());
    expect(h.calls.peerRefresh).toBe(1);
    clock.ms += 2_000;
    // One row per device, sealed together, as the outbox starts them.
    const sealed = await Promise.all(devices.map(d => deviceTarget(PEER, d.deviceId, h.deps)));
    expect(sealed.map(s => s.target?.deviceId).sort()).toEqual(
      [PEER_PHONE, SECOND_PEER_PHONE].sort(),
    );
    // MUTATION: the note not consulted — three reads of one chain in two seconds.
    expect(h.calls.peerRefresh).toBe(1);
  });

  it("past the window the seal reads the roster again", async () => {
    const clock = { ms: START };
    const h = behind(clock);
    await devicesOf(PEER, h.deps);
    clock.ms += 5_001;
    await deviceTarget(PEER, PEER_PHONE, h.deps);
    // MUTATION: no window — a seal minutes later goes out on the old read.
    expect(h.calls.peerRefresh).toBe(2);
  });

  it("an announcement that arrived since the read makes the seal read again", async () => {
    const clock = { ms: START };
    const h = behind(clock);
    await devicesOf(PEER, h.deps);
    // A device added (or removed) by the peer: the server announces a newer version.
    h.peerRoster!.announced_version += 1;
    await deviceTarget(PEER, PEER_PHONE, h.deps);
    // MUTATION: only the age compared — the seal goes out on the roster before the change.
    expect(h.calls.peerRefresh).toBe(2);
  });

  it("a read that verified nothing is not leaned on", async () => {
    const clock = { ms: START };
    const h = harness({
      own: ownRow([THIS_PHONE]),
      peerDevices: [PEER_PHONE],
      announced: 3,
      refreshAdvances: true,
      refreshResult: { anchor: "matched", roster: "not-yet", rosterVersion: null },
      recent: new RecentRosterReads(5_000, () => clock.ms),
    });
    await devicesOf(PEER, h.deps).catch(() => undefined);
    await deviceTarget(PEER, PEER_PHONE, h.deps);
    // MUTATION: every answer noted — a roster dated ahead is sealed to without a second look.
    expect(h.calls.peerRefresh).toBe(2);
  });

  it("with no read made, the seal refreshes first, as it always did; the next seal leans on it", async () => {
    const h = harness({ own: ownRow([THIS_PHONE]), peerDevices: [PEER_PHONE] });
    await deviceTarget(PEER, PEER_PHONE, h.deps);
    expect(h.calls.peerRefresh).toBe(1);
    await deviceTarget(PEER, PEER_PHONE, h.deps);
    expect(h.calls.peerRefresh).toBe(1);
  });

  it("this account's own devices are read every time", async () => {
    const h = harness({ own: ownRow([THIS_PHONE, MY_TABLET]), peerDevices: [PEER_PHONE] });
    await deviceTarget(SELF, MY_TABLET, h.deps);
    await deviceTarget(SELF, MY_TABLET, h.deps);
    expect(h.calls.ownRefresh).toBe(2);
  });
});
