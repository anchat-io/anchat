/**
 * The late rings' notices of one stack (`noticeLateMissedCall`, missedCallNotice.ts), as jobs of
 * its lifetime. Kept apart from the composition root so a spec can run it with a real
 * `InfraLifetime`: the notice module itself is fetched when a notice runs, as it pulls
 * expo-notifications, which the specs that build the root cannot load.
 *
 *   - each notice is a job of the stack: its quiesce waits for it before the database closes, and
 *     the stack's end ends its wait (then it posts, if the call is still unseen);
 *   - each answers its job (never rejecting), so a caller behind can hold the OS's time on it,
 *     and `settled` answers when every one still waiting is done, for a headless run to await
 *     before its task ends;
 *   - on a stack already closing no job starts (`infra.job_not_started`): the notice is posted at
 *     once, untracked — a flash at worst, never a missed call untold.
 *
 * `hold` is the same for a missed call's notice that waits on something else first (a ring the
 * caller's ring end stopped waits for the account's word that another device answered it): a
 * job of the stack, awaited by `settled` like the late notices, so a headless run does not end
 * its task under it.
 */

import type { LateNoticeWait } from "@/calling/missedCallNotice";
import type { InfraLifetime } from "@/infrastructure/infraLifetime";

export interface LateMissedNoticeDeps {
  lifetime: Pick<InfraLifetime, "closing" | "job">;
  /** The next read of this device's mailbox, at most `boundMs`. */
  mailboxRead: (boundMs: number, orRunning: boolean) => Promise<LateNoticeWait>;
  stillUnseen: (callId: string) => Promise<boolean>;
  appActive: () => boolean;
  onFailure: (err: unknown) => void;
}

export interface LateMissedNotices {
  notice(
    input: { callId: string; callerName?: string | null },
    opts?: { orRunning?: boolean },
  ): Promise<void>;
  /**
   * Run `work` as a job of this stack, tracked as the late notices are. `stackGone` answers
   * whether the stack the work belongs to has begun closing (no write into it any more). On a
   * stack already closing it runs at once, untracked.
   */
  hold(work: (stackGone: () => boolean) => Promise<void>): Promise<void>;
  settled(): Promise<void>;
}

export function lateMissedNotices(deps: LateMissedNoticeDeps): LateMissedNotices {
  const waiting = new Set<Promise<void>>();
  const post = async (
    input: { callId: string; callerName?: string | null },
    mailboxRead: (boundMs: number) => Promise<LateNoticeWait>,
  ): Promise<void> => {
    const { noticeLateMissedCall } = await import("@/calling/missedCallNotice");
    await noticeLateMissedCall(input, {
      mailboxRead,
      stillUnseen: () => deps.stillUnseen(input.callId),
      appActive: deps.appActive,
    });
  };
  const track = (job: Promise<void>): Promise<void> => {
    waiting.add(job);
    void job.finally(() => waiting.delete(job));
    return job;
  };
  return {
    notice(input, opts = {}) {
      if (deps.lifetime.closing) {
        // MUTATION: left to the job — a ring recorded while the stack closes is never told.
        return post(input, async () => "ended").catch(deps.onFailure);
      }
      const job = deps.lifetime.job(
        "call.missed_notice_late",
        () => post(input, boundMs => deps.mailboxRead(boundMs, opts.orRunning === true)),
        deps.onFailure,
      );
      return track(job);
    },
    hold(work) {
      const stackGone = () => deps.lifetime.closing;
      // MUTATION: left to the job — a notice held while the stack closes never runs.
      if (deps.lifetime.closing) return work(stackGone).catch(deps.onFailure);
      // MUTATION: untracked — a headless run ends its task before the held notice is posted.
      return track(
        deps.lifetime.job("call.missed_notice_held", () => work(stackGone), deps.onFailure),
      );
    },
    async settled() {
      // A notice started while these were awaited is awaited too.
      while (waiting.size > 0) await Promise.all([...waiting]);
    },
  };
}
