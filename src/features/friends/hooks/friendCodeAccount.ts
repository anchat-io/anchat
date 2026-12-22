/**
 * Where a friend code left on screen is withdrawn through: its own account's doors, reached once
 * the stack serving that account is wired. Apart from the hook so a spec can run it for real.
 */
import type { CodeAccount } from "@/core/use-cases/friends/friendCodeOnShow";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import type { QrDoor } from "@/infrastructure/delivery/doorKeeper";
import { subscribeInfraChange, tryGetLocalFirstInfra } from "@/infrastructure/infraSingleton";

/**
 * The friend-code doors of `accountId`, once the stack serving it has its relations wired: waits
 * through a stack being rebuilt (a new stack's relations come after it is built), however long.
 * Null when another account's stack serves this phone: this one was signed out, and nothing can
 * withdraw through it any more.
 */
export async function codeAccountFor(accountId: string): Promise<CodeAccount<QrDoor> | null> {
  for (;;) {
    const infra = tryGetLocalFirstInfra();
    const serving = infra?.selfUserId() ?? null;
    if (infra && serving !== null && serving !== accountId) return null;
    if (infra && serving === accountId && (await infra.whenRelationsWired())) {
      if (tryGetLocalFirstInfra() === infra)
        return {
          accountId,
          doors: infra.relations.doors,
          serverNowMs: () => infra.serverClock.nowMs(),
        };
      continue;
    }
    // No stack now, or this one closed before it was wired: wait for the next.
    await nextInfraChange(infra);
  }
}

/** Settles once the stack set is no longer `seen`. */
function nextInfraChange(seen: LocalFirstInfra | null): Promise<void> {
  return new Promise(resolve => {
    const off = subscribeInfraChange(() => {
      if (tryGetLocalFirstInfra() === seen) return;
      off();
      resolve();
    });
    if (tryGetLocalFirstInfra() !== seen) {
      off();
      resolve();
    }
  });
}
