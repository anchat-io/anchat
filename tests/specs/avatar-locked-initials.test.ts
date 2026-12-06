/**
 * A call on a locked Pixel drew the caller's avatar as a black circle. The
 * sealed picture cannot be read while the phone is locked (the media key is under the history
 * key), and SealedImage drew an empty box of the image's size in its place. The
 * avatar shows its initials then, and the picture after the unlock.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const read = (rel: string) => fs.readFileSync(path.join(__dirname, "../../src", rel), "utf8");

describe("a sealed avatar the lock keeps shut shows the initials", () => {
  it("SealedImage draws its stand-in while locked, before any empty box", () => {
    const img = read("ui/SealedImage/SealedImage.tsx");
    const locked = img.indexOf(
      'state.kind === "locked" || readRetry.awaitingUnlock) && whileLocked',
    );
    // MUTATION: no stand-in — the empty box (a black circle on an avatar).
    expect(locked).toBeGreaterThan(0);
    expect(locked).toBeLessThan(img.indexOf("<View style={style as StyleProp<ViewStyle>} />"));
  });

  it("both of UserAvatar's sealed pictures hand it the initials", () => {
    const avatar = read("ui/UserAvatar/UserAvatar.tsx");
    expect(avatar.match(/whileLocked=\{lockedStandIn\}/g)?.length).toBe(2);
    expect(avatar).toMatch(
      /const lockedStandIn = backdrop \? backdropPlaceholder : initialsPlaceholder;/,
    );
  });
});
