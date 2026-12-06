/**
 * What the app tells the owner about a device's time on the account: My devices, the inactive banner, the primary-moved alert. Pure:
 * each string is a statement about the account, and a wrong one is a wrong
 * fact on screen, so each is pinned by `tests/specs/own-device-text.test.ts`.
 */

import type { DepartureKind } from "@/data/crypto/v2/ownRoster";

/**
 * The day a SIGNED time names, read in UTC: a roster's times are rounded down
 * to the UTC day, so midnight UTC read in a zone behind it would
 * name the day before.
 */
export function formatSignedDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Why a device is no longer on the account. A phone pruned for
 * disuse, a phone that took itself off and a phone another removed are three
 * facts: "removed" is what sends an owner looking for a compromise, so it is
 * said only of a removal. A departure this device never judged (recorded
 * before it kept the reason) is said as none of them.
 */
export function describeDeparture(kind: DepartureKind | undefined, revokedAt: string): string {
  const when = formatSignedDay(revokedAt);
  if (kind === "lapsed") return `Signed out ${when} — not used for a long time`;
  if (kind === "removed") return `Removed ${when}`;
  if (kind === "left") return `Signed out on that phone ${when}`;
  return `Off your account since ${when}`;
}

/**
 * When a device that is not the primary signs out if it is not opened. Every time it is opened it renews itself, so this is a horizon,
 * not a deadline — said as one.
 *
 * Counted in calendar days where the reader is: "tomorrow" for a device that
 * signs out in three hours tonight was the wrong day.
 */
export function describeLapse(credExpiresAt: string, nowMs: number): string {
  const endMs = Date.parse(credExpiresAt);
  if (!Number.isFinite(endMs)) return "";
  if (endMs <= nowMs) return "Signed out — not used for a long time";
  const days = localDaysBetween(nowMs, endMs);
  if (days === 0) return "Signs out today unless it's opened";
  if (days === 1) return "Signs out tomorrow unless it's opened";
  return `Signs out in ${days} days unless it's opened`;
}

/**
 * Whole calendar days from `fromMs` to `toMs`, in the device's time zone. Each
 * date is read in local terms and counted as a UTC day, which is always 24
 * hours long: a clock change between the two never shortens or stretches one.
 */
function localDaysBetween(fromMs: number, toMs: number): number {
  const dayNumber = (ms: number) => {
    const d = new Date(ms);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / (24 * 60 * 60 * 1000);
  };
  return dayNumber(toMs) - dayNumber(fromMs);
}

/**
 * What this phone tells its owner when the primary role moved by another of
 * their devices. The role can move TO this phone — a transfer made
 * on the old primary — and then "another of your devices is now your primary"
 * names the wrong phone. `to` is null when the move did
 * not say where it went: said as neither phone.
 */
export function describePrimaryMove(
  to: string | null,
  thisDeviceId: string | null,
): { title: string; body: string } {
  const notYou =
    "If you didn't do this, open My devices and remove the device you don't recognise.";
  if (to !== null && thisDeviceId !== null && to === thisDeviceId) {
    return {
      title: "This phone is now your primary device",
      body:
        "Another of your devices made this phone your primary device: it stays on your " +
        `account even if you don't open it for a long time. ${notYou}`,
    };
  }
  if (to === null || thisDeviceId === null) {
    return { title: "Your primary device changed", body: notYou };
  }
  return {
    title: "Your primary device changed",
    body: `Another of your devices is now your primary device. ${notYou}`,
  };
}

/**
 * What happens next decides the words. A primary with no other
 * valid device revives in this very session; one whose role another valid
 * device takes is pruned by it; a companion is signed out.
 */
export function inactiveCopy(role: "primary" | "companion", othersValid: boolean): string {
  if (role === "companion") {
    return "This phone was unused for a long time and is being signed out.";
  }
  return othersValid
    ? "This phone was unused for a long time and is inactive. Another of your devices is active and takes over as your primary device."
    : "This phone was unused for a long time. It is being reactivated — messages from here will wait until then.";
}

/**
 * What removing a device does. Removing the PRIMARY from another
 * phone also moves the role to that phone — the link it signs names its
 * signer the primary — and the owner is told before they confirm, not after.
 */
export function describeRemoval(removingThePrimary: boolean): string {
  const body =
    "It stops receiving new messages, in chats and in groups, once your contacts' apps " +
    "see the change. Messages it already received stay on it. Do this if the device is " +
    "lost or you no longer use it.";
  return removingThePrimary
    ? `This is your primary device. Once it is removed, this phone becomes your primary device. ${body}`
    : body;
}

/** What "Remove all other devices" does; the primary among them moves the role here. */
export function describeRemoveAllOthers(primaryIsAmongThem: boolean): string {
  const body = "Every other device is removed from your account and can't read new messages.";
  return primaryIsAmongThem
    ? `${body} Your primary device is one of them, so this phone becomes your primary device. Continue?`
    : `${body} Continue?`;
}
