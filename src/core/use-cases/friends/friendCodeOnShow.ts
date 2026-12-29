/**
 * The friend codes a QR screen shows belong to the screen, not to one run of the code that draws
 * them. A code lives ten minutes on the server; while the person is with the screen it is replaced
 * before it has under `QR_RENEW_LEFT_MS` left (`renew`), so a code read off the screen always has
 * minutes to reach the server.
 *
 * A REPLACED CODE IS NOT CUT OFF. It is left to run out by itself: a phone that read it a second
 * before the change still gets its door read, its deposit and its accept. So the screen holds at
 * most two live codes — the one on show and the one before it — and both are its own:
 *   - the screen is left (`leave`): both withdrawn through their own account, waiting for that
 *     account's doors when its stack is being rebuilt;
 *   - the person asks for a new one (`newCode`): both withdrawn, then another minted;
 *   - one is used (`used`): the use closed it in its own commit; the other is withdrawn;
 *   - the code on show is taken off untouched (`rest`): left to run out, as at a renewal.
 * A reload under the open screen (the stack rebuilt, the device's serving flickering, the person
 * on "Scan a code" for a moment) shows the SAME code again while it has more than
 * `QR_RENEW_LEFT_MS` left (`show`); otherwise a new one.
 *
 * One per open screen. Its steps run one after another, so a re-run never mints a second code
 * beside the first; a screen left while a code was being minted withdraws it as it arrives.
 */
import { logger } from "@/infrastructure/logger";

/** A code on show is replaced once it has this long left, on the server's clock. */
export const QR_RENEW_LEFT_MS = 5 * 60 * 1000;

/** A code is never shown with less than this left: a failed renewal takes it off by then. */
export const QR_SHOW_FLOOR_MS = 2 * 60 * 1000;

/** A failed renewal is tried again this often while the code on show still stands. */
export const QR_RENEW_RETRY_MS = 20 * 1000;

/**
 * The longest server-named wait the screen waits out for a code. The router's mint budget
 * names under a minute; a longer one (a limit of another layer, or a mistake) is a failure,
 * not a screen counting down for minutes.
 */
export const QR_MINT_WAIT_MAX_MS = 2 * 60 * 1000;

/** A code as the holder needs it: its door, and the server's minute it runs out at. */
export interface ShownCode {
  door_id: string;
  valid_until_min: number;
}

/** The account's friend-code doors (`DoorKeeper`), as the holder reaches them. */
export interface FriendCodeDoors<C extends ShownCode> {
  mintQrDoor(): Promise<C>;
  /** The code while this device's pool holds it live; null once used, withdrawn or out of time. */
  heldQr(doorId: string): Promise<C | null>;
  withdrawQr(doorIds: readonly string[]): Promise<void>;
}

/** The account a step acts for, its doors, and the server's clock as this phone reads it. */
export interface CodeAccount<C extends ShownCode> {
  accountId: string;
  doors: FriendCodeDoors<C>;
  serverNowMs(): number;
}

/** Why the screen's codes stopped being its own (withdrawn) or left the screen (rested). */
export type CodeEnd = "left" | "new_code" | "used_other" | "rested";

/** How long `code` has left at `serverNowMs`. */
export function codeLeftMs(code: ShownCode, serverNowMs: number): number {
  return code.valid_until_min * 60_000 - serverNowMs;
}

/**
 * How long `code` has left, or why that cannot be told: a server clock that throws (measured more
 * than a day off) leaves no time to judge by, and the code is taken down rather than left on show.
 */
export function codeLeftOrFailure(
  code: ShownCode,
  serverNowMs: () => number,
): { leftMs: number } | { failure: unknown } {
  try {
    return { leftMs: codeLeftMs(code, serverNowMs()) };
  } catch (failure) {
    return { failure };
  }
}

/**
 * What the screen does with the code on show at one look (every second, on the server's clock):
 * `keep` it; `renew` it (the next code takes its place, the screen never leaving `ready`); `rest`
 * (taken off untouched, "Show my code"); `fail` (a renewal kept failing: taken off with the
 * mint's own text).
 */
export type CodeLook = "keep" | "renew" | "rest" | "fail";

/** The app's state as the screen reads it (React Native's `AppState`). */
export interface AppStatePort {
  current(): string;
  onChange(listener: (state: string) => void): () => void;
}

/**
 * A code minted for the screen, through the server's named waits.
 *
 * A mint the server refuses for now with a named wait (`waitOf` reads it from the refusal)
 * is a wait, not a failure: `onWait` is told when the next try is due, the wait is slept,
 * the app is waited for in front, and the mint is tried once more. Any other failure, or a
 * wait longer than `QR_MINT_WAIT_MAX_MS`, is thrown as before. Undefined once the screen's run is over (`over`): nothing more is
 * minted for a screen that was left.
 */
