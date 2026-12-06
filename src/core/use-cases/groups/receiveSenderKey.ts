/**
 * Taking in a sender key a member deposited for this device. The replacement of `pullSenderKeys`.
 *
 * NOTHING IS PULLED ANY MORE. A key used to sit in a server mailbox until this
 * device fetched it, opened every envelope through the pairwise session and
 * acknowledged what it stored. Now the key is a `group.sender-key` control
 * deposit: the deposit pipeline has already opened it (the session step, the
 * sender certificate, `hint = certificate sender`) and hands the opened event to
 * this function inside the transaction that settles the deposit. So what is
 * left here is the part that was always the point of the old pull:
 *
 * EVERY KEY GOES THROUGH THE SAME CHECKS
 *
 * The delivering device is the one the CERTIFICATE proved (`event.sender`), never
 * what the payload says. `acceptDistribution` then judges it against the chain
 * THIS device verified: the distributor identity check, the group-state binding, and
 * the sender being a member of the head — which is what makes a removed member's
 * later key refusable (it names a head that no longer lists them).
 *
 * A KEY BOUND TO A STATE THIS DEVICE HAS NOT SEEN IS PARKED, NOT REFUSED
 *
 * The normal join race: the first message after an accept link is sealed under
 * a key bound to the head that includes it, and its key can arrive here before
 * the accept link does (every deposit has its own jitter). The mailbox no longer
 * holds a copy to fetch again, so refusing it would lose the key for a whole
 * epoch. The outcome says `parked` and the group's state is asked for (`askForState`);
 * keeping the deposit until the chain reaches that state is the pipeline's, which holds the
 * opened event under `group-state-ahead` (`DepositParked`, local 0215) and applies it again
 * when a link moves the head.
 *
 * A KEY THAT ARRIVES BEFORE THIS DEVICE READ ANY STATE OF THE GROUP IS PARKED, NOT REFUSED
 *
 * "I have not read this group's state yet" is not "the chain is hostile" (a
 * phone linked by QR was handed a co-member's key before it had read the group's log; the key
 * was refused as `unverified-group-state` and acked, and every later message of that member
 * waited on it for the whole epoch). So an `empty` chain parks the key and asks for the state,
 * exactly as an unknown state does — but only when NO state was read: no log row for the
 * conversation, or a live row with no head (`noStateYet`). A row that is not live (left,
 * erased, frozen) is refused as before, and so are `broken`, `bad-signature` and `malformed`.
 * Nothing is accepted unverified: the parked key is judged again, against a verified chain,
 * when the state lands. One park per (sender device, conversation): a later key of the same
 * device replaces it. At most `EMPTY_STATE_PARKS_PER_SENDER` of them per sender account; past
 * that the key is refused, named `empty-park-capped`.
 *
 * WHAT BOUNDS SUCH A PARK (the pipeline's own bounds on a `group-state-ahead` row): it is
 * dropped `deposit-waiting-expired` 30 days after its FIRST arrival (`DEPOSITS_WAITING
 * .expireAfterMs`, the age kept across every re-park); a conversation erased here drops it as
 * `conversation-erased` at its next retry (`DepositPipeline.apply`); a leave makes the log row
 * not live, so the next 10-minute round (`DEPOSITS_WAITING.retryEveryMs`) judges it again and
 * refuses it.
 *
 * A KEY BOUND TO A VALID SIBLING OF THE CHAIN IS TAKEN, UNDER ITS OWN RULE
 *
 * Two invitees accept at once and the fork rule keeps one accept; the loser's key, minted in
 * the seconds before it learned that, names its own accept, which this device holds as a
 * VALID sibling. `acceptDistribution` takes it when the sender is ACCEPTED in that state and
 * still a member of the chain, and this account is ACCEPTED in the sibling AND the head. An
 * unknown, refused or too-late link is still parked or refused.
 *
 * A HAND-OVER OF A CHAIN THIS DEVICE ALREADY HOLDS CARRIES NOTHING NEW
 *
 * A holder re-hands the key it is using at its CURRENT position while the chain
 * here may have stepped past it; writing it over would make spent keys
 * spendable again. Read through this same
 * transaction, so nothing lands between the look and the write.
 */

