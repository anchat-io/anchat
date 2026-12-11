/**
 * Where the hand-over to this device stands: the notice on a device
 * added to the account, drawn from what the device holds (`OwnHandoverRepository.facts`) and read
 * again on every change that can move one of those facts — never on a timer.
 *
 * The facts are read through the write connection ("fresh"): each change event fires after the
 * commit that moved it, and the read connection may not see that commit yet.
 *
 * When every fact has landed, the completion is recorded (`completeOwnHandover`, which reads the
 * facts again in its own transaction) and the notice never shows again.
 *
 * Only while a hand-over is open (`OwnHandoverRepository.owed`) is anything else listened to: a
 * device that never joined by approval, or whose hand-over completed, read every fact on every
 * chat change and mailbox page, for the life of the app — a write-connection turn each time for
 * a notice it never shows. A hand-over opens only by `expect`, which says `OWN_HANDOVER_CHANGED`.
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";

import { OWN_HANDOVER_CHANGED } from "@/data/repositories/OwnHandoverRepository";
import { MAILBOX_STATE_CHANGED } from "@/data/repositories/MailboxStateRepository";
import { KEYRING_MERGED } from "@/infrastructure/profile/ProfileKeyring";
import { completeOwnHandover } from "@/core/use-cases/deviceIdentity/completeOwnHandover";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { ownHandoverState, type OwnHandoverState } from "@/shared/ownHandoverState";
import { useInfra } from "./useInfraReactivity";

function readUserId(): string | null {
  return authStore.getState().userId ?? null;
}

/**
 * The topics after which a fact may have moved, each emitted by the commit that moved it: the
 * hand-over's own writes (the root, the ask in the sibling's mailbox, the own doors, "no keyring
 * yet"; always listened to: one opens the hand-over), and, while a hand-over is open, the keyring
 * merged, a group becoming readable, a mailbox page landing (a waiting group deposit applied).
 */
const WHILE_OPEN = [KEYRING_MERGED, "conversations_changed", MAILBOX_STATE_CHANGED] as const;

const NONE: OwnHandoverState = { kind: "none" };

export function useOwnHandover(): OwnHandoverState {
  const infra = useInfra();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  const [state, setState] = useState<OwnHandoverState>(NONE);

  useEffect(() => {
    if (!infra || !userId) {
      setState(NONE);
      return;
    }
    const fail = (err: unknown) =>
      logger.error("own_handover.read_failed", err instanceof Error ? err : new Error(String(err)));
    let alive = true;
    let reading = false;
    let again = false;
    /** The topics heard only while a hand-over is open; empty while none is. */
    let openOffs: Array<() => void> = [];
    const listenWhileOpen = (open: boolean) => {
      // MUTATION: always listened to — every chat change reads every fact on every device.
      if (!open) {
        for (const off of openOffs) off();
        openOffs = [];
      } else if (openOffs.length === 0) {
        openOffs = WHILE_OPEN.map(topic => infra.emitter.on(topic, () => void read().catch(fail)));
      }
    };
    const read = async (): Promise<void> => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          const open = await infra.ownHandoverRepo.owed(userId, "fresh");
          if (!alive) return;
          listenWhileOpen(open);
          if (!open) {
            setState(NONE);
            continue;
          }
          const next = ownHandoverState(await infra.ownHandoverRepo.facts(userId, "fresh"));
          if (!alive) return;
          if (next.kind === "complete") {
            const recorded = await completeOwnHandover(userId, {
              db: infra.db,
              handover: infra.ownHandoverRepo,
              nowMs: () => Date.now(),
            });
            if (recorded) logger.info("own_handover.completed");
          }
          if (alive) setState(next.kind === "complete" ? NONE : next);
        } while (again && alive);
      } finally {
        reading = false;
      }
    };
    read().catch(fail);
    const off = infra.emitter.on(OWN_HANDOVER_CHANGED, () => void read().catch(fail));
    // The user's return (`onAppStanding`): a photo picked reads nothing again.
    const offForeground = onAppStanding(edge => {
      if (edge === "return") read().catch(fail);
    });
    return () => {
      alive = false;
      off();
      listenWhileOpen(false);
      offForeground();
    };
  }, [infra, userId]);

  return state;
}
