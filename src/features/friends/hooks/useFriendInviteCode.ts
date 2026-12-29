/**
 * The friend QR the showing screen draws.
 *
 * The code is a QR DOOR of this device (`relations.doors.mintQrDoor()`): a door
 * of its own kind with a secret, recorded in this device's pool, good for ten
 * minutes on the server or one use, whichever comes first. The screen shows its
 * link (`friendQrUrl`); no clock: the code renews itself.
 *
 * RENEWAL. Every second, on the server's clock as this phone reads it, the code on
 * show is looked at (`look`). With `QR_RENEW_LEFT_MS` or less left:
 *   - the person was with it (a touch while it was shown, or the app coming back to
 *     the front) → the next code is minted and takes its place in one render, the
 *     screen never leaving `ready`; the old one is left to run out;
 *   - nobody touched it → it is taken off and the screen rests ("Show my code");
 *   - the mint fails → the code stays, tried again every `QR_RENEW_RETRY_MS` (or after
 *     the server's `retry_after`), and is taken off with `QR_SHOW_FLOOR_MS` left.
 * Nothing is minted or withdrawn while the app is not in front: the codes run out by
 * themselves, and the moment the phone was put away is told to nobody.
 *
 * WHEN A CODE IS USED: the scanner's request reaches this device, which holds the
 * secret, accepts it at once and revokes the door in the same commit; the contact
 * record names the QR it came through (`via_qr`). The records' change
 * (`contacts_changed`) wakes this hook, which asks whether a relation now names any
 * code this screen showed (`qrUse`), and the screen turns into the result.
 *
 * The codes belong to the open screen (`FriendCodeOnShow`), not to one run of the
 * effect that draws them: a re-run shows the same code again while it has more than
 * `QR_RENEW_LEFT_MS` left. They are withdrawn when the screen is left, when the
 * person asks for a new one, and when one of them is used.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import Constants from "expo-constants";

import { friendQrUrl } from "@/core/use-cases/friends/friendQr";
import {
  FriendCodeOnShow,
  codeLeftOrFailure,
  lookAtCode,
  mintThroughWaits,
  untilActive,
  QR_RENEW_LEFT_MS,
  QR_RENEW_RETRY_MS,
  type CodeAccount,
} from "@/core/use-cases/friends/friendCodeOnShow";
import { codeAccountFor } from "./friendCodeAccount";
import type { QrDoor } from "@/infrastructure/delivery/doorKeeper";
import {
  friendQrNoOwnIdentity,
  humanizeFriendQrMintError,
  type FriendlyError,
} from "@/shared/errorMessages";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";

export type FriendInviteCodeState =
  | { phase: "loading" }
  /**
   * The delivery plane is not wired yet (`whenRelationsWired`): the relations are
   * built once the device is admitted, after this screen can already be open at
   * launch. Nothing is minted until they are (minting early
   * failed `friend_qr.mint_failed` with `RelationsNotWiredError`).
   */
  | { phase: "waiting_for_delivery" }
  | { phase: "ready"; uri: string }
  /**
   * The server refused the mint for now and named when to ask again (`retry_after`): the
   * screen waits and mints once at that time, while it is open and the app is in front.
   */
  | { phase: "waiting"; readyAtMs: number }
  /** The code was taken off untouched: "Show my code" mints the next. */
  | { phase: "resting" }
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

/** React Native's app state, as the friend code's rules read it. */
const appStatePort = {
  current: () => AppState.currentState,
  onChange: (listener: (state: string) => void) => {
    const sub = AppState.addEventListener("change", listener);
    return () => sub.remove();
  },
};

/** What a press asked for: a new code (the screen's withdrawn first) or the next after a rest. */
type Ask = { n: number; kind: "new" | "show" };

/** The wait the server named for a refused mint (`RATE_LIMITED` with `retry_after`), or null. */
export function namedMintWaitMs(err: unknown): number | null {
  const after =
    err instanceof RpcError && err.code === "RATE_LIMITED"
      ? Number(err.details?.retry_after)
      : Number.NaN;
  return Number.isFinite(after) && after > 0 ? after * 1000 : null;
}

/** When a failed mint may be tried again: the server's `retry_after`, else `QR_RENEW_RETRY_MS`. */
function retryAtAfter(err: unknown, nowMs: number): number {
  return nowMs + (namedMintWaitMs(err) ?? QR_RENEW_RETRY_MS);
}

