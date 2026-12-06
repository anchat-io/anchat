/**
 * The sender certificate: minted, parsed and
 * verified exactly, the twelve checks in order, each refusal by name. Pinned in
 * `tests/vectors/sender-cert.json`; the Rust core checks `verify_strict` of
 * each signature over its body (`native/crypto-core/tests/deposit_vectors.rs`).
 *
 * Regenerate only when the format changes, deliberately:
 *
 *   WRITE_SENDER_CERT_VECTORS=1 ./node_modules/.bin/jest specs/sender-cert --maxWorkers=1
 */
import fs from "node:fs";
import path from "node:path";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { MissingSuiteError, UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  ACCEPT_WINDOW_MS,
  CERT_EPOCH_S,
  CERT_LIFETIME_S,
  certBody,
  EPOCH_SKEW,
  mintSenderCert,
  parseSenderCert,
  recipientBinding,
  SenderCertError,
  senderCertFields,
  verifySenderCert,
  type SenderCertFields,
  type SenderStanding,
} from "@/data/crypto/v2/senderCert";
import { toHex } from "@/data/crypto/utils/encoding";
import { ed25519KeyPairFromSeed, ed25519SignDetached } from "@/data/crypto/core";

const FILE = path.join(__dirname, "..", "vectors", "sender-cert.json");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));

const ALICE = "11111111-1111-4111-8111-111111111111";
const ALICE_DEVICE = "ios-alice";
const BOB = "22222222-2222-4222-a222-222222222222";
const BOB_DEVICE = "android-bob";
/** 2026-09-21T13:46:40.123Z: inside an epoch, minutes from its edges. */
const MINT_MS = 1_790_000_000_123;
const DEVICE = ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x21));
const OTHER_DEVICE = ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x22));

interface VerifyCase {
  name: string;
  /** Extension 1, hex; absent for a layer that carries none. */
  ext1?: string;
  sealed_at_ms?: number;
  hint: { user_id: string; device_id: string };
  session: { user_id: string; device_id: string };
  self: { user_id: string; device_id: string };
  deposited_min: number;
  /** The sender roster held before, and after the one refresh. null: none held. */
  roster_held: number | null;
  roster_after_refresh: number | null;
  /** The standing rule's verdict on the sender device. */
  standing: "standing" | "lapsed" | "removed" | "credential-mismatch";
  device_ed25519_pub: string;
  /** "ok", a SenderCertError code, or the suite's error name. */
  expect: string;
}

interface Vectors {
  constants: {
    cert_epoch_s: number;
    cert_lifetime_s: number;
    epoch_skew: number;
    accept_window_ms: number;
  };
  certificates: Array<{
    name: string;
    cert_body: string;
    signature: string;
    ext1: string;
    device_ed25519_pub: string;
    valid: boolean;
  }>;
  verify: VerifyCase[];
}

/** A certificate over any fields, signed by `secretKey`: how malformed ones are made. */
function signed(fields: SenderCertFields, secretKey = DEVICE.secretKey): Uint8Array {
  const body = certBody(fields);
  return canonicalBytes([body, ed25519SignDetached(body, secretKey)]);
}

