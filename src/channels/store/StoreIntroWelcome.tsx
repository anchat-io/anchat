/**
 * The store builds' welcome to the store's free trial: "Try
 * Premium free for 7 days", what Premium unlocks, "Start free week" and "Not
 * now", on the trial welcome's own sheet. Mounted by `TrialWelcomeHost` per
 * account, told when the screen is the user's (`screenReady`).
 *
 * Whether it shows is `introWelcomeStep` (pure, `introWelcome.ts`); this reads
 * the facts it needs, each from where it lives: the "seen" mark (the phone store,
 * per account, `pendingWelcome.ts`), the snapshot's done-mark, the account's
 * local `subscriptions`, and the store, asked once per launch and account. It is
 * marked seen the moment it is on screen, whatever the person chooses.
 *
 * "Start free week" buys Premium 1 month with its trial through the Plans
 * screen's own purchase flow (`useStorePurchase`): begin, the store's sheet,
 * the claim, the finish, every outcome its own sentence.
 */
import React, { useEffect, useRef, useState } from "react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { logger } from "@/infrastructure/logger";
import { showAlert } from "@/shared/alert";
import { isInitialBackfillDone } from "@/infrastructure/sync/backfillSnapshot";
import type { SqlArg } from "@/infrastructure/db";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { TrialWelcomeSheet } from "@/features/subscription/components/TrialWelcomeSheet";
import {
  markIntroOfferSeen,
  readIntroOfferSeen,
} from "@/features/subscription/trialWelcome/pendingWelcome";
import { perkSections } from "@/features/subscription/trialWelcome/welcomeCopy";
import type { IntroOfferWelcomeProps } from "../types";
import {
  INTRO_WELCOME_COPY,
  introWelcomeTitle,
  startTrialLabel,
  storeRenewalTerms,
  trialThenLine,
} from "./copy";
import type { PricedPlan, TrialOffer } from "./driver";
import { introWelcomeStep, type IntroWelcomeStep, type StoreAnswer } from "./introWelcome";
import type { StoreKind } from "./products";
import { storeBilling } from "./session";
import { useStorePurchase } from "./useStorePaywall";

interface AccountDb {
  get: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
}

/** Any line of any source, ended ones included: the same question the trial claim asks. */
async function holdsAnyLine(db: AccountDb, userId: string): Promise<boolean> {
  const row = await db.get<{ n: number }>(
    `SELECT 1 AS n FROM subscriptions WHERE user_id = ? LIMIT 1`,
    [userId],
  );
  return row !== null;
}

export function makeStoreIntroWelcome(store: StoreKind) {
  /** The store's answer, asked once per account per launch, whatever it was. */
  const asked = new Map<string, Promise<StoreAnswer>>();

  function askStore(userId: string): Promise<StoreAnswer> {
    let answer = asked.get(userId);
    if (!answer) {
      answer = storeBilling(store)
        .pricedPlans()
        .then(
          (plans): StoreAnswer => ({ kind: "plans", plans }),
          (err): StoreAnswer => {
            logger.error("payments.store_intro_eligibility_failed", err, { store });
            return { kind: "failed" };
          },
        );
      asked.set(userId, answer);
    }
    return answer;
  }

  type Decided = Exclude<IntroWelcomeStep, { step: "ask_store" }>;

  async function decide(db: AccountDb, userId: string, rootId: string): Promise<Decided> {
    const facts = {
      screenReady: true,
      seen: await readIntroOfferSeen(rootId, phoneStorage),
      snapshotIn: await isInitialBackfillDone(db),
      holdsAnyLine: await holdsAnyLine(db, userId),
      store: null as StoreAnswer | null,
    };
    const step = introWelcomeStep(facts);
    if (step.step !== "ask_store") return step;
    const answered = introWelcomeStep({ ...facts, store: await askStore(userId) });
    if (answered.step === "ask_store") {
      throw new Error("introWelcomeStep asked for the store with its answer in hand");
    }
    return answered;
  }

  return function StoreIntroWelcome({ userId, rootId, screenReady }: IntroOfferWelcomeProps) {
    const infra = useInfra();
    const { busy, message, clearMessage, buy } = useStorePurchase(store);
    // "running" while the facts are read, "settled" once a step other than
    // `wait` came back: neither runs the decision again in this mount.
    const run = useRef<"running" | "settled" | null>(null);
    const [offer, setOffer] = useState<{ plan: PricedPlan; trial: TrialOffer } | null>(null);
    const [open, setOpen] = useState(false);
    // The decision outlives a change of `screenReady` (it is shown when the
    // screen is the user's again), not the mount.
    const mounted = useRef(true);
    useEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    }, []);

    useEffect(() => {
      if (!screenReady || !infra || run.current !== null) return;
      run.current = "running";
      decide(infra.db, userId, rootId).then(
        step => {
          if (step.step === "wait") {
            // Asked again the next time the screen is the user's.
            run.current = null;
            logger.info("payments.store_intro_welcome", { store, outcome: step.reason });
            return;
          }
          run.current = "settled";
          logger.info("payments.store_intro_welcome", {
            store,
            outcome: step.step === "show" ? "show" : step.reason,
          });
          if (step.step === "show" && mounted.current)
            setOffer({ plan: step.plan, trial: step.trial });
        },
        err => {
          // A mark or the database that cannot be read: nothing is shown, and
          // nothing is asked again until the next launch.
          run.current = "settled";
          logger.error("payments.store_intro_welcome_failed", err, { store });
        },
      );
    }, [screenReady, infra, userId, rootId]);

    // Shown when the screen is the user's: a decision that landed while it was
    // not (a call, another screen) waits for it.
    useEffect(() => {
      if (!offer || open || !screenReady) return;
      setOpen(true);
      logger.info("payments.store_intro_welcome_shown", { store });
      markIntroOfferSeen(rootId, phoneStorage).catch(err =>
        logger.error("payments.store_intro_welcome_mark_failed", err, { store }),
      );
    }, [offer, open, screenReady, rootId]);

    // What the purchase has to say is an alert, as on the Plans screen; a
    // purchase the store took (confirmed, or waiting for approval) closes the
    // invitation (it stayed open over the chat list).
    useEffect(() => {
      if (!message) return;
      showAlert(message.title, message.text);
      clearMessage();
      if (message.settled) {
        logger.info("payments.store_intro_welcome_dismissed", { store, started: true });
        setOpen(false);
        setOffer(null);
      }
    }, [message, clearMessage]);

    if (!offer || !open) return null;
    const dismiss = () => {
      logger.info("payments.store_intro_welcome_dismissed", { store, started: false });
      setOpen(false);
      setOffer(null);
    };
    return (
      <TrialWelcomeSheet
        visible
        copy={{
          title: introWelcomeTitle(offer.trial),
          badgeTier: "PREMIUM",
          body: null,
          sections: perkSections("PREMIUM"),
        }}
        onDismiss={dismiss}
        invitation={{
          actionLabel: startTrialLabel(offer.trial),
          onAction: () => void buy(offer.plan),
          busy: busy !== null,
          dismissLabel: INTRO_WELCOME_COPY.notNow,
          lines: [trialThenLine(offer.trial, offer.plan.displayPrice), storeRenewalTerms(store)],
        }}
      />
    );
  };
}
