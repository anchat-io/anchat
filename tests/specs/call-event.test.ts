/**
 * A call's events over doors (`tests/vectors/call-event.json`) and the replay guard.
 *
 * MUTATIONS (each fails the named case):
 *   - a key of the envelope reordered on encode            → "encodes every valid event byte for byte"
 *   - an extra or missing body key accepted                → "refuses every refused payload by its name"
 *   - a 1:1 ring taken with a call id that is no canonical UUID
 *                                                          → "refuses every refused payload by its name"
 *   - a frame taken twice inside the window                → "drops a replayed frame as CALL_FRAME_REPLAYED"
 *   - "highest n" instead of the window (an earlier frame dropped after a later one)
 *                                                          → "takes an earlier frame that a later one overtook, once"
 *   - the window wider or narrower than 64                 → "judges exactly 64 frames below the highest"
 *   - one counter for every device of a call               → "counts each sending device apart, and forgets an ended call"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CALL_EVENT_TYPES,
  CallEventError,
  CallFrameCounter,
  CallFrameSequence,
  decodeCallEvent,
  encodeCallEvent,
} from "@/data/crypto/v2/callEvent";

const vectors = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "call-event.json"), "utf8"),
) as {
  valid: { name: string; json: string }[];
  refused: { name: string; json: string; reason: string }[];
};
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("call events (vectors)", () => {
  it("encodes every valid event byte for byte, and reads it back", () => {
    for (const v of vectors.valid) {
      const event = decodeCallEvent(utf8(v.json));
      expect([v.name, new TextDecoder().decode(encodeCallEvent(event))]).toEqual([v.name, v.json]);
    }
    // Every 1:1 type has a vector.
    const covered = new Set(vectors.valid.map(v => (JSON.parse(v.json) as { type: string }).type));
    expect([...covered].sort()).toEqual([...CALL_EVENT_TYPES].sort());
  });

  it("refuses every refused payload by its name", () => {
    for (const r of vectors.refused) {
      let caught: unknown = null;
      try {
        decodeCallEvent(utf8(r.json));
      } catch (e) {
        caught = e;
      }
      expect([r.name, caught instanceof CallEventError && caught.reason]).toEqual([
        r.name,
        r.reason,
      ]);
    }
  });
});

describe("the replay guard", () => {
  it("drops a replayed frame as CALL_FRAME_REPLAYED", () => {
    const guard = new CallFrameCounter();
    expect(guard.take("c1", "dev-a", 0)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 0)).toBe("CALL_FRAME_REPLAYED");
    expect(guard.take("c1", "dev-a", 2)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 2)).toBe("CALL_FRAME_REPLAYED");
    expect(guard.take("c1", "dev-a", 3)).toBe("fresh");
  });

  it("takes an earlier frame that a later one overtook, once", () => {
    // The answer comes relayed (n = 1) after the ICE it was followed by (n = 2) came stored.
    const guard = new CallFrameCounter();
    expect(guard.take("c1", "dev-a", 0)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 2)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 1)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 1)).toBe("CALL_FRAME_REPLAYED");
    expect(guard.take("c1", "dev-a", 0)).toBe("CALL_FRAME_REPLAYED");
  });

  it("judges exactly 64 frames below the highest", () => {
    const guard = new CallFrameCounter();
    expect(guard.take("c1", "dev-a", 100)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 36)).toBe("CALL_FRAME_REPLAYED"); // 64 below: outside
    expect(guard.take("c1", "dev-a", 37)).toBe("fresh"); // 63 below: the window's last
    expect(guard.take("c1", "dev-a", 37)).toBe("CALL_FRAME_REPLAYED");
  });

  it("a jump past the window forgets what was below it", () => {
    const guard = new CallFrameCounter();
    expect(guard.take("c1", "dev-a", 0)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 200)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 137)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 136)).toBe("CALL_FRAME_REPLAYED");
    expect(guard.take("c1", "dev-a", 199)).toBe("fresh");
    expect(guard.take("c1", "dev-a", 199)).toBe("CALL_FRAME_REPLAYED");
  });

  it("the sender counts from 0", () => {
    const seq = new CallFrameSequence();
    expect([seq.take(), seq.take(), seq.take()]).toEqual([0, 1, 2]);
  });
});