import {
  LABEL_SENDER_KEY_DISTRIBUTION,
  SENDER_KEY_DISTRIBUTION_SUITE,
  openLabelledText,
} from "@/data/crypto/v2/boundPlaintext";
import type { Tx } from "@/infrastructure/db";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import type { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import { acceptDistribution, parseDistribution } from "@/data/crypto/v2/senderKeyDistribution";

export interface ReceiveSenderKeyInput {
  /** The conversation the control event names: a group or one of its rooms. */
  conversationId: string;
  /** Who the sender certificate proved delivered it. */
  sender: { userId: string; deviceId: string };
  /** The labelled distribution bytes (`inner` of the control event). */
  inner: Uint8Array;
  nowIso: string;
}

export interface ReceiveSenderKeyDeps {
  keys: Pick<SenderKeyStore, "loadPeer" | "save">;
  /**
   * The verified chain of the group this conversation belongs to, read from what
   * this device holds (C1's group state). Local by contract: this runs inside the
   * deposit's transaction.
   */
  chainFor: (conversationId: string, tx: Tx) => Promise<ChainVerdict>;
  /** The profile grant that rode an ACCEPTED key, stored in this transaction. */
  onProfileGrant?: (
    bytes: Uint8Array,
    session: { userId: string; deviceId: string },
    tx: Tx,
  ) => Promise<{ after: () => void }>;
  /**
   * The conversation's state is behind a member's: ask for the links (`group.state.want`).
   * `from` is the device's account that delivered the key — the one member this device is
   * certain holds the state its key names, and the only one it can name when it holds no
   * chain of the group at all.
   */
  askForState: (conversationId: string, from: string, tx: Tx) => Promise<void>;
  /** This account: the recipient a key bound to a sibling of the chain is judged for. */
  selfUserId: string;
  /**
   * No state of the group was read here yet: no log row for the conversation, or a live row
   * with no head. Only then is a key on an `empty` chain parked (see above).
   */
  noStateYet: (conversationId: string, tx: Tx) => Promise<boolean>;
  /** The keys parked on an `empty` chain, as the pipeline keeps them (`group-state-ahead`). */
  noStateParks: {
    /** How many the sender account has parked, the one of `except` left out. */
    count(
      senderUserId: string,
      except: { conversationId: string; senderDeviceId: string; epoch: number },
      tx: Tx,
    ): Promise<number>;
    /** The one park of this sender device's key of this epoch for this conversation (a resend). */
    drop(
      conversationId: string,
      sender: { userId: string; deviceId: string },
      epoch: number,
      tx: Tx,
    ): Promise<void>;
  };
}

/** Keys parked on an `empty` chain one sender account may hold here at once. */
export const EMPTY_STATE_PARKS_PER_SENDER = 8;

export type ReceiveSenderKeyOutcome =
  /**
   * `chain`: the stored key's own chain (its group, sender account and device, epoch), as the
   * waits for it named it (`makeKeyWaitsDueForChain`) — never the carrier's: a key relayed by
   * another device names the device whose chain it is.
   */
  | {
      kind: "stored";
      after: () => void;
      chain: { groupId: string; senderUserId: string; senderDeviceId: string; epoch: number };
    }
  /** The chain was already held; nothing was written. */
  | { kind: "held" }
  /**
   * Names a state this device has not reached: the caller keeps the deposit (see above). What it
   * named and where this device stands, for the log: the log rev the key names (null
   * for a build before the rev), this device's tail rev (null with no log), and whether the named
   * hash is the membership this device holds at its head.
   */
  | {
      kind: "parked";
      namedRev: number | null;
      tailRev: number | null;
      hashIsCurrent: boolean;
      /** Parked because no state of the group was read here yet (an `empty` chain). */
      noState?: true;
      /** The parked key's epoch: its park's slot is per sender device AND epoch. */
      epoch?: number;
    }
  | { kind: "refused"; reason: string; detail?: string };

export async function receiveSenderKey(
  input: ReceiveSenderKeyInput,
  deps: ReceiveSenderKeyDeps,
  tx: Tx,
): Promise<ReceiveSenderKeyOutcome> {
  let parsed;
  try {
    // The carrier's suite was compared with its session's by the DM decode; the
    // distribution inside keeps its own (`SENDER_KEY_DISTRIBUTION_SUITE`).
    parsed = parseDistribution(
      openLabelledText(input.inner, LABEL_SENDER_KEY_DISTRIBUTION, SENDER_KEY_DISTRIBUTION_SUITE),
    );
  } catch (err) {
    return {
      kind: "refused",
      reason: "unreadable-distribution",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const chain = await deps.chainFor(input.conversationId, tx);
  const verdict = acceptDistribution({
    distribution: parsed,
    deliveredBy: input.sender,
    groupId: input.conversationId,
    chain,
    selfUserId: deps.selfUserId,
  });
  if (!verdict.ok) {
    if (verdict.reason === "unknown-group-state") {
      await deps.askForState(input.conversationId, input.sender.userId, tx);
      const verified = chain.kind === "verified" ? chain : null;
      return {
        kind: "parked",
        namedRev: parsed.groupStateRev ?? null,
        tailRev: verified?.log?.headRev ?? null,
        hashIsCurrent: verified !== null && constantTimeEqual(parsed.groupStateHash, verified.head),
      };
    }
    if (
      verdict.reason === "unverified-group-state" &&
      chain.kind === "empty" &&
      (await deps.noStateYet(input.conversationId, tx))
    ) {
      // Not read yet is not hostile: parked, and the state asked for (see above).
      // MUTATION: refused — a key that came before the group's first read is lost for the epoch.
      const parked = await deps.noStateParks.count(
        input.sender.userId,
        {
          conversationId: input.conversationId,
          senderDeviceId: input.sender.deviceId,
          epoch: parsed.epoch,
        },
        tx,
      );
      // MUTATION: no cap — one sender parks a key per conversation id it can name, for a month.
      if (parked >= EMPTY_STATE_PARKS_PER_SENDER) {
        return { kind: "refused", reason: "empty-park-capped", detail: String(parked) };
      }
      // A resend of the same key replaces its park; a key of ANOTHER epoch is another key. A device
      // whose backlog carries a sender's first key and its next one (both ahead of the group's
      // first read: a phone back after the group was made, a co-member's key rotated meanwhile)
      // keeps both: every message of the first epoch opens only with the first.
      // MUTATION: not dropped — every resend of a key leaves one more park of the same device.
      // MUTATION: one slot per sender device whatever the epoch — the newer key replaces the
      //   first, and every message of the first epoch is lost on this device.
      await deps.noStateParks.drop(input.conversationId, input.sender, parsed.epoch, tx);
      await deps.askForState(input.conversationId, input.sender.userId, tx);
      return {
        kind: "parked",
        namedRev: parsed.groupStateRev ?? null,
        tailRev: null,
        hashIsCurrent: false,
        noState: true,
        epoch: parsed.epoch,
      };
    }
    return {
      kind: "refused",
      reason: verdict.reason,
      detail: "detail" in verdict ? verdict.detail : undefined,
    };
  }

  const key = verdict.key;
  const held = await deps.keys.loadPeer(
    key.groupId,
    key.senderUserId,
    key.senderDeviceId,
    key.epoch,
    tx,
  );
  // Unconditional only when nothing readable is there — no row, or one this
  // build cannot parse, which is dead state a fresh hand-over should replace.
  if (held) return { kind: "held" };
  await deps.keys.save({ role: "peer", key }, tx, input.nowIso);

  let after = () => {};
  if (parsed.profileGrant && deps.onProfileGrant) {
    // Judged apart from the key: a grant that is refused never costs the key.
    after = (await deps.onProfileGrant(parsed.profileGrant, input.sender, tx)).after;
  }
  return {
    kind: "stored",
    after,
    chain: {
      groupId: key.groupId,
      senderUserId: key.senderUserId,
      senderDeviceId: key.senderDeviceId,
      epoch: key.epoch,
    },
  };
}
