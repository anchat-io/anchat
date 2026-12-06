/**
 * The one-time prekey pool, looked at while the app runs.
 *
 * The boot pass (`ensureDeviceIdentity`) looks once per launch. A pool is drained
 * by other people's fetches, at any hour, and a fetch that no handshake follows
 * is invisible to this phone — so a look at launch alone leaves a device that
 * stays open, or is brought back to the foreground, serving a pool nobody has
 * checked for days. This keeper repeats the same look
 * (`replenishOneTimePrekeys`, the server's count decides) when something can
 * have changed it, and only then:
 *
 *   connect       the transport (re)connected and this device acts for its
 *                 account: whatever was spent while it was away is counted now.
 *   foreground    the app came back; the connection may never have dropped.
 *   consumed      a handshake destroyed a private half
 *                 (`ONE_TIME_PREKEY_CONSUMED`): the pool is one shallower than
 *                 it was, and a burst of first contacts is how it runs out.
 *   woken         the SERVER says so: a fetch left this device's pool below its
 *                 low-water mark (`prekeys.low`, serverless prekeys-fetch). Every
 *                 event above is an event of a running app, and a pool drained
 *                 by other people's fetches while the app was closed waited for
 *                 the next launch; the server knows the moment it happens. It
 *                 arrives as the live frame (`wake`), as the Android push for an
 *                 app whose JS runs (`pushed`), and — with no JS running — as the
 *                 headless task, which asks for ONE look and waits for its
 *                 answer (`lookNow`, runHeadlessPrekeyLook).
 *
 * There is no timer: every look is the answer to an event. One look at a time;
 * a kick that arrives during one is answered by a look that starts after it, so
 * it counts what the first one queued. A look that could not ask the server is
 * said (`opk.keeper_failed` / `opk.server_count_unknown`) and the next event
 * asks again.
 */

import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import type { ReplenishOneTimePrekeysResult } from "@/core/use-cases/deviceIdentity/replenishOneTimePrekeys";

type OneTimePrekeyLook = "connect" | "foreground" | "consumed" | "admitted" | "woken";

/**
 * What one look came to — told apart, because a headless run reports it and a
 * device test reads it: a look that did not run is not a pool that was full.
 */
export type OneTimePrekeyLookOutcome =
  /** The stack was closing: no look was made. */
  | { kind: "stopped" }
  /** The look was not made, and why (also logged `opk.keeper_skipped`). */
  | { kind: "skipped"; reason: "not_acting" | "no_identity" }
  /** The server was asked (or could not be: `result.server`), and this is what it said. */
  | { kind: "looked"; result: ReplenishOneTimePrekeysResult };

/**
 * The live frame the server publishes on the account topic when a fetch leaves
 * one of a device's pools low (serverless/oramahost/prekeywake.go,
 * `PrekeysLowEvent`): `{ type, device_id }`, ephemeral — it asks for a look and
 * changes nothing by itself. The same wake also goes out as a push, and the push
 * is what reaches a phone whose app is not running: on Android it carries the
 * account and the device and is answered by the app's JS (`pushed`) or, with none
 * running, by the headless task `AnchatPrekeysLow` (runHeadlessPrekeyLook); on
 * iOS it gives the process time and the connect or this frame is what looks.
 */
export const PREKEYS_LOW_WAKE = "prekeys.low";

/** Who this device is. Null before it is provisioned. */
interface OneTimePrekeyIdentity {
  userId: string;
  deviceId: string;
}

interface OneTimePrekeyKeeperDeps {
  identity: () => Promise<OneTimePrekeyIdentity | null>;
  /**
   * Whether this device acts for its account right now: a member of its roster
   * with its session bound (`membership.isMember()`). A pending, removed or
   * unbound device would only be refused, and its pool is not served.
   */
  acts: () => boolean;
  /** Draw and queue what the pool needs; reports what it saw. */
  replenish: (identity: OneTimePrekeyIdentity) => Promise<ReplenishOneTimePrekeysResult>;
  /**
   * Starts a job the stack owns and waits for at shutdown (`InfraLifetime.run`):
   * a look runs against the database and the transport, which close under it.
   * A failure comes back to `onFailure`, apart from the stop of the stack.
   */
  run: (label: string, work: () => Promise<unknown>, onFailure: (err: unknown) => void) => void;
  /** Whether the stack is still running: a closed one starts nothing. */
  isRunning: () => boolean;
}

