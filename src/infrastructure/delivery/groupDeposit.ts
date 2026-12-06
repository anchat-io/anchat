/**
 * A group's deposit, both halves: wrapped
 * for one member device at its slot, and opened and judged when it arrives.
 *
 * WRAP, NEVER RE-STEP. The author's sender chain stepped ONCE at the plan
 * and the group payload it produced is on the row. A copy is that payload plus
 * the sender certificate bound to THIS recipient device and `sealed_at = now`
 * (the certificate cannot live in a ciphertext every member shares), in the
 * outer deposit seal. A copy sealed again past its window is the same payload
 * under a new certificate: no chain step, so a retry never spends a key.
 *
 * OPEN, IN THIS ORDER: outer open (the pipeline's) → the extension slot →
 * the certificate (twelve checks, no session) → the payload names the same
 * sender (`GROUP_SENDER_MISMATCH`) → membership (before any chain moves:
 * a removed member's key must not step anything) → the payload opens under the
 * sender's accepted chain and verifies → the plaintext is a group content
 * event of THIS conversation, written by that sender. Only then is it an event.
 *
 * NOTHING STEPS BEFORE THE LAST GATE, so everything before it that cannot judge
 * yet WAITS UNOPENED (`wait`): a key not arrived, a roster behind the
 * certificate, an extension of a newer build. Only the chain's own open steps
 * state, and from there on what was opened is landed or kept ("land what you
 * opened").
 */

