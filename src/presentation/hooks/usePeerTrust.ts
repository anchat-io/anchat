/**
 * The verification state of one contact, for display.
 *
 * Reads the local database only. The anchor, the roster and the attestation
 * were all put there by `refreshPeerTrust`; this hook never reaches the
 * network, because it feeds a banner that renders on conversation open and a
 * render path blocked on the gateway is a chat that will not open offline.
 *
 * THE SAFETY NUMBER IS OPT-IN, AND THAT IS A PERFORMANCE CONTRACT
 *
 * `accountFingerprint` is 5200 rounds of SHA-512 per account, deliberately —
 * that is what makes grinding a partial digit match expensive. It is
 * also far too slow to run on every conversation open and every contact row.
 * The status does not need it: the number changes exactly when the peer's
 * account key changes, and that is a string comparison (see
 * `derivePeerTrustStatus`). So callers that only need a badge get one for
 * free, and only the screen that actually prints the digits asks for them.
 *
 * `refresh` is the one call that goes out. The screen decides when — opening
 * verification — rather than it happening implicitly on every render.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "./useInfraReactivity";
import { authStore } from "@/state/stores/authStore";
import { getSelfAccountPublicKey } from "@/data/crypto/v2/selfAccountIdentity";
import {
  evaluateScannedCode,
  peerTrustStaleTopic,
  peerTrustTopic,
  type PeerTrust,
  type ScannedCodeOutcome,
} from "@/data/crypto/v2/peerTrust";
import { safetyNumber } from "@/data/crypto/v2/safetyNumber";
import { encodeVerificationCode } from "@/data/crypto/v2/verificationCode";
import { loadPeerTrust } from "@/core/use-cases/peerTrust/loadPeerTrust";
import { type RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { refreshPeerTrustCoalesced } from "@/presentation/hooks/peerTrustRefreshGate";
import { unverifyPeer, verifyPeer } from "@/core/use-cases/peerTrust/verifyPeer";
import {
  markRosterChangeSeen,
  type RosterSeenOutcome,
} from "@/core/use-cases/peerTrust/markRosterChangeSeen";
import { loadSelfIdentity } from "@/core/use-cases/peerTrust/selfIdentity";

const UNKNOWN: PeerTrust = { status: { kind: "unknown" }, devices: null };

interface SelfIdentity {
  userId: string;
  accountPublicKey: Uint8Array;
  /** Our own chain's pinned root. */
  rootHash: Uint8Array;
}

interface UsePeerTrustOptions {
  /** Compute the safety number. Only the verification screen needs it. */
  withNumber?: boolean;
}

interface UsePeerTrustReturn {
  trust: PeerTrust;
  loading: boolean;
  /** Null unless `withNumber` was requested. */
  safetyNumberDigits: string | null;
  /** The QR payload this device should DISPLAY for this contact. */
  verificationCode: string | null;
  refresh: () => Promise<RefreshPeerTrustResult | null>;
  verify: () => Promise<void>;
  unverify: () => Promise<void>;
  /**
   * The safety page drew the changed device list at `shownRosterVersion`: the chat's notice is
   * not shown again for it. Not a confirmation.
   */
  markRosterChangeSeen: (shownRosterVersion: number) => Promise<RosterSeenOutcome | null>;
  /**
   * Judge a scanned QR and, on a match, record the verification.
   *
   * The comparison lives here rather than in the screen so there is one place
   * that turns a camera frame into a stored attestation — and so the screen
   * cannot mark someone verified on a code it did not check.
   */
  submitScannedCode: (text: string) => Promise<ScannedCodeOutcome>;
}

