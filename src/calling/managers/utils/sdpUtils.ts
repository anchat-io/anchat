/**
 * SDP Utility Functions
 */

/**
 * Strip host ICE candidates from SDP to prevent local IP leakage.
 * Host candidates contain the device's local/private IP address.
 * Since we force relay mode, these are unnecessary and a privacy risk.
 */
function stripHostCandidatesFromSDP(sdp: string): string {
  return sdp
    .split("\n")
    .filter(line => !(line.startsWith("a=candidate:") && line.includes(" typ host ")))
    .join("\n");
}

/**
 * Serialize a session description for the signaling wire, with host
 * candidates stripped from the actual SDP body.
 *
 * This is the ONLY correct order: the old call-site pattern
 * `stripHostCandidatesFromSDP(JSON.stringify(desc))` was a structural no-op
 * — inside a JSON string the SDP's \r\n are escaped two-char sequences, so
 * the line split never saw a line starting with "a=candidate:". Harmless
 * while these SDPs carried no candidates (pure trickle + relay-only), but
 * load-bearing now that vanilla ICE embeds candidates in offers.
 */
export function serializeSdpForWire(description: {
  type?: string | null;
  sdp?: string | null;
}): string {
  return JSON.stringify({
    type: description.type,
    sdp: stripHostCandidatesFromSDP(description.sdp ?? ""),
  });
}
