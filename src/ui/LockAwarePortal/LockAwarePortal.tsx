/**
 * LockAwarePortal — `@/ui/Portal`'s `Portal`, and nothing else, except that
 * it cannot render above the app lock. The Portal twin of LockAwareModal.
 *
 * A native `<Modal>` is not the only way out of the in-tree z-order.
 * `PortalProvider` renders `children, <PortalHost/>` — the
 * host is a LATER SIBLING than everything inside it, and `BiometricAuthGate`,
 * which owns the lock overlay, is inside. A later sibling paints on top, so the
 * overlay's zIndex 9998 cannot win: it is competing in a different parent. The
 * Android long-press message menu therefore rendered over the PIN screen.
 *
 * Portal has no `visible` prop, so this unmounts rather than hides. For the
 * things that go through a Portal — transient menus — closing on lock is the
 * right behaviour anyway; anything that must survive being hidden belongs in a
 * LockAwareModal, which keeps its children mounted.
 *
 * `no-restricted-imports` blocks `Portal` from "@/ui/Portal" everywhere but
 * this file and GlobalCallOverlay, which must NOT be gated — the lock is
 * deliberately suppressed while a call surface covers the app.
 */

// eslint-disable-next-line no-restricted-imports
import { Portal } from "@/ui/Portal";
import type { ComponentProps } from "react";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";

export function LockAwarePortal(props: ComponentProps<typeof Portal>) {
  const appLocked = useAppLockActive();
  if (appLocked) return null;
  return <Portal {...props} />;
}
