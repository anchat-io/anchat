/**
 * The APK's pending crypto payments, one store per account for the process: the Plans screen and `DirectPaymentsHost` share it, so
 * their writes take turns, and the screen redraws on the host's.
 */
import { useEffect, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { PendingPayments, type PendingPayment } from "./pendingPayments";

const stores = new Map<string, PendingPayments>();
const listeners = new Set<() => void>();

export function pendingPaymentsFor(rootId: string): PendingPayments {
  let store = stores.get(rootId);
  if (!store) {
    store = new PendingPayments(AsyncStorage, rootId, () => listeners.forEach(l => l()));
    stores.set(rootId, store);
  }
  return store;
}

/** The account's pending payments, redrawn on every write; null until read. */
export function usePendingPayments(rootId: string | null): PendingPayment[] | null {
  const [list, setList] = useState<PendingPayment[] | null>(null);
  useEffect(() => {
    if (!rootId) {
      setList(null);
      return;
    }
    let live = true;
    const load = () => {
      pendingPaymentsFor(rootId)
        .list()
        .then(l => live && setList(l))
        .catch(err => logger.error("crypto_pay.pending_unreadable", err));
    };
    load();
    listeners.add(load);
    return () => {
      live = false;
      listeners.delete(load);
    };
  }, [rootId]);
  return list;
}

/** The signed-in account's root id (whose wallet pays), redrawn when it changes. */
export function useRootId(): string | null {
  const [rootId, setRootId] = useState<string | null>(() => authStore.getState().rootId);
  useEffect(() => {
    setRootId(authStore.getState().rootId);
    const off = authStore.subscribe(s => setRootId(s.rootId));
    return () => {
      off();
    };
  }, []);
  return rootId;
}
