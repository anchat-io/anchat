/**
 * An account with no name asks to join a group, or to write to someone: the people it asks would
 * read nobody. Nothing is sent: the person is asked to set up a profile first, in the app's own
 * alert, with the profile editor one tap away. Once the name is entered, its publish is queued,
 * and a request sent then waits behind it (`ownPublishToFollow`): it reaches the people it asks
 * with a name to read.
 *
 * "No name" is the own row holding no profile and no username — the state a restore that found
 * nothing leaves, where no publish can be made (`reconcileOwnProfile`'s `no-name`).
 */
import { DeviceEventEmitter } from "react-native";
// The guarded router is a hook, and this runs from a use case's call, outside a render: an
// alert's button is pressed once and closes the alert, so it cannot fire twice.
// eslint-disable-next-line no-restricted-imports
import { router } from "expo-router";

import { showAlert } from "@/shared/alert";

export const SET_UP_PROFILE_TITLE = "Set up your profile";
export const SET_UP_PROFILE_BODY = {
  join: "Add a name so the group's admins can see who is asking to join.",
  message: "Add a name so the person you are writing to can see who is asking.",
} as const;

/** The account holds no profile and no username: whoever it asks would read nobody. */
export async function ownProfileNeedsName(
  db: { getFresh<T>(sql: string, args?: readonly unknown[]): Promise<T | null> },
  userId: string,
): Promise<boolean> {
  const row = await db.getFresh<{ profile_version: number | null; username: string | null }>(
    `SELECT profile_version, username FROM users WHERE user_id = ?`,
    [userId],
  );
  // MUTATION: the name not asked — a nameless account's request goes out and reads as nobody.
  return row !== null && row.profile_version === null && !row.username;
}

/** The username editor, on the Settings screen that holds it (the menu's own "Edit Username"). */
function openUsernameEditor(): void {
  router.push("/settings" as never);
  // The editor listens once the screen is mounted.
  setTimeout(() => DeviceEventEmitter.emit("settings:showUsernameEditor"), 350);
}

/**
 * Ask first when the account has no name: answers true when the request may go on, false when
 * the prompt was shown instead (nothing is sent).
 */
export async function setUpProfileFirst(
  db: Parameters<typeof ownProfileNeedsName>[0],
  userId: string,
  kind: keyof typeof SET_UP_PROFILE_BODY,
): Promise<boolean> {
  if (!(await ownProfileNeedsName(db, userId))) return true;
  showAlert(SET_UP_PROFILE_TITLE, SET_UP_PROFILE_BODY[kind], [
    { text: "Cancel", style: "cancel" },
    { text: "Edit Username", onPress: openUsernameEditor },
  ]);
  return false;
}
