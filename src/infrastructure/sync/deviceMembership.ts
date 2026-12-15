/**
 * Does this device act for its account — and tell me the moment it starts.
 *
 * Two facts, both needed. The device is a MEMBER of its account's roster, by
 * its own copy of the roster; and its session is BOUND to it on the server
 * (DeviceSessionBinder), without which the router takes nothing else from a
 * listed device (DEVICE_UNBOUND). A new phone is listed the moment its roster
 * entry commits and bound a round trip later: work started in between was
 * refused, every call of it.
 *
 * Everything the stack does in the background FOR THE ACCOUNT asks this
 * first: a pending, denied, removed or unbound device would only be refused.
 * Some of that work runs on connect — the reconcile, the presence seed, what
 * is owed to this device — so a device that starts acting WHILE connected
 * must be told, or it waits for the next reconnect. Only the false → true
 * transition of the two together is news: a re-read that finds the device
 * still acting announces nothing.
 *
 * A PUSH WAKE HOLDS THE NEWS. A killed app's wake builds the stack to
 * pull its mailbox and post, and everything that starts on the admission (the
 * serving run, the reconciles, the profile and prekey looks, the retries) ran
 * on the same socket and the same write lane as that pull: 8.6-12.5 s to the
 * notification on the Seeker. While a hold stands the two facts are kept as
 * ever (`isMember` answers them), and the announcement waits: released once,
 * when the last hold is let go, if the device acts then. Nothing is lost: a
 * listener added during the hold hears that release like any other.
 */
/**
 * The stack's announcement that this device starts to act for its account: emitted on the
 * account's emitter at each false → true transition (`onAdmitted`), so a screen that asked an
 * account read while the answer was "not yet" (a tier, before the session was bound) asks
 * again then. Not `DEVICE_SESSION_BOUND`: bound is not a member.
 */
export const DEVICE_ACTING = "device_acting";

interface DeviceMembership {
  isMember(): boolean;
  /** Whether the server has this session bound to this device, whatever the roster says. */
  isSessionBound(): boolean;
  /** The device's standing on its own roster: a member, or not. */
  set(member: boolean): void;
  /** Whether the server has this session bound to this device. */
  setSessionBound(bound: boolean): void;
  /** Called on each false → true transition; returns the unsubscribe. */
  onAdmitted(listener: () => void): () => void;
  /**
   * Hold the announcement (a push wake): a transition made while held is announced
   * when the hold is released, if the device still acts then. Returns the release (idempotent).
   */
  holdAdmissions(): () => void;
  /**
   * The device acts for its account AND no hold stands: what a connect or a binding
   * starts for the account asks this, so it waits for the release like the announcement does
   * (the release announces, and the admission's listeners run it then).
   */
  acting(): boolean;
  /**
   * Run `work` now when no hold stands, else once the last hold is released, whatever the
   * device's standing then (the work judges that itself). For what a binding starts beside the
   * announcement (the outbox's release, the ends of removed sessions).
   */
  afterHold(work: () => void): void;
}

export function makeDeviceMembership(): DeviceMembership {
  let member = false;
  let bound = false;
  let holds = 0;
  /** A transition made while held, not announced yet. */
  let owed = false;
  const listeners = new Set<() => void>();
  const afterRelease: Array<() => void> = [];
  const announce = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const update = (next: () => void): void => {
    const was = member && bound;
    next();
    if (!(member && bound)) {
      // A transition held and undone before the release is no news.
      owed = false;
      return;
    }
    if (was) return;
    // MUTATION: announced through the hold — the serving run, the reconciles and the looks start
    //   beside a push wake's pull and take its socket and its write lane.
    if (holds > 0) owed = true;
    else announce();
  };
  return {
    isMember: () => member && bound,
    isSessionBound: () => bound,
    set(next) {
      update(() => {
        member = next;
      });
    },
    setSessionBound(next) {
      update(() => {
        bound = next;
      });
    },
    onAdmitted(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    holdAdmissions() {
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        // MUTATION: the held transition dropped — a device admitted during a wake never starts
        //   serving its account in that process.
        if (holds > 0) return;
        if (owed && member && bound) {
          owed = false;
          announce();
        }
        for (const work of afterRelease.splice(0)) work();
      };
    },
    acting: () => member && bound && holds === 0,
    afterHold(work) {
      if (holds === 0) work();
      // MUTATION: run through the hold — the binding's own work takes the wake's socket and lane.
      else afterRelease.push(work);
    },
  };
}
