/**
 * A voice memo whose preview cannot load can still be sent.
 *
 * A memo is sent only once its preview LOADED it. "Still loading", "the phone is
 * locked" and "will not play" are three different answers and stay apart: a
 * locked memo waits for the unlock, a failed one is refused for good (MEDIA-014).
 */
import {
  decideVoiceMemoLoad,
  VOICE_MEMO_LOAD_BOUND_MS,
  voiceMemoSendRefusal,
  type VoiceMemoLoadInput,
} from "@/shared/voiceMemoLoad";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ERROR_CODES, voiceMemoUnplayable } from "@/shared/errorMessages";

const ready = (over: Partial<VoiceMemoLoadInput> = {}): VoiceMemoLoadInput => ({
  plain: { kind: "ready" },
  isLoaded: false,
  openTimedOut: false,
  playerError: null,
  loadTimedOut: false,
  ...over,
});

describe("the preview's load state", () => {
  it("is loaded once the player says isLoaded", () => {
    expect(decideVoiceMemoLoad(ready({ isLoaded: true }))).toEqual({ kind: "loaded" });
  });

  it("is loading while the copy opens and while the player has not said ready", () => {
    expect(decideVoiceMemoLoad(ready({ plain: { kind: "loading" } }))).toEqual({
      kind: "loading",
    });
    expect(decideVoiceMemoLoad(ready({ plain: { kind: "none" } }))).toEqual({ kind: "loading" });
    expect(decideVoiceMemoLoad(ready())).toEqual({ kind: "loading" });
  });

  it("fails when the player never loads within the bound", () => {
    expect(decideVoiceMemoLoad(ready({ loadTimedOut: true }))).toEqual({
      kind: "failed",
      reason: "load_timeout",
      boundMs: VOICE_MEMO_LOAD_BOUND_MS,
    });
    // A bound of a few seconds: a local file loads in well under one.
    expect(VOICE_MEMO_LOAD_BOUND_MS).toBeGreaterThanOrEqual(2_000);
    expect(VOICE_MEMO_LOAD_BOUND_MS).toBeLessThanOrEqual(10_000);
  });

  it("a player that loads after the bound is loaded: the bound's premise was wrong", () => {
    expect(decideVoiceMemoLoad(ready({ loadTimedOut: true, isLoaded: true }))).toEqual({
      kind: "loaded",
    });
  });

  it("fails on the player's own error, before the bound", () => {
    expect(decideVoiceMemoLoad(ready({ playerError: "Cannot Open" }))).toEqual({
      kind: "failed",
      reason: "player_error",
      error: "Cannot Open",
    });
  });

  it("fails when the decrypted copy is still opening past the bound", () => {
    // MUTATION: the opening phase unbounded — a never-settling open spins for ever.
    expect(decideVoiceMemoLoad(ready({ plain: { kind: "loading" }, openTimedOut: true }))).toEqual({
      kind: "failed",
      reason: "open_timeout",
      boundMs: VOICE_MEMO_LOAD_BOUND_MS,
    });
    // An open that settles after the bound is judged by the player, as a late load is.
    expect(decideVoiceMemoLoad(ready({ openTimedOut: true, isLoaded: true }))).toEqual({
      kind: "loaded",
    });
  });

  it("fails when the plain-media gate refused the file", () => {
    expect(
      decideVoiceMemoLoad(ready({ plain: { kind: "failed", code: "media.unseal_refused" } })),
    ).toEqual({ kind: "failed", reason: "plain_refused", code: "media.unseal_refused" });
  });

  it("a locked phone is its own state, never failed, and no bound runs out on it", () => {
    // MUTATION: locked folded into failed — a memo recorded as the phone locks is lost.
    expect(
      decideVoiceMemoLoad(
        ready({ plain: { kind: "locked" }, loadTimedOut: true, openTimedOut: true }),
      ),
    ).toEqual({
      kind: "locked",
    });
  });
});

describe("the composer's send refusal", () => {
  const URI = "file:///account/media/voice-1.m4a.sealed";

  it("sends a memo reported loaded, for that file", () => {
    expect(voiceMemoSendRefusal(URI, { uri: URI, state: { kind: "loaded" } })).toBeNull();
  });

  it("refuses a memo that is loading, locked or failed", () => {
    expect(voiceMemoSendRefusal(URI, { uri: URI, state: { kind: "loading" } })).toBe("loading");
    expect(voiceMemoSendRefusal(URI, { uri: URI, state: { kind: "locked" } })).toBe("locked");
    expect(
      voiceMemoSendRefusal(URI, {
        uri: URI,
        state: { kind: "failed", reason: "load_timeout", boundMs: VOICE_MEMO_LOAD_BOUND_MS },
      }),
    ).toBe("failed");
  });

  it("refuses with no report, or a report for another take", () => {
    expect(voiceMemoSendRefusal(URI, null)).toBe("not_reported");
    // MUTATION: the uri check dropped — the previous take's "loaded" sends this one.
    expect(
      voiceMemoSendRefusal(URI, { uri: "file:///previous.m4a", state: { kind: "loaded" } }),
    ).toBe("not_reported");
  });

  it("the failure is told by a registered code", () => {
    expect(voiceMemoUnplayable.code).toBe("MEDIA-014");
    expect(ERROR_CODES["MEDIA-014"]).toBeDefined();
  });
});

describe("the preview reads its player's own status", () => {
  // The component needs the native player: its wiring is read from source.
  const source = readFileSync(
    join(__dirname, "..", "..", "src/ui/VoiceMemoPreview/VoiceMemoPreview.tsx"),
    "utf8",
  );

  it("through usePlayerStatus, never expo's render-time status read", () => {
    // MUTATION: back to useAudioPlayerStatus — a player ready before its listener is never loaded.
    expect(source).not.toMatch(/useAudioPlayerStatus/);
    expect(source).toMatch(/usePlayerStatus</);
  });

  it("asks the player again before the bound calls it unplayable", () => {
    const bound = source.slice(source.indexOf("const timer = setTimeout(() => {"));
    // MUTATION: reread removed from the bound — a loaded memo on a stalled thread is refused.
    expect(bound.indexOf("reread()")).toBeGreaterThan(-1);
    expect(bound.indexOf("reread()")).toBeLessThan(bound.indexOf("setTimedOutPlayer("));
  });
});
