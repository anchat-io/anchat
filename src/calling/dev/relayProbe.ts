/**
 * relayProbe — DEV-ONLY in-app TURN relay health check.
 *
 * The ONLY true "does the TURN relay actually bind?" test: mints real
 * credentials via TurnService (per-user JWT — this is why the CLI preflight
 * can't do it), opens an RTCPeerConnection with `iceTransportPolicy:"relay"`,
 * and counts relay candidates gathered within the window. Zero relay
 * candidates with credentials present = the relay is unreachable or the
 * gateway's minting secret diverged from the TURN server's validating secret
 * (the class of failure the platform asked us to report).
 *
 * Companion to `scripts/dev/call-preflight.mjs` (the CLI half). Run a call
 * test session ONLY when both are green.
 *
 * Surface: registered as `globalThis.relayProbe` from GlobalCallOverlay's
 * init effect under __DEV__ — run it from the RN debugger console, or call
 * `runRelayProbe()` from any dev code path. Pure diagnostics: no app state
 * touched, the peer connection is closed on exit.
 */

import { RTCPeerConnection } from "react-native-webrtc";
import type { TurnService } from "@/infrastructure/turn";

const PROBE_WINDOW_MS = 5_000;

interface RelayProbeResult {
  ok: boolean;
  relayCandidates: number;
  totalCandidates: number;
  uris: string[];
  durationMs: number;
  error?: string;
}

export async function runRelayProbe(turnService: TurnService): Promise<RelayProbeResult> {
  const started = Date.now();
  // A probe is a call of its own: it takes a credential no call will ever be handed.
  const probeId = `relay-probe:${started}`;
  const fresh = await turnService.ensureFresh(probeId);
  if (!fresh.ok) {
    const result: RelayProbeResult = {
      ok: false,
      relayCandidates: 0,
      totalCandidates: 0,
      uris: [],
      durationMs: Date.now() - started,
      error: `turn.credentials failed: ${fresh.reason}`,
    };
    console.log("[relayProbe] 🔴", result);
    return result;
  }

  const iceServers = await turnService.getIceServers(probeId);
  const uris = iceServers.flatMap(s => (Array.isArray(s.urls) ? s.urls : [s.urls]));

  const pc = new RTCPeerConnection({
    iceServers,
    iceTransportPolicy: "relay",
  } as never);

  let relayCandidates = 0;
  let totalCandidates = 0;

  const gathering = new Promise<void>(resolve => {
    const timer = setTimeout(resolve, PROBE_WINDOW_MS);
    (
      pc as never as { onicecandidate: (ev: { candidate: { candidate: string } | null }) => void }
    ).onicecandidate = ev => {
      if (!ev.candidate) {
        // null candidate = gathering complete
        clearTimeout(timer);
        resolve();
        return;
      }
      totalCandidates++;
      if (/ typ relay(\s|$)/.test(ev.candidate.candidate)) relayCandidates++;
    };
  });

  try {
    // A data channel forces ICE gathering without any media permission.
    pc.createDataChannel("relay-probe");
    const offer = await pc.createOffer({});
    await pc.setLocalDescription(offer);
    await gathering;
  } catch (err) {
    const result: RelayProbeResult = {
      ok: false,
      relayCandidates,
      totalCandidates,
      uris,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
    console.log("[relayProbe] 🔴", result);
    pc.close();
    return result;
  }

  pc.close();
  const result: RelayProbeResult = {
    ok: relayCandidates > 0,
    relayCandidates,
    totalCandidates,
    uris,
    durationMs: Date.now() - started,
    ...(relayCandidates === 0
      ? {
          error:
            "credentials minted but ZERO relay candidates bound — TURN server unreachable or mint/validate secret divergence (report on feat #124)",
        }
      : {}),
  };
  console.log(result.ok ? "[relayProbe] 🟢" : "[relayProbe] 🔴", result);
  return result;
}
