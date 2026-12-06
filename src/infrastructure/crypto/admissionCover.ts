/**
 * What covers the app for this device's standing — the
 * decision behind `DeviceAdmissionGate`, pure so it is tested on its own.
 *
 * In this order:
 * - a device ARRIVING in an existing account is
 *   covered by ONE screen from the start of its way in to the end of its restore
 *   (`arriving`, drawn by `arrivalView`): a QR link's join while its other phone
 *   approves it (the join row for the device the link drew, choosing or
 *   requested), a listed device whose join or recovery is not settled here yet (a
 *   member `beginning` its restore), and a member with a restore in progress
 *   (`AccountRestoreRepository`). `beginning` turns into `open` in one commit, so
 *   nothing shows between them;
 * - any other device on its way in (genesis words, a join, a recovery) is covered
 *   by that way in (`admission`; `arrivalView` still draws the arrival screen for
 *   the states of a join or recovery that are steps of it);
 * - during onboarding (and signed out) nothing else covers: those screens are
 *   the signup itself, and before the sign-in a QR link's own step draws the
 *   same arrival screen;
 * - a finished signup whose standing has not been read yet (no stack yet, or
 *   between two) is covered by a blank screen of the theme's background, with
 *   no text: what the app would show there is an account nobody has placed
 *   (the Chats screen with its banners came first after a
 *   QR link) — or, with a link arriving, by the arrival screen it was already on;
 * - a device whose standing nothing has decided yet (`unknown`: the identity
 *   bootstrap is still finding out) is covered by "Setting up your account…", or
 *   by the arrival screen when a link is arriving. A new account's recovery words
 *   come before the app, never a moment after it;
 * - any other member (or a removed / lapsed device, which have their own
 *   gates) is not covered here.
 */

import type { AuthStatus } from "@/domain/auth";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import type { RestorePath } from "@/data/repositories/AccountRestoreRepository";
import type { ThisDeviceStanding } from "./deviceStanding";

export type AdmissionCover =
  | { kind: "admission"; admission: OwnDeviceAdmissionRow }
  | { kind: "arriving"; path: RestorePath }
  | { kind: "blank" }
  | { kind: "setting-up" }
  | null;

/** A QR link arriving on this phone (`linkArrival.ts`): the device it drew, once imported. */
export interface CoverLink {
  deviceId: string | null;
}

export function admissionCover(
  status: AuthStatus,
  standing: ThisDeviceStanding | null,
  link: CoverLink | null,
): AdmissionCover {
  if (standing?.kind === "admission") {
    const row = standing.admission;
    // MUTATION: the link not read — the join's own screens flip in between ("Approved",
    // "Opening your account…") while the other phone approves it.
    if (
      link !== null &&
      row.path === "join" &&
      row.device_id === link.deviceId &&
      (row.status === "choosing" || row.status === "requested")
    ) {
      return { kind: "arriving", path: "join" };
    }
    return { kind: "admission", admission: row };
  }
  if (status !== "authenticated") return null;
  // MUTATION: null left to the app — the app shows until the stack's first reading.
  if (standing === null) return link ? { kind: "arriving", path: "join" } : { kind: "blank" };
  if (standing.kind === "unknown") {
    return link ? { kind: "arriving", path: "join" } : { kind: "setting-up" };
  }
  if (standing.kind === "member") {
    // MUTATION: `beginning` left to the app — it shows between the listing and the restore.
    if (standing.restore.phase !== "none") return { kind: "arriving", path: standing.restore.path };
  }
  return null;
}

/**
 * Whether the identity bootstrap has still to settle this device: nothing decided yet
 * (`unknown`), or listed with its join or recovery not settled here (`beginning`). What the
 * settle attempt (`useSettleAttempt`) reads as a run that did not finish.
 */
export function stillSettling(standing: ThisDeviceStanding | null): boolean {
  return (
    standing?.kind === "unknown" ||
    (standing?.kind === "member" && standing.restore.phase === "beginning")
  );
}

/**
 * The restore ended (restored, or continued past) and the restoring cover still stands: the
 * standing that takes it away is read on the change the end emitted, and a read that failed
 * there (`device.standing_check_failed`) left a cover with nothing on it.
 * Read it again; `stuck` when it still says restoring, or the read failed — the cover then says
 * so by name, with a way to try again. Never a timer.
 */
export async function leaveEndedRestore(
  refresh: () => Promise<ThisDeviceStanding | null>,
): Promise<"left" | "stuck"> {
  let now: ThisDeviceStanding | null;
  try {
    now = await refresh();
  } catch {
    // The read's own job has said it (`device.standing_check_failed`); the cover says it here.
    return "stuck";
  }
  // Null: the stack is closing and the cover goes with it.
  if (now === null) return "left";
  // MUTATION: "left" whatever the reading — a cover with nothing on it stays for good.
  return now.kind === "member" && now.restore.phase === "open" ? "stuck" : "left";
}
