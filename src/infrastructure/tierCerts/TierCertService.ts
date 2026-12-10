/**
 * The device's tier certificates.
 *
 * WHAT IT IS FOR. A private group has no server row, so no server refuses a sixth
 * member of a Free owner's group. The rule is a chain rule every member checks
 * (`groupRules.ts`, T-CAP / T-ADMIN / T-OWNER / T-FEATURE) and each needs a
 * certificate: the namespace's signed word that an account held a plan for a week
 * (`tierCert.ts`). This service is the one holder of them on the phone:
 *
 *   - the account's OWN certificate, fetched through `tier.cert-issue`;
 *   - certificates of OTHERS that reached the device (`remember`), verified first;
 *   - `certsFor`, the API the authors of links use to attach what a rule needs.
 *
 * THE FETCH IS AN ONLINE CALL, NOT AN OUTBOX WRITE, for the reason a store
 * purchase's begin call is (the store channel's server calls): it is a READ. It changes no state of the
 * account on the server, there is nothing to make durable or to retry in order,
 * and no idempotency key means anything. A certificate asked for while offline is
 * simply not there yet: what needs it says so by name, and the next trigger asks
 * again. Never queue it in the outbox.
 *
 * RENEWAL (as built). The certificate lives exactly 7 days. It is asked for
 *   (1) when this device holds none valid, (2) when less than 2 days of validity
 *   remain (`renewIfDue`, called at start and by whoever wakes the app: foreground,
 *   a group flow that needs it), and (3) at once on a tier change: the apply
 *   handlers of `subscription.*` and `user.tier_changed` (an OWN tier) both emit
 *   `subscription_changed`, which `start()` listens to, so a downgrade replaces the
 *   Premium certificate within seconds instead of waiting out its week. No timer:
 *   a failed fetch is logged and the next trigger asks again (no retry loop, no
 *   silent fallback).
 *
 * ABSENT IS NOT FREE (architecture: two facts never share one representation).
 * `ownTier()` is `null` when no valid certificate is held, never "FREE". A
 * certificate of tier FREE is a fact; a missing one is the lack of a fact. Every
 * answer keeps them apart (`certsFor`: `absent`; the gates: `unproven`).
 *
 * FAILS CLOSED. The public key is the build's pin (`tierKeyPin.ts`). With none
 * pinned (the config overlay's `keys/tierKeys.json` is `{}` until the owner runs `pnpm
 * tier-keys`) nothing verifies: `ensureOwnCert`, `remember` and `certsFor` throw
 * `TierKeyError` (`TIER_KEY_NOT_PINNED`), a named error and never a pass.
 */

import {
  decodeTierCertB64,
  encodeTierCertB64,
  verifyTierCert,
  type CertTier,
  type TierCert,
} from "@/data/crypto/v2/tierCert";
import type { TierCertRepository, TierCertRow } from "@/data/repositories/TierCertRepository";
import { parseStrictTime } from "@/data/crypto/v2/strictTime";
import { logger } from "@/infrastructure/logger";
import type { JobScope } from "@/infrastructure/infraLifetime";

/** The op of S2's `tier-cert-issue`: request `{}`, answer `{ cert, valid_until }`. */
export const TIER_CERT_ISSUE_OP = "tier.cert-issue";

/** A certificate with less validity left than this is renewed. */
export const TIER_CERT_RENEW_BELOW_MS = 2 * 24 * 3600 * 1000;

/**
 * How far ahead of this phone's clock a freshly issued certificate may begin and
 * still be accepted. The server stamps `valid_from` with ITS clock; a phone a few
 * seconds behind would otherwise refuse every certificate it asks for. Past this
 * the clock is wrong, and saying so by name beats a certificate nobody can use.
 */
export const TIER_CERT_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * The time a certificate that just reached this phone is judged at: its own start
 * when that is ahead of `nowMs` by no more than `TIER_CERT_CLOCK_SKEW_MS` (a phone
 * slightly behind the server), else `nowMs`. The one rule for a certificate on
 * arrival, our own (`fetchOwn`) and another account's (`remember`) alike. Never
 * for a link's time: `certsFor` and the chain judge at the link's `createdAt`.
 * An unparsable `valid_from` falls back to `nowMs`, where the verifier refuses it.
 */
function receivedAt(cert: TierCert, nowMs: number): number {
  let from: number;
  try {
    from = parseStrictTime(cert.validFrom, "valid_from");
  } catch {
    return nowMs;
  }
  return from > nowMs && from - nowMs <= TIER_CERT_CLOCK_SKEW_MS ? from : nowMs;
}

type TierCertRefusal =
  /** The answer is not `{ cert, valid_until }` of one certificate. */
  | "TIER_CERT_ANSWER_MALFORMED"
  /** The server issued a certificate for another account. */
  | "TIER_CERT_NOT_OURS"
  /** The certificate does not verify (reason in the detail). */
  | "TIER_CERT_REFUSED";