function build(): Vectors {
  const fields = senderCertFields({
    suite: 1,
    senderUserId: ALICE,
    senderDeviceId: ALICE_DEVICE,
    rosterVersion: 7,
    recipientUserId: BOB,
    recipientDeviceId: BOB_DEVICE,
    nowMs: MINT_MS,
  });
  const ext1 = mintSenderCert({
    suite: 1,
    senderUserId: ALICE,
    senderDeviceId: ALICE_DEVICE,
    rosterVersion: 7,
    recipientUserId: BOB,
    recipientDeviceId: BOB_DEVICE,
    nowMs: MINT_MS,
    deviceSecretKey: DEVICE.secretKey,
  });
  const cert = parseSenderCert(ext1);
  const tamperedSig = cert.signature.slice();
  tamperedSig[0] ^= 1;
  // Bound to another device after signing: every check before the signature holds.
  const otherBody = certBody({
    ...fields,
    recipientBinding: recipientBinding(BOB, "ios-bob", fields.epoch),
  });
  const sealedAt = MINT_MS + 1000;
  const depositedMin = Math.floor((MINT_MS + 30_000) / 60_000);

  const base: VerifyCase = {
    name: "",
    ext1: toHex(ext1),
    sealed_at_ms: sealedAt,
    hint: { user_id: ALICE, device_id: ALICE_DEVICE },
    session: { user_id: ALICE, device_id: ALICE_DEVICE },
    self: { user_id: BOB, device_id: BOB_DEVICE },
    deposited_min: depositedMin,
    roster_held: 7,
    roster_after_refresh: 7,
    standing: "standing",
    device_ed25519_pub: toHex(DEVICE.publicKey),
    expect: "ok",
  };
  const v = (name: string, edit: Partial<VerifyCase>, expect: string): VerifyCase => ({
    ...base,
    ...edit,
    name,
    expect,
  });
  const nextEpochFields = { ...fields };
  const verify: VerifyCase[] = [
    v("a sound certificate", {}, "ok"),
    v(
      "a roster behind it, caught up by the refresh",
      { roster_held: 6, roster_after_refresh: 7 },
      "ok",
    ),
    v("a roster ahead of it", { roster_held: 9, roster_after_refresh: 9 }, "ok"),
    // 1
    v(
      "no certificate and no sealed_at",
      { ext1: undefined, sealed_at_ms: undefined },
      "SENDER_CERT_MISSING",
    ),
    v("a certificate without sealed_at", { sealed_at_ms: undefined }, "SENDER_CERT_MALFORMED"),
    v("sealed_at without a certificate", { ext1: undefined }, "SENDER_CERT_MALFORMED"),
    // 2
    v(
      "a body of eight fields",
      {
        ext1: toHex(
          canonicalBytes([
            canonicalBytes(["anchat-sender-cert-v1", 1, ALICE, ALICE_DEVICE, 7, 1, 2, 3]),
            new Uint8Array(64),
          ]),
        ),
      },
      "SENDER_CERT_MALFORMED",
    ),
    v(
      "another label",
      {
        ext1: toHex(
          canonicalBytes([
            canonicalBytes([
              "anchat-sender-cert-v2",
              1,
              ALICE,
              ALICE_DEVICE,
              7,
              fields.epoch,
              fields.notBefore,
              fields.notAfter,
              fields.recipientBinding,
            ]),
            cert.signature,
          ]),
        ),
      },
      "SENDER_CERT_MALFORMED",
    ),
    v(
      "a decimal with a leading zero",
      {
        ext1: toHex(
          canonicalBytes([
            canonicalBytes([
              "anchat-sender-cert-v1",
              1,
              ALICE,
              ALICE_DEVICE,
              "07",
              fields.epoch,
              fields.notBefore,
              fields.notAfter,
              fields.recipientBinding,
            ]),
            cert.signature,
          ]),
        ),
      },
      "SENDER_CERT_MALFORMED",
    ),
    v(
      "a window longer than a day",
      { ext1: toHex(signed({ ...fields, notAfter: fields.notAfter + 1 })) },
      "SENDER_CERT_MALFORMED",
    ),
    v(
      "an epoch that is not its not_before's",
      { ext1: toHex(signed({ ...fields, epoch: fields.epoch + 1 })) },
      "SENDER_CERT_MALFORMED",
    ),
    v(
      "a 63-byte signature",
      {
        ext1: toHex(canonicalBytes([cert.body, cert.signature.slice(0, 63)])),
      },
      "SENDER_CERT_MALFORMED",
    ),
    // 3
    v(
      "a suite nobody knows",
      { ext1: toHex(signed({ ...fields, suite: 9 })) },
      "unsupported_suite",
    ),
    // A certificate is never a session's object: no suite, or a
    // session suite, is refused by name and final; the pipeline goes on past it.
    v("suite 0", { ext1: toHex(signed({ ...fields, suite: 0 })) }, "SENDER_CERT_NO_SUITE"),
    v(
      "suite 2, a session suite",
      { ext1: toHex(signed({ ...fields, suite: 2 })) },
      "SENDER_CERT_WRONG_SCOPE",
    ),
    // 4
    v(
      "a hint naming another device",
      { hint: { user_id: ALICE, device_id: "ios-other" } },
      "SENDER_HINT_MISMATCH",
    ),
    // 5
    v(
      "a session with another device",
      { session: { user_id: ALICE, device_id: "ios-other" } },
      "SENDER_SESSION_MISMATCH",
    ),
    // 6
    v(
      "a roster still behind after the refresh",
      { roster_held: 6, roster_after_refresh: 6 },
      "SENDER_CERT_ROSTER_AHEAD",
    ),
    v(
      "no roster held",
      { roster_held: null, roster_after_refresh: null },
      "SENDER_CERT_ROSTER_AHEAD",
    ),
    // 7
    v("a sender device removed", { standing: "removed" }, "SENDER_CERT_DEVICE_NOT_STANDING"),
    v("a sender device lapsed", { standing: "lapsed" }, "SENDER_CERT_DEVICE_NOT_STANDING"),
    // 8
    v(
      "signed by another key",
      { ext1: toHex(signed(fields, OTHER_DEVICE.secretKey)) },
      "SENDER_CERT_BAD_SIGNATURE",
    ),
    v(
      "a body changed after signing",
      {
        ext1: toHex(canonicalBytes([otherBody, cert.signature])),
      },
      "SENDER_CERT_BAD_SIGNATURE",
    ),
    // 9
    v(
      "bound to another device of the recipient",
      { self: { user_id: BOB, device_id: "ios-bob" } },
      "SENDER_CERT_MISBOUND",
    ),
    v(
      "bound to another epoch",
      {
        ext1: toHex(
          signed({
            ...nextEpochFields,
            recipientBinding: recipientBinding(BOB, BOB_DEVICE, fields.epoch + 1),
          }),
        ),
      },
      "SENDER_CERT_MISBOUND",
    ),
    // 10
    v(
      "deposited two epochs later",
      {
        deposited_min: depositedMin + (2 * CERT_EPOCH_S) / 60 + 1440,
        sealed_at_ms: sealedAt,
      },
      "SENDER_CERT_EPOCH_SKEW",
    ),
    // 11
    v(
      "sealed before the certificate",
      { sealed_at_ms: fields.notBefore * 1000 - 1 },
      "SENDER_CERT_EXPIRED",
    ),
    v(
      "sealed after the certificate",
      {
        sealed_at_ms: fields.notAfter * 1000 + 1,
        deposited_min: Math.floor((fields.notAfter * 1000 + 1) / 60_000),
      },
      "SENDER_CERT_EXPIRED",
    ),
    // 12
    v(
      "accepted sixteen minutes after its sealing",
      {
        deposited_min: Math.floor((sealedAt + ACCEPT_WINDOW_MS) / 60_000) + 2,
      },
      "DEPOSIT_STALE",
    ),
  ];

  return {
    constants: {
      cert_epoch_s: CERT_EPOCH_S,
      cert_lifetime_s: CERT_LIFETIME_S,
      epoch_skew: EPOCH_SKEW,
      accept_window_ms: ACCEPT_WINDOW_MS,
    },
    certificates: [
      {
        name: "a minted certificate",
        cert_body: toHex(cert.body),
        signature: toHex(cert.signature),
        ext1: toHex(ext1),
        device_ed25519_pub: toHex(DEVICE.publicKey),
        valid: true,
      },
      {
        name: "a flipped signature byte",
        cert_body: toHex(cert.body),
        signature: toHex(tamperedSig),
        ext1: toHex(canonicalBytes([cert.body, tamperedSig])),
        device_ed25519_pub: toHex(DEVICE.publicKey),
        valid: false,
      },
      {
        name: "another body under the signature",
        cert_body: toHex(otherBody),
        signature: toHex(cert.signature),
        ext1: toHex(canonicalBytes([otherBody, cert.signature])),
        device_ed25519_pub: toHex(DEVICE.publicKey),
        valid: false,
      },
    ],
    verify,
  };
}

