/**
 * Handing an archive key to a device that asked for it.
 *
 * WHO THIS ADDRESSES IS DECIDED BY THE WANTS, NOT BY THE MEMBERSHIP — AND THAT
 * IS THE WHOLE SCALING PROPERTY.
 *
 * `distributeSenderKey` iterates the group: every member, every device, every
 * time a key is minted. That is correct there, because a sender key is useless
 * to anyone who does not receive it promptly. An archive key is different: it
 * is useful whenever the holder gets round to reading, so it can be delivered
 * when asked for instead of pushed to everyone in advance.
 *
 * So this seals to the devices that ASKED, which is proportional to how much
 * history is actually being read — not to the size of the group and not to how
 * old it is. A group of five thousand where two hundred people open the app
 * costs two hundred wraps, shared out among whoever happens to be online.
 *
 * THE ONE KEY THAT IS PUSHED TO EVERYONE is the one a send MINTS: the
 * message written under it is already in the group's hands, and a key only its
 * author could answer for left every member waiting for that device to come back
 * online. It is minted once per era, not per message, and its hand-over is the
 * row of `handOverArchiveKey.ts` — the same sealing as here, once for every member
 * the key is owed to — so this module's wants stay what history being read costs.
 *
 * STILL GATED ON THE VERIFIED CHAIN. A want names a device; membership is not
 * something the server gets to assert. A requester who is not in the chain this
 * device verified is skipped and reported — the v1 path took the server's
 * participant list, which is the substitution the whole group-state chain exists
 * to refuse.
 */