export async function mintThroughWaits<T>(run: {
  mint: () => Promise<T>;
  waitOf: (err: unknown) => number | null;
  onWait: (readyAtMs: number) => void;
  sleep: (ms: number) => Promise<void>;
  untilActive: () => Promise<void>;
  over: () => boolean;
  nowMs: () => number;
}): Promise<T | undefined> {
  for (;;) {
    try {
      return await run.mint();
    } catch (err) {
      const waitMs = run.waitOf(err);
      if (waitMs === null || waitMs > QR_MINT_WAIT_MAX_MS || run.over()) throw err;
      run.onWait(run.nowMs() + waitMs);
      await run.sleep(waitMs);
      if (run.over()) return undefined;
      await run.untilActive();
      if (run.over()) return undefined;
    }
  }
}

/**
 * Settles once the app is in front: nothing is minted while it is not (a code made in a pocket is
 * one more live code, and its mint would tell the server the phone was put away with the screen
 * open).
 */
export function untilActive(app: AppStatePort): Promise<void> {
  if (app.current() === "active") return Promise.resolve();
  return new Promise(resolve => {
    const off = app.onChange(state => {
      if (state !== "active") return;
      off();
      resolve();
    });
  });
}

export function lookAtCode(at: {
  leftMs: number;
  /** The person touched the screen while this code showed, or the app came back to the front. */
  withIt: boolean;
  /** The app is in front: nothing is minted or withdrawn in the background. */
  active: boolean;
  /** A renewal is on its way. */
  renewing: boolean;
  /**
   * The code is already off the screen while that renewal is on its way (back in front with too
   * little left: a spinner stands in its place). Absent: the code is on show.
   */
  hidden?: boolean;
  /** A renewal failed and may not be tried again before this (device clock). */
  retryAtMs: number;
  nowMs: number;
  /** The last renewal failed. */
  failing: boolean;
}): CodeLook {
  // MUTATION: looked at in the background — a code minted while the phone is in a pocket.
  if (!at.active || at.leftMs > QR_RENEW_LEFT_MS) return "keep";
  // Nothing dying is on show: the spinner waits for the new code or the mint's own failure.
  // MUTATION: the floor applied to a hidden code — the new code is thrown away as it arrives.
  if (at.renewing && at.hidden === true) return "keep";
  // Never a code with under the floor on show, a renewal on its way or not.
  // MUTATION: drawn to zero — a code a scan cannot reach in time stays on screen.
  // MUTATION: the floor waits for a renewal — a hung mint leaves a dying code on show.
  if (at.leftMs <= QR_SHOW_FLOOR_MS) return at.failing || at.renewing ? "fail" : "rest";
  if (at.renewing) return "keep";
  // MUTATION: renewed untouched — a phone left on a table mints a code every five minutes.
  if (!at.withIt) return "rest";
  if (at.nowMs < at.retryAtMs) return "keep";
  return "renew";
}

interface Held<C> {
  accountId: string;
  code: C;
}

export class FriendCodeOnShow<C extends ShownCode> {
  /** The code on show (or kept for a return to the screen). */
  private onShow: Held<C> | null = null;
  /** The codes before it, left to run out: still the screen's until then (withdrawn with it). */
  private before: Held<C>[] = [];
  private left = false;
  private steps: Promise<unknown> = Promise.resolve();

  /** The door ids of the screen's codes: what a use of any of them is looked for by. */
  doorIds(): string[] {
    return this.all().map(h => h.code.door_id);
  }

  /**
   * The code to show: the one held when it is this account's, its pool still holds it live and it
   * has more than `QR_RENEW_LEFT_MS` left; else a new one (the held one, if still live, is left to
   * run out). Null when the screen was left meanwhile.
   */
  show(account: CodeAccount<C>): Promise<{ code: C; reused: boolean } | null> {
    return this.step(async () => {
      if (this.left) return null;
      const held = this.onShow;
      if (held && held.accountId === account.accountId) {
        const live = await account.doors.heldQr(held.code.door_id);
        // MUTATION: shown again however little it has left — a code a scan cannot reach in time.
        if (live && codeLeftMs(live, account.serverNowMs()) > QR_RENEW_LEFT_MS) {
          logger.info("friend_qr.code_shown", { reused: true, renewed: false });
          return { code: live, reused: true };
        }
      } else if (held) {
        // Another account's code: it cannot be withdrawn through this one. It runs out by itself.
        logger.info("friend_qr.withdraw_skipped", { why: "other_account" });
        this.onShow = null;
      }
      this.stepAside(account.serverNowMs());
      return this.mint(account, false);
    });
  }

  /**
   * The code on show is near its end and the person was with it: the next one is minted and
   * takes its place; the old one is left to run out (never withdrawn here). Null when the screen
   * was left meanwhile. Throws what the mint threw: the old code stays on show.
   */
  renew(account: CodeAccount<C>): Promise<{ code: C; reused: boolean } | null> {
    return this.step(async () => {
      if (this.left) return null;
      const code = await account.doors.mintQrDoor();
      if (this.left) {
        await this.withdraw(account, [code.door_id], "left");
        return null;
      }
      // MUTATION: the old code withdrawn at the swap — a scan read a second earlier fails.
      this.stepAside(account.serverNowMs());
      this.onShow = { accountId: account.accountId, code };
      logger.info("friend_qr.code_shown", { reused: false, renewed: true });
      return { code, reused: false };
    });
  }

