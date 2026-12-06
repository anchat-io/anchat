/**
 * The signed-in account's own users row, for the main tabs' header avatar (the
 * tier ring on Chats, Calls and Friends). Read through `useInfra()`; read again when the row
 * changes (`users_changed` from the repository and the sync apply, `user_changed:<id>` from the
 * sign-in flows).
 *
 * `null`: no infra, no account, not read yet, or no row. The header then draws no avatar.
 */

import { useEffect, useState } from "react";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { useAuthUser } from "@/shared/hooks";
import { useInfra } from "./useInfraReactivity";

type OwnUserRow = NonNullable<Awaited<ReturnType<LocalFirstInfra["userRepo"]["findById"]>>>;

export function useOwnUserRow(): OwnUserRow | null {
  const infra = useInfra();
  const { userId } = useAuthUser();
  const [read, setRead] = useState<{
    infra: LocalFirstInfra;
    userId: string;
    row: OwnUserRow | null;
  } | null>(null);

  useEffect(() => {
    if (!infra || !userId) return;
    let alive = true;
    let issued = 0;
    const load = () => {
      const mine = ++issued;
      infra.userRepo.findById(userId).then(
        row => {
          if (alive && mine === issued) setRead({ infra, userId, row });
        },
        (err: unknown) => {
          logger.error("header.own_user_read_failed", err);
          if (alive && mine === issued) setRead(null);
        },
      );
    };
    load();
    const offs = [
      infra.emitter.on<{ userId?: string }>("users_changed", p => {
        if (!p?.userId || p.userId === userId) load();
      }),
      infra.emitter.on(`user_changed:${userId}`, load),
    ];
    return () => {
      alive = false;
      offs.forEach(off => off());
    };
  }, [infra, userId]);

  return read && read.infra === infra && read.userId === userId ? read.row : null;
}
