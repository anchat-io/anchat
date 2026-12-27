/**
 * The logger writes a call id as this phone's tag of it, in one place: `scrubFields`, by the
 * field's name (`isCallIdFieldName`). Every sink sees the tag, in release too (the ring buffer),
 * and no call site has to remember.
 */
import { Logger, scrubFields } from "@/infrastructure/logger";
import { isCallIdFieldName } from "@/infrastructure/logger/callTag";
import { ringFields } from "@/calling/native/callKitRing";

type NotifyStub = {
  logTagOf(id: string): string;
  __setLogTagKey(key: Buffer | null): void;
  __reset(): void;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const notify = require("anchat-notify") as NotifyStub;

const CALL = "53179d38-91f7-4714-8242-b02ceb97b3e6";
const OTHER = "a2e1f7c0-5b8d-4e3a-9c1f-0d2b4e6f8a10";
const RING = "2026-11-08T14:03:21.517Z";
const TAG = /^#[0-9a-f]{10}$/;

beforeEach(() => {
  notify.__reset();
  notify.__setLogTagKey(Buffer.alloc(32, 7));
});

describe("the field names that name a call", () => {
  it.each([
    "callId",
    "call_id",
    "callUUID",
    "incomingCallId",
    "heldCallId",
    "askedCallId",
    "endedCallId",
    "callIds",
    "spaceId",
    "space_id",
    "ringId",
    "ringDepositId",
  ])("%s is tagged", name => {
    const value = name === "callIds" ? [CALL, OTHER] : CALL;
    const out = scrubFields({ [name]: value });
    const logged = JSON.stringify(out);
    expect(logged).not.toContain(CALL);
    expect(logged).not.toContain(OTHER);
    if (Array.isArray(out[name])) {
      // MUTATION: arrays passed through — every id of a list is in the log.
      for (const t of out[name] as string[]) expect(t).toMatch(TAG);
    } else {
      expect(out[name]).toMatch(TAG);
    }
  });

  it.each(["userId", "conversationId", "reason", "callKind", "callState", "deviceId"])(
    "%s is left as it is",
    name => {
      // The rule is not wider than it says: these are not call ids.
      expect(isCallIdFieldName(name)).toBe(false);
      expect(scrubFields({ [name]: "x-1" })).toEqual({ [name]: "x-1" });
    },
  );

  it("tags nested objects and arrays of objects, keeps an absent id absent, redacts a non-id", () => {
    const out = scrubFields({
      call: { callId: CALL, state: "RINGING" },
      rings: [{ ringId: RING }, { ringId: null }],
      callId: null,
      spaceId: undefined,
      ringDepositId: "",
      endedCallId: 42,
    });
    const logged = JSON.stringify(out);
    expect(logged).not.toContain(CALL);
    expect(logged).not.toContain(RING);
    expect((out.call as Record<string, unknown>).callId).toMatch(TAG);
    expect((out.call as Record<string, unknown>).state).toBe("RINGING");
    expect(((out.rings as unknown[])[0] as Record<string, unknown>).ringId).toMatch(TAG);
    expect(((out.rings as unknown[])[1] as Record<string, unknown>).ringId).toBeNull();
    expect(out.callId).toBeNull();
    expect(out.spaceId).toBeUndefined();
    expect(out.ringDepositId).toBe("");
    expect(out.endedCallId).toBe("[REDACTED]");
  });

  it("one id carries one tag across lines; two ids carry two", () => {
    const a1 = scrubFields({ callId: CALL }).callId;
    const a2 = scrubFields({ incomingCallId: CALL }).incomingCallId;
    const b = scrubFields({ callId: OTHER }).callId;
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
  });

  it("an upper-case UUID is the same call", () => {
    expect(scrubFields({ callUUID: CALL.toUpperCase() }).callUUID).toBe(
      scrubFields({ callId: CALL }).callId,
    );
  });
});

describe("what the logger keeps", () => {
  it("holds tags, never ids, whatever line wrote them", () => {
    const logger = new Logger();
    logger.info("call.audio_flow", { callId: CALL });
    logger.error("call.end.signal_failed", new Error("refused"), { callId: CALL });
    logger.info("call.native_decline", {
      callId: OTHER,
      ...ringFields({ kind: "mesh", ringId: RING }),
      outcome: "queued",
    });
    logger.warn("call.incoming_refused_busy", { incomingCallId: CALL, heldCallId: OTHER });
    logger.info("space.start_joined_own_live", { spaceId: OTHER, askedCallId: CALL });
    const kept = JSON.stringify(logger.snapshot());
    // MUTATION: the rule dropped from scrubFields — every id is in the buffer.
    // MUTATION: the suffix rule narrowed to the name `callid` — `incomingCallId` passes raw.
    expect(kept).not.toContain(CALL);
    expect(kept).not.toContain(OTHER);
    expect(kept).not.toContain(RING);
    const first = logger.snapshot()[0].fields as Record<string, unknown>;
    expect(first.callId).toBe(notify.logTagOf(CALL));
  });

  it("an error's details are tagged the same way", () => {
    const logger = new Logger();
    const err = Object.assign(new Error("refused"), { details: { callId: CALL } });
    logger.error("call.x", err);
    expect(JSON.stringify(logger.snapshot())).not.toContain(CALL);
  });

  it("says #nokey, never the id, while no account is signed in", () => {
    notify.__setLogTagKey(null);
    expect(scrubFields({ callId: CALL }).callId).toBe("#nokey");
  });
});
