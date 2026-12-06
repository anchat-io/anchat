/**
 * A session is not a licence its account cannot withdraw.
 *
 * The session with a device can outlive the device's removal — a send that
 * loaded it before the roster moved writes it back after — so every message a
 * session opens asks whether its device is still one the account lists.
 */
import {
  makeInitiatorAuthenticator,
  makeSendingDeviceJudge,
} from "@/infrastructure/crypto/initiatorAuthenticator";

const roster = (devices: string[], revoked: string[] = []) => ({
  userId: "bob",
  rosterVersion: 3,
  devices: devices.map(deviceId => ({
    deviceId,
    credHash: new Uint8Array(32),
    credExpiresAt: deviceId.startsWith("lapsed")
      ? "2026-09-01T00:00:00.000Z"
      : "2026-12-24T10:00:00.000Z",
    keysHash: new Uint8Array(32),
  })),
  revoked: revoked.map(deviceId => ({ deviceId, revokedAt: "2026-09-20T00:00:00.000Z" })),
  expiresAt: "2026-10-20T00:00:00.000Z",
  accountSig: new Uint8Array(64),
});

/** The cumulative set of ids any accepted link revoked (`roster_revoked_ids`), as `user:device`. */
let revokedEverIds: Set<string>;
beforeEach(() => {
  revokedEverIds = new Set();
});

function judgeDeps(held: ReturnType<typeof roster> | null, unknowns: string[], lapses: string[]) {
  return {
    selfUserId: "me",
    selfAccountPublicKey: new Uint8Array(32),
    peerTrust: {
      findAccountIdentity: async () => (held ? { account_public_key: "AAAA" } : null),
      findRoster: async () => (held ? ({} as never) : null),
    },
    ownRoster: { find: async () => null },
    senderTrust: {
      unknown: (u: string, d: string, reason: string) => {
        unknowns.push(`${u}:${d}`);
        return { ok: false, verdict: "unverified", reason };
      },
      // As after its one refresh: the copy still lists the device lapsed.
      lapsed: (u: string, d: string, _until: string, reason: string) => {
        lapses.push(`${u}:${d}`);
        return { ok: false, verdict: "refused", reason };
      },
    },
    serverTime: { nowMs: () => Date.parse("2026-09-26T00:00:00.000Z") },
    revokedIds: {
      revokedRecord: async (u: string, d: string) =>
        revokedEverIds.has(`${u}:${d}`) ? { listedKeysHash: null } : null,
    },
  } as never;
}

function judge(held: ReturnType<typeof roster> | null) {
  const unknowns: string[] = [];
  const lapses: string[] = [];
  const j = makeSendingDeviceJudge(judgeDeps(held, unknowns, lapses));
  return { j, unknowns, lapses };
}

jest.mock("@/core/use-cases/deviceIdentity/memberTrust", () => ({
  localMemberTrust: jest.fn(),
}));
import { localMemberTrust } from "@/core/use-cases/deviceIdentity/memberTrust";
const mockTrust = localMemberTrust as jest.MockedFunction<typeof localMemberTrust>;

describe("the device an established session belongs to", () => {
  it("is accepted while its account lists it", async () => {
    mockTrust.mockResolvedValue({
      userId: "bob",
      accountPublicKey: new Uint8Array(32),
      roster: roster(["android-1"]),
    } as never);
    expect(await judge(roster(["android-1"])).j("bob", "android-1", "fresh")).toEqual({ ok: true });
  });

  it("is refused once it has lapsed — the session notwithstanding", async () => {
    // A lapsed device has no authority: a session with it opens nothing new
    // from it, as a first message from it would be refused.
    // MUTATION: dropping the `entryValidAt` check makes this { ok: true }.
    mockTrust.mockResolvedValue({
      userId: "bob",
      accountPublicKey: new Uint8Array(32),
      roster: roster(["android-1", "lapsed-tablet"]),
    } as never);
    const h = judge(null);
    expect(await h.j("bob", "lapsed-tablet", "fresh")).toMatchObject({
      ok: false,
      verdict: "refused",
      reason: "credential-expired",
    });
    // Through the one refresh a lapse our copy shows earns.
    // MUTATION: refusing outright skips it.
    expect(h.lapses).toEqual(["bob:lapsed-tablet"]);
  });

  it("is refused once its account revoked it — the session notwithstanding", async () => {
    mockTrust.mockResolvedValue({
      userId: "bob",
      accountPublicKey: new Uint8Array(32),
      roster: roster(["android-1"], ["android-2"]),
    } as never);
    expect(await judge(null).j("bob", "android-2", "fresh")).toMatchObject({
      ok: false,
      verdict: "refused",
      reason: "device-revoked",
    });
  });

  it("is not yet judged when the roster held does not list it — and asks for a refresh", async () => {
    mockTrust.mockResolvedValue({
      userId: "bob",
      accountPublicKey: new Uint8Array(32),
      roster: roster(["android-1"]),
    } as never);
    const { j, unknowns } = judge(null);
    expect(await j("bob", "android-9", "fresh")).toMatchObject({ verdict: "unverified" });
    expect(unknowns).toEqual(["bob:android-9"]);
  });

  it("is not yet judged when nothing is held for the account", async () => {
    mockTrust.mockResolvedValue(null);
    const { j, unknowns } = judge(null);
    expect(await j("bob", "android-1", "fresh")).toMatchObject({ verdict: "unverified" });
    expect(unknowns).toEqual(["bob:*"]);
  });
});

