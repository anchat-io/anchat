/**
 * A-2's wiring (`../listEdge.ts` for the rule). The chat list (`ChatsScreen`)
 * owns one `ListEdge`: the scroll offset, the edges and each row's centre, all
 * shared values the UI thread reads. A row's avatar reads it through
 * `useListEdgeAvatarStyle`; a `ChatListItem` drawn outside the chat list (the
 * Friends list, a picker) finds no `ListEdge` and stays still.
 */
import { createContext, useContext } from "react";
import { useAnimatedStyle, useSharedValue, type SharedValue } from "react-native-reanimated";
import { useReducedMotion } from "@/ui/motion";
import { edgeAvatarStyle } from "../listEdge";

export interface ListEdge {
  /** The list's scroll offset (`edgeScrollY`). */
  scrollY: SharedValue<number>;
  /** The top and bottom edges in the list's own coordinates (`edgeBox`); null until set. */
  edges: SharedValue<{ top: number; bottom: number } | null>;
  /** Each measured row's centre in the content, by conversation id (`rowCenters`). */
  centers: SharedValue<Record<string, number>>;
}

const AT_REST = { opacity: 1, transform: [{ scale: 1 }] };

export const ListEdgeContext = createContext<ListEdge | null>(null);

/** The avatar's animated style for the row of `conversationId`. */
export function useListEdgeAvatarStyle(conversationId: string | undefined) {
  const edge = useContext(ListEdgeContext);
  const reduced = useReducedMotion();
  // Held so the hook count never depends on the context.
  const still = useSharedValue(0);
  const scrollY = edge?.scrollY ?? still;
  const edges = edge?.edges ?? null;
  const centers = edge?.centers ?? null;
  return useAnimatedStyle(() => {
    // Written out at rest rather than left out: a style a row stops returning
    // would keep the last scale it had.
    if (!edges || !centers || !conversationId) return AT_REST;
    const box = edges.value;
    const center = centers.value[conversationId];
    if (!box || center === undefined) return AT_REST;
    return edgeAvatarStyle(center - scrollY.value, box.top, box.bottom, reduced);
  });
}