if (process.env.WRITE_SENDER_CERT_VECTORS === "1") {
  fs.writeFileSync(FILE, JSON.stringify(build(), null, 2) + "\n");
}
const vectors: Vectors = JSON.parse(fs.readFileSync(FILE, "utf8"));

function inputOf(c: VerifyCase, refreshes: { n: number }) {
  let held = c.roster_held;
  return {
    extensions: {
      senderCert: c.ext1 === undefined ? undefined : fromHex(c.ext1),
      sealedAtMs: c.sealed_at_ms,
    },
    hint: { senderUserId: c.hint.user_id, senderDeviceId: c.hint.device_id },
    session: { peerUserId: c.session.user_id, peerDeviceId: c.session.device_id },
    self: { userId: c.self.user_id, deviceId: c.self.device_id },
    depositedMin: c.deposited_min,
    senderRoster: {
      heldVersion: async () => held,
      refresh: async () => {
        refreshes.n += 1;
        held = c.roster_after_refresh;
      },
    },
    senderStanding: async (): Promise<SenderStanding> =>
      c.standing === "standing"
        ? { standing: true, ed25519Pub: fromHex(c.device_ed25519_pub) }
        : { standing: false, reason: c.standing },
  };
}

function refusalOf(err: unknown): string {
  if (err instanceof SenderCertError) return err.code;
  if (err instanceof UnsupportedSuiteError) return "unsupported_suite";
  if (err instanceof MissingSuiteError) return "no_suite";
  throw err;
}

describe("sender certificate constants", () => {
  it("are the protocol's", () => {
    expect(vectors.constants).toEqual({
      cert_epoch_s: 86400,
      cert_lifetime_s: 86400,
      epoch_skew: 1,
      accept_window_ms: 900000,
    });
  });
});

