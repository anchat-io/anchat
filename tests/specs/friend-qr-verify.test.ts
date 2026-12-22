/**
 * A friend made in person is a VERIFIED contact: the code
 * carries the showing account's fingerprint, and the scanner compares it with
 * the identity the code's door proves. Equal: the request goes and the contact
 * is verified. Different: refused by name, nothing sent. Not compared (the
 * door could not be read): unverified, said so, never a match.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "@/infrastructure/logger";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { accountFingerprint } from "@/data/crypto/v2/safetyNumber";
import type { FriendQr } from "@/core/use-cases/friends/friendQr";
import { checkFriendQr, friendQrFingerprint } from "@/core/use-cases/friends/verifyFriendQr";
import { ServedRosterRefusedError } from "@/infrastructure/delivery/servedRosterVerifier";

const BOB = "bob";
const bobKey = new Uint8Array(32).fill(1);
const bobRoot = new Uint8Array(32).fill(2);
const otherKey = new Uint8Array(32).fill(9);
/** The server's minute as the scanning phone reads it. */
const SERVER_MIN = 29_000_000;

const qrShowing = (key: Uint8Array): FriendQr => ({
  userId: BOB,
  deviceId: "dev-bob",
  door: { door_id: "a".repeat(32), token: "tok", expires_min: SERVER_MIN + 5 },
  secret: "b".repeat(32),
  fingerprint: friendQrFingerprint({ userId: BOB, accountPublicKey: key, rootHash: bobRoot }),
});

function deps(
  over: {
    answeredBy?: string;
    read?: () => Promise<{ userId: string; rosterCurrent: boolean }>;
    rosterCurrent?: boolean;
    pinned?: boolean;
    serverMin?: number;
    measured?: boolean;
  } = {},
) {
  return {
    serverTimeMeasured: () => over.measured !== false,
    serverNowMs: () => (over.serverMin ?? SERVER_MIN) * 60_000 + 30_000,
    readQrDoor:
      over.read ??
      (async () => ({
        userId: over.answeredBy ?? BOB,
        rosterCurrent: over.rosterCurrent !== false,
      })),
    peerTrust: {
      findAccountIdentity: async () =>
        over.pinned === false
          ? null
          : ({ account_public_key: toBase64(bobKey), root_hash: toBase64(bobRoot) } as never),
    },
  };
}

describe("the friend QR's in-person verification", () => {
  it("the fingerprint is the safety number's, over the account key, the root and the id", () => {
    expect(qrShowing(bobKey).fingerprint).toBe(
      Buffer.from(accountFingerprint(bobKey, bobRoot, BOB)).toString("base64url"),
    );
  });

  it("matches when the door proves the identity the code shows", async () => {
    expect(await checkFriendQr(qrShowing(bobKey), deps())).toEqual({ kind: "matched" });
  });

  it("refuses by name when the door proves another identity", async () => {
    // MUTATION: the comparison skipped — a substituted key is verified as Bob.
    expect(await checkFriendQr(qrShowing(otherKey), deps())).toEqual({
      kind: "fingerprint-mismatch",
    });
    expect(logger.error).toHaveBeenCalledWith("friend_qr.fingerprint_mismatch", expect.any(Error), {
      why: "fingerprint",
    });
  });

  it("refuses a door that answers for another account, or a chain the judge refused", async () => {
    // MUTATION: the door's account not held to the code's.
    expect(await checkFriendQr(qrShowing(bobKey), deps({ answeredBy: "mallory" }))).toEqual({
      kind: "fingerprint-mismatch",
    });
    const refused = async () => {
      throw new ServedRosterRefusedError(BOB, {
        anchor: "substituted",
        roster: "refused",
      } as never);
    };
    expect(await checkFriendQr(qrShowing(bobKey), deps({ read: refused }))).toEqual({
      kind: "fingerprint-mismatch",
    });
  });

  it("is unavailable — never a match — when the door could not be read or nothing is pinned", async () => {
    const offline = async () => {
      throw new Error("offline");
    };
    // MUTATION: a failed read taken as a match — a code verifies nothing it was compared with.
    expect(await checkFriendQr(qrShowing(bobKey), deps({ read: offline }))).toEqual({
      kind: "unavailable",
      reason: "door-read-failed",
    });
    expect(await checkFriendQr(qrShowing(bobKey), deps({ pinned: false }))).toEqual({
      kind: "unavailable",
      reason: "no-identity",
    });
  });

  it("a door that cannot be read: a code past its end on the server's clock is closed, one ahead is not", async () => {
    const offline = async () => {
      throw new Error("offline");
    };
    const qr = qrShowing(bobKey);
    // MUTATION: the end not read — a request is queued through a code already dead.
    expect(
      await checkFriendQr(qr, deps({ read: offline, serverMin: qr.door.expires_min })),
    ).toEqual({ kind: "closed" });
    expect(
      await checkFriendQr(qr, deps({ read: offline, serverMin: qr.door.expires_min - 1 })),
    ).toEqual({ kind: "unavailable", reason: "door-read-failed" });
  });

  it("an unmeasured clock never judges the code's end: the request goes, unverified", async () => {
    const offline = async () => {
      throw new Error("offline");
    };
    const qr = qrShowing(bobKey);
    // MUTATION: judged unmeasured — a phone clock ahead refuses a live code it could not read.
    expect(
      await checkFriendQr(
        qr,
        deps({ read: offline, serverMin: qr.door.expires_min + 60, measured: false }),
      ),
    ).toEqual({ kind: "unavailable", reason: "door-read-failed" });
  });

  it("a door whose chain was not judged current vouches for no one: unverified, never a match", async () => {
    // MUTATION: compared anyway — a stale or refused chain is recorded verified.
    expect(await checkFriendQr(qrShowing(bobKey), deps({ rosterCurrent: false }))).toEqual({
      kind: "unavailable",
      reason: "roster-not-current",
    });
    expect(logger.warn).toHaveBeenCalledWith("friend_qr.verify_unavailable", {
      reason: "roster-not-current",
    });
  });
});
