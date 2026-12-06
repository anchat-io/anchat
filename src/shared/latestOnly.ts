/*
 * Overlapping async reads never move the screen backwards.
 *
 * WHY: a screen that reloads on every change event can have two reads in flight
 * at once, and nothing orders how they resolve. Whichever finishes last wins, so
 * a read that started earlier — and saw less — can overwrite one that started
 * later and saw the change. On device that kept a deleted folder on screen until
 * the same change came back from the server.
 *
 * THE RULE: a result applies only if its read started after the one already on
 * screen. An older read that resolves late is dropped; an older read that
 * resolves first still shows — so a newer read that then fails leaves the best
 * result there is, not the state from before both.
 *
 * WHEN: around any reload whose result replaces state wholesale, where a read
 * that starts later also sees at least as much (e.g. reads queued in one
 * transaction lock). `invalidate` drops everything in flight (unmount, account
 * switch).
 */

/** One read's claim to the screen. */
interface LatestTicket {
  /** True while no read that started later has already applied, and not invalidated. */
  mayApply: () => boolean;
  /** Records that this read's result is now what is on screen. */
  markApplied: () => void;
}

/** Orders the reads of one piece of state; one gate per screen that reloads it. */
export interface LatestGate {
  /** Starts a read. */
  start: () => LatestTicket;
  /** Makes every read already started unable to apply. */
  invalidate: () => void;
}

/**
 * A gate for a reload that replaces state wholesale — see the rule above. Use one
 * per component instance, and pair it with reads that queue in start order.
 */
export function createLatestGate(): LatestGate {
  let started = 0;
  let applied = 0;
  let floor = 0;
  return {
    start: () => {
      const ticket = ++started;
      return {
        mayApply: () => ticket > floor && ticket > applied,
        markApplied: () => {
          applied = ticket;
        },
      };
    },
    invalidate: () => {
      floor = started;
    },
  };
}

/**
 * Runs `read` and hands its result to `apply` if the gate allows it and
 * `stillWanted` agrees — e.g. the user it was read for is still the one shown.
 * A declined result does not count as applied, so it never blocks another read.
 * Returns whether it applied. A failed read throws, as it would without the gate.
 */
export async function runLatest<T>(
  gate: LatestGate,
  read: () => Promise<T>,
  apply: (value: T) => void,
  stillWanted: () => boolean = () => true,
): Promise<boolean> {
  const ticket = gate.start();
  const value = await read();
  if (!ticket.mayApply() || !stillWanted()) return false;
  ticket.markApplied();
  apply(value);
  return true;
}
