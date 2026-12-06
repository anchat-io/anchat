/**
 * The device this phone's running link offer is approving (the existing
 * device's half), from right before the grant is written until the approval ends.
 *
 * Two readers, one fact, both matched by DEVICE ID:
 *  - the join-request card leaves that device's request out (this phone
 *    answers it itself); any other join or recovery still draws its card;
 *  - the push handler draws no banner for the security alert ABOUT that device
 *    (`oramahost.PushSecurityAlert(user, device)`): on this phone that join is
 *    the owner's own act, on screen. An alert about another device, or one that
 *    names none (wrong recovery words), is shown — hiding every alert while a
 *    link approves hid another device's join or a recovery in that window. The other devices still get it.
 *
 * The wake names no device: only `p`, the position of the event
 * it is about on the account's own topic. The callers read the device id there
 * (`readSecurityAlertDevice`, `ownLinkAlert.ts`, `wakePositionTask.ts`) and hand
 * THAT id here; a read that did not answer one shows the alert (matched on a `deviceId` no wake carries, it never matched).
 *
 * Kept apart from `linkSessions.ts` so the push service reads it without
 * pulling in the link's crypto and infra.
 */

/**
 * How long after the approval ends the alert about THAT device is still not
 * announced: the server raises it when D's join request
 * lands, and the push can reach this phone after the approval ended — ntfy
 * delivers late (minutes on a sleeping Android), APNs/FCM can hold it too. Five
 * minutes covers that lag and stays well short of the link's own life, so a
 * later, real join by that device id (it cannot be the same act) is announced.
 */
export const LINK_ALERT_GRACE_MS = 5 * 60_000;

let approving: string | null = null;
/** The device the last approval was about, still silenced until `graceUntilMs`. */
let grace: { deviceId: string; untilMs: number } | null = null;
let graceTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function clearGrace(): void {
  grace = null;
  if (graceTimer !== null) clearTimeout(graceTimer);
  graceTimer = null;
}

export const linkApprovingStore = {
  get: (): string | null => approving,
  /**
   * A device id arms the exception (a new offer replaces whatever was armed or
   * in grace); null ends the approval. Only an approval that LINKED the device
   * (`linked`) leaves it in the grace window, for the late push about the join
   * the owner just made; one that failed, was refused as a mismatch (a request
   * under that device id with other keys) or was interrupted leaves nothing
   * silenced, so the alert about that device is shown. A null
   * while nothing is armed keeps the grace as it is.
   */
  set(next: string | null, ended: { linked: boolean } = { linked: false }): void {
    if (next !== null) {
      clearGrace();
    } else if (approving !== null) {
      clearGrace();
      if (ended.linked) {
        grace = { deviceId: approving, untilMs: Date.now() + LINK_ALERT_GRACE_MS };
        graceTimer = setTimeout(clearGrace, LINK_ALERT_GRACE_MS);
      }
    }
    approving = next;
    for (const l of listeners) l();
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};

/**
 * Whether any device is excepted now (armed, or in its grace window): a caller
 * reads the alert's position only then, so a phone with no link running asks
 * the server nothing for an alert it shows anyway.
 */
export function ownLinkAlertArmed(): boolean {
  return approving !== null || (grace !== null && Date.now() < grace.untilMs);
}

/** The wake type of the server's security alert (`oramahost.WakeSecurityAlert`). */
export const SECURITY_ALERT_PUSH_TYPE = "security_alert";

/**
 * A push this phone need not announce: the security alert about the very
 * device it is approving by its own link, or approved within the grace window.
 * Matched by `deviceId`, which must be the id READ at the alert's position
 * (never one the wake itself carries); no id, or another, is announced.
 */
export function isOwnLinkJoinAlert(
  data: { type?: unknown; deviceId?: unknown } | undefined,
): boolean {
  if (data?.type !== SECURITY_ALERT_PUSH_TYPE || typeof data.deviceId !== "string") return false;
  if (approving !== null && data.deviceId === approving) return true;
  // The timer clears it too; the clock check holds where a timer ran late (a sleeping JS thread).
  return grace !== null && data.deviceId === grace.deviceId && Date.now() < grace.untilMs;
}

/**
 * The join requests the card shows while `linking` (the device this phone's
 * link approves, or null) is in flight: every one but that device's own.
 */
export function joinRequestsShownWhileLinking<R extends { device_id: string }>(
  requests: readonly R[],
  linking: string | null,
): R[] {
  return linking ? requests.filter(r => r.device_id !== linking) : [...requests];
}
