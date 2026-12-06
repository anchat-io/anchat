/**
 * The build's one store billing connection.
 *
 * One per process, like the store's own connection it wraps: the Plans screen
 * buys through it and `StorePaymentsHost` takes the purchases the store hands
 * back at launch, and both must see the same listener so a purchase is claimed
 * once. Built on first use, for the store the channel names.
 */
import * as Application from "expo-application";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { expoIapDriver } from "./expoIapDriver";
import type { StoreKind } from "./products";
import { StoreBilling } from "./StoreBilling";

let session: StoreBilling | null = null;

/** The running app's bundle id / package name: the store products are named from it. */
export function runningBundleId(): string {
  const id = Application.applicationId;
  if (!id) throw new Error("the running app reports no application id");
  return id;
}

export function storeBilling(store: StoreKind): StoreBilling {
  if (session && session.store !== store) {
    throw new Error(`the ${session.store} billing session was asked for as ${store}`);
  }
  session ??= new StoreBilling({
    driver: expoIapDriver(store),
    rpc: () => getLocalFirstInfra().rpc,
    bundleId: runningBundleId(),
    log: {
      info: (event, fields) => logger.info(event, fields),
      error: (event, err, fields) => logger.error(event, err, fields),
    },
  });
  return session;
}
