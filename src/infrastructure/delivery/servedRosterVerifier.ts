/**
 * A roster served through a door, judged as a roster served to the account is
 * (C1's `DeliveryTargets`, C3's intro reader).
 *
 * `door.keys` answers `{ user_id, roster, devices }`, its `roster` "as
 * roster.chain answers" — STATED ASSUMPTION: S1's `door.keys.roster` is the
 * `roster.chain` answer object (`links`, `latest_version`, `account_public_key`,
 * `succession_version`), the whole chain after the `after_roster_version` the
 * caller asked with, in one answer (a door read is not paged). A chain that
 * stops short of its own `latest_version` is refused by name, never walked
 * as if complete.
 *
 * ONE JUDGE. The links are parsed by `fetchRosterChain`'s own page parse and
 * walked, pinned and stored by `refreshPeerTrust`'s own judgement
 * (`judgeServedChain`): first contact pins the account key (trust on first
 * use, verified later by the safety number), a key that differs from the pin is
 * stored nowhere, a rollback or a fork is refused, and sessions with devices a
 * newly accepted roster dropped go in the same transaction. A door is a second
 * road to the same facts, never a second rule.
 *
 * A DEVICE'S KEY COMES FROM ITS CREDENTIAL, ADMITTED BY THE ROSTER. The roster
 * lists credential hashes, not keys; `identityKeyOf` takes the device's
 * credential from the same answer and asks the one credential judge
 * (`verifyDeviceCredential`: signed by the account key, admitted by the roster
 * this device now holds, not revoked, not lapsed). `door.keys` serves each
 * device as its prekey bundle (`oh.ServedKeyBundle`, the shape `prekeys.fetch`
 * answers: the credential's fields, the signed prekey, the mailbox beside it),
 * read by the one bundle reader (`readServedBundle`).
 */
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { wireLinkOf } from "@/data/crypto/v2/rosterProof";
import { verifyDeviceCredential, type PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import {
  readServedBundle,
  type ServedPrekeyBundle,
} from "@/core/use-cases/session/establishSession";
import {
  parseRosterChainPage,
  type RosterChainResponse,
} from "@/core/use-cases/deviceIdentity/fetchRosterChain";
import {
  heldChainOf,
  judgeServedChain,
  type RefreshPeerTrustDeps,
  type RefreshPeerTrustResult,
} from "@/core/use-cases/peerTrust/refreshPeerTrust";

export class ServedRosterRefusedError extends Error {
  constructor(
    public readonly userId: string,
    public readonly verdict: RefreshPeerTrustResult,
  ) {
    super(
      `served-roster-refused: anchor ${verdict.anchor}, roster ${verdict.roster}` +
        (verdict.refusal ? ` (${verdict.refusal})` : ""),
    );
    this.name = "ServedRosterRefusedError";
  }
}

/**
 * This account asked to be judged as a peer. Its own
 * devices are judged against its own roster (`verifyOwnServedKeys`); a
 * peer-trust row for the account itself — a pin, a held roster — is the second
 * representation of one fact, and is never written.
 */
export class OwnAccountNotAPeerError extends Error {
  constructor() {
    super("own-account-not-a-peer");
    this.name = "OwnAccountNotAPeerError";
  }
}

/** This device holds no verified roster of its own account to judge its siblings by. */
export class OwnRosterNotHeldError extends Error {
  constructor() {
    super("own-roster-not-held");
    this.name = "OwnRosterNotHeldError";
  }
}

export class ServedRosterMalformedError extends Error {
  constructor(detail: string) {
    super(`served-roster-malformed: ${detail}`);
    this.name = "ServedRosterMalformedError";
  }
}

/** A served chain, judged: the roster this device now holds for the account. */
export interface VerifiedRoster {
  userId: string;
  rosterVersion: number;
  /**
   * The identity key (`I_dev`, Ed25519) of a device the answer served a
   * credential for, when that credential is the account's and the roster admits
   * it; null otherwise (not served, not listed, revoked, lapsed, forged).
   */
  identityKeyOf(deviceId: string): Uint8Array | null;
}

/** One device of a `door.keys` answer: its bundle and mailbox, or why it is not published. */
type ServedDevice = ServedPrekeyBundle & {
  device_id?: unknown;
  mailbox_id?: unknown;
  not_published?: unknown;
};

/**
 * One device of a judged `door.keys` answer: its bundle read (not yet judged
 * against the roster: `verifyPrekeyBundle` does that, with `roster` and
 * `accountPublicKey` beside it) and its mailbox — or why the server did not
 * publish it, or why its entry could not be read.
 */
export type ServedDeviceEntry =
  | { deviceId: string; bundle: PrekeyBundle; mailboxId: string }
  | { deviceId: string; notPublished: string };

/** A judged `door.keys` answer, with what a sender seals to a device from. */
export interface VerifiedKeys extends VerifiedRoster {
  roster: SignedRoster;
  accountPublicKey: Uint8Array;
  /** The devices the answer served, in its order. */
  devices: ServedDeviceEntry[];
  /**
   * What the chain's judgement said (`judgeServedChain`: accepted, unchanged,
   * a stall), for a caller that refreshes a contact's trust through its door.
   * Null for this account's own keys, whose chain is not walked here.
   */
  verdict: RefreshPeerTrustResult | null;
}

function readServedDevices(userId: string, devices: unknown): ServedDeviceEntry[] {
  const out: ServedDeviceEntry[] = [];
  for (const d of Array.isArray(devices) ? (devices as ServedDevice[]) : []) {
    if (typeof d?.device_id !== "string" || d.device_id === "") {
      throw new ServedRosterMalformedError("a device entry names no device");
    }
    if (typeof d.not_published === "string" && d.not_published !== "") {
      out.push({ deviceId: d.device_id, notPublished: d.not_published });
      continue;
    }
    if (typeof d.mailbox_id !== "string" || d.mailbox_id === "") {
      out.push({ deviceId: d.device_id, notPublished: "no_mailbox" });
      continue;
    }
    const read = readServedBundle(userId, d.device_id, d);
    out.push(
      read.ok
        ? { deviceId: d.device_id, bundle: read.bundle, mailboxId: d.mailbox_id }
        : { deviceId: d.device_id, notPublished: `unreadable: ${read.detail ?? read.reason}` },
    );
  }
  return out;
}

/** What judges this account's own devices as its own door serves them. */
export interface OwnServedKeysDeps {
  selfUserId: string;
  /**
   * This account's roster as this device holds it, verified by its own review
   * (`own_roster_seen`, under the seed's account key), or null when none is
   * recorded yet.
   */
  ownRoster(): Promise<SignedRoster | null>;
  /** The account key, derived from the seed: never taken from a server. */
  selfAccountPublicKey(): Promise<Uint8Array>;
  clock: { nowMs(): number };
}

/**
 * The own door's `door.keys` answer, judged as this account's own: each sibling's credential
 * against the roster this device already holds
 * verified and the seed's account key. The answer's roster section is not
 * walked — the server's chain is not the authority on this account's own
 * roster, the device's own review is — and nothing is written: no pin, no
 * peer roster. A sibling the held roster does not list yet is not standing
 * until the review records it (the opener asks for it: `onRosterBehind`).
 */
export async function verifyOwnServedKeys(
  deps: OwnServedKeysDeps,
  devices: unknown,
): Promise<VerifiedKeys> {
  const roster = await deps.ownRoster();
  if (!roster) throw new OwnRosterNotHeldError();
  const accountPublicKey = await deps.selfAccountPublicKey();
  const entries = readServedDevices(deps.selfUserId, devices);
  const nowMs = deps.clock.nowMs();
  return {
    userId: deps.selfUserId,
    rosterVersion: roster.rosterVersion,
    roster,
    accountPublicKey,
    devices: entries,
    verdict: null,
    identityKeyOf: (deviceId: string) => {
      const entry = entries.find(e => e.deviceId === deviceId);
      if (!entry || "notPublished" in entry) return null;
      const cred = entry.bundle.credential;
      if (cred.userId !== deps.selfUserId || cred.deviceId !== deviceId) return null;
      const verdict = verifyDeviceCredential(cred, accountPublicKey, roster, nowMs);
      return verdict.ok ? cred.ed25519Pub : null;
    },
  };
}

export class ServedRosterVerifier {
  constructor(
    private readonly deps: Omit<RefreshPeerTrustDeps, "rpc"> & {
      /** This account: never judged (or held) as a peer. */
      selfUserId: string;
    },
  ) {}

  /**
   * The account's roster at `version`, reached from the one this device holds
   * through `links` (`ACCOUNT_VANISHED`'s proof), judged by the same
   * judge as a door's answer. A proof carries no account key: the links must
   * continue under the key pinned for the account, so the pin is what they are
   * judged against, and an account this device never pinned has no roster to
   * reach (null). Null too when the chain does not reach `version`.
   */
  async rosterAt(userId: string, links: unknown, version: number): Promise<SignedRoster | null> {
    if (userId === this.deps.selfUserId) throw new OwnAccountNotAPeerError();
    // What a purge on the server's word kept for this judgement (`PeerTrustRepository`'s
    // `NOT_PURGED`): a vanish is judged under the pin and roster held, never on the server's word.
    // MUTATION: `heldChainOf(userId, this.deps)` — a purged contact's door claim is unverifiable.
    const held = await heldChainOf(userId, this.deps, true);
    if (!held.pinned) return null;
    const page = parseRosterChainPage(userId, {
      links: Array.isArray(links) ? (links as RosterChainResponse["links"]) : [],
      latest_version: version,
      account_public_key: held.pinned.account_public_key,
      succession_version: held.pinned.succession_version,
    });
    const { result, head } = await judgeServedChain(
      { peerUserId: userId, nowIso: new Date(this.deps.clock.nowMs()).toISOString() },
      page,
      held,
      this.deps,
    );
    if (!head || result.anchor === "substituted" || result.anchor === "purged") return null;
    return head.roster.rosterVersion === version ? head.roster : null;
  }

  /** Whether this device pinned an account key for `userId` (a roster read or TOFU stored one). */
  async isPinned(userId: string): Promise<boolean> {
    return (await heldChainOf(userId, this.deps)).pinned !== null;
  }

  /**
   * A chain segment a deposit CARRIED (deposit kind `0x06`, `rosterProof.ts`), judged
   * by the same judge as a door's answer (`judgeServedChain`): the links must continue under the
   * key PINNED for the account — a proof carries no key, so an account this device never pinned
   * has nothing to continue (`unpinned`, nothing stored) — walked from the version this device
   * holds, and what they prove is stored with its dropped sessions and its review emitted
   * (`PEER_ROSTER_ADVANCED`), exactly as a door read stores it.
   *
   * The sender carries the segment from the version this device last SAID it holds (its
   * hand-over's `holds_roster`), so links at or below the held version are expected and skipped
   * as a door read's `after_roster_version` skips them; the held version's own link is kept, so a
   * second history at that version is refused as the equivocation it is. A segment whose newest
   * link is below the held version is a rollback, refused by that name with nothing walked.
   */
  async acceptCarried(
    userId: string,
    links: readonly SignedRoster[],
  ): Promise<{
    result: RefreshPeerTrustResult;
    roster: SignedRoster | null;
    /** The pinned account key the roster was walked under (null with no roster). */
    accountPublicKey: Uint8Array | null;
  }> {
    if (userId === this.deps.selfUserId) throw new OwnAccountNotAPeerError();
    const held = await heldChainOf(userId, this.deps);
    if (!held.pinned) {
      return {
        roster: null,
        accountPublicKey: null,
        result: {
          anchor: "unpinned",
          roster: "skipped",
          rosterVersion: null,
          detail: "a carried roster proof names an account this device never pinned",
        },
      };
    }
    const top = Math.max(0, ...links.map(l => l.rosterVersion));
    if (held.holding && top < held.afterVersion) {
      // MUTATION: walked anyway — the older links stop the walk as a rollback the result reads
      // as "nothing new", and a replayed old proof is never named.
      return {
        roster: null,
        accountPublicKey: null,
        result: {
          anchor: "matched",
          roster: "rolled-back",
          rosterVersion: held.afterVersion,
          detail: `a carried proof ends at ${top}, below the held ${held.afterVersion}`,
        },
      };
    }
    const page = parseRosterChainPage(userId, {
      links: links.filter(l => l.rosterVersion >= held.afterVersion).map(wireLinkOf),
      latest_version: Math.max(top, held.afterVersion),
      account_public_key: held.pinned.account_public_key,
      succession_version: held.pinned.succession_version,
    });
    const { result, head } = await judgeServedChain(
      { peerUserId: userId, nowIso: new Date(this.deps.clock.nowMs()).toISOString() },
      page,
      held,
      this.deps,
    );
    return {
      result,
      roster: head?.roster ?? null,
      accountPublicKey: head?.accountPublicKey ?? null,
    };
  }

  /**
   * Judge the `roster` section of a `door.keys` answer for `userId`, and hold
   * what it proves. `devices` is the same answer's device list.
   */
  async verifyServed(
    userId: string,
    served: unknown,
    devices: unknown = [],
  ): Promise<VerifiedRoster> {
    return this.verifyServedKeys(userId, served, devices);
  }

  /**
   * `verifyServed`, answering besides the roster and account key the chain
   * reached and every device's served bundle with its mailbox: what a deposit
   * to one device is sealed from (C1's `DeliveryTargets`).
   */
  async verifyServedKeys(
    userId: string,
    served: unknown,
    devices: unknown = [],
  ): Promise<VerifiedKeys> {
    // MUTATION: this account judged as a peer — its own roster pinned and held
    // as a contact's, a second representation of its devices.
    if (userId === this.deps.selfUserId) throw new OwnAccountNotAPeerError();
    if (!served || typeof served !== "object") throw new ServedRosterMalformedError("roster");
    const page = parseRosterChainPage(userId, served as RosterChainResponse);
    // The highest version served, whatever the links' order.
    const last = page.links.length ? Math.max(...page.links.map(l => l.rosterVersion)) : null;
    const held = await heldChainOf(userId, this.deps);
    if (last === null ? page.latestVersion > held.afterVersion : last < page.latestVersion) {
      // A door answers the whole chain after the asked version; a short one is
      // not a chain this device can judge as complete.
      throw new ServedRosterMalformedError(`chain stops short of ${page.latestVersion}`);
    }
    // A read that names no version (a code's door, a reply door) is served the chain from its
    // start: the links below the version this device holds are dropped before the walk, the held
    // version's own kept (its link is what a second history at that version is told by), as for a
    // carried proof. A chain that ends below the held version is walked whole: it stays a rollback.
    // MUTATION: walked from its start — the first old link reads as a rollback, nothing advances,
    //   and a scan's verification is recorded over the stale roster.
    const walked =
      held.holding && last !== null && last >= held.afterVersion
        ? { ...page, links: page.links.filter(l => l.rosterVersion >= held.afterVersion) }
        : page;
    const { result, head } = await judgeServedChain(
      { peerUserId: userId, nowIso: new Date(this.deps.clock.nowMs()).toISOString() },
      walked,
      held,
      this.deps,
    );
    if (!head || result.anchor === "substituted" || result.anchor === "purged") {
      throw new ServedRosterRefusedError(userId, result);
    }
    const entries = readServedDevices(userId, devices);
    const nowMs = this.deps.clock.nowMs();
    return {
      userId,
      rosterVersion: head.roster.rosterVersion,
      roster: head.roster,
      accountPublicKey: head.accountPublicKey,
      devices: entries,
      verdict: result,
      identityKeyOf: (deviceId: string) => {
        const entry = entries.find(e => e.deviceId === deviceId);
        if (!entry || "notPublished" in entry) return null;
        const cred = entry.bundle.credential;
        if (cred.userId !== userId || cred.deviceId !== deviceId) return null;
        const verdict = verifyDeviceCredential(cred, head.accountPublicKey, head.roster, nowMs);
        return verdict.ok ? cred.ed25519Pub : null;
      },
    };
  }
}
