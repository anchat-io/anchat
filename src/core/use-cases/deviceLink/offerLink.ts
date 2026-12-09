/**
 * The existing device's half of a link.
 *
 *   1. Preconditions, each its own name, before any QR: a member and valid
 *      (`link-not-member`), fewer than 5 devices (`link-device-limit`), a wallet
 *      that holds a phrase (`link-no-phrase`, asked without reading it), a join
 *      request that could be stored now (`link-join-pending`, `link-join-quota`;
 *      `link-admission-unavailable` when the network cannot say), a link token
 *      (`link-token-unavailable`).
 *   2. Open the rendezvous (paid with the token, no session), show the QR.
 *   3. Slot 1: D's HELLO. Nothing is written before it parses. Only then is
 *      `nonce_A` drawn — after the commit is held — and written to slot 2.
 *   4. Slot 3: D's reveal. It must open the commit (`link-commit-mismatch`)
 *      before any code field exists.
 *   5. The owner TYPES the code D shows. ONE try: a wrong code ends the link
 *      (`link-code-mismatch`, slot 4 = abort) and a new QR is needed. While
 *      the code is awaited, slot 4 is watched: D's cancel is an abort there,
 *      and ends the link at once (`link-peer-aborted`).
 *   6. Step-up (`link-step-up-refused` → abort). Then ONE check, asked again now: still a member, still room for a device, and a join
 *      request could still be stored; a refusal aborts by its name, and a check
 *      that cannot be made is `link-admission-unavailable`, never a pass. Only
 *      then is the phrase read, sealed to D's ephemeral hybrid key with T (and
 *      the head this check read), written to slot 4, and dropped.
 *   7. The approval: the join request that follows must name the device id and
 *      the identity keys the code covered; it is answered and approved without
 *      showing the join code (`approve`, `answerJoinRequest.approveLinkedJoin`).
 *      Anything else is left to the ordinary card, by name.
 *
 * Online calls, not outbox writes (the reason `joinAsNewDevice.ts` gives): each
 * step is a question a screen is waiting on, and nothing is owed after a
 * failure. Nothing here is stored: a killed app ends the link, and a new QR
 * starts another.
 */

import {
  decodeLinkDone,
  decodeLinkHello,
  decodeLinkReveal,
  decodeLinkSlot4,
  DeviceLinkError,
  drawLinkNonce,
  drawLinkRendezvous,
  encodeLinkAbort,
  encodeLinkChallenge,
  encodeLinkGrantSlot,
  encodeLinkQr,
  LINK_APPROVAL_WINDOW_MS,
  LINK_LIFE_MS,
  linkCodeMatches,
  linkCommitOpens,
  linkRelayAuth,
  linkRelayAuthHash,
  linkSlotKey,
  linkTranscriptHash,
  normalizeLinkPhrase,
  openLinkSlot,
  sealLinkGrant,
  sealLinkSlot,
  type DeviceLinkReason,
  type LinkHello,
  type LinkQr,
  type LinkSlot,
} from "@/data/crypto/v2/deviceLink";
import {
  awaitLinkSlot,
  throwIfLinkAborted,
  abortLink,
  linkAbortReason,
  withRelayRetry,
  type LinkRelay,
  type LinkTimer,
  type LinkTokenWire,
} from "./linkRelay";

/** What A's chain says, for D to check the account's chain against. */
export interface OwnChainHead {
  userId: string;
  accountPublicKey: Uint8Array;
  genesisHash: Uint8Array;
  headVersion: number;
  headHash: Uint8Array;
}

/** The device the code covered: what the approval must find in the join request. */
export interface LinkedDevicePin {
  deviceId: string;
  ed25519Pub: Uint8Array;
  x25519Pub: Uint8Array;
  mlkemPub: Uint8Array;
  displayName: string;
  platform: string;
}

/**
 * A refusal of the link before anything is handed over, with when it may succeed
 * (`link-join-quota`: when the oldest of today's join requests leaves the day), or null.
 */
export interface LinkRefusal {
  reason: DeviceLinkReason;
  retryAtMs: number | null;
}