export function usePeerTrust(
  peerUserId: string | null | undefined,
  options: UsePeerTrustOptions = {},
): UsePeerTrustReturn {
  const withNumber = options.withNumber === true;

  const [trust, setTrust] = useState<PeerTrust>(UNKNOWN);
  const [peerKey, setPeerKey] = useState<Uint8Array | null>(null);
  const [peerRoot, setPeerRoot] = useState<Uint8Array | null>(null);
  const [self, setSelf] = useState<SelfIdentity | null>(null);
  const [loading, setLoading] = useState(true);
  // Points at the current `refresh`, which is defined below the effect that
  // needs it. A ref rather than reordering, so the subscription does not have
  // to be torn down and rebuilt every time the callback identity changes.
  const refreshRef = useRef<() => Promise<unknown>>(async () => undefined);

  const loadSelf = useCallback(async (): Promise<SelfIdentity | null> => {
    const { userId, rootId } = authStore.getState();
    // Our root is what our own review pinned from the first genesis it
    // accepted. None yet: this device has not verified its own chain, and a
    // safety number without it would not be the number our contacts compute.
    return loadSelfIdentity({
      userId,
      rootId,
      accountPublicKey: getSelfAccountPublicKey,
      ownRoster: getLocalFirstInfra().ownRosterRepo,
    });
  }, []);

  const load = useCallback(async () => {
    if (!peerUserId) return;
    const next = await loadPeerTrust(
      { peerUserId },
      { peerTrust: getLocalFirstInfra().peerTrustRepo },
    );
    setTrust({ status: next.status, devices: next.devices });
    setPeerKey(next.peerAccountPublicKey);
    setPeerRoot(next.peerRootHash);
    setLoading(false);
  }, [peerUserId]);

  const liveInfra = useInfra();
  useEffect(() => {
    if (!peerUserId) {
      setTrust(UNKNOWN);
      setPeerKey(null);
      setPeerRoot(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    void load();
    if (!liveInfra) return;
    const off = liveInfra.emitter.on(peerTrustTopic(peerUserId), () => void load());
    // The server said this peer's roster moved. Going to the network here is
    // the point — the local copy is known to be behind, and the badge would
    // otherwise stay wrong until someone opened the verification screen.
    const offStale = liveInfra.emitter.on(peerTrustStaleTopic(peerUserId), () => {
      // A refusal (`NoSharedConversationError`, `RelationsNotWiredError`) is the
      // gate's verdict for this contact, said by name: nobody awaits this call,
      // so a throw would be an unhandled rejection.
      // MUTATION: no catch — the gate's refusals surface as unhandled rejections.
      refreshRef.current().catch(err =>
        logger.warn("peerTrust.stale_refresh_failed", {
          peerUserId,
          error: err instanceof Error ? err.name : "unknown",
        }),
      );
    });
    return () => {
      off();
      offStale();
    };
  }, [peerUserId, load, liveInfra]);

  // Only fetched when the number is wanted: reading the seed and deriving the
  // account identity is pointless work for a badge.
  useEffect(() => {
    if (!withNumber) return;
    void loadSelf().then(setSelf);
  }, [withNumber, loadSelf]);

  const number = useMemo(() => {
    if (!withNumber || !self || !peerKey || !peerRoot || !peerUserId) return null;
    return safetyNumber(self, {
      userId: peerUserId,
      accountPublicKey: peerKey,
      rootHash: peerRoot,
    });
  }, [withNumber, self, peerKey, peerRoot, peerUserId]);

  // The code this device shows carries OUR account id: the scanner uses it to
  // tell "you pointed at the wrong phone" apart from "the numbers disagree".
  const verificationCode = useMemo(
    () => (self && number ? encodeVerificationCode(self.userId, number.value) : null),
    [self, number],
  );

  const refresh = useCallback(async () => {
    if (!peerUserId) return null;
    // Through the gate: this screen and the contacts list both react to the
    // same stale signal, and a catch-up page delivers that signal once per
    // replayed event. The fetch is shared; the local re-read below is not.
    const result = await refreshPeerTrustCoalesced(peerUserId);
    await load();
    return result;
  }, [peerUserId, load]);

  refreshRef.current = refresh;

  const verify = useCallback(async () => {
    if (!peerUserId) return;
    const me = self ?? (await loadSelf());
    if (!me) throw new Error("usePeerTrust: no account identity available");
    const infra = getLocalFirstInfra();
    await verifyPeer(
      { peerUserId, self: me, nowIso: new Date().toISOString() },
      { db: infra.db, peerTrust: infra.peerTrustRepo },
    );
  }, [peerUserId, self, loadSelf]);

  const unverify = useCallback(async () => {
    if (!peerUserId) return;
    const infra = getLocalFirstInfra();
    await unverifyPeer(peerUserId, { db: infra.db, peerTrust: infra.peerTrustRepo });
  }, [peerUserId]);

  const markSeen = useCallback(
    async (shownRosterVersion: number): Promise<RosterSeenOutcome | null> => {
      if (!peerUserId) return null;
      const infra = getLocalFirstInfra();
      return markRosterChangeSeen(
        { peerUserId, shownRosterVersion },
        { db: infra.db, peerTrust: infra.peerTrustRepo },
      );
    },
    [peerUserId],
  );

  const submitScannedCode = useCallback(
    async (text: string): Promise<ScannedCodeOutcome> => {
      if (!peerUserId) return { kind: "not-ready" };
      const outcome = evaluateScannedCode(text, peerUserId, number?.value ?? null);
      if (outcome.kind === "match") await verify();
      return outcome;
    },
    [peerUserId, number, verify],
  );

  return {
    trust,
    loading,
    safetyNumberDigits: number?.digits ?? null,
    verificationCode,
    refresh,
    verify,
    unverify,
    markRosterChangeSeen: markSeen,
    submitScannedCode,
  };
}