describe("minting", () => {
  it("is the vector's certificate, byte for byte", () => {
    // MUTATION: any field of `certBody` moved, or not_before not floored to the minute.
    const ext1 = mintSenderCert({
      suite: 1,
      senderUserId: ALICE,
      senderDeviceId: ALICE_DEVICE,
      rosterVersion: 7,
      recipientUserId: BOB,
      recipientDeviceId: BOB_DEVICE,
      nowMs: MINT_MS,
      deviceSecretKey: DEVICE.secretKey,
    });
    expect(toHex(ext1)).toBe(vectors.certificates[0].ext1);
    const cert = parseSenderCert(ext1);
    expect(cert.notBefore % 60).toBe(0);
    expect(cert.notAfter - cert.notBefore).toBe(CERT_LIFETIME_S);
    expect(cert.epoch).toBe(Math.floor(cert.notBefore / CERT_EPOCH_S));
  });
});

describe("the twelve checks, in order", () => {
  it.each(vectors.verify)("$name → $expect", async c => {
    const refreshes = { n: 0 };
    let caught: unknown = null;
    let result: Awaited<ReturnType<typeof verifySenderCert>> | null = null;
    try {
      result = await verifySenderCert(inputOf(c, refreshes));
    } catch (err) {
      caught = err;
    }
    // MUTATION: drop any one check of `verifySenderCert`, or move it — its case
    // is accepted, or refused under the name of a later check.
    if (c.expect === "ok") {
      expect(caught).toBeNull();
      expect(result?.senderDeviceId).toBe(c.hint.device_id);
    } else {
      expect(caught).not.toBeNull();
      expect(refusalOf(caught)).toBe(c.expect);
    }
    // The roster is refreshed once, and only when the held one is behind.
    // MUTATION: refresh on every certificate, or refresh again after the first.
    const behind = c.roster_held === null || c.roster_held < 7;
    if (c.expect === "ok" || c.expect === "SENDER_CERT_ROSTER_AHEAD") {
      expect(refreshes.n).toBe(behind ? 1 : 0);
    }
  });

  it("a roster that is behind is waiting, not a refusal of the message", async () => {
    const c = vectors.verify.find(x => x.expect === "SENDER_CERT_ROSTER_AHEAD") as VerifyCase;
    // MUTATION: `final` true for every code — a message whose sender's roster
    // has not caught up yet is dropped for good.
    await expect(verifySenderCert(inputOf(c, { n: 0 }))).rejects.toMatchObject({
      code: "SENDER_CERT_ROSTER_AHEAD",
      final: false,
    });
    const removed = vectors.verify.find(x => x.standing === "removed") as VerifyCase;
    await expect(verifySenderCert(inputOf(removed, { n: 0 }))).rejects.toMatchObject({
      code: "SENDER_CERT_DEVICE_NOT_STANDING",
      final: true,
      standing: "removed",
    });
  });

  it("a listed device whose credential is not held yet is waiting, not a refusal of the message", async () => {
    const c = vectors.verify.find(x => x.standing === "removed") as VerifyCase;
    // MUTATION: `final` true for `credential-unheld` — a recovered contact's new phone's group
    //   message is dropped for good before anything could judge its device.
    await expect(
      verifySenderCert({
        ...inputOf(c, { n: 0 }),
        senderStanding: async () => ({ standing: false, reason: "credential-unheld" }),
      }),
    ).rejects.toMatchObject({
      code: "SENDER_CERT_DEVICE_NOT_STANDING",
      final: false,
      standing: "credential-unheld",
    });
    for (const reason of ["lapsed", "credential-mismatch"] as const) {
      await expect(
        verifySenderCert({
          ...inputOf(c, { n: 0 }),
          senderStanding: async () => ({ standing: false, reason }),
        }),
      ).rejects.toMatchObject({ final: true, standing: reason });
    }
  });

  it("every refusal of the protocol has a case", () => {
    const codes = new Set(vectors.verify.map(c => c.expect));
    for (const code of [
      "SENDER_CERT_MISSING",
      "SENDER_CERT_MALFORMED",
      "SENDER_CERT_NO_SUITE",
      "SENDER_CERT_WRONG_SCOPE",
      "unsupported_suite",
      "SENDER_HINT_MISMATCH",
      "SENDER_SESSION_MISMATCH",
      "SENDER_CERT_ROSTER_AHEAD",
      "SENDER_CERT_DEVICE_NOT_STANDING",
      "SENDER_CERT_BAD_SIGNATURE",
      "SENDER_CERT_MISBOUND",
      "SENDER_CERT_EPOCH_SKEW",
      "SENDER_CERT_EXPIRED",
      "DEPOSIT_STALE",
    ]) {
      expect(codes.has(code)).toBe(true);
    }
  });
});
