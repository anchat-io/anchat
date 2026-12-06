/**
 * This device and this account as the group log sees them: the
 * production `DeviceSigner` and `OwnRosterSource`.
 *
 * THE DEVICE SIGNER. `sig_Idev` over the log's labelled messages — a keys claim
 * (`anchat-glog-keys-device-v1`), a slot (`anchat-glog-slot-v1`), a leave request
 * (`anchat-glog-leave-request-v1`) — with this device's identity key, as every device
 * signature is made (`signAsDevice`, the key `loadThisDeviceCosigner` opens). The same key
 * co-signs this account's roster links, so the signer REFUSES any message that is not one of
 * those labels followed by a 32-byte hash: a defect elsewhere cannot turn the log's signer into
 * a roster co-signature. (A rejoin request carries its keys claim's proof: no label of its own.)
 *
 * THE OWN ROSTER. The links of this account's chain, walked from genesis by the chain rule
 * under the account key and the root this device pinned, and held to the head this device's
 * own review recorded (`own_roster_seen`): never a head the review did not verify. Read once
 * when the account's group log is wired and again whenever the review records a new head
 * (`OWN_ROSTER_RECORDED`); the log's builders read it synchronously.
 */

import { signAsDevice } from "@/data/crypto/v2/joinProtocol";
import { rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { walkChain } from "@/data/crypto/v2/rosterChain";
import { ISSUED_AT_FUTURE_SKEW_MS } from "@/data/crypto/v2/rosterPolicy";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { constantTimeEqual, fromBase64, stringToBytes } from "@/data/crypto/utils/encoding";
import type { ThisDeviceCosigner } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import type { RosterHead } from "@/data/crypto/v2/glogState";
import type { OwnDeviceKey } from "./GroupLogReach";
import type { DeviceSigner, OwnRosterSource } from "./ports";
import { encodeRosterLink } from "./rosterClaims";

/** The only messages the log's device signer signs: label ‖ SHA-256. */
export const GLOG_DEVICE_LABELS = [
  "anchat-glog-keys-device-v1",
  "anchat-glog-slot-v1",
  "anchat-glog-leave-request-v1",
] as const;

export class GlogDeviceMessageRefusedError extends Error {
  constructor() {
    super("GLOG_DEVICE_MESSAGE_REFUSED: not a group-log device message");
    this.name = "GlogDeviceMessageRefusedError";
  }
}

const LABEL_BYTES = GLOG_DEVICE_LABELS.map(l => stringToBytes(l));

function isLogDeviceMessage(m: Uint8Array): boolean {
  return LABEL_BYTES.some(
    l => m.length === l.length + 32 && constantTimeEqual(m.subarray(0, l.length), l),
  );
}

export function deviceSignerOf(cosigner: ThisDeviceCosigner): DeviceSigner {
  return {
    deviceId: cosigner.deviceId,
    credential: () => cosigner.credentialBytes,
    sign: message => {
      if (!isLogDeviceMessage(message)) throw new GlogDeviceMessageRefusedError();
      return signAsDevice(message, cosigner.secretKey);
    },
  };
}

// ── a sibling's signing key ─────────────────────────────────────────────────

/**
 * The signing key of another device of this account (`GroupLogReachDeps.ownDeviceKey`),
 * from the chain this device verified: a device the head lists has its key resolved
 * from the credential the roster commits to (`signerKey`, the resolver a profile's
 * signature is checked with); one an older link listed and the head does not was
 * removed; one no link ever listed is unknown — this device's view may be behind,
 * or the device was never the account's.
 *
 * A key that cannot be had now (the network, a credential not served) is
 * `unavailable`, never `removed`: the two are different facts to the slot's writer,
 * which waits for the first and passes over the second.
 * MUTATION: a failed read answered `removed` — a sibling's slot is passed over while
 *   offline and this device writes below it.
 */
export function ownDeviceKeyResolver(deps: {
  roster: Pick<OwnRosterChain, "deviceIds" | "everListed">;
  signerKey: (deviceId: string) => Promise<Uint8Array | null>;
  onFailure: (err: unknown) => void;
}): (deviceId: string) => Promise<OwnDeviceKey> {
  return async deviceId => {
    if (!deps.roster.deviceIds().includes(deviceId)) {
      return { kind: deps.roster.everListed(deviceId) ? "removed" : "unknown" };
    }
    try {
      const key = await deps.signerKey(deviceId);
      return key ? { kind: "key", key } : { kind: "unavailable" };
    } catch (err) {
      deps.onFailure(err);
      return { kind: "unavailable" };
    }
  };
}

// ── the own roster ──────────────────────────────────────────────────────────

export class OwnRosterNotReadError extends Error {
  constructor(detail: string) {
    super(`GLOG_OWN_ROSTER_NOT_READ: ${detail}`);
    this.name = "OwnRosterNotReadError";
  }
}

export interface OwnRosterChainDeps {
  selfUserId: string;
  deviceId: string;
  /** `roster.chain` of this account from `afterVersion` (`fetchRosterChain`), the links as served. */
  fetchLinks: (afterVersion: number) => Promise<SignedRoster[]>;
  /** The account key this device's seed derives (never one a server serves). */
  accountPublicKey: Uint8Array;
  /** What the review recorded: the verified head and the pinned root. */
  recorded: () => Promise<{
    rosterBlob: string;
    accountSig: string;
    cosig: string | null;
    rootHash: string | null;
  } | null>;
  /** Server time (the chain rule's future bound). */
  nowMs: () => number;
}

export class OwnRosterChain implements OwnRosterSource {
  private links: SignedRoster[] | null = null;

  constructor(private readonly deps: OwnRosterChainDeps) {}

  /** Read the chain again, held to the head the review recorded. Throws, by name, on anything else. */
  async refresh(): Promise<void> {
    const rec = await this.deps.recorded();
    if (!rec) throw new OwnRosterNotReadError("the review has recorded no head yet");
    const recorded = parseRosterBlob(rec.rosterBlob, rec.accountSig, rec.cosig);
    const served = await this.deps.fetchLinks(0);
    const upTo = served.filter(l => l.rosterVersion <= recorded.rosterVersion);
    const walk = walkChain(
      null,
      upTo,
      this.deps.selfUserId,
      this.deps.accountPublicKey,
      rec.rootHash ? fromBase64(rec.rootHash) : null,
      this.deps.nowMs() + ISSUED_AT_FUTURE_SKEW_MS,
    );
    if (walk.kind === "stopped") {
      throw new OwnRosterNotReadError(`the served chain stops at ${walk.at.kind}`);
    }
    if (
      walk.head.roster.rosterVersion !== recorded.rosterVersion ||
      !constantTimeEqual(walk.head.hash, rosterLinkHash(recorded))
    ) {
      throw new OwnRosterNotReadError("the served chain does not reach the recorded head");
    }
    const ordered = [...upTo].sort((a, b) => a.rosterVersion - b.rosterVersion);
    // Every link once (a served duplicate is the chain rule's "unchanged").
    this.links = ordered.filter(
      (l, i) => i === 0 || l.rosterVersion !== ordered[i - 1].rosterVersion,
    );
  }

  /**
   * The chain up to the head the review recorded NOW, read again when the review recorded a
   * newer one since (or it was never read on this stack): what a roster proof carries to a
   * contact. Throws, by name, as `refresh` does.
   */
  async current(): Promise<readonly SignedRoster[]> {
    const rec = await this.deps.recorded();
    if (!rec) throw new OwnRosterNotReadError("the review has recorded no head yet");
    const recorded = parseRosterBlob(rec.rosterBlob, rec.accountSig, rec.cosig);
    const head = this.links?.[this.links.length - 1];
    if (
      !head ||
      head.rosterVersion !== recorded.rosterVersion ||
      !constantTimeEqual(rosterLinkHash(head), rosterLinkHash(recorded))
    ) {
      await this.refresh();
    }
    return [...this.held()];
  }

  private held(): SignedRoster[] {
    if (!this.links || this.links.length === 0) {
      throw new OwnRosterNotReadError("the chain was not read for this stack");
    }
    return this.links;
  }

  /** The head link (what a drawer is read from: its authorization names the co-signer). */
  headLink(): SignedRoster {
    const l = this.held();
    return l[l.length - 1];
  }

  head(): RosterHead {
    const h = this.headLink();
    return { version: h.rosterVersion, hash: rosterLinkHash(h) };
  }

  linksSince(head: RosterHead | null): Uint8Array[] {
    const l = this.held();
    if (head) {
      const at = l.find(x => x.rosterVersion === head.version);
      if (!at || !constantTimeEqual(rosterLinkHash(at), head.hash)) {
        throw new OwnRosterNotReadError(`the log records head ${head.version}, not on this chain`);
      }
    }
    return l.filter(x => !head || x.rosterVersion >= head.version).map(encodeRosterLink);
  }

  deviceIds(): string[] {
    return this.headLink()
      .devices.map(d => d.deviceId)
      .sort();
  }

  isPrimary(): boolean {
    return this.headLink().primaryDeviceId === this.deps.deviceId;
  }

  /** Some link of the chain this device holds lists `deviceId` (the head, or one before it). */
  everListed(deviceId: string): boolean {
    return this.held().some(link => link.devices.some(d => d.deviceId === deviceId));
  }

  /**
   * The device that admitted `deviceId` into the account: the co-signer of the first link that
   * lists it, when that link is a device's approval. Null for a device of the genesis, one a
   * recovery added, or one the chain does not list (the admitting device hands over).
   */
  admitterOf(deviceId: string): string | null {
    let before = false;
    for (const link of this.held()) {
      const lists = link.devices.some(d => d.deviceId === deviceId);
      if (lists && !before) {
        return link.rosterVersion > 1 && link.authorization.kind === "device"
          ? link.authorization.deviceId
          : null;
      }
      before = lists;
    }
    return null;
  }
}