import {
  ACCEPT_WINDOW_MS,
  SenderCertError,
  mintSenderCert,
  verifySenderCert,
} from "@/data/crypto/v2/senderCert";
import {
  CURRENT_SUITE,
  suiteRefusalVerdict,
  unhandledSuiteRefusal,
} from "@/data/crypto/v2/cipherSuite";
import {
  DEPOSIT_KIND,
  DepositError,
  groupDepositBody,
  readGroupDepositBody,
  sealDeposit,
} from "@/data/crypto/v2/deposit";
import { encodeExtensionSlot, readExtensionSlot } from "@/data/crypto/v2/sealedLayer";
import { GroupEnvelopeError, parseGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import {
  GroupEventError,
  groupConversationOf,
  groupEventIdOf,
  groupPositionOf,
  readGroupContent,
  type GroupContentRead,
} from "@/data/crypto/v2/groupEvent";
import { isUnreadableByThisBuild } from "@/data/crypto/v2/boundPlaintext";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { Tx } from "@/infrastructure/db";
import type {
  DepositOpener,
  DepositTarget,
  GroupPorts,
  OpenOutcome,
  OwnSeal,
  SelfSealContext,
} from "./interfaces";
import type { DepositTell } from "@/data/crypto/v2/deposit";
import { heldStandingOf, type ServedKeysCache } from "./deliveryPorts";

// ── The wrap ────────────────────────────────────────────────────────────────

export interface GroupWrapInput {
  /** The group payload the chain produced at the plan: the same bytes in every copy. */
  payload: Uint8Array;
  target: DepositTarget;
  self: SelfSealContext;
  sender: { userId: string; deviceId: string };
  /** What the copy's recipient device may tell its person (`tellOf`, decided by the scheduler). */
  told: DepositTell;
}

/** One copy of a group payload for one device: certificate, `sealed_at`, the outer seal. */
export function wrapGroupDeposit(input: GroupWrapInput): { blob: Uint8Array; kind: number } {
  const { payload, target, self, sender } = input;
  const extensions = encodeExtensionSlot({
    senderCert: mintSenderCert({
      suite: CURRENT_SUITE.id,
      senderUserId: sender.userId,
      senderDeviceId: sender.deviceId,
      rosterVersion: self.ownRosterVersion,
      recipientUserId: target.userId,
      recipientDeviceId: target.deviceId,
      nowMs: self.serverNowMs,
      deviceSecretKey: self.deviceSigningKey,
    }),
    sealedAtMs: self.serverNowMs,
  });
  const blob = sealDeposit({
    suite: target.credentialSuite,
    mailboxId: target.mailboxId,
    recipient: {
      x25519Pub: target.deliveryX25519Pub,
      mlkemPub: target.deliveryMlkemPub,
      deliveryKeysHash: target.deliveryKeysHash,
    },
    kind: DEPOSIT_KIND.GROUP,
    senderUserId: sender.userId,
    senderDeviceId: sender.deviceId,
    body: groupDepositBody(payload, extensions),
    tell: input.told,
  });
  return { blob, kind: DEPOSIT_KIND.GROUP };
}

/** The group half of `DepositSealer`: wraps, never steps. */
export interface GroupDepositSealer {
  wrap(
    tx: Tx,
    payload: Uint8Array,
    target: DepositTarget,
    self: SelfSealContext,
    told: DepositTell,
  ): Promise<{ blob: Uint8Array; kind: number }>;
}

export function makeGroupDepositSealer(deps: {
  selfUserId: string;
  selfDeviceId: () => Promise<string>;
  /** A removed device deposits nothing: throws when this device stopped. */
  refuseIfStopped?: (tx: Tx) => Promise<void>;
}): GroupDepositSealer {
  return {
    async wrap(tx, payload, target, self, told) {
      await deps.refuseIfStopped?.(tx);
      return wrapGroupDeposit({
        payload,
        target,
        self,
        sender: { userId: deps.selfUserId, deviceId: await deps.selfDeviceId() },
        told,
      });
    },
  };
}

// ── The open ────────────────────────────────────────────────────────────────

export interface GroupOpenerDeps {
  selfUserId: string;
  selfDeviceId: string;
  groups: GroupPorts;
  /**
   * What is held of each sender's account, the cache the DM opener reads: the certificate's device
   * is judged by the one rule both openers share (`heldStandingOf`), a credential a door served or
   * one its handshake carried and this device admitted against a carried roster.
   */
  servedKeys: Pick<ServedKeysCache, "get">;
  /** The server's clock, what a credential's window is judged at. */
  clock: { nowMs(): number };
  heldRosterVersion(userId: string, tx: Tx): Promise<number | null>;
  onRosterBehind(userId: string): void;
  ownSeal: OwnSeal;
}

interface KeptContent {
  /** The sender device. */
  d: string;
  /** `sealed_at`. */
  a: number;
  /** The opened plaintext, base64. */
  p: string;
}

/** What a group deposit is dropped under by this half, by name. */
export type GroupDrop =
  | "GROUP_UNKNOWN"
  | "GROUP_SENDER_NOT_MEMBER"
  | "GROUP_SENDER_REMOVED"
  | "GROUP_SENDER_MISMATCH"
  | "GROUP_PAYLOAD_MALFORMED"
  | "GROUP_CONVERSATION_MISMATCH";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function makeGroupDepositOpener(
  deps: GroupOpenerDeps,
): Pick<DepositOpener, "open" | "reverify"> {
  const refused = (reason: string): OpenOutcome => ({ kind: "refused", reason });

  /** The content's own rules and the event (everything after the chain opened). */
  const land = async (
    plaintext: Uint8Array,
    sender: { userId: string; deviceId: string },
    sealedAtMs: number,
    at: { mailboxSeq: number; depositedMin: number; groupId: string },
    keep: () => Promise<OpenOutcome>,
  ): Promise<OpenOutcome> => {
    let read: GroupContentRead;
    try {
      read = readGroupContent(plaintext);
    } catch (err) {
      // MUTATION: a newer build's body refused — the message is lost for the update.
      if (isUnreadableByThisBuild(err)) return keep();
      if (err instanceof GroupEventError) return refused(err.code);
      return refused("GROUP_EVENT_MALFORMED");
    }
    const conversationId = groupConversationOf(read);
    // The chain that opened it is the conversation's: a body naming another
    // conversation was lifted from there, never written for this one.
    if (conversationId !== at.groupId) return refused("GROUP_CONVERSATION_MISMATCH");
    if ("bound" in read && read.bound.fields.senderUserId !== sender.userId) {
      return refused("GROUP_SENDER_MISMATCH");
    }
    return {
      kind: "groupEvent",
      event: {
        type: read.type,
        eventId: groupEventIdOf(read),
        conversationId,
        position: groupPositionOf(read),
        body: read,
        sender,
        sealedAtMs,
        depositedMin: at.depositedMin,
        mailboxSeq: at.mailboxSeq,
        depositKind: DEPOSIT_KIND.GROUP,
      },
    };
  };

  /** The membership rules, before any chain moves. Null: the sender may speak. */
  const membershipVerdict = async (
    groupId: string,
    senderUserId: string,
    sealedAtMs: number,
    depositedMin: number,
    tx: Tx,
  ): Promise<GroupDrop | "MEMBER_PENDING" | null> => {
    const head = await deps.groups.membership.head(groupId, tx);
    // Against the log: while this device holds a receipt for an entry it has not
    // read, its head is known to be behind, and a sender it does not list may be one that entry
    // admits. It waits (bounded by the waiting expiry and the deposit's own retention), never
    // dropped.
    // MUTATION: drop the check — a new member's first messages are lost on a device that has
    // not read its accept yet.
    const behind = () => deps.groups.membership.knownBehind(groupId, tx);
    if (!head) return (await behind()) ? "MEMBER_PENDING" : "GROUP_UNKNOWN";
    const listed = head.members.find(m => m.userId === senderUserId);
    // A listed sender is judged only on a head that may not miss its departure: while it may, the
    // deposit waits (asked again when the head or the tail moves), never read on the old head.
    // MUTATION: asked for unlisted senders only — a member removed by an entry this device holds
    //   the receipt of is read as a member.
    if (listed?.accepted) {
      return (await deps.groups.membership.behindOnDepartures(groupId, tx))
        ? "MEMBER_PENDING"
        : null;
    }
    const removedAt = await deps.groups.membership.removedAtMs(groupId, senderUserId, tx);
    // An invitee who speaks has accepted on its own device: its accept has not reached this
    // head yet (two accepts at once, one re-authored on the winner). It waits for the head,
    // never dropped: the mailbox keeps no copy.
    // MUTATION: an invitee's message refused — a member's first messages are lost.
    if (listed && removedAt === null) return "MEMBER_PENDING";
    if (removedAt === null) return (await behind()) ? "MEMBER_PENDING" : "GROUP_SENDER_NOT_MEMBER";
    // A message in flight when the removal landed is read, as today's race: its
    // seal is within the window of the removal. The deposit minute is the
    // server's and cannot be back-dated by the sender.
    // MUTATION: the bound dropped — a removed member's later message is read.
    if (sealedAtMs > removedAt + ACCEPT_WINDOW_MS) return "GROUP_SENDER_REMOVED";
    if (depositedMin * 60_000 > removedAt + 2 * ACCEPT_WINDOW_MS) return "GROUP_SENDER_REMOVED";
    return null;
  };

  return {
    async open({ deposit, mailboxSeq, depositedMin }, tx) {
      let body;
      try {
        body = readGroupDepositBody(deposit.body);
      } catch (err) {
        if (err instanceof DepositError) return refused(err.code);
        throw err;
      }
      let extensions;
      try {
        extensions = readExtensionSlot(body.extensions);
      } catch (err) {
        if (isUnreadableByThisBuild(err)) {
          return { kind: "wait", reason: "update-required", senderUserId: deposit.senderUserId };
        }
        if (err instanceof SenderCertError) return refused(err.code);
        return refused("SENDER_CERT_MALFORMED");
      }
      let sender;
      try {
        sender = await verifySenderCert({
          extensions,
          hint: { senderUserId: deposit.senderUserId, senderDeviceId: deposit.senderDeviceId },
          session: null,
          self: { userId: deps.selfUserId, deviceId: deps.selfDeviceId },
          depositedMin,
          senderRoster: {
            heldVersion: () => deps.heldRosterVersion(deposit.senderUserId, tx),
            refresh: async () => undefined,
          },
          senderStanding: async () => {
            const standing = heldStandingOf(
              deps.servedKeys.get(deposit.senderUserId),
              deposit.senderDeviceId,
              deps.clock.nowMs(),
            );
            if (!standing) {
              throw new Error(
                `delivery: no served keys held for the sender of deposit ${mailboxSeq}`,
              );
            }
            return standing;
          },
        });
      } catch (err) {
        if (err instanceof SenderCertError) {
          if (err.code === "SENDER_CERT_ROSTER_AHEAD") {
            deps.onRosterBehind(deposit.senderUserId);
            return { kind: "wait", reason: "roster-ahead", senderUserId: deposit.senderUserId };
          }
          // A device the roster held lists with no credential of it here (a door served none
          // at its read, no handshake of it opened yet): nothing stepped, so it waits unopened
          // for one — its handshake (the session's wake), a door of the sender changing, or the
          // sweep's turn makes it due. No read is asked from here: the sender step before this
          // open already judged the keys held current for this deposit.
          // MUTATION: refused — a listed device's group message is lost before anything could
          //   judge it.
          // MUTATION: a read asked here — each read wakes the wait, which asks again: a loop.
          if (err.standing === "credential-unheld") {
            return {
              kind: "wait",
              reason: "sender-credential-pending",
              senderUserId: deposit.senderUserId,
            };
          }
          // Which standing verdict refused it (`removed`, `lapsed`, `credential-mismatch`).
          return {
            kind: "refused",
            reason: err.code,
            ...(err.standing ? { detail: err.standing } : {}),
          };
        }
        if (isUnreadableByThisBuild(err)) {
          return { kind: "wait", reason: "update-required", senderUserId: deposit.senderUserId };
        }
        throw err;
      }
      let message;
      try {
        message = parseGroupPayload(utf8.decode(body.payload));
      } catch (err) {
        if (err instanceof GroupEnvelopeError || err instanceof TypeError) {
          return refused("GROUP_PAYLOAD_MALFORMED");
        }
        // The payload's own suite: a suite this build does not
        // know is the reader being too old — the deposit waits, as at the certificate; a
        // payload naming no suite is malformed. Either was thrown, which rolled the page
        // back and held every later deposit behind it for good.
        // MUTATION: rethrown — one co-member's deposit stops this device's mailbox.
        if (isUnreadableByThisBuild(err)) {
          return { kind: "wait", reason: "update-required", senderUserId: deposit.senderUserId };
        }
        const refusal = suiteRefusalVerdict(err);
        if (refusal === null) throw err;
        switch (refusal.kind) {
          // A group payload is never a session's object: a session suite
          // on one is a payload no build makes, refused by name and final, as at the
          // certificate.
          case "wrong-scope":
            return refused("GROUP_PAYLOAD_WRONG_SCOPE");
          case "missing":
          case "mismatch":
            return refused("GROUP_PAYLOAD_MALFORMED");
          case "unsupported":
            // Answered above (`isUnreadableByThisBuild`); the switch names every refusal.
            return { kind: "wait", reason: "update-required", senderUserId: deposit.senderUserId };
          default:
            return unhandledSuiteRefusal(refusal);
        }
      }
      // hint = certificate sender = payload sender: the certificate proved
      // the first two agree; the payload is the author's own claim.
      // MUTATION: the payload's sender unchecked — a member's deposit carrying another member's chain.
      if (
        message.context.senderUserId !== sender.senderUserId ||
        message.context.senderDeviceId !== sender.senderDeviceId
      ) {
        return refused("GROUP_SENDER_MISMATCH");
      }
      const drop = await membershipVerdict(
        message.context.groupId,
        sender.senderUserId,
        sender.sealedAtMs,
        depositedMin,
        tx,
      );
      if (drop === "MEMBER_PENDING") {
        return {
          kind: "wait",
          reason: "member-pending",
          senderUserId: sender.senderUserId,
          groupId: message.context.groupId,
        };
      }
      if (drop) return refused(drop);
      const opening = await deps.groups.opener.open(
        {
          payload: body.payload,
          sender: { userId: sender.senderUserId, deviceId: sender.senderDeviceId },
        },
        tx,
      );
      if (opening.kind === "wait") {
        return {
          kind: "wait",
          reason: opening.reason,
          senderUserId: sender.senderUserId,
          groupId: message.context.groupId,
          // The chain it waits for: what a `group.key-want` names, if it waits long.
          keyChain: {
            senderDeviceId: opening.senderDeviceId,
            epoch: opening.epoch,
            messageNumber: opening.messageNumber,
            ...(opening.behind ? { behind: true as const } : {}),
          },
        };
      }
      if (opening.kind === "refused") return refused(opening.reason);
      return land(
        opening.plaintext,
        { userId: sender.senderUserId, deviceId: sender.senderDeviceId },
        sender.sealedAtMs,
        { mailboxSeq, depositedMin, groupId: message.context.groupId },
        async () => {
          const kept: KeptContent = {
            d: sender.senderDeviceId,
            a: sender.sealedAtMs,
            p: toBase64(opening.plaintext),
          };
          return {
            kind: "keep",
            reason: "update-required",
            senderUserId: sender.senderUserId,
            senderDeviceId: sender.senderDeviceId,
            sealedPlaintext: await deps.ownSeal.seal(
              new TextEncoder().encode(JSON.stringify({ ...kept, g: message.context.groupId })),
            ),
          };
        },
      );
    },

    async reverify({ sealedPlaintext, senderUserId, mailboxSeq, depositedMin }, tx) {
      void tx;
      const kept = JSON.parse(
        new TextDecoder().decode(await deps.ownSeal.open(sealedPlaintext)),
      ) as KeptContent & { g: string };
      return land(
        fromBase64(kept.p),
        { userId: senderUserId, deviceId: kept.d },
        kept.a,
        { mailboxSeq, depositedMin, groupId: kept.g },
        async () => ({
          kind: "keep",
          reason: "update-required",
          senderUserId,
          senderDeviceId: kept.d,
          sealedPlaintext,
        }),
      );
    },
  };
}
