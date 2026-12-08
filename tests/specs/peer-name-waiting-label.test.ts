/**
 * A newly admitted member of a public group read every message
 * but one sender's, drawn "Waiting for their profile" (a label since replaced). Only a device of the
 * profile's owner hands over its key, so the label can stand for as long as that
 * owner has no device online.
 *
 * The rule, held here in ONE place, `peerDisplayName`:
 * a profile held → its display name; no profile but a VERIFIED handle on the row
 * (`handle_verified_for === username`) → that handle; an unverified username (a
 * blob's claim) or nothing → the named state of the missing profile. And no screen
 * draws a placeholder text of its own: every one is `profilePlaceholder`'s, reached
 * through the formatter.
 */
import fs from "node:fs";
import path from "node:path";

import {
  peerDisplayName,
  profilePlaceholder,
  requesterDisplayName,
} from "@/shared/formatters/userDisplay";

const SRC = path.join(__dirname, "..", "..", "src");
const FORMATTER = path.join("shared", "formatters", "userDisplay.ts");

// The label promised a profile that may never come (only a device
// of its owner hands the key over). In a group the person is a "Group member"; anywhere
// else this device has only an id for them: "User". No number, no id, no promise.
const WAITING = "User";
const GROUP_MEMBER = "Group member";

describe("the name a sender is drawn by", () => {
  it("a profile held: its display name", () => {
    expect(
      peerDisplayName({
        display_name: "Marta K",
        username: "marta",
        handle_verified_for: null,
        profile_state: null,
      }),
    ).toBe("Marta K");
  });

  it("no profile, a VERIFIED handle held: the handle, not the neutral label", () => {
    // MUTATION: the verified handle skipped when no profile is held — the waiting
    // label drawn although the device knows the account's proven name.
    expect(
      peerDisplayName({
        display_name: null,
        username: "marta",
        handle_verified_for: "marta",
        profile_state: "profile-grant-missing",
      }),
    ).toBe("marta");
    expect(
      peerDisplayName({
        display_name: null,
        username: "marta",
        handle_verified_for: "marta",
        profile_state: "profile-key-stale",
      }),
    ).toBe("marta");
  });

  it("no profile, an UNVERIFIED username: the neutral label (a claim is not a name)", () => {
    // MUTATION: `handle_verified_for` not compared — a claimed username drawn as a name.
    expect(
      peerDisplayName({
        display_name: null,
        username: "support",
        handle_verified_for: null,
        profile_state: "profile-grant-missing",
      }),
    ).toBe(WAITING);
    // Confirmed for ANOTHER username (a rename since): still a claim.
    expect(
      peerDisplayName({
        display_name: null,
        username: "support",
        handle_verified_for: "marta",
        profile_state: "profile-grant-missing",
      }),
    ).toBe(WAITING);
  });

  it("a group context says 'Group member'; every other context says 'User'", () => {
    // MUTATION: `inGroup` ignored by profilePlaceholder (one text for both), or the
    // old "Waiting for their profile" promise brought back.
    const stub = {
      display_name: null,
      username: null,
      handle_verified_for: null,
      profile_state: "profile-grant-missing",
    };
    expect(peerDisplayName(stub, true)).toBe(GROUP_MEMBER);
    expect(peerDisplayName(stub, false)).toBe(WAITING);
    expect(peerDisplayName(stub)).toBe(WAITING);
    expect(requesterDisplayName(stub, true)).toBe(GROUP_MEMBER);
    expect(profilePlaceholder("profile-grant-missing", true)).toBe(GROUP_MEMBER);
    // A named person in a group stays named.
    expect(peerDisplayName({ ...stub, display_name: "Marta K", profile_state: null }, true)).toBe(
      "Marta K",
    );
    // A key gone stale promises nothing either: the same neutral texts.
    expect(peerDisplayName({ ...stub, profile_state: "profile-key-stale" }, true)).toBe(
      GROUP_MEMBER,
    );
    expect(peerDisplayName({ ...stub, profile_state: "profile-key-stale" }, false)).toBe(WAITING);
    expect(profilePlaceholder("profile-key-stale", true)).not.toMatch(/waiting/i);
    expect(profilePlaceholder("profile-grant-missing", true)).not.toMatch(/\d|waiting/i);
  });

  it("nothing held but the id (a stub): the neutral label", () => {
    expect(
      peerDisplayName({
        display_name: null,
        username: null,
        handle_verified_for: null,
        profile_state: "profile-grant-missing",
      }),
    ).toBe(WAITING);
  });
});

/** Every .ts/.tsx under src, comments stripped (a comment may name the text it explains). */
function sources(): Array<{ rel: string; code: string }> {
  const out: Array<{ rel: string; code: string }> = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name)) {
        const code = fs
          .readFileSync(p, "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
        out.push({ rel: path.relative(SRC, p), code });
      }
    }
  };
  walk(SRC);
  return out;
}

describe("no screen draws a placeholder itself", () => {
  const files = sources();
  const texts = [
    "profile-grant-missing",
    "profile-key-stale",
    "profile-not-published",
    "some-other-state",
  ].map(s => profilePlaceholder(s, true));

  it("the scan reads the formatter, so it could see a text where one is", () => {
    // A scan that read nothing would pass every check below.
    const formatter = files.find(f => f.rel === FORMATTER);
    expect(formatter).toBeDefined();
    for (const t of texts) expect([t, formatter!.code.includes(t)]).toEqual([t, true]);
  });

  it("every placeholder text lives in the formatter and nowhere else", () => {
    // MUTATION: a screen writing `"Group member"` (or any other
    // placeholder) itself instead of going through `peerDisplayName`.
    const offenders = files
      .filter(f => f.rel !== FORMATTER)
      .flatMap(f => texts.filter(t => f.code.includes(t)).map(t => `${f.rel}: ${t}`));
    expect(offenders).toEqual([]);
  });

  it("only the formatter calls profilePlaceholder", () => {
    // MUTATION: a screen choosing the placeholder from `profile_state` on its own.
    const offenders = files
      .filter(f => f.rel !== FORMATTER && /\bprofilePlaceholder\s*\(/.test(f.code))
      .map(f => f.rel);
    expect(offenders).toEqual([]);
  });

  it("the participants the bubbles, replies and member lists are named from carry the verified handle", () => {
    // MUTATION: `u.handle_verified_for` dropped from useConversation's participant
    // query — the formatter would never see a verified handle and draw the neutral label.
    const hook = files.find(
      f => f.rel === path.join("presentation", "hooks", "useConversation.ts"),
    );
    expect(hook).toBeDefined();
    expect(hook!.code).toMatch(/u\.handle_verified_for,/);
    expect(hook!.code).toMatch(/handle_verified_for:\s*row\.handle_verified_for/);
    expect(hook!.code).toMatch(/u\.profile_state,/);
  });
});