export class OneTimePrekeyKeeper {
  private running = false;
  private again: OneTimePrekeyLook | null = null;
  /** `lookNow` calls waiting for the look in progress to end. */
  private idle: Array<() => void> = [];

  constructor(private readonly deps: OneTimePrekeyKeeperDeps) {}

  /**
   * The server woke a device of this account for a low pool. The wake names the
   * device it is for and the account's other devices receive it too: this one
   * looks only when it is named. Resolved here, before a look is queued — a look
   * queued for a wake that is not ours would take the place of a real one waiting
   * behind the look in progress.
   */
  wake(named: unknown): void {
    this.wakeFor(named, null);
  }

  /**
   * The same wake as it arrives by push while the app's JS runs (Android): it
   * names the account as well as the device, and an account that is not this
   * one's is not answered.
   */
  pushed(wake: { userId: unknown; deviceId: unknown }): void {
    this.wakeFor(wake.deviceId, wake.userId);
  }

  private wakeFor(named: unknown, account: unknown): void {
    if (!this.deps.isRunning()) return;
    this.deps.run(
      "opk.wake",
      async () => {
        const me = await this.deps.identity();
        if (!me) {
          logger.info("opk.keeper_skipped", { why: "woken", reason: "no identity" });
          return;
        }
        if (account !== null && account !== me.userId) {
          logger.info("opk.keeper_skipped", {
            why: "woken",
            reason: "the wake names another account",
          });
          return;
        }
        if (named !== me.deviceId) {
          logger.info("opk.keeper_skipped", {
            why: "woken",
            reason: "the wake names another device of this account",
          });
          return;
        }
        this.kick("woken");
      },
      err => logStepFailure("opk.keeper_failed", err, { why: "woken" }),
    );
  }

  /** Something that can have changed the pool happened: look at it. */
  kick(why: OneTimePrekeyLook): void {
    if (!this.deps.isRunning()) return;
    if (this.running) {
      this.again = why;
      return;
    }
    this.running = true;
    this.deps.run(
      "opk.keeper",
      async () => {
        try {
          await this.look(why);
        } finally {
          this.finish();
        }
      },
      err => logStepFailure("opk.keeper_failed", err, { why }),
    );
  }

  /**
   * One look, and its answer — for the one caller that has to wait for it: the
   * headless task, which tears the stack down when it returns (a kick answers
   * nobody). It takes its turn like every look: behind the one in progress, with
   * the kicks that arrive during it answered by a look after it. A failure
   * rejects, to the caller that is waiting; nothing is reported twice.
   */
  async lookNow(why: OneTimePrekeyLook): Promise<OneTimePrekeyLookOutcome> {
    for (;;) {
      if (!this.deps.isRunning()) return { kind: "stopped" };
      if (!this.running) break;
      await new Promise<void>(resolve => this.idle.push(resolve));
    }
    this.running = true;
    try {
      return await this.look(why);
    } finally {
      this.finish();
    }
  }

  /** The look ended: the next one, if a kick arrived during it, and whoever waited for its turn. */
  private finish(): void {
    this.running = false;
    const next = this.again;
    this.again = null;
    const waiting = this.idle.splice(0);
    for (const resume of waiting) resume();
    if (next) this.kick(next);
  }

  private async look(why: OneTimePrekeyLook): Promise<OneTimePrekeyLookOutcome> {
    const { deps } = this;
    // Said, not skipped: a look that never ran is a pool nobody counted.
    if (!deps.acts()) {
      logger.info("opk.keeper_skipped", { why, reason: "device does not act for its account" });
      return { kind: "skipped", reason: "not_acting" };
    }
    const me = await deps.identity();
    if (!me) {
      logger.info("opk.keeper_skipped", { why, reason: "no identity" });
      return { kind: "skipped", reason: "no_identity" };
    }
    logger.info("opk.keeper_look", { why, deviceId: me.deviceId });
    return { kind: "looked", result: await deps.replenish(me) };
  }
}