  /** The code on show is taken off the screen untouched: left to run out, never withdrawn. */
  rest(): Promise<void> {
    return this.step(async () => {
      if (!this.onShow) return;
      logger.info("friend_qr.code_ended", { why: "rested" });
      this.stepAside();
    });
  }

  /** "Show a new code": the screen's codes are withdrawn, then another minted. */
  newCode(account: CodeAccount<C>): Promise<{ code: C; reused: boolean } | null> {
    return this.step(async () => {
      if (this.left) return null;
      await this.withdrawAll(account, "new_code");
      return this.mint(account, false);
    });
  }

  /**
   * A code of the screen was used (`doorId`): the use closed it in its own commit; the screen's
   * other live code is withdrawn now, so nothing of the screen stays open after the friend is made.
   */
  used(account: CodeAccount<C>, doorId: string): Promise<void> {
    return this.step(async () => {
      const others = this.all().filter(h => h.code.door_id !== doorId);
      this.onShow = null;
      this.before = [];
      // MUTATION: only the used code closed — the other stays live after the friend is made.
      const mine = others.filter(h => h.accountId === account.accountId).map(h => h.code.door_id);
      if (mine.length > 0) await this.withdraw(account, mine, "used_other");
    });
  }

  /**
   * The screen is (open) again: a screen mounted anew with the same holder shows codes again. A
   * leave still queued withdraws what it held, before anything shown from here on.
   */
  open(): void {
    this.left = false;
  }

  /**
   * The screen is left: its codes are withdrawn through their own account, as `accountOf`
   * answers it once that account's doors can be reached (its stack rebuilt, its relations wired).
   * Never dropped while the account may still come back. Null only when that account can no
   * longer withdraw anything (another account signed in): said, and the codes run out by
   * themselves within minutes.
   */
  leave(accountOf: (accountId: string) => Promise<CodeAccount<C> | null>): Promise<void> {
    this.left = true;
    return this.step(async () => {
      const held = this.all();
      this.onShow = null;
      this.before = [];
      if (held.length === 0) return;
      const accountId = held[0].accountId;
      // MUTATION: the account present at the leave taken as it is — a stack still wiring its
      //   relations skips the withdrawal and the codes stay live.
      const account = await accountOf(accountId);
      if (!account || account.accountId !== accountId) {
        logger.info("friend_qr.withdraw_skipped", { why: "no_account" });
        return;
      }
      await this.withdraw(
        account,
        held.filter(h => h.accountId === accountId).map(h => h.code.door_id),
        "left",
      );
    });
  }

  /** The screen's codes: the one on show first, then those before it. */
  private all(): Held<C>[] {
    return this.onShow ? [this.onShow, ...this.before] : [...this.before];
  }

  /**
   * The code on show joins the ones before it, kept until each runs out: a second renewal inside
   * one code's life still leaves the oldest the screen's, so a leave or a use withdraws it too.
   */
  private stepAside(serverNowMs?: number): void {
    if (this.onShow) this.before.push(this.onShow);
    this.onShow = null;
    // MUTATION: only the latest kept — after two renewals the oldest stays live past a leave.
    if (serverNowMs !== undefined) {
      this.before = this.before.filter(h => codeLeftMs(h.code, serverNowMs) > 0);
    }
  }

  private async mint(
    account: CodeAccount<C>,
    renewed: boolean,
  ): Promise<{ code: C; reused: boolean } | null> {
    const code = await account.doors.mintQrDoor();
    if (this.left) {
      // Left while it was being minted: nobody will see it. Withdrawn through the account that
      // minted it, which is wired (it just minted).
      await this.withdraw(account, [code.door_id], "left");
      return null;
    }
    this.onShow = { accountId: account.accountId, code };
    logger.info("friend_qr.code_shown", { reused: false, renewed });
    return { code, reused: false };
  }

  private async withdrawAll(account: CodeAccount<C>, why: CodeEnd): Promise<void> {
    const held = this.all();
    this.onShow = null;
    this.before = [];
    if (held.some(h => h.accountId !== account.accountId)) {
      logger.info("friend_qr.withdraw_skipped", { why: "other_account" });
    }
    const mine = held.filter(h => h.accountId === account.accountId).map(h => h.code.door_id);
    // MUTATION: only the code on show withdrawn — the one before stays live after a new code.
    if (mine.length > 0) await this.withdraw(account, mine, why);
  }

  /** Said on every end, landed or not; a withdrawal that fails is said by name. */
  private async withdraw(account: CodeAccount<C>, doorIds: string[], why: CodeEnd): Promise<void> {
    logger.info("friend_qr.code_ended", { why });
    try {
      await account.doors.withdrawQr(doorIds);
    } catch (err) {
      logger.error("friend_qr.withdraw_failed", err, { why });
    }
  }

  private step<T>(work: () => Promise<T>): Promise<T> {
    const next = this.steps.then(work, work);
    this.steps = next.catch(() => undefined);
    return next;
  }
}
