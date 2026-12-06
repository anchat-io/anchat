/**
 * A contact's profile row, tier and handle tag, read through the door they
 * handed us.
 *
 * Earlier these came from `profile.fetch` and `user.tiers`, which the server
 * answered for the accounts it saw related to the caller by a DM row. There is
 * no DM row now, so a CONTACT (`relationOf` = delivery) is asked through its
 * door, and only a group co-member who is not a contact is still asked on the
 * account plane. One reader for every caller — ProfileSync (the profile row),
 * the tier reader, the handle check (`username_tag`) — so one parser
 * judges the answer.
 *
 * Only a CONTACT door is asked. A peer we hold no contact door of (none was
 * handed, every one expired or closed, or what we hold is their intro or QR
 * door: a stranger's way in, which answers a requester nothing of the profile) is "nothing known" — `no-door` — never an empty profile and never a
 * tier of FREE.
 */
import type { Tier } from "@/features/subscription/types";
import { decodeTierCertB64, type TierCert } from "@/data/crypto/v2/tierCert";
import { askContactDoor, type ContactDoorReads } from "./contactDoorRead";
import type { HeldDoor } from "./doorKeeper";

/** C1's door socket pool, as a `door.profile` call (one op on one held door). */
export interface DoorProfileCaller {
  call<Res>(door: HeldDoor, op: "door.profile", payload: Record<string, unknown>): Promise<Res>;
}

export class DoorAnswerMalformedError extends Error {
  constructor(op: string, detail: string) {
    super(`door-answer-malformed: ${op} ${detail}`);
    this.name = "DoorAnswerMalformedError";
  }
}

export type DoorProfileReading =
  /** No contact door of theirs is open to us: nothing is known, nothing was asked. */
  | { kind: "no-door" }
  | {
      kind: "read";
      /** The profile row exactly as `profile.fetch` answers one (`user_id`, `status`, blobs). */
      profile: Record<string, unknown>;
      /** Null: the server named no tier. */
      tier: Tier | null;
      /** 64 lowercase hex, or null when the account holds no handle. */
      usernameTag: string | null;
      /**
       * The account's tier as the namespace signed it, or null when the
       * answer carries none (an older server). Null is unknown, never FREE.
       */
      tierCert: TierCert | null;
    };

const TIERS: ReadonlySet<string> = new Set(["FREE", "PREMIUM", "VIP"]);

/** `tier` of a `door.profile` answer (on an intro door the only field). */
export function readDoorTier(res: unknown): Tier | null {
  const t = (res as { tier?: unknown } | null)?.tier;
  if (t === null) return null;
  if (typeof t !== "string" || !TIERS.has(t))
    throw new DoorAnswerMalformedError("door.profile", "tier");
  return t as Tier;
}

/** A contact door's whole answer, held to the account the door is theirs. */
export function readDoorProfileAnswer(
  peerUserId: string,
  res: unknown,
): Omit<Extract<DoorProfileReading, { kind: "read" }>, "kind"> {
  const r = res as { profile?: unknown; username_tag?: unknown } | null;
  const profile = r?.profile;
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new DoorAnswerMalformedError("door.profile", "profile");
  }
  // A door is one account's: a row of another account through it is not theirs.
  if ((profile as { user_id?: unknown }).user_id !== peerUserId) {
    throw new DoorAnswerMalformedError("door.profile", "profile.user_id");
  }
  const tag = r?.username_tag;
  if (tag !== null && (typeof tag !== "string" || !/^[0-9a-f]{64}$/.test(tag))) {
    throw new DoorAnswerMalformedError("door.profile", "username_tag");
  }
  const tier = readDoorTier(res);
  const tierCert = readDoorTierCert(peerUserId, tier, (res as { tier_cert?: unknown }).tier_cert);
  return { profile: profile as Record<string, unknown>, tier, usernameTag: tag, tierCert };
}

/**
 * `tier_cert` of a contact door's answer, held to the account the door is theirs and to
 * the tier the same answer states (one answer cannot say two tiers). Its signature is
 * judged by whoever keeps it (`TierCertService.remember`), never here.
 */
function readDoorTierCert(peerUserId: string, tier: Tier | null, raw: unknown): TierCert | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new DoorAnswerMalformedError("door.profile", "tier_cert");
  let cert: TierCert;
  try {
    cert = decodeTierCertB64(raw);
  } catch {
    throw new DoorAnswerMalformedError("door.profile", "tier_cert");
  }
  if (cert.userId !== peerUserId || cert.tier !== tier) {
    throw new DoorAnswerMalformedError("door.profile", "tier_cert.subject");
  }
  return cert;
}

export interface DoorProfilesDeps {
  doors: ContactDoorReads;
  caller: DoorProfileCaller;
  /**
   * Keeps another account's certificate after verifying it (`TierCertService`): a promotion,
   * an owner transfer or an invite finds its target's through `certsFor`. Optional only so
   * a reader that needs no certificate (tests of the profile row) can leave it out.
   */
  certs?: { remember(cert: TierCert): Promise<boolean> };
}

export class DoorProfiles {
  constructor(private readonly deps: DoorProfilesDeps) {}

  /** `door.profile` on the contact door we hold of `peerUserId`, or `no-door`. */
  async read(peerUserId: string): Promise<DoorProfileReading> {
    // A door that answers DOOR_CLOSED is marked closed and the next one asked (`askContactDoor`).
    const asked = await askContactDoor(this.deps.doors, peerUserId, door =>
      this.deps.caller.call<unknown>(door, "door.profile", {}),
    );
    if (!asked) return { kind: "no-door" };
    const answer = readDoorProfileAnswer(peerUserId, asked.answer);
    // A certificate that does not verify is dropped by `remember` and named in its log: the
    // profile is still the contact's, so the read is not failed for a stranger's bytes.
    if (answer.tierCert) await this.deps.certs?.remember(answer.tierCert);
    return { kind: "read", ...answer };
  }
}
