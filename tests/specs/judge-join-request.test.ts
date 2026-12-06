/**
 * What the approving phone checks before it shows a single code.
 *
 * The server relays the request, the challenge and the reveal — and the server
 * is the adversary. So `judgeJoinRequest` re-checks all of it on the
 * approver: the credential is this account's, the request is signed by that
 * credential's key, the challenge on record is the one THIS device sent, and
 * the revealed nonce opens the commit. Each refusal below is built so that
 * exactly one check stands between it and a code on screen.
 *
 * The requests are made exactly as `joinAsNewDevice` makes them: real
 * credentials, real signatures, real commits.
 */
import nacl from "tweetnacl";

import {
  judgeJoinRequest,
  verifyJoinRequest,
  type JoinRequestWire,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import type { AccountJoinRequestRow } from "@/data/repositories/AccountJoinRequestRepository";
import { credentialHash } from "@/data/crypto/v2/roster";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import {
  joinCode,
  joinCommit,
  joinRequestBytes,
  signAsDevice,
} from "@/data/crypto/v2/joinProtocol";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { testAccount, testDevice, type TestAccount, type TestDevice } from "../helpers/rosterChain";

// The decoy codes are drawn from the gated CSPRNG.
beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x11);
// The seed-holder's second account key: same user id, a key of its own.
const forger = testAccount(alice.userId, 0x99);
const newPhone = testDevice(alice, "android-new", 0x51);
const AT = "2026-09-25T10:00:00.000Z";
const NONCE_D = new Uint8Array(32).fill(0xd1);
const NONCE_A = new Uint8Array(32).fill(0xa1);

interface Build {
  account?: TestAccount;
  device?: TestDevice;
  /** The id the request claims, when it differs from the credential's. */
  claimedDeviceId?: string;
  /** Sign the request with this key instead of the device's own. */
  signWith?: Uint8Array;
  /** The nonce the commit was made with; the reveal is always `NONCE_D`. */
  committedNonce?: Uint8Array;
  /** Carry these commit bytes verbatim instead of computing them (base64). */
  commit?: string;
  nonceA?: Uint8Array | null;
  nonceD?: Uint8Array | null;
}

/** A request as `device.join-list` serves it, built like `joinAsNewDevice` builds one. */
function request(b: Build = {}): JoinRequestWire {
  const account = b.account ?? alice;
  const device = b.device ?? newPhone;
  const credentialBytes = encodeCredential(
    signDeviceCredential(device.credential, account.identity),
  );
  const commit = b.commit
    ? fromBase64(b.commit)
    : joinCommit(alice.userId, credentialHash(device.credential), b.committedNonce ?? NONCE_D);
  const deviceId = b.claimedDeviceId ?? device.deviceId;
  const sig = signAsDevice(
    joinRequestBytes({ userId: alice.userId, deviceId, credentialBytes, commit, createdAt: AT }),
    b.signWith ?? device.secretKey,
  );
  return {
    device_id: deviceId,
    credential: toBase64(credentialBytes),
    request_sig: toBase64(sig),
    platform: "android",
    display_name: "Pixel",
    commit: toBase64(commit),
    nonce_a: b.nonceA === null ? null : toBase64(b.nonceA ?? NONCE_A),
    nonce_d: b.nonceD === null ? null : toBase64(b.nonceD ?? NONCE_D),
    status: "pending",
    created_at: AT,
    expires_at_ms: Date.parse(AT) + 10 * 60 * 1000,
  };
}

type Local = Pick<AccountJoinRequestRow, "nonce_a" | "pinned_cred_hash" | "pinned_commit">;

/**
 * What `challengeJoinRequest` records when it answers `answered`: its own
 * nonce_a, pinned to the credential hash and commit it verified.
 */
function pinOf(answered: JoinRequestWire, nonceA: Uint8Array | null = NONCE_A): Local {
  const v = verifyJoinRequest(answered, alice.userId, alice.identity.publicKey);
  if (v.kind !== "verified") throw new Error(`pinOf: ${v.reason}`);
  return {
    nonce_a: nonceA ? toBase64(nonceA) : null,
    pinned_cred_hash: toBase64(v.credHash),
    pinned_commit: answered.commit,
  };
}

/**
 * By default, judge the request this device answered and pinned. A request
 * whose signatures do not verify could never have been pinned; for those the
 * pin is the honest request's, and the refusal comes before the pin is read.
 */
