/**
 * How a voice memo's take ends (`voiceMemoTakeEnd.ts`): one stop per take, and what a take
 * the system ended does differently from one the person stopped.
 *
 * A call ringing mid-memo stops the iOS recorder under the take; the take then ends by the
 * system's event, and the person's tap can arrive at the same moment. The stop is claimed
 * once; the audio session a call may own now is left alone; a take the system ended before
 * any sound was captured is discarded without "No sound was recorded".
 */
import { afterTake, endsTakeOnSystemEnd, TakeStop } from "@/ui/ChatInput/voiceMemoTakeEnd";

describe("one stop per take", () => {
  it("the first claims it; every other caller returns until it is released", () => {
    const stop = new TakeStop();
    expect(stop.claim()).toBe(true);
    // MUTATION: claimed twice — the tap and the system's end both reach the native stop.
    expect(stop.claim()).toBe(false);
    expect(stop.claim()).toBe(false);
    stop.release();
    // The next take's stop.
    expect(stop.claim()).toBe(true);
  });
});

describe("the system's end of a take", () => {
  it("ends a take that captured sound, whatever stopped the engine", () => {
    for (const reason of ["interruption", "route_change", "media_reset"]) {
      expect(endsTakeOnSystemEnd({ reason, recorderLive: true, capturedMs: 1200 })).toBe(true);
    }
  });

  it("before the first sound only an interruption ends it; a route change or a reset is left to the re-acquire", () => {
    // A ring in the take's first moment: ended (and discarded quietly, below).
    expect(endsTakeOnSystemEnd({ reason: "interruption", recorderLive: true, capturedMs: 0 })).toBe(
      true,
    );
    // MUTATION: ended — a headset plugged in while arming loses the take the re-acquire
    // would have recovered on the new route.
    for (const reason of ["route_change", "media_reset"]) {
      expect(endsTakeOnSystemEnd({ reason, recorderLive: true, capturedMs: 0 })).toBe(false);
    }
  });

  it("a recorder the composer no longer holds ends nothing", () => {
    // MUTATION: obeyed — an end queued for a torn-down recorder stops the re-acquired take.
    for (const reason of ["interruption", "route_change"]) {
      expect(endsTakeOnSystemEnd({ reason, recorderLive: false, capturedMs: 900 })).toBe(false);
    }
  });
});

describe("after a take", () => {
  it("a take the person stopped: the players go back to playback, an empty take is a failure said aloud", () => {
    expect(
      afterTake({ endedBySystem: false, capturedNothing: false, stallReported: false }),
    ).toEqual({ sayNoSound: false, emptyIsFailure: false, resetAudioMode: true });
    expect(
      afterTake({ endedBySystem: false, capturedNothing: true, stallReported: false }),
    ).toEqual({ sayNoSound: true, emptyIsFailure: true, resetAudioMode: true });
    // Already said by the arming sequence: said once.
    expect(afterTake({ endedBySystem: false, capturedNothing: true, stallReported: true })).toEqual(
      {
        sayNoSound: false,
        emptyIsFailure: true,
        resetAudioMode: true,
      },
    );
  });

  it("a take the system ended leaves the audio session alone, kept or not", () => {
    for (const capturedNothing of [false, true]) {
      // MUTATION: reset anyway — the category of a ringing call's session is changed.
      expect(
        afterTake({ endedBySystem: true, capturedNothing, stallReported: false }).resetAudioMode,
      ).toBe(false);
    }
  });

  it("a take the system ended before any sound is discarded quietly, never as a failure", () => {
    // MUTATION: said — "No sound was recorded" over a ringing call.
    expect(afterTake({ endedBySystem: true, capturedNothing: true, stallReported: false })).toEqual(
      {
        sayNoSound: false,
        emptyIsFailure: false,
        resetAudioMode: false,
      },
    );
  });
});