export class TierCertError extends Error {
  constructor(
    readonly code: TierCertRefusal,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "TierCertError";
  }
}

interface TierCertRpc {
  invoke<Req, Res>(op: string, payload: Req): Promise<Res>;
}

interface TierCertEmitter {
  on<P>(topic: string, handler: (payload: P) => void): () => void;
}

export interface TierCertDeps {
  rpc: TierCertRpc;
  repo: Pick<TierCertRepository, "get" | "put">;
  /** The signed-in account, or null (nothing is asked for nobody). */
  selfUserId: () => string | null;
  /** The build's pinned namespace key; throws `TierKeyError` when none (see `tierKeyPin.ts`). */
  tierKey: () => Uint8Array;
  now: () => number;
  emitter?: TierCertEmitter;
  /**
   * The stack's jobs: a renewal started by an event or by `start` writes a certificate row,
   * and shutdown waits for it before it closes the database. Never a bare promise.
   */
  jobs: JobScope;
}

/** What `certsFor` found: the certificates that hold, and the accounts that have none. */
export interface CertsFound {
  /** Verified under the pinned key and valid at the time asked, in the order of `userIds`. */
  certs: TierCert[];
  /** Accounts with no certificate valid at that time. NOT Free: unknown. */
  absent: string[];
}

export class TierCertService {
  private inflight: Promise<TierCert> | null = null;

  constructor(private readonly deps: TierCertDeps) {}

  /**
   * Start listening: the first renewal check now, and a forced one whenever the
   * account's OWN tier changes. Returns the disposer.
   */
  start(): () => void {
    const off = this.deps.emitter?.on<{ userId?: string } | undefined>(
      "subscription_changed",
      payload => {
        // A coalesced flush carries no payload ("these topics changed"): ask anyway.
        const who = payload?.userId;
        if (who !== undefined && who !== this.deps.selfUserId()) return;
        this.deps.jobs.run(
          "tier_cert.renew_on_tier_change",
          () => this.ensureOwnCert({ force: true }),
          err => logger.error("tier_cert.renew_on_tier_change_failed", err),
        );
      },
    );
    this.renewInBackground();
    return () => off?.();
  }

  /** The renewal check as a job of the stack (the foreground and `start` ask it this way). */
  renewInBackground(): void {
    this.deps.jobs.run(
      "tier_cert.renew",
      () => this.renewIfDue(),
      err => logger.error("tier_cert.renew_failed", err),
    );
  }

  /** The own certificate valid now, or null when this device holds none. Never throws on absence. */
  async ownCert(): Promise<TierCert | null> {
    const self = this.deps.selfUserId();
    if (!self) return null;
    return this.readValid(self, this.deps.now());
  }

  /** The own tier by certificate, or null: unknown, which is never FREE. */
  async ownTier(): Promise<CertTier | null> {
    return (await this.ownCert())?.tier ?? null;
  }

  /** Ask for a certificate when none is held or less than 2 days remain. */
  async renewIfDue(): Promise<void> {
    await this.ensureOwnCert();
  }