const defaultPin = (r: JoinRequestWire): Local =>
  verifyJoinRequest(r, alice.userId, alice.identity.publicKey).kind === "verified"
    ? pinOf(r)
    : pinOf(request());

/** Server time on the day the new phone minted its credential. */
const CLOCK = { nowMs: Date.parse(newPhone.credential.createdAt), quantumMs: 24 * 60 * 60 * 1000 };

const judge = (r: JoinRequestWire, local: Local | null = defaultPin(r), clock = CLOCK) =>
  judgeJoinRequest(r, local, alice.userId, alice.identity.publicKey, clock);

describe("judgeJoinRequest", () => {
  it("is ready on an honest request, and the real code is among the choices", () => {
    const verdict = judge(request());
    expect(verdict.kind).toBe("ready");
    if (verdict.kind !== "ready") return;
    const real = joinCode(alice.userId, credentialHash(newPhone.credential), NONCE_D, NONCE_A);
    expect(verdict.code).toBe(real);
    expect(verdict.choices).toHaveLength(3);
    expect(verdict.choices).toContain(real);
    expect(verdict.credHash).toEqual(credentialHash(newPhone.credential));
  });

  it("waits, without a code, until the new device has revealed its nonce", () => {
    // The code does not exist before the reveal; showing anything here would
    // be showing a guess.
    expect(judge(request({ nonceD: null }))).toEqual({ kind: "waiting" });
  });

  it("refuses a credential another account key signed", () => {
    // The seed holder cannot mint a credential under the REAL I_acct without
    // the seed — but a server can serve one signed by any key it likes.
    // MUTATION: without the `verifyAccountIdentitySignature` check this is
    // "ready": everything else about the request is internally consistent.
    expect(judge(request({ account: forger }))).toEqual({
      kind: "refused",
      reason: "credential-not-signed-by-account",
    });
  });

  it("refuses a credential for another account", () => {
    const stranger = testAccount("33333333-3333-4333-8333-333333333333", 0x33);
    expect(
      judge(request({ account: stranger, device: testDevice(stranger, "android-new", 0x51) })),
    ).toEqual({ kind: "refused", reason: "not-this-account" });
  });

  it("refuses a request that claims a device id its credential does not name", () => {
    // Signed by the credential's key, over the claimed id: consistent in every
    // way but the one this check compares.
    expect(judge(request({ claimedDeviceId: "android-other" }))).toEqual({
      kind: "refused",
      reason: "not-this-account",
    });
  });

  it("refuses a request its credential's key did not sign", () => {
    // MUTATION: without `verifyDeviceSignature` the server could attach any
    // credential to any request.
    const other = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x77));
    expect(judge(request({ signWith: other.secretKey }))).toEqual({
      kind: "refused",
      reason: "request-signature-invalid",
    });
  });

  it("refuses a reveal that does not open the commit", () => {
    // The commit was made to one nonce and another is revealed: a server that
    // learnt nonce_a first and ground a new nonce_d to steer the code.
    // MUTATION: without `joinCommitOpens` this is "ready".
    expect(judge(request({ committedNonce: new Uint8Array(32).fill(0xd9) }))).toEqual({
      kind: "refused",
      reason: "commit-does-not-open",
    });
  });

  it("refuses a challenge on record that is not the one this device sent", () => {
    // The server substituted its own nonce_a: it would be choosing the code.
    // The reveal is honest and opens the commit, so the only thing that tells
    // this from the ready case is the comparison with our recorded nonce.
    expect(judge(request({ nonceA: new Uint8Array(32).fill(0xee) }))).toEqual({
      kind: "refused",
      reason: "challenge-not-ours",
    });
  });

  it("refuses when this device never sent a challenge at all", () => {
    // Nothing recorded: no pin either, so the request cannot be the one we answered.
    expect(judge(request(), null)).toEqual({ kind: "refused", reason: "request-changed" });
    // A pin with no nonce beside it: the challenge on record is not ours.
    // MUTATION: dropping `!local.nonce_a ||` from the challenge check throws
    // (fromBase64(null)) instead of refusing.
    const r = request();
    expect(judge(r, pinOf(r, null))).toEqual({ kind: "refused", reason: "challenge-not-ours" });
  });

  it("refuses a credential swapped after the pin, even one the account key really signed", () => {
    // The server holds the seed: it can mint a second credential for the
    // same device id, signed by the REAL account key, and sign a request with
    // it — keeping the commit bytes this device pinned. Every signature
    // checks and the commit pin matches; only the credential pin tells it
    // from the request this device answered.
    // MUTATION: removing the `pinned_cred_hash` comparison lets the request
    // through to the reveal, which then refuses it as "commit-does-not-open"
    // instead of "request-changed" (a key-swapped request judged as a bad
    // reveal).
    const answered = request();
    const swappedDevice = testDevice(alice, newPhone.deviceId, 0x61);
    const swapped = request({ device: swappedDevice, commit: answered.commit });
    expect(swapped.commit).toBe(answered.commit);
    expect(swapped.credential).not.toBe(answered.credential);
    expect(verifyJoinRequest(swapped, alice.userId, alice.identity.publicKey).kind).toBe(
      "verified",
    );
    expect(judge(swapped, pinOf(answered))).toEqual({ kind: "refused", reason: "request-changed" });
  });

  it("refuses a commit swapped after the pin, credential unchanged", () => {
    // Same credential, a commit ground to a nonce_d of the server's choosing,
    // re-signed with the device key (the server holds that too, for a device
    // it made), revealed honestly so the commit opens.
    // MUTATION: removing the `pinned_commit` comparison makes this "ready".
    const answered = request();
    const ground = new Uint8Array(32).fill(0xd7);
    const swapped = request({ committedNonce: ground, nonceD: ground });
    expect(swapped.commit).not.toBe(answered.commit);
    expect(swapped.credential).toBe(answered.credential);
    expect(judge(swapped, pinOf(answered))).toEqual({ kind: "refused", reason: "request-changed" });
  });

  it("refuses a pin recorded without a commit, rather than skipping the comparison", () => {
    // MUTATION: dropping `!local.pinned_commit ||` throws on fromBase64(null).
    const r = request();
    expect(judge(r, { ...pinOf(r), pinned_commit: null })).toEqual({
      kind: "refused",
      reason: "request-changed",
    });
  });
});

