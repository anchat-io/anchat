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
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";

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
 * yet"), the keyring merged, a group becoming readable, a mailbox page landing (a waiting group
 * deposit applied).
 */
const TOPICS = [
  OWN_HANDOVER_CHANGED,
  KEYRING_MERGED,
  "conversations_changed",
  MAILBOX_STATE_CHANGED,
] as const;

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
    let alive = true;
    let reading = false;
    let again = false;
    const read = async (): Promise<void> => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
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
    const fail = (err: unknown) =>
      logger.error("own_handover.read_failed", err instanceof Error ? err : new Error(String(err)));
    read().catch(fail);
    const offs = TOPICS.map(topic => infra.emitter.on(topic, () => void read().catch(fail)));
    const foreground = AppState.addEventListener("change", next => {
      if (next === "active") read().catch(fail);
    });
    return () => {
      alive = false;
      for (const off of offs) off();
      foreground.remove();
    };
  }, [infra, userId]);

  return state;
}
