/**
 * The groups this account and a friend are both in, for the friend profile's
 * Groups tab. Reads the local participant rows alone
 * (`ConversationParticipantRepository.listGroupsInCommon`): nothing here touches
 * the network.
 *
 * Four states, each its own fact (the rule: "Two different facts must never
 * share one representation"):
 *
 * - `none`: no infra (before it is built, after it is torn down) or no account or
 *   peer. The screen draws nothing and does nothing.
 * - `loading`: the first read is on its way. Never drawn as "no groups in common".
 * - `loaded`: the groups; an empty list here IS "no groups in common".
 * - `failed`: the read failed, logged by name, never an empty list; `retry` reads again.
 *
 * Read again on every change of who is in which conversation (the global
 * `PARTICIPANTS_CHANGED`) and of a conversation (`conversations_changed`: a
 * rename, a new picture, a delete, an erase). A change during a read asks it to
 * run again.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  PARTICIPANTS_CHANGED,
  type GroupInCommon,
} from "@/data/repositories/ParticipantRoomRepositories";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "./useInfraReactivity";

export type GroupsInCommonState =
  | { status: "none" }
  | { status: "loading" }
  | { status: "loaded"; groups: GroupInCommon[] }
  | { status: "failed"; error: Error };

/** The topics after which the list is read again. */
export const GROUPS_IN_COMMON_TOPICS = [PARTICIPANTS_CHANGED, "conversations_changed"] as const;

export interface GroupsInCommonResult {
  state: GroupsInCommonState;
  /** Read again (after `failed`); nothing without an infra. */
  retry: () => void;
}

export function useGroupsInCommon(
  myUserId: string | null | undefined,
  peerUserId: string | null | undefined,
): GroupsInCommonResult {
  const infra = useInfra();
  const retryRef = useRef<() => void>(() => {});
  const [state, setState] = useState<GroupsInCommonState>(() =>
    infra && myUserId && peerUserId ? { status: "loading" } : { status: "none" },
  );

  useEffect(() => {
    if (!infra || !myUserId || !peerUserId) {
      setState({ status: "none" });
      retryRef.current = () => {};
      return;
    }
    const repo = infra.participantRepo;
    let disposed = false;
    let running = false;
    let rerun = false;
    setState({ status: "loading" });

    const read = async (reason: string): Promise<void> => {
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      try {
        do {
          rerun = false;
          try {
            const groups = await repo.listGroupsInCommon(myUserId, peerUserId);
            if (disposed) return;
            setState({ status: "loaded", groups });
          } catch (err) {
            if (disposed) return;
            const error = err instanceof Error ? err : new Error(String(err));
            logger.error("groups_in_common.read_failed", { reason, message: error.message });
            setState({ status: "failed", error });
          }
        } while (rerun && !disposed);
      } finally {
        running = false;
      }
    };

    const offs = GROUPS_IN_COMMON_TOPICS.map(topic =>
      infra.emitter.on(topic, () => {
        void read(topic);
      }),
    );
    retryRef.current = () => {
      void read("retry");
    };
    void read("mount");
    return () => {
      disposed = true;
      retryRef.current = () => {};
      for (const off of offs) off();
    };
  }, [infra, myUserId, peerUserId]);

  const retry = useCallback(() => retryRef.current(), []);
  return { state, retry };
}
