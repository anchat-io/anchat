/**
 * useWalletCloakShareOffer — after you send your address to friends, offer to let
 * them find you in their send-crypto list too.
 *
 * Only an OFFER, never automatic: a one-off share of an address is not a decision
 * to be listed for good. Only while Wallet Cloak is on, and only for recipients
 * whose chat has no Wallet Cloak exception yet — see recipientsToOffer.
 *
 * State is read when the dialog is about to show, not subscribed to: the wallet
 * screens mount this for the whole session, and a subscription would re-read the
 * exceptions on every incoming message.
 *
 * It replaces the plain "Shared!" confirmation rather than following it, so the
 * user sees one dialog, not two stacked ones.
 */

import { useCallback } from "react";
import { showAlert } from "@/shared/alert";
import { humanizeError, formatUserError } from "@/shared/errorMessages";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { setWalletCloakExempt } from "@/core/use-cases/wallets/contactWallets";
import { walletCloakDeps } from "../walletCloakDeps";
import { recipientsToOffer, type ShareRecipient } from "../shareOffer";

/** Reads the state the offer depends on, at the moment it is about to show. */
async function findRecipientsToOffer(
  userId: string,
  recipients: readonly ShareRecipient[],
): Promise<ShareRecipient[]> {
  try {
    const infra = getLocalFirstInfra();
    const [settings, exceptions] = await Promise.all([
      infra.userSettingsRepo.findByUserId(userId),
      infra.privacyExceptionRepo.listForUser(userId),
    ]);
    return recipientsToOffer(
      recipients,
      Number(settings?.wallet_cloak_enabled) === 1,
      new Set(exceptions.filter(e => e.wallet_cloak_exempt).map(e => e.conversation_id)),
    );
  } catch (err) {
    // The offer is a courtesy; the share itself already went out.
    logger.warn("wallet_cloak.share_offer_read_failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Grants the Wallet Cloak exception chat by chat; stops and says so on the first failure. */
async function addWalletExceptions(
  userId: string,
  recipients: readonly ShareRecipient[],
): Promise<void> {
  const deps = walletCloakDeps(getLocalFirstInfra());
  for (const r of recipients) {
    try {
      // The contact record's exemption, never the server's.
      await setWalletCloakExempt({ conversationId: r.conversationId, value: true }, deps);
    } catch (err) {
      showAlert(
        "Couldn't save",
        formatUserError(
          humanizeError(err, {
            message: "Couldn't add the exception. Try again from Settings.",
            code: "PRIV-002",
            retryable: true,
          }),
        ),
      );
      return;
    }
  }
}

export function useWalletCloakShareOffer() {
  const { userId } = useAuthUser();

  const addExceptions = useCallback(
    (recipients: readonly ShareRecipient[]) =>
      userId ? addWalletExceptions(userId, recipients) : undefined,
    [userId],
  );

  return useCallback(
    async (recipients: readonly ShareRecipient[], title: string, message: string) => {
      const hidden = userId ? await findRecipientsToOffer(userId, recipients) : [];
      if (hidden.length === 0) {
        showAlert(title, message, [{ text: "OK" }]);
        return;
      }
      const who = hidden.length === 1 ? hidden[0].displayName : `these ${hidden.length} friends`;
      showAlert(
        title,
        `${message}\n\nWallet Cloak is on, so ${who} still won't find you in their send-crypto list. Add an exception so they can?`,
        [
          { text: "Not now", style: "cancel" },
          {
            text: hidden.length === 1 ? "Add exception" : "Add exceptions",
            onPress: () => void addExceptions(hidden),
          },
        ],
      );
    },
    [userId, addExceptions],
  );
}