describe("verifyJoinRequest", () => {
  it("returns the credential hash and commit it verified", () => {
    const r = request();
    const v = verifyJoinRequest(r, alice.userId, alice.identity.publicKey);
    expect(v.kind).toBe("verified");
    if (v.kind !== "verified") return;
    expect(v.credHash).toEqual(credentialHash(newPhone.credential));
    expect(toBase64(v.commit)).toBe(r.commit);
  });

  it("refuses before any pin is consulted", () => {
    // The same refusals judgeJoinRequest gives, from the signatures alone.
    expect(
      verifyJoinRequest(request({ account: forger }), alice.userId, alice.identity.publicKey),
    ).toEqual({ kind: "refused", reason: "credential-not-signed-by-account" });
    const other = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x77));
    expect(
      verifyJoinRequest(
        request({ signWith: other.secretKey }),
        alice.userId,
        alice.identity.publicKey,
      ),
    ).toEqual({ kind: "refused", reason: "request-signature-invalid" });
  });
});

describe("a credential dated past server time", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const fromTheFuture = testDevice(alice, "android-ahead", 0x52, "2027-01-01T00:00:00.000Z");

  it("is refused before a code is shown: no approval could list it", () => {
    const r = request({ device: fromTheFuture });
    // MUTATION: without the check the owner picks a code and the approval
    // the server refuses as dated in the future follows.
    expect(judge(r, pinOf(r))).toEqual({ kind: "refused", reason: "credential-dated-ahead" });
  });

  it("is judged on server time: the same credential is fine once that day comes", () => {
    const r = request({ device: fromTheFuture });
    expect(
      judge(r, pinOf(r), { nowMs: Date.parse("2027-01-01T00:00:00.000Z"), quantumMs: DAY }).kind,
    ).toBe("ready");
  });

  it("allows a credential one signing step and the skew ahead — two phones' measures differ", () => {
    const nearly = testDevice(alice, "android-near", 0x53, "2026-09-26T00:00:00.000Z");
    const r = request({ device: nearly });
    const at = (iso: string) => judge(r, pinOf(r), { nowMs: Date.parse(iso), quantumMs: DAY }).kind;
    // MUTATION: without the step, a credential half a day ahead is refused.
    expect(at("2026-09-25T12:00:00.000Z")).toBe("ready");
    // MUTATION: without the skew, one a day and two minutes ahead is refused.
    expect(at("2026-09-24T23:58:00.000Z")).toBe("ready");
    // Past the step and the skew: refused.
    expect(at("2026-09-24T23:54:00.000Z")).toBe("refused");
  });
});
