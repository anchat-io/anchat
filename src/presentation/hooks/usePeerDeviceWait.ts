/**
 * usePeerDeviceWait — whether a DM's friendship cannot reach the friend yet:
 * this account accepted, the requester has not been heard from since, and no door of
 * theirs is held (`awaitsPeerDevice`). The chat says "Waiting for this contact's device" and its
 * messages show as waiting; the composer stays open.
 *
 * Read from the contact record on the write connection: the state follows a commit that just
 * landed (a merged hand-over, a re-ask's door), which the read connection may not hold yet. Re-read on every put of the peer's record (`contacts_changed:<peer>`), and at the
 * one moment it changes by itself — when the last open door of the peer's expires
 * (`peerDeviceWaitChangesAtMin`, a minute on the record, never a poll). False while unknown and
 * for a chat with no peer; a failed read is logged by name and leaves it unknown.
 */
import { useEffect, useState } from "react";

import {
  awaitsPeerDevice,
  peerDeviceWaitChangesAtMin,
  readContact,
} from "@/infrastructure/delivery/doorKeeper";
import { CONTACTS_CHANGED } from "@/infrastructure/records/recordProjections";
import { logger } from "@/infrastructure/logger";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { useInfra } from "./useInfraReactivity";

export function usePeerDeviceWait(peerUserId: string | undefined): boolean {
  const infra = useInfra();
  const [state, setState] = useState<{ peer: string; waiting: boolean } | null>(null);

  useEffect(() => {
    if (!peerUserId || !infra) return;
    let live = true;
    let boundary: ReturnType<typeof setTimeout> | null = null;
    const reader = freshReader(infra.db);
    const read = (): Promise<void> =>
      readContact(reader, peerUserId).then(
        contact => {
          if (!live) return;
          const nowMin = Math.floor(Date.now() / 60_000);
          const waiting = contact !== null && awaitsPeerDevice(contact, nowMin);
          setState({ peer: peerUserId, waiting });
          if (boundary !== null) clearTimeout(boundary);
          boundary = null;
          const changesAt = contact !== null ? peerDeviceWaitChangesAtMin(contact, nowMin) : null;
          // MUTATION: not scheduled — the last door of the peer's runs out and the chat goes on
          //   reading as a contact like any other until the record is put again.
          if (changesAt !== null) {
            boundary = setTimeout(() => void read(), changesAt * 60_000 - Date.now());
          }
        },
        error =>
          logger.error("contact.peer_device_wait_read_failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    const off = infra.emitter.on(`${CONTACTS_CHANGED}:${peerUserId}`, () => void read());
    void read();
    return () => {
      live = false;
      off();
      if (boundary !== null) clearTimeout(boundary);
    };
  }, [peerUserId, infra]);

  // An answer read for another peer is not this one's.
  return state !== null && state.peer === peerUserId && state.waiting;
}
