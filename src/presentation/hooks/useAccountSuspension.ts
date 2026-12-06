/**
 * useAccountSuspension — the suspension that holds for this account now, or
 * null. Read from the local row (`account_suspension`,
 * AccountSuspensionRepository) and refreshed on `account_suspension_changed`,
 * and once more the moment its `until` passes. Nothing here touches the network.
 *
 * `resolved` is false until the first read answered: "not read yet" is never
 * drawn as "not suspended" (nor the reverse).
 */

import { useEffect, useState } from "react";
import { useInfra } from "./useInfraReactivity";
import type { HeldSuspension } from "@/data/repositories/AccountSuspensionRepository";
import { logger } from "@/infrastructure/logger";
import { PROFILE_PUBLISH_OP, USERNAME_SET_OP } from "@/core/use-cases/profile/publishProfile";

export interface UseAccountSuspension {
  suspension: HeldSuspension | null;
  resolved: boolean;
}

/** The longest a timer waits for `until` (setTimeout's own bound). */
const MAX_TIMER_MS = 2_147_483_647;

export function useAccountSuspension(userId: string | null | undefined): UseAccountSuspension {
  const infra = useInfra();
  const [state, setState] = useState<{ userId: string; held: HeldSuspension | null } | null>(null);

  useEffect(() => {
    if (!userId || !infra) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const held = await infra.accountSuspensionRepo.held(userId);
        if (cancelled) return;
        setState({ userId, held });
        if (timer) clearTimeout(timer);
        timer = null;
        if (held?.until) {
          timer = setTimeout(
            () => void load(),
            Math.min(MAX_TIMER_MS, Math.max(0, held.until - Date.now()) + 1_000),
          );
        }
      } catch (err) {
        if (cancelled) return;
        logger.error("[Suspension] suspension.read_failed", { err });
      }
    };
    void load();
    const off = infra.emitter.on("account_suspension_changed", () => void load());
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      off?.();
    };
  }, [userId, infra]);

  const mine = state && state.userId === userId ? state : null;
  return { suspension: mine?.held ?? null, resolved: mine !== null };
}

/**
 * Whether this conversation's composer is closed by the account's suspension:
 * a PUBLIC group or a room of one (its messages are the server's, which refuses
 * them: nothing is queued there). A DM and a private group's
 * messages are deposits that carry no account: they stay open. Read from the
 * conversation's own row (`crypto_model`), as the send path decides it
 * (`isPrivateGroupIn`).
 */
export function useSuspendedComposer(
  userId: string | null | undefined,
  conversationId: string | null | undefined,
): boolean {
  const infra = useInfra();
  const { suspension } = useAccountSuspension(userId);
  const [serverGroup, setServerGroup] = useState<{ id: string; is: boolean } | null>(null);
  const held = suspension !== null;

  useEffect(() => {
    if (!infra || !conversationId || !held) return;
    let cancelled = false;
    infra.db
      .get<{ conversation_type: string; crypto_model: string | null }>(
        `SELECT conversation_type, crypto_model FROM conversations WHERE conversation_id = ?`,
        [conversationId],
      )
      .then(row => {
        if (cancelled) return;
        const is =
          !!row &&
          (row.conversation_type === "GROUP" || row.conversation_type === "CHANNEL") &&
          row.crypto_model !== "sender-keys";
        setServerGroup({ id: conversationId, is });
      })
      .catch((err: unknown) => {
        if (!cancelled) logger.error("[Suspension] composer.read_failed", { err });
      });
    return () => {
      cancelled = true;
    };
  }, [infra, conversationId, held]);

  return held && serverGroup !== null && serverGroup.id === conversationId && serverGroup.is;
}

/** The own profile's writes a suspension holds: the publish and the rename. */
export const PROFILE_WRITE_OPS: readonly string[] = [PROFILE_PUBLISH_OP, USERNAME_SET_OP];

/**
 * The own profile while the account is suspended, or null when no
 * suspension holds: its edits are publishes the suspension holds, laid on this
 * phone and never published until the lift. `heldChanges` says whether an edit
 * is waiting now (a PENDING `profile.publish` / `username.set` that
 * `HELD_BY_SUSPENSION` names), read from the outbox and the suspension rows and
 * again on each outbox change and each change of the suspension.
 */
export function useSuspendedProfile(
  userId: string | null | undefined,
): { heldChanges: boolean } | null {
  const infra = useInfra();
  const { suspension } = useAccountSuspension(userId);
  const [held, setHeld] = useState<{ userId: string; count: number } | null>(null);
  const suspended = suspension !== null;

  useEffect(() => {
    if (!infra || !userId || !suspended) return;
    let cancelled = false;
    const load = () => {
      infra.outboxRepo
        .countHeldBySuspension(PROFILE_WRITE_OPS, userId)
        .then(count => {
          if (!cancelled) setHeld({ userId, count });
        })
        .catch((err: unknown) => {
          if (!cancelled) logger.error("[Suspension] profile_held.read_failed", { err });
        });
    };
    load();
    const offOutbox = infra.emitter.on("outbox_changed", load);
    const offSuspension = infra.emitter.on("account_suspension_changed", load);
    return () => {
      cancelled = true;
      offOutbox?.();
      offSuspension?.();
    };
  }, [infra, userId, suspended]);

  if (!suspended) return null;
  return { heldChanges: held !== null && held.userId === userId && held.count > 0 };
}
