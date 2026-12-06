/**
 * The plus menu's "Notices" entry, with the notices the user has not
 * seen as its badge (the plus button wears the sum of its entries' badges).
 * Offered on Chats even at zero, like the Requests entry: an entry that appears
 * and vanishes with the count would move the others under the user's thumb.
 */

import type { ActionItem } from "@/ui/UniversalActionButton/types";

export function noticesAction(unread: number, open: () => void): ActionItem {
  return {
    id: "notices",
    label: "Notices",
    icon: "bell.fill",
    badge: unread,
    onPress: open,
  };
}
