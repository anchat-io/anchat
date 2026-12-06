/**
 * The roster chain's shared test vectors: the TS client and the Go
 * server must compute the SAME bytes, the SAME hashes and the SAME verdicts.
 *
 * `tests/vectors/roster-chain.json` is committed and read by both this file and
 * `serverless/oramahost/rosterchain_test.go`. Regenerate it only when the
 * format itself changes, deliberately:
 *
 *   WRITE_ROSTER_VECTORS=1 pnpm test -- tests/specs/roster-vectors
 */
import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";

import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import { canonicalRosterBase } from "@/data/crypto/v2/canonical";
import {
  accountSignedBytes,
  cosignedBytes,
  rosterEntryFor,
  rosterLinkHash,
  type SignedRoster,
} from "@/data/crypto/v2/roster";
import { parseRosterBlob, serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import { NO_RECOVERY_KEY, walkChain } from "@/data/crypto/v2/rosterChain";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { isStrictTime } from "@/data/crypto/v2/strictTime";
import { MissingSuiteError, UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import { OTHER_SUITE, registerOtherSuite } from "../helpers/otherSuite";
import {
  forgeCosignature,
  genesis,
  isoPlus,
  next,
  nextFields,
  renewed,
  signUnchecked,
  testAccount,
  testDevice,
  WALK_NOT_AFTER,
} from "../helpers/rosterChain";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";

const FILE = path.join(__dirname, "..", "vectors", "roster-chain.json");
// A swap needs a second suite that is KNOWN: the chain refuses it as a signature
// that does not cover those bytes, which is the binding (the Go side registers
// the same suite for its walk).
registerOtherSuite();
const DAY = 24 * 60 * 60 * 1000;

interface WireLink {
  roster_blob: string;
  account_sig: string;
  cosig: string;
}

interface Vectors {
  user_id: string;
  account_public_key: string;
  links: Array<
    WireLink & {
      base_hex: string;
      cosigned_hex: string;
      account_signed_hex: string;
      hash_hex: string;
    }
  >;
  /** Further chains a verifier must accept whole (role moves). */
  accepted: Array<{ name: string; links: WireLink[]; primary: string }>;
  /** Chains a verifier must refuse, and where. */
  refused: Array<{
    name: string;
    links: WireLink[];
    stop_version: number;
    reason: string;
  }>;
  /**
   * Blobs both parsers must refuse outright. `suite_reason` is set when the
   * refusal is the cipher suite's own fact: `no_suite` (absent or
   * nonsense) or `unsupported_suite` (a suite the build does not know).
   */
  unparseable: Array<{
    name: string;
    link: WireLink;
    suite_reason?: "no_suite" | "unsupported_suite";
  }>;
  /** Times both strict parsers must accept, or refuse. */
  times: Array<{ value: string; valid: boolean }>;
  /** Ed25519 cases the strict verifier must refuse (non-canonical S). */
  ed25519: Array<{
    name: string;
    public_key: string;
    message: string;
    signature: string;
    valid: boolean;
  }>;
}

function wire(r: SignedRoster): WireLink {
  return {
    roster_blob: serializeRosterBlob(r),
    account_sig: toBase64(r.accountSig),
    cosig: toBase64(r.cosig),
  };
}

/** A served link's blob with one field bent, signatures untouched. */
function bent(r: SignedRoster, edit: (blob: Record<string, unknown>) => void): WireLink {
  const w = wire(r);
  const blob = JSON.parse(w.roster_blob) as Record<string, unknown>;
  edit(blob);
  return { ...w, roster_blob: JSON.stringify(blob) };
}

/** The signed link with its suite changed to another KNOWN one, signatures untouched. */
function swappedSuite(r: SignedRoster): SignedRoster {
  return { ...r, suite: OTHER_SUITE };
}

function build(): Vectors {
  const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x11);
  const phone = testDevice(alice, "ios-phone", 0x21);
  const tablet = testDevice(alice, "android-tablet", 0x22);
  const newPhone = testDevice(alice, "ios-newphone", 0x23);
  const thief = testDevice(alice, "android-thief", 0x66);
  const phoneImpostor = testDevice(alice, "ios-phone", 0x67);

  // ---- THE MAIN CHAIN: every kind of link, accepted in order ----
  //
  //   v1  genesis: the phone, primary
  //   v2  the phone adds the tablet
  //   v3  the tablet revokes the phone — the primary leaves, the co-signer takes it
  //   v4  a recovery adds the new phone and revokes the tablet — the new phone is primary
  //   v5  a month on, the new phone renews itself
  //   v6  the new phone adds the watch
  //   v7  the new phone hands the primary role to the watch
  //   v8  months on, both have lapsed: the watch, primary, revives alone
  const later = "2026-10-30T12:00:00.000Z";
  const muchLater = "2027-02-01T12:00:00.000Z";
  const watch = testDevice(alice, "watch", 0x26, "2026-10-30T10:00:00.000Z");
  const g = genesis(alice, phone);
  const v2 = next(alice, g, { add: [tablet], by: phone });
  const v3 = next(alice, v2, { remove: [phone.deviceId], by: tablet });
  const v4 = next(alice, v3, { add: [newPhone], remove: [tablet.deviceId], by: "recovery" });
  const newPhoneRenewed = renewed(newPhone, later);
  const v5 = next(alice, v4, { renew: newPhoneRenewed, by: newPhone, issuedAt: later });
  const v6 = next(alice, v5, { add: [watch], by: newPhoneRenewed, issuedAt: later });
  const v7 = next(alice, v6, { by: newPhoneRenewed, issuedAt: later, primary: watch.deviceId });
  const watchRevived = renewed(watch, muchLater);
  const v8 = next(alice, v7, {
    renew: watchRevived,
    remove: [newPhone.deviceId],
    by: watch,
    issuedAt: muchLater,
  });

  // ---- MORE ACCEPTED CHAINS: the role's other moves ----
  // A companion whose credential is short (minted earlier) and one that is not.
  const oldTablet = testDevice(alice, "android-old", 0x31, "2026-07-01T10:00:00.000Z");
  const laptop = testDevice(alice, "laptop", 0x32);
  const gTwo = genesis(alice, phone);
  const twoAdded = next(alice, gTwo, { add: [laptop, oldTablet], by: phone });
  const afterLapse = "2026-10-01T12:00:00.000Z";
  // The primary forgets itself: the successor is the device renewed latest.
  const phoneForgets = next(alice, twoAdded, { remove: [phone.deviceId], by: phone });
  // A valid companion's link prunes the lapsed one, keeps the primary.
  const laptopPrunes = next(alice, twoAdded, {
    remove: [oldTablet.deviceId],
    by: laptop,
    issuedAt: afterLapse,
  });
  // The primary lapsed, a companion still valid: the companion takes the role.
  const shortPhone = testDevice(alice, "ios-short", 0x33, "2026-07-01T10:00:00.000Z");
  const gShort = genesis(alice, shortPhone);
  const shortAdds = next(alice, gShort, { add: [laptop], by: shortPhone });
  const laptopMoves = next(alice, shortAdds, {
    remove: [shortPhone.deviceId],
    by: laptop,
    issuedAt: afterLapse,
  });

  // The primary lapsed and is still listed; a valid companion forgets itself,
  // pruning it: the successor is the device that stays.
  const shortAddsTwo = next(alice, gShort, { add: [laptop, tablet], by: shortPhone });
  const laptopForgets = next(alice, shortAddsTwo, {
    remove: [laptop.deviceId, shortPhone.deviceId],
    by: laptop,
    issuedAt: afterLapse,
  });
  // The same, with no device staying: an empty roster, signed by a companion.
  const companionLast = next(alice, shortAdds, {
    remove: [laptop.deviceId, shortPhone.deviceId],
    by: laptop,
    issuedAt: afterLapse,
  });

  // The last device forgets itself: no device, no primary.
  const gLast = genesis(alice, phone);
  const lastForgets = next(alice, gLast, { remove: [phone.deviceId], by: phone, primary: "" });

  // ---- REFUSED ----
  const forgedCosigner = next(alice, g, { add: [thief], by: thief });
  const cleared = next(alice, v3, { clear: [phone.deviceId], by: tablet });
  const droppedTablet = next(alice, v2, { drop: [tablet.deviceId], by: phone });
  const tabletTwice = next(alice, v2, { add: [tablet], by: phone });
  const phoneBack = next(alice, cleared, { add: [phone], by: tablet, primary: tablet.deviceId });
  const phoneRekeyedByTablet = next(alice, v2, { rekey: [phoneImpostor], by: tablet });
  const phoneRekeyedByRecovery = next(alice, v2, { rekey: [phoneImpostor], by: "recovery" });
  const gNoWords = genesis(alice, phone, NO_RECOVERY_KEY);
  const recoveredNoWords = forgeCosignature(
    alice,
    {
      ...gNoWords,
      rosterVersion: 2,
      prevRosterHash: rosterLinkHash(gNoWords),
      authorization: { kind: "recovery" },
      primaryDeviceId: newPhone.deviceId,
      devices: [...gNoWords.devices, rosterEntryFor(newPhone.credential)],
    },
    alice.recovery.secretKey,
  );
  // A renewal that keeps the window but swaps a key: the keys never change.
  const phoneOtherKeys = {
    ...renewed(phone, later),
    credential: { ...renewed(phone, later).credential, x25519Pub: new Uint8Array(32).fill(0x99) },
  };
  const renewsWithNewKeys = next(alice, v2, { renew: phoneOtherKeys, by: phone, issuedAt: later });
  // A renewal that keeps the delivery key it replaces (rule 4 as amended):
  // the three identity keys stay, the delivery key moves.
  // MUTATION: drop the delivery-key comparison in `renewalRefusal` (TS or Go)
  // and this vector is accepted.
  const phoneSameDelivery = {
    ...renewed(phone, later),
    delivery: phone.delivery,
    credential: {
      ...renewed(phone, later).credential,
      deliveryKeysHash: phone.credential.deliveryKeysHash,
    },
  };
  const renewsKeepingDelivery = next(alice, v2, {
    renew: phoneSameDelivery,
    by: phone,
    issuedAt: later,
  });
  const renewsTooLong = next(alice, v2, {
    renew: renewed(phone, later, 91 * DAY),
    by: phone,
    issuedAt: later,
  });
  const renewsAndRekeysTablet = next(alice, v2, {
    renew: renewed(phone, later),
    rekey: [testDevice(alice, "android-tablet", 0x68)],
    by: phone,
    issuedAt: later,
  });
  const renewedByRecovery = signUnchecked(
    alice,
    {
      ...nextFields(v2, { by: "recovery", issuedAt: later }),
      renewedCredential: renewed(phone, later).credential,
    },
    alice.recovery.secretKey,
  );
  const backdated = next(alice, v5, {
    add: [laptop],
    by: newPhoneRenewed,
    issuedAt: "2026-10-01T12:00:00.000Z",
  });
  const longRoster = next(alice, g, {
    add: [tablet],
    by: phone,
    expiresAt: isoPlus(g.issuedAt, 31 * DAY),
  });
  const keepsLapsed = next(alice, twoAdded, { by: laptop, issuedAt: afterLapse });
  const longCredential = testDevice(
    alice,
    "android-long",
    0x34,
    "2026-09-25T10:00:00.000Z",
    100 * DAY,
  );
  const addsLongCredential = next(alice, g, { add: [longCredential], by: phone });
  const lapsedCosigns = next(alice, twoAdded, {
    remove: [oldTablet.deviceId],
    by: oldTablet,
    issuedAt: afterLapse,
  });
  // The primary lapsed while a companion is valid: it may not revive.
  const shortRevivesBesideLaptop = next(alice, shortAdds, {
    renew: renewed(shortPhone, afterLapse),
    by: shortPhone,
    issuedAt: afterLapse,
  });
  // A lapsed primary's revive that also adds a device.
  const gAlone = genesis(alice, shortPhone);
  const reviveAndAdd = next(alice, gAlone, {
    renew: renewed(shortPhone, afterLapse),
    add: [testDevice(alice, "fresh", 0x35, afterLapse)],
    by: shortPhone,
    issuedAt: afterLapse,
  });
  const primaryNotListed = signUnchecked(
    alice,
    { ...nextFields(v2, { by: phone }), primaryDeviceId: "nobody" },
    phone.secretKey,
  );
  const companionSeizes = next(alice, v2, { by: tablet, primary: tablet.deviceId });
  const transferAndAdd = next(alice, v2, { add: [laptop], by: phone, primary: tablet.deviceId });
  const transferByCompanion = next(alice, twoAdded, { by: laptop, primary: oldTablet.deviceId });
  const recoveryKeepsOldPrimary = next(alice, v2, {
    add: [newPhone],
    by: "recovery",
    primary: phone.deviceId,
  });
  const wrongSuccessor = next(alice, twoAdded, {
    remove: [phone.deviceId],
    by: phone,
    primary: oldTablet.deviceId,
  });

  // A revocation of an id the chain never listed — another account's device.
  const revokesStranger = signUnchecked(
    alice,
    {
      ...nextFields(v2, { by: phone }),
      revoked: [
        {
          deviceId: "ios-SOMEONE-ELSE",
          revokedAt: v2.issuedAt,
          profileAtRemoval: { state: "none" as const },
        },
      ],
    },
    phone.secretKey,
  );

  // A revocation dated otherwise than its link: a removal passed off as a prune
  // for disuse (or the reverse) on the device it removes.
  const misdated = signUnchecked(
    alice,
    {
      ...nextFields(v2, { remove: [tablet.deviceId], by: phone }),
      revoked: [
        {
          deviceId: tablet.deviceId,
          revokedAt: "2099-01-01T00:00:00.000Z",
          profileAtRemoval: { state: "none" as const },
        },
      ],
    },
    phone.secretKey,
  );
  // A carried revocation re-dated by a later link.
  const redated = signUnchecked(
    alice,
    {
      ...nextFields(v3, { by: tablet }),
      revoked: [
        {
          deviceId: phone.deviceId,
          revokedAt: "2026-09-25T13:00:00.000Z",
          profileAtRemoval: { state: "none" as const },
        },
      ],
    },
    tablet.secretKey,
  );
  // A carried removal whose committed profile version moved: a later link that lowers
  // or raises it would re-open, or close, what the removed device's blobs may be read up to.
  const reversioned = signUnchecked(
    alice,
    {
      ...nextFields(v3, { by: tablet }),
      revoked: v3.revoked.map(r => ({
        ...r,
        profileAtRemoval: {
          state: "verified" as const,
          epoch: 1,
          version: 7,
          digest: new Uint8Array(32).fill(7),
        },
      })),
    },
    tablet.secretKey,
  );
  // Cleared from the record, then revoked again: an id the link before did not list.
  const reRevoked = signUnchecked(
    alice,
    {
      ...nextFields(cleared, { by: tablet }),
      revoked: [
        {
          deviceId: phone.deviceId,
          revokedAt: cleared.issuedAt,
          profileAtRemoval: { state: "none" as const },
        },
      ],
    },
    tablet.secretKey,
  );
  // A recovery that revokes an id the account never had.
  // A device's removal commits to what it verified, a recovery's to nothing.
  const deviceRemovalUnverified = signUnchecked(
    alice,
    nextFields(v2, { remove: [phone.deviceId], by: tablet, profile: { state: "unverified" } }),
    tablet.secretKey,
  );
  const recoveryRemovalVerified = signUnchecked(
    alice,
    nextFields(v3, {
      add: [newPhone],
      remove: [tablet.deviceId],
      by: "recovery",
      profile: { state: "verified", epoch: 1, version: 3, digest: new Uint8Array(32).fill(3) },
    }),
    alice.recovery.secretKey,
  );
  const recoveryRevokesStranger = forgeCosignature(
    alice,
    {
      ...v2,
      ...nextFields(v2, { add: [newPhone], by: "recovery" }),
      revoked: [
        {
          deviceId: "ios-SOMEONE-ELSE",
          revokedAt: v2.issuedAt,
          profileAtRemoval: { state: "none" as const },
        },
      ],
    },
    alice.recovery.secretKey,
  );
  // The same device revoked twice in one link.
  const revokedTwice = signUnchecked(
    alice,
    {
      ...nextFields(v2, { remove: [tablet.deviceId], by: phone }),
      revoked: [
        {
          deviceId: tablet.deviceId,
          revokedAt: v2.issuedAt,
          profileAtRemoval: { state: "none" as const },
        },
        {
          deviceId: tablet.deviceId,
          revokedAt: v2.issuedAt,
          profileAtRemoval: { state: "none" as const },
        },
      ],
    },
    phone.secretKey,
  );

  // Non-canonical S: S + L, which a lax verifier accepts and a strict one must not.
  const msg = new TextEncoder().encode("anchat-strict-ed25519");
  const sig = nacl.sign.detached(msg, phone.secretKey);
  const L = BigInt("7237005577332262213973186563042994240857116359379907606001950938285454250989");
  let s = 0n;
  for (let i = 31; i >= 0; i--) s = (s << 8n) | BigInt(sig[32 + i]);
  const sPlusL = s + L;
  const bad = sig.slice();
  for (let i = 0; i < 32; i++) bad[32 + i] = Number((sPlusL >> BigInt(8 * i)) & 0xffn);

  // The identity point, canonically (y = 1) and not (y = p + 1).
  const identity = new Uint8Array(32);
  identity[0] = 1;
  const nonCanonicalIdentity = Uint8Array.from([0xee, ...new Array<number>(30).fill(0xff), 0x7f]);
  const trivial = new Uint8Array(64);
  trivial.set(identity, 0);
  const trivialNonCanonicalR = new Uint8Array(64);
  trivialNonCanonicalR.set(nonCanonicalIdentity, 0);
  const withNonCanonicalR = sig.slice();
  withNonCanonicalR.set(nonCanonicalIdentity, 0);

  // ---- THE DEVICE LIMIT (at most 5 active devices) ----
  //
  // The set a link lists is the ACTIVE devices, so a revoked one frees its slot.
  // d1 is the genesis device and the primary throughout.
  const LIMIT = MAX_DEVICES_PER_ACCOUNT;
  const fleet = Array.from({ length: LIMIT + 1 }, (_, i) =>
    testDevice(alice, `fleet-${String(i + 1).padStart(2, "0")}`, 0x40 + i),
  );
  const gFleet = genesis(alice, fleet[0]);
  // One device short of the limit, then the one that fills it: both accepted.
  const oneShort = next(alice, gFleet, { add: fleet.slice(1, LIMIT - 1), by: fleet[0] });
  const full = next(alice, oneShort, { add: [fleet[LIMIT - 1]], by: fleet[0] });
  // One more, on top of a full roster, and all at once from a smaller one.
  const overOnFull = next(alice, full, { add: [fleet[LIMIT]], by: fleet[0] });
  const overAtOnce = next(alice, gFleet, { add: fleet.slice(1, LIMIT + 1), by: fleet[0] });
  // A device removed frees its slot: one more id is admitted when one is revoked first.
  const oneFreed = next(alice, full, { remove: [fleet[LIMIT - 1].deviceId], by: fleet[0] });
  const slotReused = next(alice, oneFreed, { add: [fleet[LIMIT]], by: fleet[0] });
  // Adding one while removing one at the limit: the limit listed after, accepted.
  const swapped = next(alice, full, {
    add: [fleet[LIMIT]],
    remove: [fleet[LIMIT - 1].deviceId],
    by: fleet[0],
  });

  const refusal = (name: string, links: SignedRoster[], stop_version: number, reason: string) => ({
    name,
    links: links.map(wire),
    stop_version,
    reason,
  });

  return {
    user_id: alice.userId,
    account_public_key: toBase64(alice.identity.publicKey),
    links: [g, v2, v3, v4, v5, v6, v7, v8].map(r => ({
      ...wire(r),
      base_hex: toHex(canonicalRosterBase(r)),
      cosigned_hex: toHex(cosignedBytes(r)),
      account_signed_hex: toHex(accountSignedBytes(r, r.cosig)),
      hash_hex: toHex(rosterLinkHash(r)),
    })),
    accepted: [
      {
        name: "the device that fills the account is admitted",
        links: [gFleet, oneShort, full].map(wire),
        primary: fleet[0].deviceId,
      },
      {
        name: "a revoked device frees its slot: another is admitted in its place, in one link or two",
        links: [gFleet, oneShort, full, swapped].map(wire),
        primary: fleet[0].deviceId,
      },
      {
        name: "a revoked device frees its slot for a later link",
        links: [gFleet, oneShort, full, oneFreed, slotReused].map(wire),
        primary: fleet[0].deviceId,
      },
      {
        name: "a primary that removes itself hands the role to the latest-renewed device",
        links: [gTwo, twoAdded, phoneForgets].map(wire),
        primary: phoneForgets.primaryDeviceId,
      },
      {
        name: "a valid companion's link prunes a lapsed companion",
        links: [gTwo, twoAdded, laptopPrunes].map(wire),
        primary: phone.deviceId,
      },
      {
        name: "the last device removes itself and leaves no primary",
        links: [gLast, lastForgets].map(wire),
        primary: "",
      },
      {
        name: "a lapsed primary is moved to the valid companion that prunes it",
        links: [gShort, shortAdds, laptopMoves].map(wire),
        primary: laptop.deviceId,
      },
      {
        name: "a companion that forgets itself, pruning a lapsed primary, hands the role on",
        links: [gShort, shortAddsTwo, laptopForgets].map(wire),
        primary: tablet.deviceId,
      },
      {
        name: "a companion that forgets itself and prunes the lapsed primary leaves no primary",
        links: [gShort, shortAdds, companionLast].map(wire),
        primary: "",
      },
    ],
    refused: [
      refusal(
        "one active device more, on top of a roster at the limit",
        [gFleet, oneShort, full, overOnFull],
        4,
        "device-limit",
      ),
      refusal(
        "one active device past the limit in one link from a smaller roster",
        [gFleet, overAtOnce],
        2,
        "device-limit",
      ),
      refusal(
        "cosigned by a device the chain never listed",
        [g, forgedCosigner],
        2,
        "cosigner-not-active",
      ),
      refusal(
        "a revoked id made active again after clearing",
        [g, v2, v3, cleared, phoneBack],
        5,
        "revoked-device-returned",
      ),
      refusal("a gap", [g, v3], 3, "version-gap"),
      refusal(
        "a device dropped without being revoked",
        [g, v2, droppedTablet],
        3,
        "dropped-without-revocation",
      ),
      refusal("the same device listed twice", [g, v2, tabletTwice], 3, "duplicate-device"),
      refusal(
        "a device's key replaced by another device",
        [g, v2, phoneRekeyedByTablet],
        3,
        "credential-replaced",
      ),
      refusal(
        "a device's key replaced by the recovery key",
        [g, v2, phoneRekeyedByRecovery],
        3,
        "credential-replaced",
      ),
      refusal(
        "a recovery link on an account created without recovery words",
        [gNoWords, recoveredNoWords],
        2,
        "no-recovery-key",
      ),
      refusal("a renewal that changes a key", [g, v2, renewsWithNewKeys], 3, "renewal-malformed"),
      refusal(
        "a renewal that keeps its delivery key",
        [g, v2, renewsKeepingDelivery],
        3,
        "renewal-delivery-key-reused",
      ),
      refusal(
        "a renewal longer than the credential bound",
        [g, v2, renewsTooLong],
        3,
        "renewal-malformed",
      ),
      refusal(
        "a device renewing itself cannot rekey another in the same link",
        [g, v2, renewsAndRekeysTablet],
        3,
        "credential-replaced",
      ),
      refusal("a renewal by the recovery key", [g, v2, renewedByRecovery], 3, "renewal-malformed"),
      refusal(
        "a link signed before the one it extends",
        [g, v2, v3, v4, v5, backdated],
        6,
        "issued-before-previous",
      ),
      refusal("a roster window past the bound", [g, longRoster], 2, "roster-window-invalid"),
      refusal(
        "a link that keeps a lapsed companion",
        [gTwo, twoAdded, keepsLapsed],
        3,
        "lapsed-device-listed",
      ),
      refusal(
        "a credential window past the bound",
        [g, addsLongCredential],
        2,
        "credential-window-too-long",
      ),
      refusal(
        "a lapsed companion co-signs",
        [gTwo, twoAdded, lapsedCosigns],
        3,
        "cosigner-expired",
      ),
      refusal(
        "a lapsed primary revives while a companion is valid",
        [gShort, shortAdds, shortRevivesBesideLaptop],
        3,
        "cosigner-expired",
      ),
      refusal("a revive that also adds a device", [gAlone, reviveAndAdd], 2, "revive-malformed"),
      refusal(
        "a primary the link does not list",
        [g, v2, primaryNotListed],
        3,
        "primary-not-listed",
      ),
      refusal(
        "a companion names itself primary",
        [g, v2, companionSeizes],
        3,
        "primary-changed-without-authority",
      ),
      refusal(
        "a transfer that also adds a device",
        [g, v2, transferAndAdd],
        3,
        "primary-transfer-malformed",
      ),
      refusal(
        "a companion hands the role to another",
        [gTwo, twoAdded, transferByCompanion],
        3,
        "primary-changed-without-authority",
      ),
      refusal(
        "a recovery that keeps the old primary",
        [g, v2, recoveryKeepsOldPrimary],
        3,
        "primary-changed-without-authority",
      ),
      refusal(
        "a link that revokes an id the chain never listed",
        [g, v2, revokesStranger],
        3,
        "revoked-not-listed",
      ),
      refusal(
        "a revocation dated otherwise than its link",
        [g, v2, misdated],
        3,
        "revocation-time-mismatch",
      ),
      refusal("a carried revocation re-dated", [g, v2, v3, redated], 4, "revocation-time-mismatch"),
      // MUTATION: the carried value not compared — a later link moves the cut a reader applies.
      refusal(
        "a carried removal's profile version changed",
        [g, v2, v3, reversioned],
        4,
        "removal-profile-version-changed",
      ),
      // MUTATION: the authorization not tied to the state — a removing device claims nothing it
      // verified (readers lose the floor), or a recovery claims a verification it never made.
      refusal(
        "a device's removal that commits to no verified profile",
        [g, v2, deviceRemovalUnverified],
        3,
        "removal-profile-commitment",
      ),
      refusal(
        "a recovery's removal that claims a verified profile",
        [g, v2, v3, recoveryRemovalVerified],
        4,
        "removal-profile-commitment",
      ),
      refusal(
        "an id cleared, then revoked again",
        [g, v2, v3, cleared, reRevoked],
        5,
        "revoked-not-listed",
      ),
      refusal(
        "a recovery that revokes an id the account never had",
        [g, v2, recoveryRevokesStranger],
        3,
        "revoked-not-listed",
      ),
      refusal("one device revoked twice in a link", [g, v2, revokedTwice], 3, "duplicate-device"),
      refusal(
        "a primary that removes itself names the wrong successor",
        [gTwo, twoAdded, wrongSuccessor],
        3,
        "primary-changed-without-authority",
      ),
      refusal("a suite swapped after signing", [swappedSuite(g)], 1, "bad-cosignature"),
      refusal(
        "a link under a suite its chain was not made under",
        [g, swappedSuite(v2)],
        2,
        "bad-cosignature",
      ),
    ],
    unparseable: [
      { name: "a v3 blob", link: bent(g, b => (b.format = "v3")) },
      { name: "a v4 blob, before the cipher suite", link: bent(g, b => (b.format = "v4")) },
      {
        name: "a roster that names no suite",
        link: bent(g, b => delete b.suite),
        suite_reason: "no_suite",
      },
      {
        name: "a roster whose suite is text",
        link: bent(g, b => (b.suite = "1")),
        suite_reason: "no_suite",
      },
      {
        name: "a roster whose suite is 0",
        link: bent(g, b => (b.suite = 0)),
        suite_reason: "no_suite",
      },
      {
        name: "a roster under a suite nobody knows",
        link: bent(g, b => (b.suite = 9)),
        suite_reason: "unsupported_suite",
      },
      {
        name: "an authorizing credential that names no suite",
        link: bent(g, b => {
          delete (b.authorization as { credential: Record<string, unknown> }).credential.suite;
        }),
        suite_reason: "no_suite",
      },
      {
        name: "an authorizing credential under a suite nobody knows",
        link: bent(g, b => {
          (b.authorization as { credential: Record<string, unknown> }).credential.suite = 9;
        }),
        suite_reason: "unsupported_suite",
      },
      {
        name: "a time without milliseconds",
        link: bent(g, b => (b.issued_at = "2026-09-25T12:00:00Z")),
      },
      {
        name: "a time with an offset",
        link: bent(g, b => (b.expires_at = "2026-10-25T00:00:00.000+00:00")),
      },
      {
        name: "an impossible date",
        link: bent(g, b => (b.issued_at = "2026-02-30T12:00:00.000Z")),
      },
      {
        name: "an entry's window in another spelling",
        link: bent(g, b => {
          (b.devices as Array<Record<string, unknown>>)[0].cred_expires_at =
            "2026-12-24T10:00:00.0Z";
        }),
      },
      {
        name: "a 31-byte credential hash",
        link: bent(g, b => {
          (b.devices as Array<Record<string, unknown>>)[0].cred_hash = toBase64(new Uint8Array(31));
        }),
      },
      {
        name: "an authorizing credential without its delivery-key commitment",
        link: bent(g, b => {
          delete (b.authorization as { credential: Record<string, unknown> }).credential
            .delivery_keys_hash;
        }),
      },
      {
        name: "a 31-byte delivery-key commitment",
        link: bent(g, b => {
          (
            b.authorization as { credential: Record<string, unknown> }
          ).credential.delivery_keys_hash = toBase64(new Uint8Array(31));
        }),
      },
      { name: "no renewed_credential key", link: bent(g, b => delete b.renewed_credential) },
      { name: "no primary_device_id", link: bent(g, b => delete b.primary_device_id) },
      { name: "a null primary_device_id", link: bent(g, b => (b.primary_device_id = null)) },
      {
        name: "a device id outside the alphabet",
        link: bent(g, b => {
          (b.devices as Array<Record<string, unknown>>)[0].device_id = "ios\ud800phone";
        }),
      },
      {
        name: "a primary outside the alphabet",
        link: bent(g, b => (b.primary_device_id = "ios phone")),
      },
    ],
    times: [
      { value: "2026-09-25T12:00:00.000Z", valid: true },
      { value: "2028-02-29T23:59:59.999Z", valid: true },
      { value: "2026-09-25T12:00:00Z", valid: false },
      { value: "2026-09-25T12:00:00.00Z", valid: false },
      { value: "2026-09-25T12:00:00.000+00:00", valid: false },
      { value: "2026-09-25 12:00:00.000Z", valid: false },
      { value: "2026-02-30T12:00:00.000Z", valid: false },
      { value: "2027-02-29T12:00:00.000Z", valid: false },
      { value: "2026-09-25T24:00:00.000Z", valid: false },
      { value: "2026-09-25T12:60:00.000Z", valid: false },
      { value: "+02026-09-25T12:00:00.000Z", valid: false },
      { value: "", valid: false },
    ],
    ed25519: [
      {
        name: "canonical",
        public_key: toBase64(phone.credential.ed25519Pub),
        message: toBase64(msg),
        signature: toBase64(sig),
        valid: true,
      },
      {
        name: "non-canonical S (S + L)",
        public_key: toBase64(phone.credential.ed25519Pub),
        message: toBase64(msg),
        signature: toBase64(bad),
        valid: false,
      },
      {
        // The identity as the key, R = identity and S = 0: [0]B == R + [k]A
        // holds for EVERY message — the classic small-order forgery.
        name: "small-order A (identity) with the trivial signature",
        public_key: toBase64(identity),
        message: toBase64(msg),
        signature: toBase64(trivial),
        valid: false,
      },
      {
        // y = p + 1 ≥ p: a non-canonical encoding of the identity as the key.
        name: "non-canonical A (y = p + 1)",
        public_key: toBase64(nonCanonicalIdentity),
        message: toBase64(msg),
        signature: toBase64(trivialNonCanonicalR),
        valid: false,
      },
      {
        // A real key, with R encoded non-canonically (y = p + 1).
        name: "non-canonical R (y = p + 1)",
        public_key: toBase64(phone.credential.ed25519Pub),
        message: toBase64(msg),
        signature: toBase64(withNonCanonicalR),
        valid: false,
      },
    ],
  };
}

function parse(l: WireLink): SignedRoster {
  return parseRosterBlob(l.roster_blob, l.account_sig, l.cosig);
}

const vectors: Vectors = (() => {
  if (process.env.WRITE_ROSTER_VECTORS === "1") {
    const built = build();
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(built, null, 2) + "\n");
    return built;
  }
  return JSON.parse(fs.readFileSync(FILE, "utf8")) as Vectors;
})();

