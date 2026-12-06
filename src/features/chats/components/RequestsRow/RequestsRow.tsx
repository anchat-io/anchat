/**
 * RequestsRow
 *
 * The one compact row that stands for every request the user has: those waiting
 * for their answer and those they sent. It replaces the two banners that used to
 * sit on top of the Chats and Friends lists, so the list is what the screen
 * starts with. Tapping opens /message-requests, where accept, decline, block and
 * cancel are, the same screen a request push opens.
 *
 * It is on Chats only, and only the X closes it: `onClose` records the received
 * requests listed now as dismissed (`dismissRequestsRow`), and the row is drawn
 * again only when a received request arrives that the record does not hold
 * (`requestsEntryOf`). Opening the page clears the plus badge, not the row. The
 * card itself is the shared `ClosableCard` (the trial notice's banner is the
 * other), so the X is a sibling of the tap target and closing never opens the page.
 *
 * The counts come in as props from `useMessageRequestsContext()` (the screen
 * reads it), so the row re-renders on the same emit as the screen's data and
 * holds nothing of its own.
 */

import React from "react";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { ClosableCard } from "@/ui/ClosableCard";
import { requestsRowDetail, requestsRowTitle, type RequestCounts } from "../../requestsEntry";

interface RequestsRowProps extends RequestCounts {
  /** Closes the row: records the received requests listed now as dismissed. */
  onClose: () => void;
}

export function RequestsRow({ received, sent, onClose }: RequestsRowProps) {
  const router = useGuardedRouter();
  const title = requestsRowTitle({ received, sent });
  const detail = requestsRowDetail({ received, sent });
  return (
    <ClosableCard
      icon="envelope.badge"
      title={title}
      detail={detail}
      cta="View"
      onPress={() => router.push("/message-requests")}
      onClose={onClose}
      accessibilityLabel={`${title}, ${detail}`}
      closeAccessibilityLabel="Close requests"
    />
  );
}
