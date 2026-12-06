/**
 * Whether this account's mailbox is catching up now (`mailboxCatchUp.ts`): read as it stands
 * when the component mounts, then on every change (`MAILBOX_CATCHING_UP`). False with no infra.
 */
import { useEffect, useState } from "react";
import {
  MAILBOX_CATCHING_UP,
  mailboxCatchingUpNow,
} from "@/infrastructure/delivery/mailboxCatchUp";
import { useInfra } from "./useInfraReactivity";

export function useMailboxCatchingUp(): boolean {
  const infra = useInfra();
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (!infra) {
      setActive(false);
      return;
    }
    setActive(mailboxCatchingUpNow(infra.emitter));
    return infra.emitter.on<{ active?: boolean }>(MAILBOX_CATCHING_UP, p => {
      setActive(p?.active === true);
    });
  }, [infra]);
  return active;
}
