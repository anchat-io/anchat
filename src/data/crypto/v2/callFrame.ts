/**
 * What a call signaling frame looks like on the wire.
 *
 * The same shape as a direct message — roster device id → that device's
 * envelope — under its own `type`. The envelopes inside are the DM pipeline's
 * (bootstrap, ratchet, confirm). The distinct type is so a frame is refused
 * BEFORE any reader is chosen: a frame read as a message, or a message as a
 * frame, would be reported as an envelope that failed to open, which is a
 * different fact.
 *
 * TWO CHANNELS, NAMED ON THE FRAME
 *
 * - `call` — a 1:1 call: sessions of the call domain, held in memory for the
 *   one call (3A.1). A message reader cannot open these.
 * - `message` — a group call's control frames: the pairwise message sessions,
 *   the channel sender keys are handed over on (3A.4).
 *
 * Which reader opens a frame is read off it rather than guessed from the call
 * it arrived for: a wrong guess reports a readable frame as a broken one.
 *
 * A signaling frame is momentary and addressed to the devices in a call right
 * now. It is never stored, so it carries no version column to agree with.
 *
 * A SUITE PER ENVELOPE (version 2, a mixed pair)
 *
 * The devices of one call can hold sessions of different suites, so the frame
 * no longer declares one suite for all of them: each envelope declares the suite
 * of the session it was sealed on, `to: { device_id: { s: suite, e: base64 } }`.
 * The declaration is only that: the labelled plaintext inside carries the sealed
 * copy, and the reader compares the declaration, the sealed copy and the suite of
 * its own session that opened it — any two that differ are a named mismatch.
 * Version 1 (one top-level `suite`) is refused like every unknown version.
 *
 * AN ENVELOPE THAT TRAVELLED ALONE DECLARES NOTHING. A 1:1 or a group call's frame
 * goes through the contacts' doors one device's envelope at a time, never
 * as the frame: the receiver hands it on as a door frame (`doorFrame`), whose
 * envelope's declared suite is `null` — no declaration exists, which is a fact of
 * its own, not a suite. The sealed copy is still compared with the session's.
 */

import { fromBase64, toBase64 } from "../utils/encoding";
import { requireSessionSuite } from "./cipherSuite";

const FRAME_TYPE = "call";
const FRAME_VERSION = 2;

class CallFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallFrameError";
  }
}

/** One device's envelope, and the suite of the session it was sealed on. */
export interface CallFrameEnvelope {
  /**
   * The suite the frame DECLARES for this envelope: what its sealer's session
   * runs. Compared by the reader with the plaintext's sealed copy and with its
   * own session's (`openCallFrame`, `CallCrypto`).
   */
  suite: number;
  envelope: Uint8Array;
}

/** An envelope as read back: `suite` null for one that travelled alone (`doorFrame`). */
export interface ParsedCallFrameEnvelope {
  suite: number | null;
  envelope: Uint8Array;
}

/** Roster device id → that device's envelope. */
type CallFrameEnvelopes = Map<string, CallFrameEnvelope>;

/** Which sessions a frame's envelopes were sealed on. */
type CallFrameChannel = "call" | "message";

interface ParsedCallFrame {
  channel: CallFrameChannel;
  envelopes: Map<string, ParsedCallFrameEnvelope>;
}

export function encodeCallFrame(
  envelopes: CallFrameEnvelopes,
  channel: CallFrameChannel,
): Record<string, unknown> {
  if (envelopes.size === 0) {
    // A frame addressed to nobody is dropped by every receiver, which reads in a
    // capture exactly like a frame that failed to open.
    throw new CallFrameError("refusing to encode a call frame with no recipients");
  }
  const to: Record<string, { s: number; e: string }> = {};
  for (const [deviceId, { suite, envelope }] of envelopes) {
    if (deviceId === "") throw new CallFrameError("envelope addressed to an empty device id");
    to[deviceId] = {
      s: requireSessionSuite(suite, "call frame envelope"),
      e: toBase64(envelope),
    };
  }
  return { type: FRAME_TYPE, v: FRAME_VERSION, channel, to };
}

/**
 * What marks a door frame as built HERE (`doorFrame`), never read off the wire: a
 * module-private symbol, which no JSON a relay writes can carry. A
 * door frame declares nothing, so a relay that could rewrite `to: {d: {s, e}}` as
 * `door: {d: e}` would strip a declaration the reader may come to rely on.
 */
const BUILT_HERE = Symbol("callFrame.door");

