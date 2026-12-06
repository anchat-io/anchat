/**
 * Which accounts have a CallManager init in flight.
 *
 * GlobalCallOverlay used to keep one boolean. After an account switch the old
 * account's init was still running when the new account began serving, the
 * boolean refused the new account's init, and when the old one was cut short
 * nothing started the new one: no CallManager for the account in front of the
 * user. The gate is per account, an init ends only its own entry, and an init
 * the gate refused is remembered, so the run that was refused is not lost.
 */
export class AccountInitGate {
  private readonly inFlight = new Set<string>();
  private readonly rerunWanted = new Set<string>();

  /**
   * True if this account's init may start now. False if it already runs; the
   * refusal is remembered (`end` says so), because the effect that asked will
   * not ask again until its dependencies change.
   */
  begin(userId: string): boolean {
    if (this.inFlight.has(userId)) {
      this.rerunWanted.add(userId);
      return false;
    }
    this.inFlight.add(userId);
    return true;
  }

  /**
   * Ends `userId`'s entry only: another account's init in flight is not
   * touched. Returns whether a run was refused while this one was in flight.
   */
  end(userId: string): boolean {
    this.inFlight.delete(userId);
    return this.rerunWanted.delete(userId);
  }
}

/**
 * After an init for `initUserId` was cut short: whether to start it again. Only
 * when a run for that account was refused meanwhile (`rerunWanted`: the account
 * signed out and in, or its serving flickered, while the init was in flight)
 * and it is the account serving NOW. A cut with nothing wanted behind it is the
 * account's teardown or a switch: another account's own effect starts its init,
 * and an account being erased gets no manager.
 */
export function shouldRetryCutShortInit(
  initUserId: string,
  now: { userId: string | null; deviceServing: boolean; rerunWanted: boolean },
): boolean {
  return now.rerunWanted && now.deviceServing && now.userId === initUserId;
}

/**
 * Whether an init that has awaited is still the one that should wire: the
 * manager it brought up is still the seated one, the account is still serving,
 * and the owner of the wiring is still mounted. After any await in front of the
 * wiring this is asked again, because a slow init can resume after a newer run
 * has wired, and wiring then would take that run's listeners off and put them
 * on a manager that was cleaned.
 */
export function initStillWanted(args: {
  userId: string;
  manager: unknown;
  seated: unknown;
  serving: { userId: string | null; deviceServing: boolean };
  wiringDisposed: boolean;
}): boolean {
  return (
    args.seated === args.manager &&
    args.serving.deviceServing &&
    args.serving.userId === args.userId &&
    !args.wiringDisposed
  );
}
