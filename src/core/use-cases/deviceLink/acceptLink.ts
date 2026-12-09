/**
 * The new device's half of a link.
 *
 *   1. Read the QR (`link-qr-*`: unreadable, another kind, unsupported, expired).
 *   2. Draw this device's identity keys and id (the ones it will be listed
 *      under), an ephemeral hybrid key and `nonce_D`; COMMIT to them all in the
 *      HELLO (slot 1) before anything of A's is seen.
 *   3. Slot 2: A's challenge. Slot 3: the reveal. Only once the reveal is
 *      written is the code shown — D only displays; the grant arriving is the
 *      answer.
 *      Leaving from here on (Cancel, Back) tells A at once: an abort in slot 4,
 *      D's only slot before A's answer, so no grant can follow it — or, when
 *      A's grant or abort got there first, a DONE in slot 5.
 *   4. Slot 4: the grant (or A's abort, `link-peer-aborted`). Opened with the
 *      ephemeral key, which is zeroed at once and on every exit; the inner T
 *      must be this transcript's.
 *   5. NOTHING IS STORED until the phrase is a valid BIP-39 phrase
 *      (`link-phrase-invalid`), its `I_acct` is the grant's
 *      (`link-account-mismatch`), and this phone does not already hold the
 *      account (`link-account-exists-here`).
 *   6. Import and sign in (`importAndSignIn`: the typed restore's own writes, and
 *      the account the wallet finds must be the grant's). A sign-in the gateway
 *      REFUSED (`link-sign-in-failed`) or an account that is not the grant's
 *      (`link-account-mismatch`) erases the import; one that met an outage
 *      (`link-sign-in-unreachable`) or a fault of this phone
 *      (`link-internal-error`) keeps it and is tried again on the owner's word,
 *      the whole import as the typed restore tries it again. Then
 *      walk the chain
 *      from the genesis A named to the head A named (`link-chain-behind`,
 *      retried; `link-chain-mismatch`, final: the import is erased). A chain
 *      that cannot be READ (the network, the gateway) is an outage, never the
 *      hostile-chain alarm: retried while the window is open, and at its end the
 *      import is KEPT and the join goes on as an ordinary one
 *      (`link-chain-unreachable`) — the phone is then the seed-holding phone of
 *      today, whose roster links are signed under the `I_acct` its phrase holds.
 *   7. The ordinary join request with the HELLO's keys (`requestJoin`), the
 *      "choose how to get in" screen skipped. "Finishing…" while A approves; 30 s
 *      without the approval and the join goes on as an ordinary one, by name
 *      (`link-approval-interrupted`). Slot 5: DONE, "joined" or the reason.
 *
 * Online calls; nothing of the link is written to disk. An app killed mid-link
 * starts again with a new QR — or, once the phrase is imported, is the
 * seed-holding phone of today, which joins by the ordinary approval.
 */

import {
  decodeLinkChallenge,
  decodeLinkQr,
  decodeLinkSlot4,
  DeviceLinkError,
  drawLinkNonce,
  encodeLinkAbort,
  encodeLinkDone,
  encodeLinkHello,
  encodeLinkReveal,
  LINK_APPROVAL_WINDOW_MS,
  LINK_LIFE_MS,
  linkCode,
  linkCommit,
  linkRelayAuth,
  linkSlotKey,
  linkTranscriptHash,
  openLinkGrant,
  openLinkSlot,
  sealLinkSlot,
  zeroLinkEphemeral,
  type DeviceLinkReason,
  type LinkEphemeralKey,
  type LinkGrantContent,
  type LinkHelloFields,
  type LinkOutcome,
  type LinkQr,
  type LinkSlot,
} from "@/data/crypto/v2/deviceLink";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { signInFailureKind } from "@/auth/signInFailure";
import type { DrawnDeviceKeys, LinkedDeviceKeys } from "@/data/crypto/v2/linkedDeviceKeys";
import {
  awaitLinkSlot,
  throwIfLinkAborted,
  abortLink,
  withRelayRetry,
  type LinkRelay,
  type LinkTimer,
} from "./linkRelay";

