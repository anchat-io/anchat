/**
 * Mounts the trial welcome: draws the sheet when
 * `useTrialWelcome` says the screen is the user's. One line in the root layout.
 *
 * Where the build's payment channel has a welcome of its own (the store builds'
 * free-trial welcome, `IntroOfferWelcome`), it is mounted here too and told when
 * the screen is the user's with no trial welcome up; what it shows, and whether,
 * is the channel's. The APK has none.
 */
import React, { useEffect } from "react";

import { paymentChannel } from "@/channels/payments";
import { logger } from "@/infrastructure/logger";
import { useTrialWelcome } from "../trialWelcome/useTrialWelcome";
import { welcomeCopy } from "../trialWelcome/welcomeCopy";
import { TrialWelcomeSheet } from "./TrialWelcomeSheet";

const { IntroOfferWelcome } = paymentChannel;

export function TrialWelcomeHost(): React.ReactElement | null {
  const { verdict, dismiss, userId, rootId, screenReady } = useTrialWelcome(
    IntroOfferWelcome !== undefined,
  );
  const kind = verdict.show ? verdict.welcome.kind : null;

  useEffect(() => {
    if (kind) logger.info("trialWelcome.shown", { kind });
  }, [kind]);

  return (
    <>
      {verdict.show ? (
        <TrialWelcomeSheet visible copy={welcomeCopy(verdict.welcome)} onDismiss={dismiss} />
      ) : null}
      {IntroOfferWelcome && userId && rootId ? (
        <IntroOfferWelcome key={userId} userId={userId} rootId={rootId} screenReady={screenReady} />
      ) : null}
    </>
  );
}
