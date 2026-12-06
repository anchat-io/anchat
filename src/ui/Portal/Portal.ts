/**
 * Portal — renders its children at the app's one portal host instead of where it
 * is written (the in-house replacement of `@gorhom/portal`, of which the
 * app used only this: one root host, unnamed portals, children rendered there).
 *
 * `PortalProvider` renders `children, <PortalHost/>`: the host is a LATER SIBLING
 * than everything inside the provider, so what a portal renders paints above the
 * whole tree, the app-lock overlay included. That is why `Portal` is not imported
 * directly (`no-restricted-imports`): use `LockAwarePortal` from
 * `@/ui/LockAwarePortal`; only the call surfaces (GlobalCallOverlay) are exempt.
 *
 * Content rendered at the host sees the contexts ABOVE `PortalProvider`, not the
 * ones between it and the `Portal`, so the provider sits inside every context
 * portal content needs (AppProviders: inside ThemeProvider).
 *
 * Portals render in the order they mounted; a portal's children are replaced in
 * place when they change and removed when it unmounts. The provider's subtree is
 * never re-rendered by a portal change: only the host subscribes.
 *
 * Written without JSX so the Jest suite (whose Babel config has no JSX
 * transform) runs it as it is: tests/specs/ui-portal.test.ts.
 */

import {
  createContext,
  createElement,
  Fragment,
  memo,
  useContext,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

interface PortalStore {
  set(id: string, node: ReactNode): void;
  remove(id: string): void;
  subscribe(listener: () => void): () => void;
  snapshot(): ReadonlyArray<readonly [string, ReactNode]>;
}

function createPortalStore(): PortalStore {
  const nodes = new Map<string, ReactNode>();
  const listeners = new Set<() => void>();
  let entries: ReadonlyArray<readonly [string, ReactNode]> = [];
  const publish = () => {
    entries = Array.from(nodes.entries());
    for (const listener of listeners) listener();
  };
  return {
    set(id, node) {
      nodes.set(id, node);
      publish();
    },
    remove(id) {
      if (nodes.delete(id)) publish();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => entries,
  };
}

const PortalContext = createContext<PortalStore | null>(null);

function usePortalStore(): PortalStore {
  const store = useContext(PortalContext);
  if (store === null) {
    throw new Error(
      "Portal rendered outside PortalProvider: add PortalProvider to the root component.",
    );
  }
  return store;
}

const PortalHost = memo(function PortalHost() {
  const store = usePortalStore();
  const entries = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return createElement(
    Fragment,
    null,
    entries.map(([id, node]) => createElement(Fragment, { key: id }, node)),
  );
});

export function PortalProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createPortalStore);
  return createElement(
    PortalContext.Provider,
    { value: store },
    children,
    createElement(PortalHost),
  );
}

export function Portal({ children }: { children?: ReactNode }) {
  const store = usePortalStore();
  const id = useId();
  useEffect(() => {
    store.set(id, children);
  }, [store, id, children]);
  useEffect(() => () => store.remove(id), [store, id]);
  return null;
}
