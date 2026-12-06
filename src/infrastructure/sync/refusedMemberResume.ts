/**
 * The server refused this device — DEVICE_EXPIRED, or an admission refusal
 * (DEVICE_PENDING, DEVICE_DENIED) — and our own verified roster says it is a
 * member.
 *
 * The two disagree — most often a node that has not yet applied a renewal or
 * an approval this device already holds. Sync waits on such a refusal (`SyncEngine`), and only a
 * MOVE of the standing resumed it; a standing that stayed "member" left the
 * device syncing nothing until the next launch. Resuming at once would turn a
 * lasting disagreement into a refusal loop at round-trip rate.
 *
 * So: at most once per wait — the wait a write refused DEVICE_EXPIRED takes
 * (`OutboxFlusher`) — the standing is read again and sync resumes if it is
 * still "member"; the disagreement is logged by name, because "the server
 * says expired" and "this device says member" are two facts. A second refusal
 * inside the wait schedules nothing more.
 */

import { logger } from "@/infrastructure/logger";
import { REFUSED_DEVICE_WAIT_MS } from "./types";

interface RefusedMemberResume {
  /** The standing re-read after a refusal (`code`) is still "member". */
  stillMember(code: string): void;
  /** Sync resumed for another reason: no resume is owed. */
  cancel(): void;
}

export function makeRefusedMemberResume(
  resume: () => void,
  delayMs: number = REFUSED_DEVICE_WAIT_MS,
): RefusedMemberResume {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    stillMember(code) {
      if (timer !== null) return;
      logger.warn("sync.refused_while_member", { code, resumeInMs: delayMs });
      timer = setTimeout(() => {
        timer = null;
        resume();
      }, delayMs);
    },
    cancel() {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    },
  };
}
