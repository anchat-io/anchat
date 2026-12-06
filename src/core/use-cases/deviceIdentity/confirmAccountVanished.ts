/**
 * Was this account vanished from another of its devices? Verified here, from
 * the roster this device verified — never on the server's word.
 *
 * WHY IT IS ASKED
 *
 * A vanish deletes the account's wallets in the commit that announces it, and
 * every call resolves its caller through its wallet — so the account's other
 * devices could not read the announcement. They stayed signed in to an account
 * that no longer existed, unable even to connect. The router now says so by
 * name (`ACCOUNT_NOT_FOUND`), and the announcement may still arrive to a
 * device that was connected; either is only a SUSPICION, and this is where it
 * is settled.
 *
 * WHAT MAKES IT TRUE
 *
 * The vanish is a statement a device of the account signed:
 *   Sign_{I_dev}("anchat-vanish-v4" ∥ suite ∥ user_id ∥ roster_version ∥ nonce ∥ timestamp)
 * It holds for this device only if, walking the chain from the head this
 * device recorded (the links served are verified by the chain rule, pinned to
 * our own root), the head at `roster_version` lists the signing device under
 * exactly the credential served beside the statement, and the signature
 * verifies under that credential's key. The server signed the vanish at the
 * head, so the head reached must BE that version. A server that could make
 * devices wipe themselves by saying so would not need the seed to destroy an
 * account; with this, it needs one of the account's device keys.
 */

