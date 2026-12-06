/**
 * The presence of the DM peers the chat list shows: read
 * through their doors every 60 s, at most 8 rows (PresenceByDoor). The list says
 * which rows are on screen; the poll follows them, and stops when the list
 * unmounts or shows other rows.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ViewToken } from "react-native";
import { useInfra } from "./useInfraReactivity";

interface Row {
  conversation: { conversation_type?: string | null };
  otherUser?: { user_id?: string } | null;
}

export function usePresenceOfVisibleChats(): {
  onViewableItemsChanged: (info: { viewableItems: ViewToken[] }) => void;
} {
  const infra = useInfra();
  const [peers, setPeers] = useState<string[]>([]);
  const key = useRef("");

  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken[] }) => {
      const next = viewableItems
        .map(v => v.item as Row)
        .filter(r => r?.conversation?.conversation_type === "DIRECT" && !!r.otherUser?.user_id)
        .map(r => r.otherUser!.user_id as string);
      const k = next.join(",");
      if (k === key.current) return;
      key.current = k;
      setPeers(next);
    },
    [],
  );

  // The relations are built once the device is admitted, after the list can
  // already be on screen: the poll starts when they are, never before. Reading
  // them early threw RelationsNotWiredError out of this effect, and the app
  // opened to an error screen.
  useEffect(() => {
    if (!infra || peers.length === 0) return;
    let stop: (() => void) | null = null;
    let disposed = false;
    void infra.whenRelationsWired().then(wired => {
      if (!wired || disposed) return;
      stop = infra.relations.presence.watchListRows(peers);
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [infra, peers]);

  return { onViewableItemsChanged };
}
