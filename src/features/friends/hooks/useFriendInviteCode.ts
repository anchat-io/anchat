/**
 * The friend QR the showing screen draws.
 *
 * The code is a QR DOOR of this device (`relations.doors.mintQrDoor()`): a door
 * of its own kind with a secret, recorded in this device's pool, good for 24
 * hours or one use, whichever comes first. The screen shows its link
 * (`friendQrUrl`) with the time it has left, read from the QR's own validity.
 *
 * WHEN THE CODE IS USED: the scanner's request reaches this device, which holds
 * the secret, accepts it at once and revokes the door in the same commit; the
 * contact record names the QR it came through (`via_qr`). The records' change
 * (`contacts_changed`) wakes this hook, which asks the DoorKeeper whether a
 * relation now names the code on show (`qrUse`), and the screen turns into the
 * result.
 *
 * WHEN IT IS NOT: a code the screen stops showing — it closed, the person asked
 * for a new one, the 24 hours ran out — is withdrawn at once (`withdrawQr`:
 * out of the pool, its door revoked). A withdrawal that does not land is logged
 * by name; the pool pass revokes the code at its 24 hours whatever happens here.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Constants from "expo-constants";

import { friendQrUrl } from "@/core/use-cases/friends/friendQr";
import type { QrDoor } from "@/infrastructure/delivery/doorKeeper";
import {
  friendQrNoOwnIdentity,
  humanizeFriendQrMintError,
  type FriendlyError,
} from "@/shared/errorMessages";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";

export type FriendInviteCodeState =
  | { phase: "loading" }
  /**
   * The delivery plane is not wired yet (`whenRelationsWired`): the relations are
   * built once the device is admitted, after this screen can already be open at
   * launch. Nothing is minted until they are (minting early
   * failed `friend_qr.mint_failed` with `RelationsNotWiredError`).
   */
  | { phase: "waiting_for_delivery" }
  | { phase: "ready"; uri: string; remainingMs: number }
  /** The 24 hours ran out: the code is withdrawn. */
  | { phase: "expired" }
  | { phase: "failed"; error: FriendlyError };

/** The code on show was used: the friend it made and their chat. */
export interface FriendInviteUsed {
  friendUserId: string;
  conversationId: string;
}

/** The running build's own scheme, so a camera app opens the build that made the code. */
function ownScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  if (typeof scheme !== "string") {
    throw new Error("the app config names no single URL scheme");
  }
  return scheme;
}

const TICK_MS = 1000;

function withdraw(infra: LocalFirstInfra, doorId: string, why: string): void {
  infra.relations.doors.withdrawQr(doorId).catch((err: unknown) => {
    logger.error("friend_qr.withdraw_failed", err, { why });
  });
}

export function useFriendInviteCode(enabled: boolean): {
  state: FriendInviteCodeState;
  used: FriendInviteUsed | null;
  refresh: () => void;
} {
  const infra = useInfra();
  const [state, setState] = useState<FriendInviteCodeState>({ phase: "loading" });
  const [used, setUsed] = useState<FriendInviteUsed | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The door id of the code on show, while it is on show and unused.
  const current = useRef<string | null>(null);

  // A records change: does a relation now name the code on show?
  useEffect(() => {
    if (!infra) return;
    return infra.emitter.on("contacts_changed", () => {
      const doorId = current.current;
      if (!doorId) return;
      infra.relations.doors
        .qrUse(doorId)
        .then(use => {
          if (!use || current.current !== doorId) return;
          current.current = null;
          setUsed({ friendUserId: use.peerUserId, conversationId: use.conversationId });
        })
        .catch((err: unknown) => logger.error("friend_qr.use_read_failed", err));
    });
  }, [infra]);

  useEffect(() => {
    if (!enabled || !infra || used) {
      if (!used) setState({ phase: "loading" });
      return;
    }
    let cancelled = false;
    let tick: ReturnType<typeof setInterval> | null = null;
    let shown: QrDoor | null = null;
    setState({ phase: "loading" });
    void (async () => {
      const selfUserId = infra.selfUserId();
      if (!selfUserId) throw new Error("friend QR: no account");
      // Wait for the fact, never read `relations` before it: settled true once
      // they are built, false when the stack is torn down first (the screen then
      // has no infra and draws nothing of this code). Already built, it settles
      // in the same tick and the named wait passes at once.
      setState({ phase: "waiting_for_delivery" });
      const wired = await infra.whenRelationsWired();
      if (cancelled) return;
      if (!wired) {
        logger.info("friend_qr.delivery_never_wired");
        return;
      }
      setState({ phase: "loading" });
      const doors = infra.relations.doors;
      // The code carries this account's fingerprint: without its own
      // reviewed chain there is none to show, and no code is drawn.
      const fingerprint = await infra.relations.friendQr.ownFingerprint();
      if (!fingerprint) {
        if (!cancelled) setState({ phase: "failed", error: friendQrNoOwnIdentity });
        return;
      }
      const qr = await doors.mintQrDoor();
      if (cancelled) {
        // The screen moved on while the door was being minted: nobody will see it.
        withdraw(infra, qr.door_id, "closed_while_minting");
        return;
      }
      shown = qr;
      current.current = qr.door_id;
      const uri = friendQrUrl(
        {
          userId: selfUserId,
          deviceId: doors.deviceId,
          door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
          secret: qr.secret,
          fingerprint,
        },
        ownScheme(),
      );
      const endsAt = qr.valid_until_min * 60_000;
      const show = () => {
        const remainingMs = endsAt - Date.now();
        if (remainingMs > 0) {
          setState({ phase: "ready", uri, remainingMs });
          return;
        }
        if (tick) clearInterval(tick);
        tick = null;
        current.current = null;
        shown = null;
        withdraw(infra, qr.door_id, "expired");
        setState({ phase: "expired" });
      };
      show();
      tick = setInterval(show, TICK_MS);
    })().catch((err: unknown) => {
      if (cancelled) return;
      logger.error("friend_qr.mint_failed", err);
      setState({ phase: "failed", error: humanizeFriendQrMintError(err) });
    });
    return () => {
      cancelled = true;
      if (tick) clearInterval(tick);
      // The code stops being shown (closed, replaced, or used — a used code has
      // already left the pool, and its withdrawal finds nothing to do).
      if (shown && current.current === shown.door_id) {
        current.current = null;
        withdraw(infra, shown.door_id, "no_longer_shown");
      }
    };
  }, [enabled, infra, attempt, used]);

  const refresh = useCallback(() => setAttempt(n => n + 1), []);
  return { state, used, refresh };
}