import type { RpcClient } from "@/infrastructure/sync/types";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import type { DeviceCredentialFields } from "@/data/crypto/v2/canonical";
import { entryHoldsKeys, entryValidAt } from "@/data/crypto/v2/roster";
import { ISSUED_AT_FUTURE_SKEW_MS } from "@/data/crypto/v2/rosterPolicy";
import type { ServerTime } from "@/infrastructure/time/ServerClock";
import { isStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import { walkChain } from "@/data/crypto/v2/rosterChain";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { requireKnownSuite } from "@/data/crypto/v2/cipherSuite";
import { vanishBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { recordedOwnHead } from "./refreshOwnRoster";

interface StatusWire {
  vanished: boolean;
  statement?: {
    user_id: string;
    device_id: string;
    roster_version: number;
    nonce: string;
    timestamp: string;
    device_sig: string;
    vanished_at: string;
    credential: {
      /** The suite the account signed the signer's credential under. */
      suite: number;
      ed25519_pub: string;
      x25519_pub: string;
      mlkem_pub: string;
      account_sig: string;
      created_at: string;
      expires_at: string;
    };
  };
  links?: Array<{
    roster_version: number;
    roster_blob: string;
    account_sig: string;
    cosig: string;
  }>;
}

export type VanishCheck =
  /** A device of this account signed the vanish, verified against our roster. */
  | {
      kind: "vanished";
      /** When the signing device signed it — the signed timestamp, not the server's. */
      vanishedAt: string;
      byDeviceId: string;
    }
  /** The server holds no vanish for this account. */
  | { kind: "not-vanished" }
  /**
   * A vanish is claimed, and it does not verify here. NOTHING is erased on it:
   * that is exactly what a server trying to destroy an account would send.
   */
  | { kind: "unverifiable"; reason: string };

export async function confirmAccountVanished(
  input: { userId: string; accountPublicKey: Uint8Array },
  deps: {
    rpc: Pick<RpcClient, "invoke">;
    ownRoster: Pick<OwnRosterRepository, "find">;
    revokedIds: Pick<RosterRevokedIdRepository, "list">;
    /** What a signed time is judged against: nothing dated ahead of it counts yet. */
    clock: Pick<ServerTime, "nowMs">;
  },
): Promise<VanishCheck> {
  const notAfterMs = deps.clock.nowMs() + ISSUED_AT_FUTURE_SKEW_MS;
  const held = await recordedOwnHead(input.userId, input.accountPublicKey, deps, "fresh");
  if (!held) return { kind: "unverifiable", reason: "this device holds no verified roster" };

  // Paged: the server serves at most a page of links after the version asked
  // for, so we ask again from each verified head until the signed version is
  // reached. Every page must move the head, and every page must carry the same
  // statement — the verdict is about ONE signed vanish.
  let head = held;
  let st: NonNullable<StatusWire["statement"]> | null = null;
  for (;;) {
    const res = await deps.rpc.invoke<{ user_id: string; after_version: number }, StatusWire>(
      "account.vanish-status",
      { user_id: input.userId, after_version: head.roster.rosterVersion },
    );
    if (!res.vanished) {
      if (st) return { kind: "unverifiable", reason: "the vanish disappeared between pages" };
      return { kind: "not-vanished" };
    }
    const page = res.statement;
    if (!page || page.user_id !== input.userId) {
      return { kind: "unverifiable", reason: "the statement is missing or names another account" };
    }
    if (st && (page.device_sig !== st.device_sig || page.roster_version !== st.roster_version)) {
      return { kind: "unverifiable", reason: "the statement changed between pages" };
    }
    st = page;
    if (head.roster.rosterVersion >= st.roster_version) break;

    // The chain from OUR head toward the signed version, by the chain rule.
    const links = (res.links ?? []).map(l =>
      parseRosterBlob(l.roster_blob, l.account_sig, l.cosig),
    );
    const walk = walkChain(
      head,
      links,
      input.userId,
      input.accountPublicKey,
      held.rootHash,
      notAfterMs,
    );
    if (walk.kind === "stopped") {
      const why = walk.at.kind === "refused" ? `refused: ${walk.at.reason}` : walk.at.kind;
      return { kind: "unverifiable", reason: `the served chain does not verify (${why})` };
    }
    if (walk.head.roster.rosterVersion <= head.roster.rosterVersion) {
      return {
        kind: "unverifiable",
        reason: `the chain stopped at v${head.roster.rosterVersion}, before the signed v${st.roster_version}`,
      };
    }
    head = walk.head;
    if (head.roster.rosterVersion >= st.roster_version) break;
  }
  if (head.roster.rosterVersion !== st.roster_version) {
    return {
      kind: "unverifiable",
      reason: `signed over v${st.roster_version}, but the verified head is v${head.roster.rosterVersion}`,
    };
  }

  // The signer: listed in that head, under these keys. The window that counts
  // is the roster's, not the statement's copy of the credential: a renewal
  // keeps the keys and moves only the window.
  const listed = head.roster.devices.find(d => d.deviceId === st.device_id);
  if (!listed) {
    return {
      kind: "unverifiable",
      reason: `${st.device_id} is not listed at v${st.roster_version}`,
    };
  }
  // The credential's suite is a field of the bytes the account signed: a suite
  // this build cannot read, or none, means the vanish cannot be checked HERE —
  // which erases nothing, and says why in the suite's own words.
  let suite: number;
  try {
    suite = requireKnownSuite(st.credential.suite, "the vanishing device's credential");
  } catch (err) {
    return { kind: "unverifiable", reason: err instanceof Error ? err.message : String(err) };
  }
  // The signer's identity keys: what the roster lists it by. Its delivery key
  // is no part of that (it rotates with every renewal) and is not read here.
  const credential: Pick<
    DeviceCredentialFields,
    "suite" | "deviceId" | "ed25519Pub" | "x25519Pub" | "mlkemPub"
  > = {
    suite,
    deviceId: st.device_id,
    ed25519Pub: fromBase64(st.credential.ed25519_pub),
    x25519Pub: fromBase64(st.credential.x25519_pub),
    mlkemPub: fromBase64(st.credential.mlkem_pub),
  };
  if (!entryHoldsKeys(listed, credential)) {
    return { kind: "unverifiable", reason: "the keys are not the ones the roster lists" };
  }

  const signed = vanishBytes({
    // The signer's credential's suite: the one the vanish was signed under.
    suite: credential.suite,
    userId: input.userId,
    rosterVersion: st.roster_version,
    nonce: fromBase64(st.nonce),
    timestamp: st.timestamp,
  });
  if (!verifyEd25519Strict(fromBase64(st.device_sig), signed, credential.ed25519Pub)) {
    return { kind: "unverifiable", reason: "the vanish signature does not verify" };
  }
  // The time recorded is the one the device SIGNED, never the server's
  // `vanished_at` beside it: a hostile server could serve that empty, and an
  // empty record reads as "not vanished" — a verified vanish that never stops
  // the device.
  if (!isStrictTime(st.timestamp)) {
    return { kind: "unverifiable", reason: "the signed timestamp is not a time" };
  }
  // ONE AUTHORITY RULE: a device that had lapsed when it signed
  // speaks for nobody, a vanish least of all — the dormant phone in a drawer
  // is exactly the one that must not be able to erase the account.
  const signedAt = parseStrictTime(st.timestamp);
  if (!entryValidAt(listed, signedAt)) {
    return { kind: "unverifiable", reason: `${st.device_id} had lapsed when it signed` };
  }
  // Dated before the head it names: a vanish is signed over a head that
  // exists, so it cannot predate it (beyond the clocks' skew). The bound costs
  // an honest device nothing and narrows a backdating signer to the gap after
  // that head.
  if (signedAt < parseStrictTime(head.roster.issuedAt) - ISSUED_AT_FUTURE_SKEW_MS) {
    return { kind: "unverifiable", reason: `signed at ${st.timestamp}, before the head it names` };
  }
  // Dated ahead of this device's server time: a lapsed device could otherwise
  // date its vanish past nothing at all — judged again later, never now.
  if (signedAt > notAfterMs) {
    return { kind: "unverifiable", reason: `signed at ${st.timestamp}, ahead of server time` };
  }
  return { kind: "vanished", vanishedAt: st.timestamp, byDeviceId: st.device_id };
}
