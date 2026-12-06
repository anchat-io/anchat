/**
 * The slot the session gate (`AuthProvider`) draws the app's tree in (F2b): one
 * `<Freeze>` on every surface but a teardown, `app` included, with the gate's
 * cover as its sibling. Frozen content is hidden (react-freeze suspends it), so
 * the cover is drawn alone on screen, as it was; the tree under it keeps its
 * state, its mounted screens and its navigation state.
 *
 * The element type in the slot never changes between a wait and `app`: a slot
 * that held `children` on `app` and `<Freeze>` on a wait would remount the tree
 * at every unfreeze and lose the replace applied while it was frozen. Only
 * `unmounted` (a teardown, an account switch: `gateTree`) returns the cover
 * alone, and that is the unmount.
 *
 * Not React's `Activity`: it destroys the passive effects of what it hides, and
 * the providers under the gate are effects.
 *
 * Written with `createElement` so the suite renders it as it is
 * (`tests/specs/gate-freeze-render.test.ts`; the suite has no JSX transform).
 */
import {
  createElement,
  Fragment,
  useLayoutEffect,
  useRef,
  type ComponentType,
  type ReactNode,
} from "react";
import { Freeze } from "react-freeze";

import { gateTree, type AuthGateSurface, type GateTreeOwner } from "./authGateSurface";

/** react-freeze's `Freeze`, typed for `children` passed as createElement's argument. */
const FreezeSlot = Freeze as ComponentType<{ freeze: boolean; children?: ReactNode }>;

export interface AuthGateTreeProps {
  kind: AuthGateSurface["kind"];
  userId: string | undefined;
  /** What the gate draws for a surface other than `app`; null on `app`. */
  cover: ReactNode;
  /** The app's tree; optional in the type so createElement can pass it as its third argument. */
  children?: ReactNode;
}

export function AuthGateTree({ kind, userId, cover, children }: AuthGateTreeProps) {
  // Who the mounted tree was last shown for, as of the last commit.
  const owner = useRef<GateTreeOwner>(null);
  const tree = gateTree(kind, owner.current, userId);
  useLayoutEffect(() => {
    if (tree === "unmounted") owner.current = null;
    else if (tree === "shown") owner.current = { userId };
  }, [tree, userId]);

  // Keyed, so the cover is the same element whether the tree is beside it or not (an
  // account switch's wait keeps its screen and its slow timer as the tree remounts).
  const shownCover = tree === "shown" ? null : createElement(Fragment, { key: "cover" }, cover);
  if (tree === "unmounted") return createElement(Fragment, null, [shownCover]);
  // MUTATION: `children` on "shown" and Freeze only on a wait — every unfreeze remounts the tree.
  return createElement(Fragment, null, [
    createElement(FreezeSlot, { key: "tree", freeze: tree !== "shown" }, children),
    shownCover,
  ]);
}
