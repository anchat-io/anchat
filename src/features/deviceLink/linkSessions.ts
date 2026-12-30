/**
 * The two running links, one per phone: the existing device's
 * OFFER and the new device's ACCEPT, each a machine of
 * `core/use-cases/deviceLink/` given its ports here, and held in memory for the
 * screens to follow.
 *
 * Held at module level on purpose, and only in memory: an offer outlives its
 * screen after the grant (it approves the join for 10 minutes), and an accept outlives the login screen (it signs in, then sees
 * the join through behind the admission gate). Nothing of either is written to
 * disk; an app killed mid-link starts again with a new QR. The app going to
 * the background ends neither: the step-up prompt and a screen turned off both
 * put it there mid-link, and the machine goes on as it was.
 */

import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { computeIdentityHash } from "@rootwallet-io/root";

import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { linkApprovingStore } from "./linkApproving";
import { linkArrivalStore, type LinkArrivalKind } from "./linkArrival";
import {
  loadThisDeviceDeliveryKeys,
  loadThisDeviceSigning,
} from "@/infrastructure/crypto/thisDeviceSigning";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import { generateDeviceKeys } from "@/data/crypto/v2/deviceIdentity";
import { mintDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { thisDeviceLabel } from "@/data/crypto/v2/deviceLabel";
import { encodeIntroToken } from "@/data/crypto/v2/introToken";
import { MnemonicManager, SeedStorage } from "@/data/crypto";
import { holdLiveImport } from "@/shared/liveImports";
import { toHex } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  DEVICE_LINK_ALARMS,
  DeviceLinkError,
  drawLinkEphemeral,
  isLinkQrText,
  type DeviceLinkReason,
} from "@/data/crypto/v2/deviceLink";
import { dropLinkedDeviceKeys, type LinkedDeviceKeys } from "@/data/crypto/v2/linkedDeviceKeys";
import { LIFETIME_POLICY } from "@/config/credentialPolicy";
import { refreshOwnRoster } from "@/core/use-cases/deviceIdentity/refreshOwnRoster";
import {
  approveLinkedJoin,
  joinAdmissionOf,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { requestJoin } from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import {
  LinkRefusedError,
  offerLink,
  type LinkApprovalOutcome,
  type OfferLinkHandle,
  type OfferState,
} from "@/core/use-cases/deviceLink/offerLink";
import {
  acceptLink,
  type AcceptLinkHandle,
  type AcceptState,
  type LinkedJoinAsk,
  type LinkedJoinEnd,
} from "@/core/use-cases/deviceLink/acceptLink";
import { verifyLinkedChain } from "@/core/use-cases/deviceLink/verifyLinkedChain";
import { TokensExhaustedError } from "@/infrastructure/tokens/TokenWallet";
import { linkAbortReason, type LinkTimer } from "@/core/use-cases/deviceLink/linkRelay";
import { linkRelayRpc } from "@/infrastructure/deviceLink/linkRelayRpc";
import { directoryWiring } from "@/infrastructure/directory/directoryWiring";
import { parseFriendQr } from "@/core/use-cases/friends/friendQr";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import { getInternalPassword } from "@/features/auth/services/WalletAuthService";
import { readRecoveryPhrase, type PhraseWallet } from "@/features/settings/services/recoveryPhrase";
import { isNoRecoveryPhrase } from "@/shared/errorMessages";
import { approveConfirmedJoin } from "@/features/deviceAdmission/approveConfirmedJoin";

// --- shared -----------------------------------------------------------------------

const realTimer: LinkTimer = {
  nowMs: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(linkAbortReason(signal));
        return;
      }
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        if (signal) reject(linkAbortReason(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

function linkLog(side: "A" | "D") {
  return (event: string, fields: Record<string, unknown> = {}) => {
    const { level, ...rest } = fields as { level?: unknown };
    const name = `deviceLink.${event}`;
    const payload = { side, ...rest };
    const alarm = level === "error" || DEVICE_LINK_ALARMS.has(event as DeviceLinkReason);
    if (alarm) logger.error(name, new Error(event), payload);
    else if (level === "warn" || event.startsWith("link-")) logger.warn(name, payload);
    else logger.info(name, payload);
  };
}

/** A tiny store a screen follows with `useSyncExternalStore`. */
function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      value = next;
      for (const l of listeners) l();
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

// --- A: offering a link -------------------------------------------------------------

/** The wallet calls the offer needs, read through the screen's latest `useWallet()`. */
export interface OfferWallet extends PhraseWallet {
  /** Throws `NO_MNEMONIC` on a wallet imported from a private key; never returns the phrase. */
  getIdentityHash: () => Promise<Uint8Array>;
}

interface OfferSession {
  handle: OfferLinkHandle;
  /** The device whose join request this session approves, once the grant is out. */
  approvingDeviceId: string | null;
  /**
   * The link was left before its grant: the session ends now, its state with it,
   * and nothing its machine does later (the abort, written after the screen left)
   * reaches a screen or the next session.
   */
  detach(): void;
}

const offerState = store<OfferState | null>(null);
let offer: OfferSession | null = null;

/** The device the running offer is approving: its request is not shown as an ordinary card meanwhile. */
const approvingStore = linkApprovingStore;

export function useLinkOfferState(): OfferState | null {
  return useSyncExternalStore(offerState.subscribe, offerState.get, offerState.get);
}

export function useLinkApprovingDevice(): string | null {
  return useSyncExternalStore(approvingStore.subscribe, approvingStore.get, approvingStore.get);
}

/** Start a link from this (existing) device. A running one is ended first. */
export function startLinkOffer(wallet: () => OfferWallet): void {
  if (offer) {
    if (offer.handle.cancel()) offer.detach();
    // The ended offer's `done` no longer clears it (the session is replaced): end its approval here.
    approvingStore.set(null);
  }
  const log = linkLog("A");
  // False once the session is detached: its machine's later states are no one's.
  let live = true;
  // The device id this session armed (`onApproving`), so its end disarms it whatever ended it.
  let armed: string | null = null;
  // The head the check right before the grant read: the one the grant names (no older one).
  let grantHead: Awaited<ReturnType<typeof readOwnHead>> | null = null;
  const handle = offerLink(
    {
      relay: linkRelayRpc,
      timer: realTimer,
      suite: CURRENT_SUITE.id,
      async preconditions() {
        const ownHead = await readOwnHead();
        if (!ownHead) return "link-not-member";
        if (ownHead.head.roster.devices.length >= MAX_DEVICES_PER_ACCOUNT)
          return "link-device-limit";
        // Whether the wallet holds a phrase, asked without reading it: a wallet
        // imported from a private key refuses every seed-derived call (NO_MNEMONIC).
        const w = wallet();
        const password = await getInternalPassword();
        if (!w.isUnlocked) await w.unlock(password);
        try {
          (await w.getIdentityHash()).fill(0);
        } catch (err) {
          if (isNoRecoveryPhrase(err)) return "link-no-phrase";
          throw err;
        }
        return null;
      },
      joinAdmission: () => joinAdmissionOf({ rpc: getLocalFirstInfra().rpc }),
      async recheckBeforeGrant() {
        // Read again, with no fallback to the head the preconditions read: a device removed
        // or lapsed since then grants nothing.
        grantHead = await readOwnHead();
        if (!grantHead) return { reason: "link-not-member", retryAtMs: null };
        if (grantHead.head.roster.devices.length >= MAX_DEVICES_PER_ACCOUNT)
          return { reason: "link-device-limit", retryAtMs: null };
        return joinAdmissionOf({ rpc: getLocalFirstInfra().rpc });
      },
      async takeToken() {
        try {
          return encodeIntroToken(await directoryWiring().tokens.take("link"));
        } catch (err) {
          // The day's link codes used: this phone's own five, or the account's cap. Said with
          // when the next day starts; any other failure stays the use case's
          // `link-token-unavailable`.
          if (err instanceof TokensExhaustedError) {
            throw new LinkRefusedError({
              reason: err.spent === "account" ? "link-tokens-spent-account" : "link-tokens-spent",
              retryAtMs: err.nextIssueAtMs,
            });
          }
          throw err;
        }
      },
      stepUp: () => requireStepUp({ reason: "Link a new device" }),
      async readPhrase() {
        const read = await readRecoveryPhrase(wallet(), getInternalPassword);
        if (read.kind === "no-phrase") throw new DeviceLinkError("link-no-phrase");
        return read.words.join(" ");
      },
      async ownChain() {
        const now = grantHead;
        if (!now) throw new Error("the check before the grant read no chain head");
        return {
          userId: now.userId,
          accountPublicKey: now.accountPublicKey,
          genesisHash: now.head.rootHash,
          headVersion: now.head.roster.rosterVersion,
          headHash: now.head.hash,
        };
      },
      // Armed before the grant is written, not when the approval starts.
      // Only while this session is still the running one: a session ended (left,
      // replaced) before its grant arms nothing, for nothing would disarm it.
      onApproving: deviceId => {
        if (offer?.handle !== handle) return;
        armed = deviceId;
        approvingStore.set(deviceId);
        offer.approvingDeviceId = deviceId;
      },
      approve: (pin, deadlineMs, signal) => approveLinked(pin, deadlineMs, signal, log),
      log,
    },
    s => {
      if (live) offerState.set(s);
    },
  );
  offer = {
    handle,
    approvingDeviceId: null,
    detach() {
      live = false;
      if (offer === mine) offer = null;
      offerState.set(null);
    },
  };
  const mine = offer;
  void handle.done.finally(() => {
    if (offer === mine) offer = null;
    // Disarm what this session armed, even when it is no longer the running one
    // (replaced, then its grant failed): a later session's id is left alone.
    if (armed !== null && approvingStore.get() === armed) approvingStore.set(null);
  });
}

/** A link whose grant is out and which is approving its join: a screen opened now follows it. */
export function linkOfferApproving(): boolean {
  const s = offerState.get();
  return offer !== null && s !== null && (s.kind === "sending" || s.kind === "approving");
}

export function submitLinkCode(code: string): void {
  offer?.handle.submitCode(code);
}

/** The owner left the link screen: before the grant the link is aborted, after it the approval goes on. */
export function leaveLinkOffer(): void {
  // Left before the grant (the header back, the screen unmounted): ended here at once, and the
  // new phone told `link-cancelled` without the screen waiting for the write.
  if (offer?.handle.cancel()) {
    offer.detach();
    return;
  }
  const s = offerState.get();
  if (!offer || (s && (s.kind === "linked" || s.kind === "failed"))) offerState.set(null);
}

async function readOwnHead() {
  const signing = await loadThisDeviceSigning();
  const infra = getLocalFirstInfra();
  const accountPublicKey = deriveAccountIdentity(signing.seed).publicKey;
  const own = await refreshOwnRoster(
    { userId: signing.userId, deviceId: signing.deviceId, accountPublicKey },
    {
      rpc: infra.rpc,
      ownRoster: infra.ownRosterRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      clock: infra.serverClock,
    },
  );
  const seen = await infra.ownRosterRepo.find(signing.userId, "fresh");
  // A member and valid: listed by the verified head, neither removed nor lapsed.
  if (
    own.verdict.kind !== "current" ||
    !own.head ||
    seen?.self_revoked_at ||
    seen?.self_lapsed_at ||
    seen?.self_displaced_at ||
    seen?.account_vanished_at
  ) {
    return null;
  }
  return { userId: signing.userId, accountPublicKey, head: own.head };
}

async function approveLinked(
  pin: { deviceId: string; ed25519Pub: Uint8Array; x25519Pub: Uint8Array; mlkemPub: Uint8Array },
  deadlineMs: number,
  signal: AbortSignal,
  log: ReturnType<typeof linkLog>,
): Promise<LinkApprovalOutcome> {
  approvingStore.set(pin.deviceId);
  if (offer) offer.approvingDeviceId = pin.deviceId;
  // Only a device actually linked keeps its alert silenced a while after (linkApproving.ts).
  let linked = false;
  try {
    const signing = await loadThisDeviceSigning();
    const infra = getLocalFirstInfra();
    const outcome = await approveLinkedJoin(
      {
        userId: signing.userId,
        pin: {
          deviceId: pin.deviceId,
          keysHash: deviceKeysHash({
            suite: signing.cosigner.credential.suite,
            ed25519Pub: pin.ed25519Pub,
            x25519Pub: pin.x25519Pub,
            mlkemPub: pin.mlkemPub,
          }),
        },
        cosigner: signing.cosigner,
        accountPublicKey: deriveAccountIdentity(signing.seed).publicKey,
      },
      {
        db: infra.db,
        rpc: infra.rpc,
        joinRequests: infra.accountJoinRequestRepo,
        outbox: infra.outboxRepo,
        clock: () => ({
          nowMs: infra.serverClock.nowMs(),
          quantumMs: LIFETIME_POLICY.signedTimeQuantumMs,
        }),
        nowIso: () => new Date().toISOString(),
        nowMs: () => Date.now(),
        sleep: realTimer.sleep,
        deadlineMs,
        signal,
        approve: approveConfirmedJoin,
      },
    );
    if (outcome.kind === "approved") {
      linked = true;
      return "linked";
    }
    if (outcome.kind === "mismatch") {
      log("link-request-mismatch", { reason: outcome.reason });
      return "link-request-mismatch";
    }
    return outcome.kind === "taken" ? "link-challenge-taken" : "link-approval-interrupted";
  } catch (err) {
    if (err instanceof Error && err.name === "DeviceLimitError") return "link-device-limit";
    throw err;
  } finally {
    approvingStore.set(null, { linked });
  }
}

// --- D: accepting a link --------------------------------------------------------------

/** What the new phone's login screen hands the link: the typed restore's import, and the erase. */
export interface AcceptPorts {
  importAndSignIn(input: {
    phrase: string;
    userId: string;
    device: LinkedDeviceKeys;
  }): Promise<void>;
  /**
   * The existing durable erase (Remove account here), with the screen's wallet
   * lock and router, of the account THIS link imported: `rootId` is the root the
   * link session computed from the grant's phrase before the import, never the
   * one the auth store happens to hold (a failure between the
   * seed's save and the auth store's write left the phrase on the phone).
   */
  eraseImport(rootId: string): Promise<void>;
}

const acceptState = store<AcceptState | null>(null);
let accepting: AcceptLinkHandle | null = null;

export function useLinkAcceptState(): AcceptState | null {
  return useSyncExternalStore(acceptState.subscribe, acceptState.get, acceptState.get);
}

/** The arrival a link state is (`linkArrival.ts`), or none: its own screen, or the join's. */
function arrivalKindOf(s: AcceptState): LinkArrivalKind | null {
  switch (s.kind) {
    case "receiving":
    case "importing":
    case "finishing":
    case "joined":
      return s.kind;
    default:
      return null;
  }
}

/** Whether a scanned text is a code another screen reads (a friend QR). */
function isFriendQr(scanned: string): boolean {
  const parsed = parseFriendQr(scanned);
  return parsed.kind === "qr" || parsed.field !== "link";
}

async function seedOf(phrase: string): Promise<Uint8Array> {
  return MnemonicManager.mnemonicToSeed(MnemonicManager.normalizeMnemonic(phrase));
}

/** The root id a phrase's import writes under: the typed restore's own rule (`restoreFromPhrase`). */
async function rootIdOfPhrase(phrase: string): Promise<string> {
  const seed = await seedOf(phrase);
  try {
    return toHex(computeIdentityHash(seed)).substring(0, 16);
  } finally {
    seed.fill(0);
  }
}

/** Start reading a scanned link QR on this (new) device. */
export function startLinkAccept(scanned: string, ports: AcceptPorts): void {
  accepting?.cancel();
  linkArrivalStore.set(null);
  const log = linkLog("D");
  let drawn: LinkedDeviceKeys | null = null;
  let importedRootId: string | null = null;
  /** The device and account this link imported, for the arrival screen. */
  let linked: { deviceId: string; userId: string } | null = null;
  let lastState: AcceptState | null = null;
  const publishArrival = () => {
    const kind = lastState ? arrivalKindOf(lastState) : null;
    linkArrivalStore.set(
      kind ? { kind, deviceId: linked?.deviceId ?? null, userId: linked?.userId ?? null } : null,
    );
  };
  let releaseLive: (() => void) | null = null;
  const handle = acceptLink(
    scanned,
    {
      relay: linkRelayRpc,
      timer: realTimer,
      isOtherQr: isFriendQr,
      drawDevice() {
        runRngHealthCheck();
        drawn = { deviceId: mintDeviceInstallId(), keys: generateDeviceKeys() };
        return drawn;
      },
      drawEphemeral: drawLinkEphemeral,
      device: { platform: Platform.OS, displayName: thisDeviceLabel() },
      phraseValid: phrase => MnemonicManager.validateMnemonic(phrase),
      async accountPublicKeyOf(phrase) {
        const seed = await seedOf(phrase);
        try {
          const identity = deriveAccountIdentity(seed);
          identity.secretKey.fill(0);
          return identity.publicKey;
        } finally {
          seed.fill(0);
        }
      },
      async accountHeldHere(phrase) {
        const rootId = await rootIdOfPhrase(phrase);
        const accounts = await SeedStorage.listDeviceAccounts();
        return accounts.some(a => a.rootId === rootId) || (await SeedStorage.hasSeed(rootId));
      },
      async importAndSignIn(input) {
        // The account this link imports, named BEFORE anything is written: the
        // erase is keyed on it.
        importedRootId = await rootIdOfPhrase(input.phrase);
        // Live for the whole session (a kept import waits for its retry): the
        // launch sweep never clears it while this link runs.
        releaseLive ??= holdLiveImport(importedRootId);
        linked = { deviceId: input.device.deviceId, userId: input.userId };
        publishArrival();
        await ports.importAndSignIn(input);
      },
      // A chain that cannot be read is `unreachable` (verifyLinkedChain), an
      // outage the machine names apart; a throw here is this phone's own fault.
      async verifyChain(grant, signal, deadlineMs) {
        // No stack by the end of the approval window (or the link ended): the chain could not be
        // read, an outage the machine names apart — the join goes on as an ordinary one.
        const infra = await waitForInfra(signal, deadlineMs);
        if (!infra) return "unreachable";
        return verifyLinkedChain(grant, { rpc: infra.rpc, clock: infra.serverClock });
      },
      requestJoin: (deviceId, signal, deadlineMs) =>
        requestLinkedJoin(deviceId, signal, deadlineMs),
      awaitJoined: (deadlineMs, signal) => awaitLinkedJoined(deadlineMs, signal),
      async eraseImport() {
        // Only an import this link began is erased, and by its own root.
        if (!importedRootId) throw new Error("no import of this link to erase");
        dropLinkedDeviceKeys(importedRootId);
        await ports.eraseImport(importedRootId);
      },
      log,
    },
    s => {
      // An ordinary join, a failure or a sign-in to try again is no arrival: the join's own
      // screen (with its code), or the link step's.
      lastState = s;
      publishArrival();
      acceptState.set(s);
    },
  );
  accepting = handle;
  void handle.done.then(
    end => {
      // A link that ended failed with its import kept (left while its sign-in
      // waited to be tried again): the link's keys go with it, as an erase drops
      // them. Taken by a bootstrap, nothing is held to drop.
      if (end.kind === "failed" && importedRootId) dropLinkedDeviceKeys(importedRootId);
    },
    () => undefined,
  );
  void handle.done.finally(() => {
    releaseLive?.();
    if (accepting === handle) {
      accepting = null;
      // A joined link stays until its account is no longer signed in (`linkArrival.ts`).
      if (linkArrivalStore.get()?.kind !== "joined") linkArrivalStore.set(null);
    }
    // Keys drawn for a link that never reached the import are zeroed by the machine.
    drawn = null;
  });
}

/** The owner's "Try again" on a kept import whose sign-in did not reach the gateway. */
export function retryLinkSignIn(): void {
  accepting?.retrySignIn();
}

/** The login screen left: before the import the link ends; after it nothing is undone. */
export function leaveLinkAccept(): void {
  accepting?.cancel();
  const s = acceptState.get();
  if (!accepting || (s && (s.kind === "failed" || s.kind === "joined"))) acceptState.set(null);
}

/**
 * The account's stack after the sign-in, or null once `deadlineMs` passed or `signal` ended the
 * link: never a wait that outlives the link session.
 */
async function waitForInfra(signal: AbortSignal, deadlineMs: number) {
  for (;;) {
    const infra = tryGetLocalFirstInfra();
    if (infra) return infra;
    if (signal.aborted || Date.now() >= deadlineMs) return null;
    try {
      await realTimer.sleep(250, signal);
    } catch {
      return null;
    }
  }
}

/**
 * The ordinary join request, once the first bootstrap recorded this device's
 * credential with the keys the link drew (and its admission row): sent as the
 * owner's "Approve from another device" sends it (that choice made by
 * linking). A row in another state is the join's own (the account full, nobody
 * to approve, a request already sent): left to its screen.
 */
async function requestLinkedJoin(
  deviceId: string,
  signal: AbortSignal,
  deadlineMs: number,
): Promise<LinkedJoinAsk> {
  for (;;) {
    // The approval window ended (or the link did) before the bootstrap recorded this device:
    // the join's own screen takes it from here.
    if (signal.aborted || Date.now() >= deadlineMs) return "other";
    const infra = await waitForInfra(signal, deadlineMs);
    if (!infra) return "other";
    const userId = authStore.getState().userId;
    if (userId) {
      const [row, credential] = await Promise.all([
        infra.ownDeviceAdmissionRepo.find(userId, "fresh"),
        infra.ownDeviceCredentialRepo.find(deviceId, "fresh"),
      ]);
      if (row && credential) {
        if (row.device_id !== deviceId || row.path !== "join") return "other";
        if (row.status === "requested") return "requested";
        if (row.status !== "choosing") return "other";
        const signing = await loadThisDeviceSigning();
        if (signing.deviceId !== deviceId) return "other";
        const asked = await requestJoin(
          {
            userId: signing.userId,
            cosigner: signing.cosigner,
            displayName: thisDeviceLabel(),
            platform: Platform.OS,
            nowIso: new Date().toISOString(),
            deliveryKeys: await loadThisDeviceDeliveryKeys(signing, infra.serverClock.nowMs()),
          },
          {
            db: infra.db,
            rpc: infra.rpc,
            admission: infra.ownDeviceAdmissionRepo,
            wrapKey: signing.wrapKey,
            sessionKey: infra.sessionKey,
          },
        );
        return asked === "requested" ? "requested" : "other";
      }
    }
    try {
      await realTimer.sleep(1_000, signal);
    } catch {
      return "other";
    }
  }
}

/** This device listed (its admission row cleared by the bootstrap), or its request ended. */
async function awaitLinkedJoined(deadlineMs: number, signal: AbortSignal): Promise<LinkedJoinEnd> {
  while (!signal.aborted && Date.now() < deadlineMs) {
    const infra = tryGetLocalFirstInfra();
    const userId = authStore.getState().userId;
    if (infra && userId) {
      const row = await infra.ownDeviceAdmissionRepo.find(userId, "fresh");
      if (!row) {
        const listed = await infra.ownRosterRepo.find(userId, "fresh");
        if (listed?.roster_version) return "joined";
      } else if (row.status !== "requested" && row.status !== "choosing") {
        return "ended";
      }
    }
    try {
      await realTimer.sleep(2_000, signal);
    } catch {
      return "ended";
    }
  }
  return "ended";
}
