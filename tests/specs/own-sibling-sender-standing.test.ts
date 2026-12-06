/**
 * A deposit from an own sibling just admitted is judged against keys that could have seen it.
 *
 * The admitting phone read its own devices through the own door to plan the hand-over while the
 * new phone had not published yet (`no_signed_prekey`), and kept that read as "fresh" for an
 * hour. Seconds later the new phone's ask for the root arrived; the opener judged its sender
 * certificate by that read, which listed the new phone as not published, and refused the ask
 * `SENDER_CERT_DEVICE_NOT_STANDING` — so it was never answered.
 *
 * `SenderRosters.isFresh` now takes the deposit's hinted device and when this device received the
 * page: a device the held read lists but not as published is read again when the read is older
 * than the page (the own roster reviewed first), once a page. A device the read does not list is
 * read again only while the read is older than the roster held verified (a hint costs
 * no read, and the deposit's minute — the server's word — decides nothing).
 */
import {
  ServedKeysCache,
  SENDER_KEYS_FRESH_MS,
  heldStandingOf,
  makeSenderRosters,
} from "@/infrastructure/delivery/deliveryPorts";
import type { HeldDoor } from "@/infrastructure/delivery/interfaces";
import type { VerifiedKeys } from "@/infrastructure/delivery/servedRosterVerifier";
import type { PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import * as prekeyBundle from "@/data/crypto/v2/prekeyBundle";

const ME = "me";
const OWN_DOOR: HeldDoor = { doorId: "own", token: "t", expiresMin: 10, handshake: null };
const MINUTE = 60_000;

const bundle = (deviceId: string): PrekeyBundle =>
  ({
    credential: {
      suite: 1,
      userId: ME,
      deviceId,
      ed25519Pub: new Uint8Array(32).fill(7),
      deliveryKeysHash: new Uint8Array(32).fill(3),
    },
    signedPrekey: {},
  }) as never;

function keys(devices: VerifiedKeys["devices"]): VerifiedKeys {
  return {
    userId: ME,
    rosterVersion: 4,
    // The own roster held verified lists both phones (the sibling was admitted at v4).
    roster: {
      devices: devices.map(d => ({
        deviceId: d.deviceId,
        credExpiresAt: "2099-01-01T00:00:00.000Z",
      })),
      revoked: [],
    } as never,
    accountPublicKey: new Uint8Array(32),
    devices,
    verdict: null,
    identityKeyOf: () => null,
  };
}

/** The admitting phone's view of its own account: before and after the sibling published. */
const BEFORE = keys([
  { deviceId: "old", bundle: bundle("old"), mailboxId: "mb-old" },
  { deviceId: "new", notPublished: "no_signed_prekey" },
]);
const AFTER = keys([
  { deviceId: "old", bundle: bundle("old"), mailboxId: "mb-old" },
  { deviceId: "new", bundle: bundle("new"), mailboxId: "mb-new" },
]);

function rig(startMs: number) {
  const clock = { ms: startMs };
  const cache = new ServedKeysCache();
  const served = { keys: BEFORE };
  const reads: string[] = [];
  const reviews = { n: 0 };
  /** The roster version this device holds verified (its own review's). */
  const heldRoster = { version: 4 };
  const rosters = makeSenderRosters({
    selfUserId: ME,
    caller: {
      call: async (door: HeldDoor) => {
        reads.push(door.doorId);
        return { user_id: ME, roster: {}, devices: [] };
      },
    },
    verifier: {
      isPinned: async () => true,
      acceptCarried: async () => {
        throw new Error("no carried proof here");
      },
      verifyServedKeys: async () => {
        throw new Error("the own door's answer is never a peer's");
      },
    },
    ownKeys: async () => served.keys,
    refreshOwnRoster: async () => void reviews.n++,
    cache,
    afterRosterVersion: async () => heldRoster.version,
    introTokenFor: async () => {
      throw new Error("no intro door here");
    },
    introTokenRefused: () => undefined,
    clock: { nowMs: () => clock.ms },
    doors: {
      closeDoorsOfUnlistedIssuers: async () => 0,
      closedDoorToken: async () => false,
      closedDoorIssuers: async () => new Set<string>(),
      contactDoorsFor: async () => [],
      ownDoor: async () => OWN_DOOR,
      awaitsHandover: async () => true,
    },
    closeDoorNow: async () => undefined,
    tokens: {
      callWithToken: async () => {
        throw new Error("no reply door here");
      },
    },
  });
  return { clock, cache, served, reads, reviews, rosters, heldRoster };
}

describe("a sibling admitted a moment ago is judged by a read that could see it", () => {
  it("reads the own door again for a deposit of a page received after the read, then judges it standing", async () => {
    const t0 = 1_000 * MINUTE;
    const r = rig(t0);
    // The admitting phone plans the hand-over: its own devices read through its own door.
    expect(await r.rosters.refreshViaHeldDoor(ME)).toBe(true);
    // Listed, not served: nothing judges it yet — never `removed`.
    expect(heldStandingOf(r.cache.get(ME), "new", t0)).toEqual({
      standing: false,
      reason: "credential-unheld",
    });
    // 20 s later the new phone (now published) deposits its ask; this phone receives the page.
    r.clock.ms = t0 + 20_000;
    r.served.keys = AFTER;
    const sender = { deviceId: "new", pulledAtMs: r.clock.ms };
    // The hour-old rule alone says "fresh"; the read cannot have seen the device publish.
    expect(await r.rosters.isFresh(ME)).toBe(true);
    // MUTATION (`return true` for a listed device the read shows not published): the ask is
    // judged by the stale read and refused SENDER_CERT_DEVICE_NOT_STANDING, never answered.
    expect(await r.rosters.isFresh(ME, sender)).toBe(false);
    // What the pipeline does then: the own roster reviewed first, the own door read again.
    expect(await r.rosters.refreshViaHeldDoor(ME)).toBe(true);
    expect(r.reviews.n).toBe(2);
    expect(r.reads).toEqual(["own", "own"]);
    jest.spyOn(prekeyBundle, "verifyDeviceCredential").mockReturnValue({ ok: true } as never);
    expect(heldStandingOf(r.cache.get(ME), "new", r.clock.ms)).toMatchObject({
      standing: true,
    });
    // Every other deposit of that page is judged by this read: nothing is read a third time.
    expect(await r.rosters.isFresh(ME, sender)).toBe(true);
  });

  it("a listed device still not published is read again at most once a page, whatever the server says of the minute", async () => {
    const t0 = 2_000 * MINUTE;
    const r = rig(t0);
    await r.rosters.refreshViaHeldDoor(ME);
    // A page received BEFORE the read: the read is the later fact and stands.
    expect(await r.rosters.isFresh(ME, { deviceId: "new", pulledAtMs: t0 - 1 })).toBe(true);
    // The next page: read once, then the read stands for the page's other deposits.
    r.clock.ms = t0 + MINUTE;
    const page = { deviceId: "new", pulledAtMs: r.clock.ms };
    expect(await r.rosters.isFresh(ME, page)).toBe(false);
    await r.rosters.refreshViaHeldDoor(ME);
    expect(await r.rosters.isFresh(ME, page)).toBe(true);
    expect(r.reads).toHaveLength(2);
  });

  it("a device the read does not list costs no read while the read is at the roster held", async () => {
    const t0 = 3_000 * MINUTE;
    const r = rig(t0);
    await r.rosters.refreshViaHeldDoor(ME);
    r.clock.ms = t0 + MINUTE;
    // A contact hinting random device ids, page after page: the verdict stands, no read.
    // MUTATION (read again for every unlisted hint): 121 deposits spend the door's 120 reads.
    for (let i = 0; i < 5; i++) {
      r.clock.ms += MINUTE;
      expect(await r.rosters.isFresh(ME, { deviceId: `rnd-${i}`, pulledAtMs: r.clock.ms })).toBe(
        true,
      );
    }
    expect(r.reads).toEqual(["own"]);
    // The roster this device holds moved past the read (a sibling recorded since): read again.
    r.heldRoster.version = 5;
    expect(await r.rosters.isFresh(ME, { deviceId: "sibling", pulledAtMs: r.clock.ms })).toBe(
      false,
    );
  });

  it("a device the read lists as published is fresh at once, and the hour still bounds every read", async () => {
    const t0 = 4_000 * MINUTE;
    const r = rig(t0);
    r.served.keys = AFTER;
    await r.rosters.refreshViaHeldDoor(ME);
    const sender = { deviceId: "new", pulledAtMs: t0 + MINUTE };
    expect(await r.rosters.isFresh(ME, sender)).toBe(true);
    r.clock.ms = t0 + SENDER_KEYS_FRESH_MS + 1;
    expect(await r.rosters.isFresh(ME, sender)).toBe(false);
  });
});