import { LABEL_ARCHIVE_KEY_SHARE, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { ARCHIVE_DISTRIBUTE_MAX_ENTRIES, inCallsOf } from "@/data/crypto/v2/fanout";
import { entryValidAt } from "@/data/crypto/v2/roster";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import type { RatchetTarget } from "@/core/use-cases/messages/encryptDirectMessage";
import type { MemberTrust, SealedToDevices } from "@/core/use-cases/groups/distributeSenderKey";
import type { SessionToSave } from "@/core/use-cases/messages/encryptDirectMessage";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

/** One row as `archivekey.wants` returns it. */
interface ArchiveWant {
  /**
   * WHICH conversation the wanted key belongs to.
   *
   * A group's wants now arrive together with its rooms' — a room has no
   * membership of its own, so the holder answering for the group is the right
   * party to answer for its rooms, and asking per room would need a signal per
   * room. But the KEY is per conversation, so a want answered against the wrong
   * one seals a key that cannot open what it was asked for. The row carries its
   * own id rather than inheriting the caller's.
   */
  conversationId: string;
  keyId: string;
  requesterDeviceId: string;
  requesterUserId: string;
}

interface AnswerArchiveWantsInput {
  conversationId: string;
  wants: readonly ArchiveWant[];
  /** The chain THIS device verified — the source of truth for membership. */
  chain: ChainVerdict;
  /**
   * This device's own card hand-over (`encodeProfileCardHandover`), carried in
   * every share of this answer — set only by an admission's hand-over of the
   * group's key, so the newcomer holds the name of the member who let it in
   * without that member's device running again. Absent everywhere else.
   */
  card?: Uint8Array;
}

export interface AnswerArchiveWantsDeps {
  selfUserId: string;
  selfDeviceId: string;
  /** Server time: a device lapsed by it is handed no key. */
  nowMs: () => number;
  /**
   * Base64 key id → the key bytes AND the era it was minted for, for the keys
   * this device holds. The era travels so the recipient can adopt rather than
   * mint; null when this device does not know it either.
   */
  keyFor: (keyIdB64: string) => Promise<{ key: Uint8Array; groupStateHash: string | null } | null>;
  /**
   * Seals bytes into each target device's pairwise session: a function of each
   * session's suite, which the labelled share names.
   */
  sealTo: (
    targets: RatchetTarget[],
    plaintext: (suite: number) => Uint8Array,
  ) => Promise<SealedToDevices>;
  /**
   * Commits the sessions ONE sealing advanced — called after each key's
   * sealing and before the next one's.
   *
   * Sealing runs a real ratchet, and a device that asked for several keys is
   * sealed to once per key. Each sealing loads the session as it is STORED, so
   * without a commit in between every key after the first was sealed from the
   * same step: at best refused at save (`ConcurrentStateWrite` — and the whole
   * answer failed again on every reconcile, so a new device waited for a
   * public group's key forever); at worst two envelopes under
   * one message key. Committed here, before this key is uploaded — a session
   * merely ahead of what was sent is recoverable, the reverse is not.
   */
  commitSealed: (sessions: SessionToSave[]) => Promise<void>;
  /**
   * The send lanes of the devices one key is sealed to, around its `sealTo` and its
   * `commitSealed` (`inSessionSendLanes`): the step's load, its commit and its anchor
   * raise, with no other send step of those sessions in between. A caller that already holds
   * them for the whole answer passes `heldSendLanes` — a lane is never entered twice.
   */
  inSendLanes: <T>(
    devices: ReadonlyArray<{ userId: string; deviceId: string }>,
    work: () => Promise<T>,
  ) => Promise<T>;
  /**
   * Uploads one key's envelopes — called right after that key's sessions are
   * committed, before the next key is sealed.
   *
   * Per key, not all at the end: a step that is committed but never sent is a
   * hole in the recipient's stream, and when that step was a new session's
   * handshake the recipient cannot read anything after it until a reset. With
   * every key uploaded before the next is sealed, a failure costs at most the
   * one key it happened on, and nothing already committed is left unsent
   * behind it.
   */
  upload: (distribution: ArchiveDistribution) => Promise<void>;
  /**
   * One member's pinned key and verified roster, or null when this device has
   * never verified them. THE SAME shape `distributeSenderKey` takes, on purpose:
   * two notions of "a member we may seal to" would be two places to get the
   * membership question wrong.
   */
  trustFor: (userId: string) => Promise<MemberTrust | null>;
  /**
   * A fresh id for one sealed envelope. Injected rather than generated here so
   * this stays a pure function, exactly as `distributeSenderKey` takes its
   * `distributionId` from the caller.
   */
  newShareId: () => string;
}

/** One `archivekey.distribute` call: one key, several recipient devices. */
export interface ArchiveDistribution {
  keyId: string;
  /**
   * `shareId` is what makes two envelopes to one device TWO rows rather than
   * one replacing the other. A sealed share is one message of an ordered
   * pairwise stream; the first to a device is a handshake and the next an
   * ordinary ratchet message, so keeping only the last hands the recipient a
   * message for a session it was never introduced to (migration 0054).
   */
  entries: { recipientDeviceId: string; shareId: string; sealedShare: string }[];
}

interface AnswerArchiveWantsResult {
  distributions: ArchiveDistribution[];
  /** Wants for keys this device does not hold — someone else will answer. */
  notHeld: string[];
  /** Requesters absent from the verified chain. Never silently dropped. */
  notMembers: string[];
  /** Requesting devices the member's roster lists but that have lapsed. */
  lapsed: string[];
  /** Devices whose pairwise session could not be established. */
  unreachable: string[];
  /**
   * This device's own wants, skipped: the server returns them with everyone
   * else's. Counted apart, because folded into the wants seen they read as a
   * refusal to answer — seen on a phone as `wants_seen: 1, answered: 0`
   * on the asker, with nobody else's want in sight.
   */
  own: number;
}

export async function answerArchiveWants(
  input: AnswerArchiveWantsInput,
  deps: AnswerArchiveWantsDeps,
): Promise<AnswerArchiveWantsResult> {
  const result: AnswerArchiveWantsResult = {
    distributions: [],
    notHeld: [],
    notMembers: [],
    lapsed: [],
    unreachable: [],
    // Before the chain gate: what this device asked is a fact either way, and
    // an unverified chain must not report it as none.
    own: input.wants.filter(w => w.requesterDeviceId === deps.selfDeviceId).length,
  };
  if (input.chain.kind !== "verified") return result;

  const members = new Set(input.chain.members.map(m => m.userId));

  // Grouped by key, because one seal per (key, device) is the unit the server
  // stores — and because several devices wanting the same key is the common
  // case right after a member joins with more than one phone.
  const byKey = new Map<string, ArchiveWant[]>();
  // ONE ENVELOPE PER (KEY, DEVICE), however many sources named the pair. The
  // server's wants are not the only source any more: a device that admits a
  // member expands that admission into the same shape, so the two can name the
  // same pair in one pass. Sealing twice would be two ratchet steps to deliver
  // one key — harmless now that each envelope is a row of its own, and wasteful
  // in every case.
  const addressed = new Set<string>();
  for (const want of input.wants) {
    if (want.requesterDeviceId === deps.selfDeviceId) continue; // our own want, counted above
    if (!members.has(want.requesterUserId)) {
      result.notMembers.push(want.requesterUserId);
      continue;
    }
    const pair = `${want.keyId}|${want.requesterDeviceId}`;
    if (addressed.has(pair)) continue;
    addressed.add(pair);
    const list = byKey.get(want.keyId);
    if (list) list.push(want);
    else byKey.set(want.keyId, [want]);
  }

  for (const [keyId, wants] of byKey) {
    const held = await deps.keyFor(keyId);
    if (!held) {
      // Not an error and not ours to fix: another member holds it and will
      // answer. Reported so a diagnosis can tell "nobody has it" from "nobody
      // was online", which are different problems with different remedies.
      result.notHeld.push(keyId);
      continue;
    }

    const targets: RatchetTarget[] = [];
    for (const want of wants) {
      const trust = await deps.trustFor(want.requesterUserId);
      const device = trust?.roster.devices.find(d => d.deviceId === want.requesterDeviceId);
      if (!trust || !device) {
        // A device the requester's verified roster does not list. Refusing is
        // the point: the server told us this device wants a key, and the
        // server is not who decides which devices belong to a member.
        result.notMembers.push(`${want.requesterUserId}:${want.requesterDeviceId}`);
        continue;
      }
      if (!entryValidAt(device, deps.nowMs())) {
        // Listed, and lapsed: unused past its window, so it holds
        // no authority and is sealed nothing — its own fact, not "not a member".
        result.lapsed.push(`${want.requesterUserId}:${want.requesterDeviceId}`);
        continue;
      }
      targets.push({
        userId: want.requesterUserId,
        deviceId: device.deviceId,
        accountPublicKey: trust.accountPublicKey,
        roster: trust.roster,
      });
    }
    if (targets.length === 0) continue;

    // The seal and its commit in the targets' send lanes (`inSendLanes`).
    // MUTATION: no lane — an archive share and a deposit seal commit a gap of two.
    const sealed = await deps.inSendLanes(targets, async () => {
      const sealedNow = await deps.sealTo(
        targets,
        // Each envelope's share names the suite of the session it is sealed in.
        suite =>
          sealLabelled(
            LABEL_ARCHIVE_KEY_SHARE,
            encodeArchiveKeyShare(keyId, held.key, held.groupStateHash, input.card),
            suite,
          ),
      );
      // Before the next key is sealed — see `commitSealed`. Dropped, this device
      // would seal the next share from a state the recipient has already passed.
      if (sealedNow.sessions.length > 0) await deps.commitSealed(sealedNow.sessions);
      return sealedNow;
    });
    for (const refused of sealed.refused) result.unreachable.push(refused.deviceId);

    const entries: ArchiveDistribution["entries"] = [];
    for (const [deviceId, envelope] of sealed.envelopes) {
      entries.push({
        recipientDeviceId: deviceId,
        shareId: deps.newShareId(),
        sealedShare: toBase64(envelope),
      });
    }
    // IN CALLS OF AT MOST WHAT THE SERVER TAKES. The wants of a big group after a
    // rotation are hundreds of devices (the server lists up to 500 a page), and
    // a call over the bound is refused whole. Each call is the same idempotent
    // act (an envelope has its own id) and the server deletes each want it
    // answers in the transaction that stores its share, so a failure after some
    // calls leaves exactly the unanswered wants for the next pass.
    for (const callEntries of inCallsOf(entries, ARCHIVE_DISTRIBUTE_MAX_ENTRIES)) {
      const distribution = { keyId, entries: callEntries };
      await deps.upload(distribution);
      result.distributions.push(distribution);
    }
  }

  return result;
}

/**
 * What travels inside the sealed share.
 *
 * The key id rides WITH the key rather than being taken from the row it was
 * filed under. The recipient re-derives the id from the bytes and checks it
 * against this — so a server that files a share under a different id is caught
 * by the recipient, which is the only party that can catch it.
 *
 * THE ERA RIDES WITH IT TOO, and that is what lets the recipient WRITE with
 * this key instead of minting one of its own. Without it a new member holds a
 * perfectly good key and cannot tell which membership state it belongs to, so
 * it must assume the worst and mint — producing a second key for the same era
 * that every other member then has to be handed.
 *
 * Absent means "era unknown": readable, never adoptable. Safe in the direction
 * that costs a mint rather than the one that costs the rotation.
 *
 * `card` is the SEALER'S OWN card hand-over, on an admission's share only. An
 * optional field of the same version: a reader that does not know it reads the
 * key and ignores the rest, so the key never depends on it.
 */
export function encodeArchiveKeyShare(
  keyIdB64: string,
  key: Uint8Array,
  groupStateHashB64: string | null,
  card?: Uint8Array,
): string {
  return JSON.stringify({
    v: 1,
    key_id: keyIdB64,
    key: toBase64(key),
    group_state_hash: groupStateHashB64,
    ...(card ? { card: toBase64(card) } : {}),
  });
}

export function decodeArchiveKeyShare(json: string): {
  keyId: string;
  key: Uint8Array;
  groupStateHash: string | null;
  /** The sealer's card hand-over, as it came: judged by its own reader, never here. */
  card: Uint8Array | null;
} {
  const raw = JSON.parse(json) as {
    v?: unknown;
    key_id?: unknown;
    key?: unknown;
    group_state_hash?: unknown;
    card?: unknown;
  };
  if (raw.v !== 1) throw new Error(`unsupported archive key share version ${String(raw.v)}`);
  if (typeof raw.key_id !== "string" || raw.key_id === "") {
    throw new Error("archive key share names no key id");
  }
  if (typeof raw.key !== "string" || raw.key === "") {
    throw new Error("archive key share carries no key");
  }
  return {
    keyId: raw.key_id,
    key: fromBase64(raw.key),
    groupStateHash:
      typeof raw.group_state_hash === "string" && raw.group_state_hash !== ""
        ? raw.group_state_hash
        : null,
    // As it came: its own reader judges it, and a card it refuses costs no key.
    card: typeof raw.card === "string" && raw.card !== "" ? fromBase64(raw.card) : null,
  };
}