/**
 * The frame a receiver hands on for ONE envelope that came through a door, alone
 * (see the header). Never sent: `encodeCallFrame` is the only writer of the wire,
 * and `parseCallFrame` refuses a door frame that was not built by this function.
 */
export function doorFrame(deviceId: string, envelope: Uint8Array): Record<string, unknown> {
  if (deviceId === "") throw new CallFrameError("envelope addressed to an empty device id");
  return {
    type: FRAME_TYPE,
    v: FRAME_VERSION,
    channel: "call",
    door: { [deviceId]: toBase64(envelope) },
    [BUILT_HERE]: true,
  };
}

/** The channel a frame names, or null when it names none this build knows. */
export function callFrameChannel(data: unknown): CallFrameChannel | null {
  if (!isCallFrame(data)) return null;
  const channel = (data as { channel?: unknown }).channel;
  return channel === "call" || channel === "message" ? channel : null;
}

/** True when `data` claims to be a call frame. Says nothing about whether it is valid. */
function isCallFrame(data: unknown): boolean {
  return (
    typeof data === "object" && data !== null && (data as { type?: unknown }).type === FRAME_TYPE
  );
}

/**
 * Read a frame back. Strict, and throws rather than salvaging: a frame that is
 * not exactly this shape is one whose envelopes cannot be trusted to belong to
 * the devices they are filed under. A suite this build does not know, on any
 * envelope, travels as itself (`UnsupportedSuiteError`).
 */
export function parseCallFrame(data: unknown): ParsedCallFrame {
  if (!isCallFrame(data)) throw new CallFrameError("not a call frame");
  const p = data as {
    v?: unknown;
    suite?: unknown;
    channel?: unknown;
    to?: unknown;
    door?: unknown;
  };
  if (p.v !== FRAME_VERSION) {
    throw new CallFrameError(`unsupported call frame version ${String(p.v)}`);
  }
  if (p.door !== undefined) {
    // MUTATION: the mark not asked — a relay turns a declared envelope into a door
    // frame and the declaration is gone.
    if ((data as { [BUILT_HERE]?: unknown })[BUILT_HERE] !== true) {
      throw new CallFrameError("a door frame is never sent: refused from the wire");
    }
    return parseDoorFrame(p);
  }
  // MUTATION: a top-level suite tolerated — version 1's one declaration for all.
  if ("suite" in p)
    throw new CallFrameError("a version-2 call frame declares a suite per envelope");
  if (p.channel !== "call" && p.channel !== "message") {
    throw new CallFrameError(`unknown call frame channel ${String(p.channel)}`);
  }
  if (typeof p.to !== "object" || p.to === null || Array.isArray(p.to)) {
    throw new CallFrameError("call frame has no envelope map");
  }
  const envelopes = new Map<string, ParsedCallFrameEnvelope>();
  for (const [deviceId, value] of Object.entries(p.to as Record<string, unknown>)) {
    const v = value as { s?: unknown; e?: unknown } | null;
    if (
      typeof v !== "object" ||
      v === null ||
      Array.isArray(v) ||
      Object.keys(v).length !== 2 ||
      typeof v.e !== "string" ||
      v.e === ""
    ) {
      throw new CallFrameError(`envelope for ${deviceId} is not { s, e }`);
    }
    envelopes.set(deviceId, {
      suite: requireSessionSuite(v.s, `call frame envelope for ${deviceId}`),
      envelope: fromBase64(v.e),
    });
  }
  if (envelopes.size === 0) throw new CallFrameError("call frame carries no envelopes");
  return { channel: p.channel, envelopes };
}

/** A `doorFrame`: one envelope, nothing declared. */
function parseDoorFrame(p: { door?: unknown; to?: unknown; suite?: unknown; channel?: unknown }) {
  if (p.to !== undefined || p.suite !== undefined || p.channel !== "call") {
    throw new CallFrameError("a door frame carries one envelope and nothing else");
  }
  const entries =
    typeof p.door === "object" && p.door !== null && !Array.isArray(p.door)
      ? Object.entries(p.door as Record<string, unknown>)
      : [];
  if (entries.length !== 1 || typeof entries[0][1] !== "string" || entries[0][1] === "") {
    throw new CallFrameError("a door frame carries exactly one envelope");
  }
  const [deviceId, e] = entries[0] as [string, string];
  return {
    channel: "call" as const,
    envelopes: new Map<string, ParsedCallFrameEnvelope>([
      [deviceId, { suite: null, envelope: fromBase64(e) }],
    ]),
  };
}
