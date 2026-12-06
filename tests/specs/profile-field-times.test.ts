/**
 * Bug-1595: two devices of one account edit the same profile field; the LATER edit wins, field
 * by field, not the publish that arrives last (the Pixel's offline bio
 * overwrote the iPhone's later one). The sealed profile keeps when each field was set (format 2,
 * seconds); the publisher and the lay under a queued publish judge with one rule.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fieldTimesAfter, fieldsStillOwn } from "@/core/use-cases/profile/profileContent";
import {
  AVATAR_NONE,
  PROFILE_PADDED_BYTES,
  decodeProfilePlaintext,
  encodeProfilePlaintext,
  profileSecondOf,
  type ProfilePlaintext,
} from "@/data/crypto/v2/profileWire";
import { cardOf } from "@/data/crypto/v2/profileBlob";

const MIN = 60_000;
const SEC = 1000;
const base: ProfilePlaintext = {
  suite: 1,
  userId: "u1",
  epoch: 1,
  version: 7,
  username: "pix100",
  displayName: "A1",
  bio: "bio iPhone",
  avatar: { kind: AVATAR_NONE },
  ghostTrail: false,
  screenshotBlock: false,
};

describe("the later edit of a field wins", () => {
  it("the race seen on phones: an offline name and bio against another device's later bio", () => {
    const offlineEdit = 1_000 * MIN; // the Pixel, offline: name and bio
    const server = { bio: profileSecondOf(1_005 * MIN) }; // the iPhone's bio, later
    // The name is still the Pixel's (nobody else set it); the bio is the iPhone's.
    expect(fieldsStillOwn(["display_name", "bio"], offlineEdit, server)).toEqual(["display_name"]);
    // MUTATION: arrival order again — both fields kept, the later bio lost.
  });

  it("the same second is the publish's own; a row from before the stamp loses to any time", () => {
    expect(fieldsStillOwn(["bio"], 1_005 * SEC + 300, { bio: 1_005 })).toEqual(["bio"]);
    // Seen on phones: edits 20 s apart in one minute, the later one the iPhone's.
    expect(fieldsStillOwn(["bio"], 87_747 * SEC, { bio: 87_767 })).toEqual([]);
    expect(fieldsStillOwn(["bio"], 0, { bio: 1 })).toEqual([]);
    expect(fieldsStillOwn(["bio"], 0, undefined)).toEqual(["bio"]);
  });

  it("a publish stamps only the fields it set, never lowers a time", () => {
    expect(fieldTimesAfter({ bio: 900, avatar: 50 }, ["display_name"], 1_000 * SEC)).toEqual({
      bio: 900,
      avatar: 50,
      display_name: 1_000,
    });
    expect(fieldTimesAfter({ bio: 2_000 }, ["bio"], 1_000 * SEC)).toEqual({ bio: 2_000 });
  });

  it("format 2 round-trips the times; format 1 reads as no times; the card carries none", () => {
    const timed = { ...base, setAt: { display_name: 1_000, bio: 1_005 } };
    expect(decodeProfilePlaintext(encodeProfilePlaintext(timed)).setAt).toEqual(timed.setAt);
    // A format-1 plaintext (before field times): the same bytes with format 1 and no times section.
    const v1 = encodeProfilePlaintext({ ...base, setAt: {} });
    v1[0] = 1;
    const flagsAt = v1.lastIndexOf(0x80) - 2; // flags, then the empty times count (0)
    v1.copyWithin(flagsAt + 1, flagsAt + 2);
    v1[PROFILE_PADDED_BYTES - 1] = 0;
    expect(decodeProfilePlaintext(v1).setAt).toEqual({});
    expect(cardOf(timed).setAt).toEqual({});
  });

  it("times out of order or zero are refused, so one profile has one encoding", () => {
    const bytes = encodeProfilePlaintext({ ...base, setAt: { display_name: 1, bio: 2 } });
    const at = bytes.indexOf(2, bytes.lastIndexOf(0x80) - 12); // the count byte (2 fields)
    // Swap the two codes: 3 (bio) before 2 (display_name).
    const swapped = Uint8Array.from(bytes);
    swapped[at + 1] = 3;
    swapped[at + 6] = 2;
    expect(() => decodeProfilePlaintext(swapped)).toThrow(/ascending/);
  });

  it("the publisher and the lay under a queued publish use the one rule", () => {
    const read = (f: string) => readFileSync(join(__dirname, "../../src", f), "utf8");
    expect(read("infrastructure/profile/ProfilePublisher.ts")).toMatch(
      /fieldsStillOwn\(payload\.fields, payload\.set_at, server\.content\.setAt\)/,
    );
    expect(read("infrastructure/profile/ProfileSync.ts")).toMatch(
      /fieldsStillOwn\(\[c\.field\], c\.setAt, outcome\.plaintext\.setAt\)/,
    );
  });
});
