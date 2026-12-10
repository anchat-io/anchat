/**
 * The account's history opening, as a list hands it to its rows.
 *
 * An attachment row whose load the lock refused loads again when the history opens. Each row
 * used to listen to the infra emitter itself (`HISTORY_UNLOCKED_TOPIC`): a chat of a hundred
 * pictures and memos put a hundred listeners on every opening, at every return to the app. Now
 * the list that owns the rows hears the opening once (`useHistoryOpeningsOfList`) and tells the
 * rows that registered with it (`useOnHistoryOpened`), in the order they registered. A row with
 * no list above it (drawn on its own) listens to the emitter itself, as before.
 */

import { createContext, useContext, useEffect, useMemo, useRef } from "react";

import { HISTORY_UNLOCKED_TOPIC } from "./historyLocked";
import { useInfra } from "./useInfraReactivity";

/** What a list hands its rows: hear the history's openings. */
export interface HistoryOpenings {
  /** `cb` runs at each opening while registered. Returns the unregister. */
  onOpened(cb: () => void): () => void;
}

/** Provided by a list of rows (the chat's): absent, a row listens on its own. */
export const HistoryOpeningsContext = createContext<HistoryOpenings | null>(null);

/**
 * The list's side: ONE subscription to the opening, fanned out to the rows registered with it.
 * Stable for the list's life (its rows never re-render for it).
 */
export function useHistoryOpeningsOfList(): HistoryOpenings {
  const infra = useInfra();
  const rows = useMemo(() => new Set<() => void>(), []);
  useEffect(() => {
    if (!infra) return;
    // MUTATION: a listener per row — every row hears the emitter at every opening.
    return infra.emitter.on(HISTORY_UNLOCKED_TOPIC, () => {
      for (const cb of [...rows]) cb();
    });
  }, [infra, rows]);
  return useMemo(
    () => ({
      onOpened: (cb: () => void) => {
        rows.add(cb);
        return () => {
          rows.delete(cb);
        };
      },
    }),
    [rows],
  );
}

/**
 * A row's side: `cb` runs at each opening of the history, heard through the list above it, or
 * from the emitter when there is none. The latest `cb` runs; registering does not follow it.
 */
export function useOnHistoryOpened(cb: () => void): void {
  const list = useContext(HistoryOpeningsContext);
  const infra = useInfra();
  const latest = useRef(cb);
  latest.current = cb;
  useEffect(() => {
    const run = () => latest.current();
    if (list) return list.onOpened(run);
    if (!infra) return;
    return infra.emitter.on(HISTORY_UNLOCKED_TOPIC, run);
  }, [list, infra]);
}