export function useFriendInviteCode(enabled: boolean): {
  state: FriendInviteCodeState;
  used: FriendInviteUsed | null;
  /** "Show a new code": the screen's codes end, a new one is minted. */
  refresh: () => void;
  /** "Show my code" after a rest: the next code is minted. */
  showAgain: () => void;
  /** The person touched the screen: the code on show earns its successor. */
  touched: () => void;
} {
  const infra = useInfra();
  const [state, setState] = useState<FriendInviteCodeState>({ phase: "loading" });
  const [used, setUsed] = useState<FriendInviteUsed | null>(null);
  const [ask, setAsk] = useState<Ask>({ n: 0, kind: "show" });
  // The screen's codes, for as long as the screen is open.
  const holderRef = useRef<FriendCodeOnShow<QrDoor> | null>(null);
  holderRef.current ??= new FriendCodeOnShow<QrDoor>();
  const holder = holderRef.current;
  // The press the code on show answers.
  const shownFor = useRef(0);
  // Whether the person was with the code on show (a touch, or the app back in front).
  const withIt = useRef(false);
  // The look of the code on show, run at once when the app comes back to the front.
  const lookNow = useRef<(() => void) | null>(null);
  const accountRef = useRef<CodeAccount<QrDoor> | null>(null);

  // The screen's real end (closed, back, a fresh React root): its codes are withdrawn through
  // their own account. Mounted again with the same holder, the screen shows codes again.
  // MUTATION: withdrawn in the drawing effect's cleanup instead — every reload ends the code a
  //   scan may already be on its way to.
  useEffect(() => {
    holder.open();
    return () => {
      void holder.leave(codeAccountFor);
    };
  }, [holder]);

  // A records change: does a relation now name any code this screen showed?
  useEffect(() => {
    if (!infra) return;
    return infra.emitter.on("contacts_changed", () => {
      const doorIds = holder.doorIds();
      if (doorIds.length === 0) return;
      infra.relations.doors
        .qrUse(doorIds)
        .then(use => {
          if (!use) return;
          const account = accountRef.current;
          if (account) void holder.used(account, use.doorId);
          setUsed({ friendUserId: use.peerUserId, conversationId: use.conversationId });
        })
        .catch((err: unknown) => logger.error("friend_qr.use_read_failed", err));
    });
  }, [infra, holder]);

  // Back in front: the person is here, and the code is looked at now, not at the next tick.
  useEffect(() => {
    const sub = AppState.addEventListener("change", s => {
      if (s !== "active") return;
      withIt.current = true;
      lookNow.current?.();
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!enabled || !infra || used) {
      if (!used) setState({ phase: "loading" });
      return;
    }
    let cancelled = false;
    let tick: ReturnType<typeof setInterval> | null = null;
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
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
      const serverNowMs = () => infra.serverClock.nowMs();
      const account: CodeAccount<QrDoor> = { accountId: selfUserId, doors, serverNowMs };
      accountRef.current = account;
      // "Show a new code" ends the screen's codes; "Show my code" and every other run show the
      // screen's code again, or the next one.
      const fresh = ask.n !== shownFor.current && ask.kind === "new";
      shownFor.current = ask.n;
      // Never in the background: the screen waits for the app to come back to the front.
      // MUTATION: minted in the background — a code made in a pocket, its mint telling the server.
      await untilActive(appStatePort);
      if (cancelled) return;
      // A mint the server refused for now with a named wait is a wait, not a failure: the
      // screen says when, and mints once at that time (in front, and only while it is open).
      // MUTATION: the refusal shown as a failure — "Try again" is refused again.
      const shown = await mintThroughWaits({
        mint: () => (fresh ? holder.newCode(account) : holder.show(account)),
        waitOf: namedMintWaitMs,
        onWait: readyAtMs => {
          logger.info("friend_qr.mint_waits", {
            wait_s: Math.round((readyAtMs - Date.now()) / 1000),
          });
          setState({ phase: "waiting", readyAtMs });
        },
        sleep: ms =>
          new Promise<void>(resolve => {
            waitTimer = setTimeout(() => {
              waitTimer = null;
              resolve();
            }, ms);
          }),
        untilActive: async () => {
          await untilActive(appStatePort);
          if (!cancelled) setState({ phase: "loading" });
        },
        over: () => cancelled,
        nowMs: () => Date.now(),
      });
      // Left meanwhile (the holder withdrew it), or this run was replaced: the next run shows it.
      if (!shown || cancelled) return;
      const uriOf = (qr: QrDoor) =>
        friendQrUrl(
          {
            userId: selfUserId,
            deviceId: doors.deviceId,
            door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
            secret: qr.secret,
            fingerprint,
          },
          ownScheme(),
        );
      let qr = shown.code;
      // A new code is not earned by opening the screen: only by the person while it shows.
      withIt.current = false;
      let renewing = false;
      // The code is off the screen while a renewal is on its way (a spinner in its place).
      let hidden = false;
      let retryAt = 0;
      let lastError: unknown = null;
      setState({ phase: "ready", uri: uriOf(qr) });
      // Taken down (rested, failed): a renewal that lands after it is not drawn.
      let down = false;
      const stop = () => {
        down = true;
        if (tick) clearInterval(tick);
        tick = null;
        lookNow.current = null;
      };
      const renew = (hide: boolean) => {
        renewing = true;
        hidden = hide;
        if (hide) setState({ phase: "loading" });
        holder
          .renew(account)
          .then(next => {
            renewing = false;
            hidden = false;
            if (!next || cancelled || down) return;
            qr = next.code;
            withIt.current = false;
            lastError = null;
            setState({ phase: "ready", uri: uriOf(qr) });
          })
          .catch((err: unknown) => {
            renewing = false;
            hidden = false;
            lastError = err;
            retryAt = retryAtAfter(err, Date.now());
            logger.warn("friend_qr.renew_failed", { error: String(err) });
            if (cancelled) return;
            // Hidden for a fresh code (back in front) and none came: said, with "Try again".
            if (hide) {
              stop();
              setState({ phase: "failed", error: humanizeFriendQrMintError(err) });
            }
          });
      };
      const takeDown = (failure: unknown) => {
        stop();
        void holder.rest();
        setState({ phase: "failed", error: humanizeFriendQrMintError(failure) });
      };
      const look = () => {
        if (cancelled) return;
        const left = codeLeftOrFailure(qr, serverNowMs);
        // No time to judge by: the code never stays on show unjudged.
        // MUTATION: the throw left to the timer — a code stays on show, never renewed or taken down.
        if ("failure" in left) {
          takeDown(left.failure);
          return;
        }
        const next = lookAtCode({
          leftMs: left.leftMs,
          withIt: withIt.current,
          active: AppState.currentState === "active",
          renewing,
          hidden,
          retryAtMs: retryAt,
          nowMs: Date.now(),
          failing: lastError !== null,
        });
        if (next === "keep") return;
        if (next === "renew") {
          // In place: the screen stays `ready`, so the light's time is not restarted.
          // MUTATION: `loading` during the mint — the screen blinks and the light restarts.
          renew(false);
          return;
        }
        stop();
        void holder.rest();
        setState(
          next === "fail"
            ? { phase: "failed", error: humanizeFriendQrMintError(lastError) }
            : { phase: "resting" },
        );
      };
      // Back in front with the code near its end: it is not drawn again; a new one is.
      lookNow.current = () => {
        if (cancelled || renewing) return;
        const left = codeLeftOrFailure(qr, serverNowMs);
        if ("failure" in left) takeDown(left.failure);
        else if (left.leftMs <= QR_RENEW_LEFT_MS) renew(true);
      };
      tick = setInterval(look, TICK_MS);
    })().catch((err: unknown) => {
      if (cancelled) return;
      logger.error("friend_qr.mint_failed", err);
      setState({ phase: "failed", error: humanizeFriendQrMintError(err) });
    });
    // The codes stay the screen's: a re-run shows the code again, and only the screen's end, a
    // new code or a use withdraw them.
    return () => {
      cancelled = true;
      if (tick) clearInterval(tick);
      if (waitTimer) clearTimeout(waitTimer);
      lookNow.current = null;
    };
  }, [enabled, infra, ask, used, holder]);

  const refresh = useCallback(() => setAsk(a => ({ n: a.n + 1, kind: "new" })), []);
  const showAgain = useCallback(() => setAsk(a => ({ n: a.n + 1, kind: "show" })), []);
  const touched = useCallback(() => {
    withIt.current = true;
  }, []);
  return { state, used, refresh, showAgain, touched };
}
