/**
 * The confirm step's verdict on a send's recipient, for both send sheets (token
 * and NFT): a recipient that imitates an address this account has
 * sent to, a friend's or the account's own is named, and the send waits for the
 * person to say they checked every character; one that could not be compared is
 * said so, never drawn as clean.
 *
 * What it is compared with is what this device holds — the kept set
 * (`useKnownRecipients`), the friends' addresses on the chain and the account's
 * own address — with no network request.
 */
import { useEffect, useMemo, useState } from "react";
import { useAccount } from "@rootwallet-io/root/react";
import { useKnownRecipients } from "./useKnownRecipients";
import { friendLabel, type FriendWallet } from "./useFriendWallets";
import { dbChainOf, friendForCounterparty } from "../sendRecipient";
import {
  addressKindOfSendChain,
  recipientSendHeld,
  sendRecipientVerdict,
  type RecipientVerdict,
} from "../knownRecipients";

export interface RecipientVerdictGate {
  /** Null while there is no recipient to judge. */
  verdict: RecipientVerdict | null;
  /** The person's "I checked every character", asked again for every recipient. */
  checked: boolean;
  setChecked: (checked: boolean) => void;
  /** The send waits (recipientSendHeld). */
  held: boolean;
}

export function useRecipientVerdict(input: {
  /** The send's chain: a sheet's name or the SDK's id. */
  chain: string | number | null;
  recipient: string | null;
  friends: readonly FriendWallet[];
  /** The sheet is shown: the kept set is read only then. */
  active: boolean;
}): RecipientVerdictGate {
  const { chain, recipient, friends, active } = input;
  const { activeAccount } = useAccount();
  const kind = addressKindOfSendChain(chain);
  const ownAddress =
    kind === "solana"
      ? (activeAccount?.addresses.solana ?? null)
      : kind === "evm"
        ? (activeAccount?.addresses.evm ?? null)
        : kind === "bitcoin"
          ? (activeAccount?.addresses.bitcoin ?? null)
          : null;
  const known = useKnownRecipients(kind, ownAddress, active);
  const verdict = useMemo<RecipientVerdict | null>(() => {
    if (!recipient) return null;
    const dbChain = dbChainOf(chain);
    const friendAddresses = dbChain
      ? friends.flatMap(f =>
          f.addresses[dbChain] ? [{ address: f.addresses[dbChain], name: friendLabel(f) }] : [],
        )
      : [];
    return sendRecipientVerdict(
      kind,
      recipient,
      { known, friends: friendAddresses, own: ownAddress ? [ownAddress] : [] },
      address => {
        const owner = friendForCounterparty([...friends], address);
        return owner ? friendLabel(owner) : null;
      },
    );
  }, [recipient, chain, kind, known, friends, ownAddress]);
  const [checked, setChecked] = useState(false);
  useEffect(() => setChecked(false), [recipient]);
  return { verdict, checked, setChecked, held: recipientSendHeld(verdict, checked) };
}
