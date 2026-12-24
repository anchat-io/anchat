/**
 * One run of the door pass's steps, in order, its standing facts (`DoorPassFacts`) read once at
 * its start and handed to the steps that judge by them.
 *
 * A step that fails is said by name and the others still run. The facts' read is no different:
 * when it fails, only the steps that need the facts wait for the next pass; the pool, the call
 * caps, the revokes and the identities need none of them and run as before.
 */
import type { DoorPassFacts } from "./doorKeeper";

export type DoorPassStep<K> =
  | { step: string; needsFacts: false; work: (doors: K) => Promise<unknown> }
  | { step: string; needsFacts: true; work: (doors: K, facts: DoorPassFacts) => Promise<unknown> };

export interface DoorPassHooks {
  /** The stack is closing: the pass ends between steps. */
  closing(): boolean;
  /** An error the closing stack's teardown caused (not a failure). */
  isStop(err: unknown): boolean;
  /** A step (or `facts`, their read) failed. */
  failed(step: string, err: unknown): void;
}

/** "ended": the stack closed during the pass. */
export async function runDoorPassSteps<K extends { readPassFacts(): Promise<DoorPassFacts> }>(
  doors: K,
  steps: ReadonlyArray<DoorPassStep<K>>,
  hooks: DoorPassHooks,
): Promise<"done" | "ended"> {
  let facts: DoorPassFacts | null = null;
  try {
    facts = await doors.readPassFacts();
  } catch (err) {
    if (hooks.closing() && hooks.isStop(err)) return "ended";
    // MUTATION: the pass abandoned here — the pool and the revokes wait for a read they never use.
    hooks.failed("facts", err);
  }
  for (const s of steps) {
    // A stack that closes ends the pass between steps; a step it ended is not a failure.
    if (hooks.closing()) return "ended";
    try {
      if (!s.needsFacts) await s.work(doors);
      else if (facts !== null) await s.work(doors, facts);
    } catch (err) {
      if (hooks.closing() && hooks.isStop(err)) return "ended";
      hooks.failed(s.step, err);
    }
  }
  return "done";
}
