/**
 * A voice memo plays to its end with the screen off, and the screen stays on while
 * it plays (the screen turned off and the memo stopped).
 * Read from the source: the hook needs expo-audio's native player to run.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(
  join(__dirname, "..", "..", "src/features/chats/hooks/useMemoAudioPlayer.ts"),
  "utf8",
);

describe("voice memo playback and the screen", () => {
  it("every playback audio mode lets the memo go on in the background", () => {
    const modes = src.match(/setAudioModeAsync\(\{[\s\S]*?\}\)/g) ?? [];
    // Not vacuous: both places that set the playback mode are found.
    expect(modes.length).toBe(2);
    // MUTATION: shouldPlayInBackground dropped from either — the memo stops when the screen goes off.
    for (const m of modes) expect(m).toContain("shouldPlayInBackground: true");
  });

  it("holds the screen awake while a memo plays, under that memo's own tag", () => {
    // MUTATION: no keep-awake — the screen turns off a minute into a long memo.
    expect(src).toMatch(/if \(!messageId \|\| !audioAttachment \|\| !isPlaying\) return;/);
    expect(src).toContain("activateKeepAwakeAsync(tag)");
    // MUTATION: the hold never released — the screen stays on after the memo ends.
    expect(src).toContain("deactivateKeepAwake(tag)");
    // MUTATION: one shared tag — one memo's end releases another's hold.
    expect(src).toContain("return `voice-memo-playback:${messageId}`;");
  });

  it("never holds the screen app-wide", () => {
    // MUTATION: a keep-awake with no tag (the whole app) — an idle unlocked phone leaves the chats open.
    expect(src).not.toMatch(/activateKeepAwakeAsync\(\)/);
  });
});

describe("the player is paused only when its bubble goes", () => {
  it("the unmount cleanup does not depend on the playing status", () => {
    // MUTATION: playing back in the cleanup's deps — coming back to the front after a
    // memo played locked runs the cleanup and pauses it (Pixel).
    expect(src).toContain("}, [messageId, player]);");
    expect(src).not.toContain("}, [message?.message_id, player, playerStatus.playing]);");
    // MUTATION: the slot kept — the coordinator still thinks the memo plays; the next tap does nothing.
    expect(src).toMatch(/if \(!playingRef\.current\) return;\s*if \(messageId\) releaseSlot\(messageId\);/);
  });
});