/**
 * A device its account revoked is named revoked, never "not judgeable yet" (seen on a
 * Pixel: a removed device's deposits were refused `open:initiator-unverified`). The held roster
 * may no longer list it in `revoked` ("clear from Removed" drops the entry), or no roster may be
 * held at all; the cumulative set (`roster_revoked_ids`) still knows the id, and a revoked id
 * never stands again.
 */
describe("a device an accepted link revoked, which the held roster no longer lists", () => {
  it("is refused device-revoked on an established session, with no refresh asked", async () => {
    mockTrust.mockResolvedValue({
      userId: "bob",
      accountPublicKey: new Uint8Array(32),
      roster: roster(["android-1"]),
    } as never);
    revokedEverIds.add("bob:iphone-13");
    const { j, unknowns } = judge(null);
    // MUTATION: the cumulative set not asked — "unverified", and a refresh asked for a device
    // that can never stand again.
    expect(await j("bob", "iphone-13", "fresh")).toMatchObject({
      ok: false,
      verdict: "refused",
      reason: "device-revoked",
    });
    expect(unknowns).toEqual([]);
  });

  it("is refused device-revoked when no roster of the account is held at all", async () => {
    mockTrust.mockResolvedValue(null);
    revokedEverIds.add("bob:iphone-13");
    const { j, unknowns } = judge(null);
    expect(await j("bob", "iphone-13", "fresh")).toMatchObject({ reason: "device-revoked" });
    expect(unknowns).toEqual([]);
  });

  it("a first message from it (the handshake's judge) is refused device-revoked, not unverified", async () => {
    mockTrust.mockResolvedValue({
      userId: "bob",
      accountPublicKey: new Uint8Array(32),
      roster: roster(["android-1"]),
    } as never);
    revokedEverIds.add("bob:iphone-13");
    const unknowns: string[] = [];
    const auth = makeInitiatorAuthenticator(judgeDeps(null, unknowns, []));
    // The credential's signature is not what is judged here: the roster lacks the device.
    jest
      .spyOn(jest.requireActual("@/data/crypto/v2/prekeyBundle"), "verifyDeviceCredential")
      .mockReturnValue({ ok: false, reason: "device-not-in-roster" });
    const credential = { userId: "bob", deviceId: "iphone-13" } as never;
    // MUTATION: the cumulative set not asked by the initiator's judge — `initiator-unverified`.
    expect(await auth(credential, "fresh")).toMatchObject({
      verdict: "refused",
      reason: "device-revoked",
    });
    expect(unknowns).toEqual([]);
    // A device no link ever revoked, missing from the held roster: still "not judgeable yet",
    // said with the roster it was looked for in — a fact apart from "no roster held".
    expect(await auth({ userId: "bob", deviceId: "android-9" } as never, "fresh")).toMatchObject({
      verdict: "unverified",
      reason: "not in roster v3",
    });
    mockTrust.mockResolvedValue(null);
    expect(await auth({ userId: "bob", deviceId: "android-9" } as never, "fresh")).toMatchObject({
      verdict: "unverified",
      reason: "no verified roster for the account",
    });
  });
});