describe("the committed roster vectors", () => {
  const accountKey = Buffer.from(vectors.account_public_key, "base64");

  it("rebuild to the same bytes and hashes", () => {
    for (const l of vectors.links) {
      const r = parse(l);
      expect(toHex(canonicalRosterBase(r))).toBe(l.base_hex);
      expect(toHex(cosignedBytes(r))).toBe(l.cosigned_hex);
      expect(toHex(accountSignedBytes(r, r.cosig))).toBe(l.account_signed_hex);
      expect(toHex(rosterLinkHash(r))).toBe(l.hash_hex);
    }
  });

  it("walk as one accepted chain", () => {
    const walk = walkChain(
      null,
      vectors.links.map(parse),
      vectors.user_id,
      accountKey,
      null,
      WALK_NOT_AFTER,
    );
    expect(walk.kind).toBe("accepted");
  });

  it.each(vectors.accepted)("accept: $name", c => {
    const walk = walkChain(
      null,
      c.links.map(parse),
      vectors.user_id,
      accountKey,
      null,
      WALK_NOT_AFTER,
    );
    expect(walk.kind).toBe("accepted");
    expect(walk.head?.roster.primaryDeviceId).toBe(c.primary);
  });

  it.each(vectors.unparseable)("cannot parse: $name", c => {
    if (c.suite_reason === "unsupported_suite") {
      expect(() => parse(c.link)).toThrow(UnsupportedSuiteError);
    } else if (c.suite_reason === "no_suite") {
      expect(() => parse(c.link)).toThrow(MissingSuiteError);
    } else {
      // Not a suite fact: and not one dressed as one.
      expect(() => parse(c.link)).toThrow();
      try {
        parse(c.link);
      } catch (err) {
        expect(err).not.toBeInstanceOf(UnsupportedSuiteError);
        expect(err).not.toBeInstanceOf(MissingSuiteError);
      }
    }
  });

  it.each(vectors.times)("strict time $value → $valid", c => {
    expect(isStrictTime(c.value)).toBe(c.valid);
  });

  it.each(vectors.refused)("refuse: $name", c => {
    const walk = walkChain(
      null,
      c.links.map(parse),
      vectors.user_id,
      accountKey,
      null,
      WALK_NOT_AFTER,
    );
    expect(walk).toMatchObject({
      kind: "stopped",
      at: { kind: "refused", reason: c.reason, version: c.stop_version },
    });
  });

  it.each(vectors.ed25519)("ed25519 strict: $name", c => {
    expect(
      verifyEd25519Strict(
        Buffer.from(c.signature, "base64"),
        Buffer.from(c.message, "base64"),
        Buffer.from(c.public_key, "base64"),
      ),
    ).toBe(c.valid);
  });
});
