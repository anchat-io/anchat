/**
 * Telling a group's creator that the members they chose with it were not
 * invited.
 *
 * A group is born with its creator alone; the members chosen at creation are
 * its first admission, sent after the group. When the server refuses that
 * admission (one invitee can't be added, and it names nobody), the
 * group stays and the invitations are taken back. The creator is told so, with
 * the way on: the group's own add-member picker, which asks the server and
 * hides whoever can't be invited.
 */

import { showAlert } from "@/shared/alert";
// The guarded router (useGuardedRouter) is a hook, and this runs from the
// outbox's failure event, outside any screen. The guard dedupes rapid double
// taps on a push; an alert's button is pressed once and closes the
// alert, so it cannot fire twice.
// eslint-disable-next-line no-restricted-imports
import { router } from "expo-router";
import { formatUserError, groupCreateInvitationsNotSent } from "@/shared/errorMessages";

/** The group screen's search param that opens its add-member picker. */
export const ADD_MEMBERS_PARAM = "addMembers";

export function tellCreateInvitationsNotSent(conversationId: string): void {
  showAlert("These invitations were not sent", formatUserError(groupCreateInvitationsNotSent), [
    { text: "Not now", style: "cancel" },
    {
      text: "Add people",
      onPress: () => router.push(`/group/${conversationId}?${ADD_MEMBERS_PARAM}=1`),
    },
  ]);
}