  /**
   * The own certificate, fetched when needed (none valid, under 2 days left, or
   * `force`: the tier moved). Single flight; a forced call that arrives while a
   * fetch is in the air asks again after it, since that fetch may predate the change.
   */
  async ensureOwnCert(opts: { force?: boolean } = {}): Promise<TierCert> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("tier certificate asked for with no account signed in");
    if (this.inflight) {
      const running = this.inflight;
      if (!opts.force) return running;
      await running.catch(() => undefined);
      return this.ensureOwnCert(opts);
    }
    if (!opts.force) {
      const held = await this.readValid(self, this.deps.now());
      if (held && Date.parse(held.validUntil) - this.deps.now() >= TIER_CERT_RENEW_BELOW_MS) {
        return held;
      }
    }
    const run = this.fetchOwn(self).finally(() => {
      this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  private async fetchOwn(self: string): Promise<TierCert> {
    // Before any call: a build with no pin could never accept the answer.
    const key = this.deps.tierKey();
    const res = await this.deps.rpc.invoke<
      Record<string, never>,
      { cert?: unknown; valid_until?: unknown }
    >(TIER_CERT_ISSUE_OP, {});
    if (typeof res?.cert !== "string" || typeof res.valid_until !== "string") {
      throw new TierCertError("TIER_CERT_ANSWER_MALFORMED", "no cert or valid_until");
    }
    let cert: TierCert;
    try {
      cert = decodeTierCertB64(res.cert);
    } catch (err) {
      throw new TierCertError("TIER_CERT_ANSWER_MALFORMED", (err as Error).message);
    }
    if (cert.validUntil !== res.valid_until) {
      throw new TierCertError(
        "TIER_CERT_ANSWER_MALFORMED",
        "valid_until differs from the certificate",
      );
    }
    if (cert.userId !== self) throw new TierCertError("TIER_CERT_NOT_OURS");
    const verdict = verifyTierCert(cert, key, receivedAt(cert, this.deps.now()));
    if (!verdict.ok) throw new TierCertError("TIER_CERT_REFUSED", verdict.reason);
    await this.deps.repo.put(rowOf(cert));
    logger.info("tier_cert.fetched", { tier: cert.tier });
    return cert;
  }

  /**
   * Keep a certificate of another account that reached this device (carried in a
   * link, or by a door's profile). Verified first: nothing unproven is stored.
   * Returns whether it was valid (kept, or held back until its start behind one
   * valid now: see `keep`); a certificate that does not verify is
   * ignored by name in the log and never throws (a stranger's bytes are not an
   * error of ours). A missing pin does throw: that is the build's defect.
   */
  async remember(cert: TierCert): Promise<boolean> {
    const key = this.deps.tierKey();
    const now = this.deps.now();
    const verdict = verifyTierCert(cert, key, receivedAt(cert, now));
    if (!verdict.ok) {
      logger.warn("tier_cert.remember_refused", { reason: verdict.reason });
      return false;
    }
    await this.keep(cert, now, key);
    return true;
  }

  /**
   * Store a verified certificate, unless it has not started yet at `nowMs` (it came
   * within the skew) and the one held for its account is valid at `nowMs`. The
   * table keeps one row per account and every reader judges at its own time, so
   * the longer-lived renewal would otherwise read as no certificate at all until
   * its start. The next delivery brings it again once it has started.
   */
  private async keep(cert: TierCert, nowMs: number, key: Uint8Array): Promise<void> {
    if (receivedAt(cert, nowMs) > nowMs && (await this.readValid(cert.userId, nowMs, key))) {
      logger.info("tier_cert.kept_current_until_start", {});
      return;
    }
    await this.deps.repo.put(rowOf(cert));
  }

  /**
   * THE API THE LINK AUTHORS USE (via C1's `judgeLink` context): the
   * certificates of `userIds` that hold at `atMs`, the `createdAt` of the link
   * about to be signed. Each is re-verified under the pinned key at that time, so
   * a stored row is never trusted by being stored. `atMs` is NEVER the reader's
   * clock by default: pass the link's own time.
   *
   * What each rule asks (judged by `groupRules.ts`):
   *   - T-CAP: the OWNER's, when the seats after (invite) or the accepted members
   *     after (accept) pass five;
   *   - T-ADMIN / T-OWNER: the TARGET's, on `role` / `owner`;
   *   - T-FEATURE: the AUTHOR's, when screenshot block is turned on or a
   *     background is set;
   *   - succession / delete: every accepted admin ahead of the successor.
   * Ask only for what a rule asks: `tierCerts` is one per user and at most
   * `GROUP_MAX_MEMBERS + 2`. An account that has no certificate valid at `atMs` is in
   * `absent` (unknown, not Free): the author's gate (`gates.ts`) refuses, by the
   * same rule the chain would, before anything is signed.
   *
   * Throws `TierKeyError` (`TIER_KEY_NOT_PINNED`) when the build pins no key: with
   * none, no certificate exists to attach and the answer must be a named error,
   * not an empty list that reads as "nothing needed".
   *
   * Pair with `notBeforeOf(certs)`: a link must be created at or after every
   * attached certificate's start.
   */
  async certsFor(userIds: readonly string[], atMs: number): Promise<CertsFound> {
    const key = this.deps.tierKey();
    const certs: TierCert[] = [];
    const absent: string[] = [];
    for (const id of new Set(userIds)) {
      const cert = await this.readValid(id, atMs, key);
      if (cert) certs.push(cert);
      else absent.push(id);
    }
    return { certs, absent };
  }

  private async readValid(
    userId: string,
    atMs: number,
    key: Uint8Array = this.deps.tierKey(),
  ): Promise<TierCert | null> {
    const row = await this.deps.repo.get(userId);
    if (!row) return null;
    // A held row that no longer decodes or is for another account is the device's
    // own defect: said, never skipped as if absent.
    const cert = decodeTierCertB64(row.blob);
    if (cert.userId !== userId) {
      throw new Error(`tier_certs row of ${userId} holds a certificate of ${cert.userId}`);
    }
    return verifyTierCert(cert, key, atMs).ok ? cert : null;
  }
}

/** The earliest time a link may carry these certificates: the latest `valid_from`. */
export function notBeforeOf(certs: readonly TierCert[]): number {
  let t = 0;
  for (const c of certs) t = Math.max(t, parseStrictTime(c.validFrom, "valid_from"));
  return t;
}

function rowOf(cert: TierCert): TierCertRow {
  return {
    user_id: cert.userId,
    tier: cert.tier,
    valid_until: cert.validUntil,
    blob: encodeTierCertB64(cert),
  };
}
