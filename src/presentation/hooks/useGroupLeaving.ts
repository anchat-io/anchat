/**
 * useGroupLeaving — whether this account is on its way out of the private group a chat belongs
 * to: from the tap until the `leave` / `decline` entry's receipt the group is
 * read-only and says so; the receipt erases it; a refusal brings it back (`groupLeaving.ts`).
 *
 * Read on the write connection: the state follows a commit that just landed (the tap's, the
 * refusal's), which the read connection may not hold yet. Re-read on every overlay
 * write of the group's log (`group_log_changed:<group>`). Null while unknown, and for a chat
 * that is not leaving; a failed read is logged by name and leaves it unknown.
 */
import { useEffect, useState } from "react";

import {
  groupOfConversation,
  readGroupLeaving,
  type GroupLeaving,
} from "@/core/use-cases/groups/groupLeaving";
import { logger } from "@/infrastructure/logger";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { useInfra } from "./useInfraReactivity";

export function useGroupLeaving(conversationId: string | undefined): GroupLeaving {
  const infra = useInfra();
  const [state, setState] = useState<{ id: string; leaving: GroupLeaving } | null>(null);

  useEffect(() => {
    if (!conversationId || !infra) return;
    let live = true;
    const reader = freshReader(infra.db);
    const read = () =>
      readGroupLeaving(reader, conversationId).then(
        leaving => {
          if (live) setState({ id: conversationId, leaving });
        },
        error =>
          logger.error("group.leaving_read_failed", {
            conversationId,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    let off: (() => void) | null = null;
    groupOfConversation(reader, conversationId).then(
      group => {
        if (!live) return;
        off = infra.emitter.on(`group_log_changed:${group}`, () => void read());
        void read();
      },
      error =>
        logger.error("group.leaving_read_failed", {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
    return () => {
      live = false;
      off?.();
    };
  }, [conversationId, infra]);

  // An answer read for another conversation is not this one's.
  return state && state.id === conversationId ? state.leaving : null;
}