/** How long "Finishing…" stands for an approval before the join is shown as an ordinary one. */
export const LINKED_APPROVAL_WAIT_MS = 30_000;
/** How often a chain that is behind A's head is asked again. */
const CHAIN_RETRY_MS = 3_000;

/**
 * What the chain walk found against the head A named: reached it,
 * not yet, a chain A did not verify — or `unreachable`, the chain could not be
 * read at all (a transport or gateway failure): an outage, judged apart from
 * the chain.
 */
export type LinkedChainCheck = "ok" | "behind" | "mismatch" | "unreachable";

/** Where the join request stands once asked (the join's own states, unchanged). */
export type LinkedJoinAsk = "requested" | "other";

/** What the join came to while this link watched it. */
export type LinkedJoinEnd = "joined" | "ended";

export interface AcceptLinkDeps {
  relay: LinkRelay;
  timer: LinkTimer;
  /** Whether a scanned text is a code this app reads elsewhere (a friend QR). */
  isOtherQr(scanned: string): boolean;
  /** This device's identity keys and id, drawn now (`generateDeviceKeys`, `mintDeviceInstallId`). */
  drawDevice(): LinkedDeviceKeys;
  drawEphemeral(): LinkEphemeralKey;
  /** What A is shown: "Pixel 8", and the platform. Never signed. */
  device: { platform: string; displayName: string };
  /** A valid BIP-39 phrase (checksum included). */
  phraseValid(phrase: string): boolean;
  /** `I_acct`'s public key from the phrase's seed. */
  accountPublicKeyOf(phrase: string): Promise<Uint8Array>;
  /** This phone already holds that account. */
  accountHeldHere(phrase: string): Promise<boolean>;
  /**
   * The typed restore's own writes (the SDK's phrase, the seed, the picker) and
   * the sign-in; the keys are handed to the first bootstrap. Throws
   * `DeviceLinkError("link-account-mismatch")` when the wallet's account is not
   * `userId`, after which the import must be erased.
   */
  importAndSignIn(input: {
    phrase: string;
    userId: string;
    device: LinkedDeviceKeys;
  }): Promise<void>;
  /**
   * Walk the account's chain from A's genesis to A's head. Bounded by the approval window
   * (`deadlineMs`) and the link's signal: what it waits for (the account's stack after the
   * sign-in) never outlives the link.
   */
  verifyChain(
    grant: LinkGrantContent,
    signal: AbortSignal,
    deadlineMs: number,
  ): Promise<LinkedChainCheck>;
  /**
   * Send the ordinary join request with the HELLO's keys, once the bootstrap recorded them —
   * waited for no later than `deadlineMs` (the approval window), and never past `signal`.
   */
  requestJoin(deviceId: string, signal: AbortSignal, deadlineMs: number): Promise<LinkedJoinAsk>;
  /** Resolves when this device is listed (joined) or its request ended otherwise. */
  awaitJoined(deadlineMs: number, signal: AbortSignal): Promise<LinkedJoinEnd>;
  /** The existing durable erase of the account this link imported. */
  eraseImport(): Promise<void>;
  log(event: string, fields?: Record<string, unknown>): void;
}

export type AcceptState =
  | { kind: "connecting" }
  /** The reveal is written: the code to type on the other phone. */
  | { kind: "show-code"; code: string }
  | { kind: "receiving" }
  | { kind: "importing" }
  /**
   * The import is on the phone and its sign-in did not reach the gateway (or
   * failed on this phone): kept, and tried again when the owner says so
   * (`retrySignIn`); leaving ends the link with the import kept.
   */
  | { kind: "sign-in-retry"; reason: DeviceLinkReason }
  /** The join request is on its way and A approves it: "Finishing…". */
  | { kind: "finishing" }
  /** The join goes on as an ordinary one (its own screen), for the reason named. */
  | { kind: "ordinary"; reason: DeviceLinkReason }
  | { kind: "joined" }
  | { kind: "failed"; reason: DeviceLinkReason; peerReason: DeviceLinkReason | null };