/** What the approval came to. */
export type LinkApprovalOutcome =
  | "linked"
  | Extract<
      DeviceLinkReason,
      | "link-request-mismatch"
      | "link-challenge-taken"
      | "link-approval-interrupted"
      | "link-device-limit"
    >;

export interface OfferLinkDeps {
  relay: LinkRelay;
  timer: LinkTimer;
  suite: number;
  /** The preconditions of step 1, read now: null when a link may start. */
  preconditions(): Promise<DeviceLinkReason | null>;
  /**
   * Whether a join request the new phone makes could be stored now:
   * null, or why not. Asked after the preconditions, before the token; a throw is
   * `link-admission-unavailable`.
   */
  joinAdmission(signal: AbortSignal): Promise<LinkRefusal | null>;
  /**
   * The check right before the phrase is read, after the code and the step-up: this
   * device's chain head read again (a member, with room for a device) and then
   * `joinAdmission`. The head it read is the one `ownChain` answers with. A throw is
   * `link-admission-unavailable`.
   */
  recheckBeforeGrant(signal: AbortSignal): Promise<LinkRefusal | null>;
  /** One blind link token; throws when none can be had (`link-token-unavailable`). */
  takeToken(): Promise<LinkTokenWire>;
  /** Step-up authentication: true when passed. */
  stepUp(): Promise<boolean>;
  /** The phrase, from the wallet SDK. Called ONLY after the step-up passed. */
  readPhrase(): Promise<string>;
  /** This device's verified chain head, as `recheckBeforeGrant` read it. */
  ownChain(): Promise<OwnChainHead>;
  /**
   * The grant to `deviceId` (the HELLO's) is about to be written: from here on
   * this phone treats that device's join as its own act. Called BEFORE slot 4
   * exists — D reads the grant at once and its join request raises the server's
   * security alert, which reached this phone before `approve` ran. The session disarms it when the link ends, however it ends.
   */
  onApproving(deviceId: string): void;
  /**
   * Approve the join request of the device the code covered, before
   * `deadlineMs`, without showing the join code.
   */
  approve(
    pin: LinkedDevicePin,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<LinkApprovalOutcome>;
  /** Named events for the log (`deviceLink.<name>`); never a secret. */
  log(event: string, fields?: Record<string, unknown>): void;
}

export type OfferState =
  | { kind: "checking" }
  | { kind: "showing-qr"; qrText: string; expiresAtMs: number }
  /** D's reveal opened its commit: the code entry, one try. */
  | { kind: "enter-code"; displayName: string; platform: string }
  | { kind: "sending"; displayName: string }
  | { kind: "approving"; displayName: string }
  | { kind: "linked"; displayName: string }
  | {
      kind: "failed";
      reason: DeviceLinkReason;
      peerReason: DeviceLinkReason | null;
      /** For `link-join-quota`: when a join request may be made again, when known. */
      retryAtMs?: number;
    };

export interface OfferLinkHandle {
  /** The typed code (one try). Resolves once the attempt is judged. */
  submitCode(code: string): void;
  /** The owner left the screen: before slot 4 the link is aborted. */
  cancel(): void;
  /** Ends with the final state. */
  done: Promise<OfferState>;
}

/** A refusal the network named, with when it may succeed. */
class LinkRefusedError extends DeviceLinkError {
  constructor(readonly refusal: LinkRefusal) {
    super(refusal.reason);
    this.name = "LinkRefusedError";
  }
}

class CancelledError extends Error {
  constructor() {
    super("the owner left the link");
    this.name = "CancelledError";
  }
}

/**
 * How often slot 4 is read while the code is awaited, for D's cancel. Slower
 * than a slot wait: D polls the same rendezvous meanwhile, within one get budget.
 */
const PEER_CANCEL_POLL_MS = 3_000;
/**
 * How long a cancel after the challenge waits for D's reveal, so that its
 * abort can follow it in slot 4 (the relay's order). D writes it within a poll.
 */
const CANCEL_REACH_MS = 30_000;

/** Start A's machine. `onState` hears every step; the handle drives it. */
export function offerLink(deps: OfferLinkDeps, onState: (s: OfferState) => void): OfferLinkHandle {
  const controller = new AbortController();
  let codeResolve: ((code: string) => void) | null = null;
  const codePromise = new Promise<string>(resolve => {
    codeResolve = resolve;
  });
  let codeTaken = false;
  // After slot 4 the owner may leave the screen: the approval goes on.
  let granted = false;

  const done = run(
    deps,
    onState,
    controller.signal,
    codePromise,
    () => granted,
    v => {
      granted = v;
    },
  );
  return {
    submitCode(code) {
      // One try: a second call is ignored, never judged.
      if (codeTaken) return;
      codeTaken = true;
      codeResolve?.(code);
    },
    cancel() {
      if (!granted) abortLink(controller, new CancelledError());
    },
    done,
  };
}

async function run(
  deps: OfferLinkDeps,
  onState: (s: OfferState) => void,
  signal: AbortSignal,
  codePromise: Promise<string>,
  isGranted: () => boolean,
  setGranted: (v: boolean) => void,
): Promise<OfferState> {
  const { relay, timer } = deps;
  let qr: LinkQr | null = null;
  let auth: Uint8Array | null = null;
  // Whether the challenge was sent: D's reveal may then follow, and a cancel waits for it.
  let challengeSent = false;
  // Whether slot 3 exists: only then can slot 4 carry an abort (the relay's order).
  let mayAbort = false;
  let lastSlotAt = timer.nowMs();
  const deadline = () => lastSlotAt + LINK_LIFE_MS;
  const finish = (s: OfferState): OfferState => {
    onState(s);
    return s;
  };
  const writeAbort = async (reason: DeviceLinkReason) => {
    // Slot 4 holds the grant once it is written: an abort can no longer follow it.
    if (!qr || !auth || !mayAbort || isGranted()) return;
    try {
      await withRelayRetry(
        () =>
          relay.put({
            rvId: qr!.rvId,
            auth: auth!,
            slot: 4,
            blob: sealLinkSlot(linkSlotKey(qr!, 4), encodeLinkAbort(reason)),
          }),
        deadline(),
        timer,
      );
    } catch (err) {
      // D then learns nothing more and ends `link-expired`: said in the log.
      deps.log("abort_not_written", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    onState({ kind: "checking" });
    const refused = await deps.preconditions();
    if (refused) throw new DeviceLinkError(refused);
    throwIfLinkAborted(signal);
    // A join the new phone could not make is refused before the QR, as the typed path does.
    const notAdmitted = await namedStep(
      "link-admission-unavailable",
      () => deps.joinAdmission(signal),
      deps,
    );
    if (notAdmitted) throw new LinkRefusedError(notAdmitted);
    // A token is spent by taking it: none is taken for a link already left.
    throwIfLinkAborted(signal);
    let token: LinkTokenWire;
    try {
      token = await deps.takeToken();
    } catch (err) {
      deps.log("token_failed", { error: err instanceof Error ? err.message : String(err) });
      throw new DeviceLinkError("link-token-unavailable");
    }
    throwIfLinkAborted(signal);

    const rv = drawLinkRendezvous(timer.nowMs());
    const encoded = encodeLinkQr({ suite: deps.suite, ...rv });
    qr = { suite: deps.suite, ...rv, body: encoded.body };
    auth = linkRelayAuth(qr);
    const at = { rvId: qr.rvId, auth };
    await withRelayRetry(
      () => relay.open({ rvId: qr!.rvId, authHash: linkRelayAuthHash(qr!), token, signal }),
      timer.nowMs() + LINK_LIFE_MS,
      timer,
      signal,
    );
    lastSlotAt = timer.nowMs();
    onState({ kind: "showing-qr", qrText: encoded.text, expiresAtMs: rv.expiresMin * 60_000 });

    // Slot 1: the HELLO, parsed before anything is written.
    const helloBlob = await awaitLinkSlot(relay, at, 1, deadline, timer, signal);
    lastSlotAt = timer.nowMs();
    const helloBody = openLinkSlot(linkSlotKey(qr, 1), helloBlob);
    if (!helloBody) throw new DeviceLinkError("link-hello-malformed", null, "slot 1 does not open");
    const hello: LinkHello = decodeLinkHello(helloBody);
    if (hello.suite !== qr.suite) throw new DeviceLinkError("link-hello-malformed", null, "suite");

    // nonce_A only now, after the commit is held: D cannot choose its keys after seeing it.
    const nonceA = drawLinkNonce();
    challengeSent = true;
    await putSlot(relay, qr, auth, 2, encodeLinkChallenge(nonceA), deadline(), timer, signal);
    lastSlotAt = timer.nowMs();

    // Slot 3: the reveal must open the commit before any code field exists.
    const revealBlob = await awaitLinkSlot(relay, at, 3, deadline, timer, signal);
    lastSlotAt = timer.nowMs();
    mayAbort = true;
    const revealBody = openLinkSlot(linkSlotKey(qr, 3), revealBlob);
    if (!revealBody)
      throw new DeviceLinkError("link-hello-malformed", null, "slot 3 does not open");
    const nonceD = decodeLinkReveal(revealBody);
    if (!linkCommitOpens(qr.body, hello, nonceD)) throw new DeviceLinkError("link-commit-mismatch");
    const transcript = linkTranscriptHash(qr.body, hello.body, nonceA, nonceD);

    onState({ kind: "enter-code", displayName: hello.displayName, platform: hello.platform });
    const typed = await awaitCode(codePromise, deadline(), timer, signal, stop =>
      watchPeerCancel(relay, qr!, auth!, timer, stop),
    );
    if (!linkCodeMatches(typed, transcript)) throw new DeviceLinkError("link-code-mismatch");

    if (!(await deps.stepUp())) throw new DeviceLinkError("link-step-up-refused");
    throwIfLinkAborted(signal);
    onState({ kind: "sending", displayName: hello.displayName });

    // Asked again right before the phrase: minutes have passed since the
    // preconditions, and a grant to a phone whose join would be refused hands it the phrase for
    // nothing. One step: the head (a member, room for a device), then the join's admission.
    const stillRefused = await namedStep(
      "link-admission-unavailable",
      () => deps.recheckBeforeGrant(signal),
      deps,
    );
    throwIfLinkAborted(signal);
    if (stillRefused) throw new LinkRefusedError(stillRefused);

    // The phrase is read after the step-up, and only for as long as the seal takes.
    // Each of A's own steps fails by its own name, never as the relay.
    const chain = await namedStep("link-own-chain-unavailable", () => deps.ownChain(), deps);
    let phrase: string | null = normalizeLinkPhrase(
      await namedStep("link-phrase-unreadable", () => deps.readPhrase(), deps),
    );
    let sealed: Uint8Array;
    try {
      sealed = sealLinkGrant({
        suite: qr.suite,
        transcriptHash: transcript,
        recipient: { x25519Pub: hello.ephX25519Pub, mlkemPub: hello.ephMlkemPub },
        content: { ...chain, phrase },
      });
    } finally {
      phrase = null;
    }
    throwIfLinkAborted(signal);
    setGranted(true);
    deps.onApproving(hello.deviceId);
    try {
      await putSlot(relay, qr, auth, 4, encodeLinkGrantSlot(sealed), deadline(), timer);
    } catch (err) {
      // D cancelled between the code and the grant: its abort holds slot 4.
      if (err instanceof DeviceLinkError && err.reason === "link-slot-taken") {
        const peer = await peerAbortIn(relay, qr, auth);
        if (peer) throw new DeviceLinkError("link-peer-aborted", peer.reason);
      }
      throw err;
    }
    const grantedAt = timer.nowMs();
    deps.log("granted", { platform: hello.platform });
    onState({ kind: "approving", displayName: hello.displayName });

    // The approval, and D's DONE beside it (a failure D names ends the wait).
    const approval = new AbortController();
    const pin: LinkedDevicePin = {
      deviceId: hello.deviceId,
      ed25519Pub: hello.ed25519Pub,
      x25519Pub: hello.x25519Pub,
      mlkemPub: hello.mlkemPub,
      displayName: hello.displayName,
      platform: hello.platform,
    };
    const watchDone = watchPeerDone(
      relay,
      qr,
      auth,
      grantedAt + LINK_APPROVAL_WINDOW_MS,
      timer,
      approval.signal,
    );
    const outcome = await Promise.race([
      namedStep(
        "link-approval-failed",
        () => deps.approve(pin, grantedAt + LINK_APPROVAL_WINDOW_MS, approval.signal),
        deps,
      ),
      watchDone,
    ]);
    abortLink(approval, new CancelledError());
    if (outcome === "linked") return finish({ kind: "linked", displayName: hello.displayName });
    if (typeof outcome === "object") {
      return finish({ kind: "failed", reason: "link-peer-aborted", peerReason: outcome.peer });
    }
    deps.log(outcome, {});
    return finish({ kind: "failed", reason: outcome, peerReason: null });
  } catch (err) {
    if (err instanceof CancelledError) {
      if (qr && auth && challengeSent && !mayAbort) {
        // Left before the reveal: D writes it within a poll and would then
        // show its code to nobody, so the abort follows it.
        try {
          await awaitLinkSlot(
            relay,
            { rvId: qr.rvId, auth },
            3,
            () => Math.min(deadline(), timer.nowMs() + CANCEL_REACH_MS),
            timer,
          );
          mayAbort = true;
        } catch (waitErr) {
          deps.log("abort_not_written", {
            reason: "link-cancelled",
            error: waitErr instanceof Error ? waitErr.message : String(waitErr),
          });
        }
      }
      await writeAbort("link-cancelled");
      deps.log("cancelled", { granted: isGranted() });
      return { kind: "failed", reason: "link-peer-aborted", peerReason: null };
    }
    if (err instanceof DeviceLinkError) {
      // D's own abort holds slot 4: nothing to answer it with.
      if (
        err.reason !== "link-expired" &&
        err.reason !== "link-rendezvous-gone" &&
        err.reason !== "link-peer-aborted"
      ) {
        await writeAbort(err.reason);
      }
      deps.log(err.reason, { level: alarm(err.reason) });
      const retryAtMs = err instanceof LinkRefusedError ? err.refusal.retryAtMs : null;
      return finish({
        kind: "failed",
        reason: err.reason,
        peerReason: err.peerReason,
        ...(retryAtMs !== null ? { retryAtMs } : {}),
      });
    }
    // A relay failure is always named by the relay port (`link-relay-unavailable`
    // past its retries): anything else is this phone's own, said as that, never drawn as the relay.
    deps.log("link-internal-error", { error: err instanceof Error ? err.message : String(err) });
    await writeAbort("link-internal-error");
    return finish({ kind: "failed", reason: "link-internal-error", peerReason: null });
  }
}

/**
 * Run one of A's own steps: a failure that is not already named (a link error,
 * the owner leaving) ends the link as `reason`, with the cause in the log.
 */
async function namedStep<T>(
  reason: DeviceLinkReason,
  step: () => Promise<T>,
  deps: Pick<OfferLinkDeps, "log">,
): Promise<T> {
  try {
    return await step();
  } catch (err) {
    if (err instanceof DeviceLinkError || err instanceof CancelledError) throw err;
    deps.log(reason, { error: err instanceof Error ? err.message : String(err) });
    throw new DeviceLinkError(reason);
  }
}

/** The typed code, or the link's end: the owner left, D cancelled, or 5 minutes passed. */
async function awaitCode(
  codePromise: Promise<string>,
  deadlineMs: number,
  timer: LinkTimer,
  signal: AbortSignal,
  watchPeer: (stop: AbortSignal) => Promise<never>,
): Promise<string> {
  const stop = new AbortController();
  const onAbort = () => abortLink(stop, linkAbortReason(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  const left = timer.sleep(Math.max(0, deadlineMs - timer.nowMs()), stop.signal).then(() => {
    throw new DeviceLinkError("link-expired");
  });
  // The race reads it; marked handled so its later end (stopped below) is no stray rejection.
  left.catch(() => undefined);
  const peer = watchPeer(stop.signal);
  peer.catch(() => undefined);
  try {
    throwIfLinkAborted(signal);
    return await Promise.race([codePromise, left, peer]);
  } finally {
    signal.removeEventListener("abort", onAbort);
    abortLink(stop, new CancelledError());
  }
}

function alarm(reason: DeviceLinkReason): "error" | "warn" {
  return reason === "link-slot-taken" ||
    reason === "link-hello-malformed" ||
    reason === "link-commit-mismatch"
    ? "error"
    : "warn";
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
  // Sealed once: a retry sends the same bytes, which the relay takes as the same write.
  const blob = sealLinkSlot(linkSlotKey(qr, slot), body);
  await withRelayRetry(
    () => relay.put({ rvId: qr.rvId, auth, slot, blob, signal }),
    deadlineMs,
    timer,
    signal,
  );
}

/**
 * D's cancel during the code entry: slot 4 read every few seconds, and an
 * abort found there (sealed under slot 4's key, so written by a holder of the
 * QR's secret, as every slot is) ends the link as `link-peer-aborted` with
 * D's reason. Anything else there is not D's cancel and ends nothing here; the
 * grant's write names it (`link-slot-taken`). A relay failure stops the watch
 * in silence: the code and the link life decide.
 */
async function watchPeerCancel(
  relay: LinkRelay,
  qr: LinkQr,
  auth: Uint8Array,
  timer: LinkTimer,
  stop: AbortSignal,
): Promise<never> {
  const never = new Promise<never>(() => {});
  for (;;) {
    try {
      await timer.sleep(PEER_CANCEL_POLL_MS, stop);
    } catch {
      return never;
    }
    let held: Uint8Array | null | undefined;
    try {
      held = await slot4Of(relay, qr, auth, stop);
    } catch {
      return never;
    }
    if (held === undefined) continue;
    const peer = held ? abortOf(qr, held) : null;
    if (peer) throw new DeviceLinkError("link-peer-aborted", peer.reason);
    return never;
  }
}

/** Slot 4's blob, null once erased (a slot 5 followed), undefined while empty. */
async function slot4Of(
  relay: LinkRelay,
  qr: LinkQr,
  auth: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array | null | undefined> {
  const slots = await relay.get({ rvId: qr.rvId, auth, afterSlot: 3, signal });
  const four = slots.find(s => s.slot === 4);
  if (four) return four.blob;
  return slots.some(s => s.slot === 5) ? null : undefined;
}

/** An abort in slot 4 that opens under slot 4's key, or null. */
function abortOf(qr: LinkQr, blob: Uint8Array): { reason: DeviceLinkReason | null } | null {
  const body = openLinkSlot(linkSlotKey(qr, 4), blob);
  if (!body) return null;
  try {
    const decoded = decodeLinkSlot4(body);
    return decoded.kind === "abort" ? { reason: decoded.reason } : null;
  } catch {
    return null;
  }
}

/** The abort D wrote in slot 4, read once (the grant's write found it taken), or null. */
async function peerAbortIn(
  relay: LinkRelay,
  qr: LinkQr,
  auth: Uint8Array,
): Promise<{ reason: DeviceLinkReason | null } | null> {
  try {
    const held = await slot4Of(relay, qr, auth);
    return held ? abortOf(qr, held) : null;
  } catch {
    return null;
  }
}

/**
 * D's DONE, polled every 5 s during the approval. A failure D names ends the
 * link with it; "joined" is not taken from it (the approval's own outcome says
 * linked). Never resolves otherwise: the approval decides.
 */
async function watchPeerDone(
  relay: LinkRelay,
  qr: LinkQr,
  auth: Uint8Array,
  untilMs: number,
  timer: LinkTimer,
  signal: AbortSignal,
): Promise<{ peer: DeviceLinkReason | null }> {
  for (;;) {
    if (signal.aborted || timer.nowMs() >= untilMs) return new Promise(() => {});
    try {
      const slots = await relay.get({ rvId: qr.rvId, auth, afterSlot: 4, signal });
      const done = slots.find(s => s.slot === 5);
      if (done) {
        const body = openLinkSlot(linkSlotKey(qr, 5), done.blob);
        const outcome = body ? decodeLinkDone(body) : null;
        if (outcome !== "joined") return { peer: outcome };
        return new Promise(() => {});
      }
    } catch {
      // The relay may have expired the rendezvous: the approval decides alone.
      return new Promise(() => {});
    }
    try {
      await timer.sleep(5_000, signal);
    } catch {
      return new Promise(() => {});
    }
  }
}
