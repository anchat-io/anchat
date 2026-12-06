/**
 * Time from iOS for a call's end to reach the other side. A call answered
 * on a locked iPhone runs with the app in the background; when it ends on CallKit, iOS
 * suspends the app within moments, the end frame still on its way. The other phone then learnt
 * the end only when its ICE failed, ~40 s later. The time is asked for at once, held while the
 * end frames go out (bounded by the caller: `afterEndSignals`), and given back. Not granted is
 * said, never assumed away: the end still goes, in whatever time iOS leaves.
 */
import { beginBackgroundTime, endBackgroundTime } from "anchat-background-task";
import { logger } from "@/infrastructure/logger";

export function holdBackgroundTimeUntil(
  name: string,
  work: Promise<unknown>,
  fields: Record<string, unknown>,
): void {
  const asked = beginBackgroundTime(name).catch((err: unknown) => {
    logger.warn("call.end_background_time_unavailable", { ...fields, error: String(err) });
    return null;
  });
  void work
    .catch(() => undefined)
    .then(async () => {
      const id = await asked;
      if (id) endBackgroundTime(id);
    });
}