export interface AcceptLinkHandle {
  /**
   * The owner left before the grant: the link ends here. While a kept import
   * waits to be signed in again, leaving ends the wait (the import stays).
   */
  cancel(): void;
  /** Try the kept import's sign-in again (`sign-in-retry`). */
  retrySignIn(): void;
  done: Promise<AcceptState>;
}

class CancelledError extends Error {
  constructor() {
    super("the owner left the link");
    this.name = "CancelledError";
  }
}

export function acceptLink(
  scanned: string,
  deps: AcceptLinkDeps,
  onState: (s: AcceptState) => void,
): AcceptLinkHandle {
  const controller = new AbortController();
  let imported = false;
  const retry: SignInRetry = { answer: null };
  const done = run(
    scanned,
    deps,
    onState,
    controller.signal,
    () => {
      imported = true;
    },
    retry,
  );
  return {
    cancel() {
      // Once the phrase is imported the phone holds the account: leaving the
      // screen no longer ends anything (the ordinary admission screens follow),
      // except a sign-in waiting to be tried again, which ends with the import kept.
      if (!imported) abortLink(controller, new CancelledError());
      else retry.answer?.("leave");
    },
    retrySignIn() {
      retry.answer?.("retry");
    },
    done,
  };
}

/** The owner's answer to a kept import waiting to sign in again, when one is asked. */
interface SignInRetry {
  answer: ((a: "retry" | "leave") => void) | null;
}

