/**
 * Seen on an iPhone XR added by QR: the contacts' profile keys arrived while the chats
 * list was on screen, the four avatars were downloaded and decrypted, and the list kept drawing
 * them unreadable until it was mounted again.
 *
 * UserAvatar's view state (spinner, error, session wait) is not keyed to the avatar it was set
 * for, and its load returned at once — before settling that state — when the session map already
 * held the file. A load cancelled mid-download (spinner up) and followed by one that found the
 * file the cancelled download had just stored drew the spinner for good; a failure of the props
 * before the key arrived hid the file for good. Every load now starts from the settled view
 * (`startOfLoad`), and a file found or fetched settles it (`showFile`).
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { SETTLED_VIEW, startOfLoad } from "@/ui/UserAvatar/avatarFetchOutcome";

const avatar = fs.readFileSync(
  path.join(__dirname, "../../src/ui/UserAvatar/UserAvatar.tsx"),
  "utf8",
);

describe("an avatar load never keeps the state of the load before it", () => {
  it("a load that finds the file held fetches nothing and starts from the settled view", () => {
    // MUTATION: keep the spinner (imageLoading: true) or the error — the list's stuck avatars.
    expect(startOfLoad(true)).toEqual({ view: SETTLED_VIEW, fetch: false });
    expect(SETTLED_VIEW).toEqual({
      imageLoading: false,
      imageError: false,
      awaitingSession: false,
      cause: null,
    });
  });

  it("a load with no file held fetches, from the settled view", () => {
    expect(startOfLoad(false)).toEqual({ view: SETTLED_VIEW, fetch: true });
  });

  it("UserAvatar applies the start view before the held-file return", () => {
    const apply = avatar.indexOf("applyView(start.view);");
    const ret = avatar.indexOf("if (!start.fetch) return;");
    // MUTATION: the return before the view is applied — the stale spinner/error stays.
    expect(apply).toBeGreaterThan(0);
    expect(ret).toBeGreaterThan(apply);
    // The early return of the effect is no longer one that skips the view.
    expect(avatar).not.toMatch(/if \(sessionAvatarUri\(fastCacheKey\) !== null\) \{\s*return;/);
  });

  it("every file a load lands is shown through showFile, which settles the view", () => {
    expect(avatar).toMatch(
      /const showFile = \(key: string, uri: string\) => \{\s*setLocalImage\(\{ key, uri \}\);\s*applyView\(SETTLED_VIEW\);/,
    );
    // MUTATION: a success site that sets the file but leaves the 15 s timeout's error in place.
    expect(avatar.match(/setLocalImage\(\{/g)?.length).toBe(1);
    expect(avatar.match(/showFile\(/g)?.length).toBe(6);
  });
});
