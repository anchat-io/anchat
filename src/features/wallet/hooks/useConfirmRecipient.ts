/**
 * The last check on a friend recipient, run by both send sheets right before step-up:
 * `confirmSendRecipient` over this device's records and one read through the friend's doors.
 * A pasted address is not a friend's and is not asked about here.
 */
import { useCallback } from "react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import {
  confirmSendRecipient,
  doorClockMin,
  type RecipientVerdict,
} from "@/core/use-cases/wallets/recipientStanding";
import { readHeldRecipient } from "./friendRows";
import { isPastedRecipient, type SendRecipient } from "../sendRecipient";
import { friendLabel, type FriendWallet } from "./useFriendWallets";

export function useConfirmRecipient(): (recipient: SendRecipient) => Promise<RecipientVerdict> {
  const infra = useInfra();
  return useCallback(
    async (recipient: SendRecipient) => {
      // MUTATION: a pasted address confirmed as a friend — every paste is blocked as unreachable.
      if (isPastedRecipient(recipient)) return "confirmed";
      if (!infra) return "unconfirmed";
      return confirmSendRecipient(
        {
          peerUserId: recipient.userId,
          chain: recipient.chainType,
          address: recipient.walletAddress,
        },
        {
          readHeld: peer =>
            readHeldRecipient(
              {
                get: infra.db.getFresh.bind(infra.db),
                getAll: infra.db.getAllFresh.bind(infra.db),
              },
              peer,
              doorClockMin(),
            ),
          // Not wired yet (the device not admitted): thrown, and read as unconfirmed.
          askDoor: peer => infra.relations.contactLiveness(peer),
        },
      );
    },
    [infra],
  );
}

/** The warning on a pasted address that is an unconfirmed friend's held one. */
export function pastedUnconfirmedMessage(
  friend: Pick<FriendWallet, "handle" | "displayName">,
): string {
  const name = friendLabel(friend);
  return `This is ${name}'s address, but ${name} can't be reached right now, so it can't be confirmed. Send to it anyway?`;
}

/** What the person is told when a friend recipient is not confirmed. Nothing was sent. */
export function recipientVerdictMessage(verdict: RecipientVerdict, name: string): string {
  switch (verdict) {
    case "changed":
      return `${name}'s address changed. Pick them again to send to their current address. Nothing was sent.`;
    case "gone":
      return `${name}'s account no longer exists. Nothing was sent.`;
    default:
      return `${name} can't be reached right now, so their address can't be confirmed. Nothing was sent.`;
  }
}