async function run(
  scanned: string,
  deps: AcceptLinkDeps,
  onState: (s: AcceptState) => void,
  signal: AbortSignal,
  markImported: () => void,
  retry: SignInRetry,
): Promise<AcceptState> {
  const { relay, timer } = deps;
  let qr: LinkQr | null = null;
  let auth: Uint8Array | null = null;
  let eph: LinkEphemeralKey | null = null;
  let device: LinkedDeviceKeys | null = null;
  // Handed to the import: from then on the bootstrap owns the keys, not this machine.
  let deviceHandedOver = false;
  // Where the link is: before the import nothing is stored; during the import and
  // the chain check a failure erases the import; once the chain holds, the phone
  // is the seed-holding phone of today and a failure leaves the ordinary join.
  let phase: "link" | "import" | "verify" | "join" = "link";
  let grantSeen = false;
  // Whether the reveal was sent: from then on a cancel is told to A in slot 4.
  let revealSent = false;
  let lastSlotAt = timer.nowMs();
  const deadline = () => lastSlotAt + LINK_LIFE_MS;
  const finish = (s: AcceptState): AcceptState => {
    onState(s);
    return s;
  };
  // The owner left: A is told at once, by the slot this phone may write now.
  const writeCancel = async () => {
    if (!qr || !auth) return;
    const reason: DeviceLinkReason = "link-cancelled";
    if (grantSeen) {
      await writeDone(reason);
      return;
    }
    if (!revealSent) return;
    const put = (slot: LinkSlot, body: Uint8Array) =>
      withRelayRetry(
        () =>
          relay.put({
            rvId: qr!.rvId,
            auth: auth!,
            slot,
            blob: sealLinkSlot(linkSlotKey(qr!, slot), body),
          }),
        timer.nowMs() + 30_000,
        timer,
      );
    try {
      try {
        await put(4, encodeLinkAbort(reason));
      } catch (err) {
        // A's grant or abort holds slot 4 already: DONE follows it.
        if (!(err instanceof DeviceLinkError && err.reason === "link-slot-taken")) throw err;
        await put(5, encodeLinkDone(reason));
      }
    } catch (err) {
      // A then ends at the link's life, as for a phone that went away.
      deps.log("abort_not_written", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const writeDone = async (outcome: LinkOutcome) => {
    // Slot 5 follows slot 4 (the relay's order): before a grant, nothing to answer.
    if (!qr || !auth || !grantSeen) return;
    try {
      const blob = sealLinkSlot(linkSlotKey(qr, 5), encodeLinkDone(outcome));
      await withRelayRetry(
        () => relay.put({ rvId: qr!.rvId, auth: auth!, slot: 5, blob }),
        timer.nowMs() + 30_000,
        timer,
      );
    } catch (err) {
      // DONE tells A; A decides by its own approval. Said, not retried further.
      deps.log("done_not_written", {
        outcome,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    onState({ kind: "connecting" });
    qr = decodeLinkQr(scanned, Math.floor(timer.nowMs() / 60_000), deps.isOtherQr);
    auth = linkRelayAuth(qr);
    const at = { rvId: qr.rvId, auth };

    // The keys this phone will be listed under, and the key the grant is sealed to.
    device = deps.drawDevice();
    eph = deps.drawEphemeral();
    const nonceD = drawLinkNonce();
    const fields: LinkHelloFields = {
      suite: qr.suite,
      deviceId: device.deviceId,
      ed25519Pub: device.keys.ed25519.publicKey,
      x25519Pub: device.keys.x25519.publicKey,
      mlkemPub: device.keys.mlkem.publicKey,
      ephX25519Pub: eph.x25519Pub,
      ephMlkemPub: eph.mlkemPub,
      platform: deps.device.platform,
      displayName: deps.device.displayName,
    };
    const helloBody = encodeLinkHello(fields, linkCommit(qr.body, fields, nonceD));
    await putSlot(relay, qr, auth, 1, helloBody, deadline(), timer, signal);
    lastSlotAt = timer.nowMs();

    const challengeBlob = await awaitLinkSlot(relay, at, 2, deadline, timer, signal);
    lastSlotAt = timer.nowMs();
    const challengeBody = openLinkSlot(linkSlotKey(qr, 2), challengeBlob);
    if (!challengeBody) throw new DeviceLinkError("link-challenge-malformed", null, "slot 2");
    const nonceA = decodeLinkChallenge(challengeBody);

    revealSent = true;
    await putSlot(relay, qr, auth, 3, encodeLinkReveal(nonceD), deadline(), timer, signal);
    lastSlotAt = timer.nowMs();
    const transcript = linkTranscriptHash(qr.body, helloBody, nonceA, nonceD);
    // Only now, with the reveal written: the code covers the whole transcript.
    onState({ kind: "show-code", code: linkCode(transcript) });

    const slot4 = await awaitLinkSlot(relay, at, 4, deadline, timer, signal);
    grantSeen = true;
    onState({ kind: "receiving" });
    const body = openLinkSlot(linkSlotKey(qr, 4), slot4);
    if (!body) throw new DeviceLinkError("link-grant-malformed", null, "slot 4");
    const decoded = decodeLinkSlot4(body);
    if (decoded.kind === "abort") {
      throw new DeviceLinkError("link-peer-aborted", decoded.reason);
    }
    let grant: LinkGrantContent;
    try {
      grant = openLinkGrant({ sealed: decoded.sealed, transcriptHash: transcript, key: eph });
    } finally {
      // The ephemeral key's only use is this open.
      zeroLinkEphemeral(eph);
      eph = null;
    }

    // Nothing has been stored yet; nothing is, unless all three hold.
    if (!deps.phraseValid(grant.phrase)) throw new DeviceLinkError("link-phrase-invalid");
    const accountKey = await deps.accountPublicKeyOf(grant.phrase);
    if (!constantTimeEqual(accountKey, grant.accountPublicKey)) {
      throw new DeviceLinkError("link-account-mismatch", null, "I_acct");
    }
    if (await deps.accountHeldHere(grant.phrase)) {
      throw new DeviceLinkError("link-account-exists-here");
    }
    throwIfLinkAborted(signal);

    onState({ kind: "importing" });
    phase = "import";
    markImported();
    deviceHandedOver = true;
    for (;;) {
      try {
        await deps.importAndSignIn({ phrase: grant.phrase, userId: grant.userId, device });
        break;
      } catch (err) {
        if (err instanceof DeviceLinkError) throw err;
        const kind = signInFailureKind(err);
        const detail = err instanceof Error ? err.message : String(err);
        // The gateway refused the sign-in: an answer about the account, erased.
        if (kind === "refused") throw new DeviceLinkError("link-sign-in-failed", null, detail);
        // Not an answer about the account: the import stays, and is tried
        // again on the owner's word, as the typed restore is.
        const reason: DeviceLinkReason =
          kind === "transient" ? "link-sign-in-unreachable" : "link-internal-error";
        deps.log(reason, { error: detail });
        onState({ kind: "sign-in-retry", reason });
        const answer = await new Promise<"retry" | "leave">(resolve => {
          retry.answer = resolve;
        });
        retry.answer = null;
        if (answer === "leave") {
          deps.log("left_with_import_kept", { reason });
          await writeDone(reason);
          return finish({ kind: "failed", reason, peerReason: null });
        }
        onState({ kind: "importing" });
      }
    }

    // The chain from A's genesis to A's head, never the server's word alone.
    const windowEnd = timer.nowMs() + LINK_APPROVAL_WINDOW_MS;
    phase = "verify";
    onState({ kind: "finishing" });
    for (;;) {
      const check = await deps.verifyChain(grant, signal, windowEnd);
      if (check === "ok") break;
      if (check === "mismatch") throw new DeviceLinkError("link-chain-mismatch");
      deps.log(check === "unreachable" ? "link-chain-unreachable" : "link-chain-behind", {
        version: grant.headVersion,
      });
      if (timer.nowMs() + CHAIN_RETRY_MS >= windowEnd) {
        if (check === "unreachable") {
          // An outage, not a chain: the import stays, the join goes on as an
          // ordinary one, and nothing is drawn as the alarm.
          return finish({ kind: "ordinary", reason: "link-chain-unreachable" });
        }
        throw new DeviceLinkError("link-chain-mismatch", null, "never reached A's head");
      }
      await timer.sleep(CHAIN_RETRY_MS);
    }

    // The ordinary request, with the keys the code covered.
    phase = "join";
    const watch = new AbortController();
    const asked = await deps.requestJoin(device.deviceId, watch.signal, windowEnd);
    if (asked !== "requested") {
      // The join's own state (the account full, a request already waiting, …):
      // its own screen says it, unchanged.
      deps.log("join_not_requested", {});
      // A waits for this request to approve it: told it will not come, or its
      // "Adding new device" stands for the whole approval window.
      await writeDone("link-approval-interrupted");
      return finish({ kind: "ordinary", reason: "link-approval-interrupted" });
    }
    const slow = timer.sleep(LINKED_APPROVAL_WAIT_MS, watch.signal).then(
      () => "slow" as const,
      () => "stopped" as const,
    );
    const joined = deps.awaitJoined(windowEnd, watch.signal);
    const first = await Promise.race([joined, slow]);
    if (first === "slow") {
      // No approval in 30 s: A's session is gone or another device answered.
      deps.log("link-approval-interrupted", {});
      onState({ kind: "ordinary", reason: "link-approval-interrupted" });
      const end = await joined;
      watch.abort();
      if (end === "joined") {
        await writeDone("joined");
        return finish({ kind: "joined" });
      }
      return { kind: "ordinary", reason: "link-approval-interrupted" };
    }
    watch.abort();
    if (first === "joined") {
      await writeDone("joined");
      return finish({ kind: "joined" });
    }
    return finish({ kind: "ordinary", reason: "link-approval-interrupted" });
  } catch (err) {
    if (phase === "join") {
      // The account is on this phone and its chain verified: what failed is the
      // join's, and its own screen goes on with it (never an erase).
      deps.log("link-approval-interrupted", {
        error: err instanceof Error ? err.message : String(err),
      });
      // The request was refused or never made (the day's quota, a request
      // already waiting): A, waiting to approve it, is told now.
      await writeDone("link-approval-interrupted");
      return finish({ kind: "ordinary", reason: "link-approval-interrupted" });
    }
    if (err instanceof CancelledError) {
      deps.log("cancelled", {});
      await writeCancel();
      return { kind: "failed", reason: "link-peer-aborted", peerReason: null };
    }
    // A relay failure is always named by the relay port (`link-relay-unavailable`
    // past its retries): anything else thrown before the import is this phone's
    // own, never drawn as the relay. After the chain check
    // started, only a chain the walk refused erases the import.
    const reason: DeviceLinkReason =
      err instanceof DeviceLinkError
        ? err.reason
        : phase === "link"
          ? "link-internal-error"
          : phase === "import"
            ? "link-sign-in-failed"
            : "link-internal-error";
    const peerReason = err instanceof DeviceLinkError ? err.peerReason : null;
    deps.log(reason, {
      level: isAlarm(reason) ? "error" : "warn",
      ...(err instanceof DeviceLinkError
        ? {}
        : { error: err instanceof Error ? err.message : String(err) }),
    });
    if (phase === "verify" && reason !== "link-chain-mismatch") {
      // The chain was not judged hostile: the import stays and the join goes on
      // as an ordinary one, by name. Nothing is written to A,
      // whose approval still takes the join the code covered.
      return finish({ kind: "ordinary", reason });
    }
    await writeDone(reason);
    if (phase === "import" || phase === "verify") {
      // Steps 4-5 failed after the import: the account is erased from this
      // phone through the existing durable erase — by the account THIS link
      // imported (the session's own root), never the one that happens to be
      // signed in.
      try {
        await deps.eraseImport();
      } catch (eraseErr) {
        deps.log("erase_failed", {
          level: "error",
          error: eraseErr instanceof Error ? eraseErr.message : String(eraseErr),
        });
      }
    }
    return finish({ kind: "failed", reason, peerReason });
  } finally {
    zeroLinkEphemeral(eph);
    eph = null;
    if (device && !deviceHandedOver) zeroDrawn(device.keys);
  }
}

function zeroDrawn(keys: DrawnDeviceKeys): void {
  keys.ed25519.secretKey.fill(0);
  keys.ed25519.seed.fill(0);
  keys.x25519.secretKey.fill(0);
  keys.mlkem.secretKey.fill(0);
  keys.mlkem.seed.fill(0);
}

function isAlarm(reason: DeviceLinkReason): boolean {
  return (
    reason === "link-slot-taken" ||
    reason === "link-challenge-malformed" ||
    reason === "link-grant-not-mine" ||
    reason === "link-grant-malformed" ||
    reason === "link-grant-transcript-mismatch" ||
    reason === "link-phrase-invalid" ||
    reason === "link-account-mismatch" ||
    reason === "link-chain-mismatch"
  );
}

async function putSlot(
  relay: LinkRelay,
  qr: LinkQr,
  auth: Uint8Array,
  slot: LinkSlot,
  body: Uint8Array,
  deadlineMs: number,
  timer: LinkTimer,
  signal?: AbortSignal,
): Promise<void> {
  const blob = sealLinkSlot(linkSlotKey(qr, slot), body);
  await withRelayRetry(
    () => relay.put({ rvId: qr.rvId, auth, slot, blob, signal }),
    deadlineMs,
    timer,
    signal,
  );
}
