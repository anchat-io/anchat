/**
 * One send step at a time per peer device, from its load to its anchor.
 *
 * `RatchetSessionStore` tolerates ONE send between a session's commit and its anchor raise: a
 * process killed in that window leaves the row one send ahead of the Keychain mark, and the
 * next load takes the row's number (`MAX_UNANCHORED_SENDS`). Anything further ahead is read as
 * a save path that stopped raising the mark, and the session is refused — for good.
 *
 * That bound holds only if no second send step of the SAME session starts before the first's
 * raise has landed. Two ways to break it:
 *
 *   - two seals in ONE transaction (the delivery write turn; seen in device logs, a
 *     new friendship's burst of first sends to one device): the second loads the first's
 *     uncommitted step, the third finds the row two sends past a mark that cannot move before
 *     the commit and is refused ("has sent 7 messages but the anchor stands at 5"); and the
 *     commit keeps the row two or more sends ahead, so a kill before the raises land leaves a
 *     session refused for ever;
 *   - two paths (a deposit seal and a profile mail, a confirm, a call frame, an archive share):
 *     one commits n+1, the other loads n+1 and commits n+2 before the first raise lands — the
 *     same committed gap of two.
 *
 * EVERY SEND STEP of a stored session therefore runs its load, its seal, its commit and its
 * raise inside `inSessionSendLanes`, keyed on the peer DEVICES it may step (a send picks the
 * device's active session inside the step, so the device is what is known before it). Rules:
 *
 *   - Entered OUTSIDE any transaction, and never while waiting for anything a lane holder may
 *     wait for (a delivery turn slot: `DepositScheduler` queues its own copies per device before
 *     the slot and takes this lane inside it). A step waits only for a raise that follows a
 *     commit already made, which needs neither the database nor a lane.
 *   - NOT RE-ENTRANT. A holder never enters a lane again (directly or through another path that
 *     takes one): the inner entry would wait for the outer one, which waits for it. A path that
 *     reaches a step already inside its caller's lanes is handed the caller's lanes (see
 *     `answerArchiveWants`' `inSendLanes`, `heldSendLanes`).
 *   - All of a step's devices at once, in ONE sorted order: two steps over {A, B} can never hold
 *     A and B crosswise.
 *
 * PER ACCOUNT: the lanes are keyed on this account (its user id) as well as the peer device. The
 * anchors are the account's (`sendHighwater`, per root); after an account switch a step the old
 * stack still runs guards nothing of the new account's sessions and holds none of its sends.
 *
 * In memory, per process — which is the whole of what it must cover: a raise that has not landed
 * belongs to this process, and a restart starts with none outstanding.
 */

export interface SendLaneDevice {
  userId: string;
  deviceId: string;
}

/**
 * Lanes by key: a holder of a key runs alone among the holders of that key, in arrival order.
 * Several keys are taken one at a time, in sorted order, and held together.
 */
export class KeyedLanes {
  private readonly tails = new Map<string, Promise<void>>();

  /** Wait for the lane of `key`, and hold it until `released` settles. */
  private enter(key: string, released: Promise<void>): Promise<void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    // `previous` only ever resolves (each link is a `released`), so the chain never breaks.
    const tail = previous.then(() => released);
    this.tails.set(key, tail);
    // The last in line leaves no entry behind.
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return previous;
  }

  /** Run `work` holding every lane of `keys`; released when it ends, thrown or not. */
  async run<T>(keys: Iterable<string>, work: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(keys)].sort();
    let release!: () => void;
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    try {
      // One at a time, in the sorted order: a lane is waited for only while holding the lanes
      // sorted before it, never one after it — no two holders can wait on each other.
      for (const key of sorted) await this.enter(key, released);
      return await work();
    } finally {
      release();
    }
  }
}

const sessionLanes = new KeyedLanes();

/** The lane key of a peer device, for this account. */
export function sendLaneKey(account: string, device: SendLaneDevice): string {
  return `${account}\u0000${device.userId}\u0000${device.deviceId}`;
}

/**
 * Run `work` — a send step's load, seal, commit and anchor raise — once every earlier step of
 * `account` entered for any of `devices` has finished, holding all of them until it ends (thrown
 * or not). Steps for other devices are not held. No devices: `work` runs at once.
 */
export function inSessionSendLanes<T>(
  account: string,
  devices: Iterable<SendLaneDevice>,
  work: () => Promise<T>,
): Promise<T> {
  return sessionLanes.run(
    [...devices].map(d => sendLaneKey(account, d)),
    work,
  );
}

/** One device's lane — `inSessionSendLanes` with one device. */
export function inSessionSendLane<T>(
  account: string,
  peerUserId: string,
  peerDeviceId: string,
  work: () => Promise<T>,
): Promise<T> {
  return inSessionSendLanes(account, [{ userId: peerUserId, deviceId: peerDeviceId }], work);
}

/** A caller that already holds the lanes a nested step would take (never re-entered). */
export const heldSendLanes = <T>(_devices: Iterable<SendLaneDevice>, work: () => Promise<T>) =>
  work();
