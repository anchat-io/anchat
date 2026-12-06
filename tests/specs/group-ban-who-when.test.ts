/**
 * A banned row on Group Info says who banned the person and when
 * ("Banned by Maria · 3 Nov"), read from `group_bans.banned_by` / `banned_at` (or a
 * private group's `group_admin_state`), which were stored and never shown.
 *
 * Privacy: the banning admin is named through
 * `knownPeerName` — a display name, else a VERIFIED handle, else "an admin" — never
 * the username inside a
 * profile blob, which is its owner's claim. The row's avatar,
 * name and that line are inside their `PrivacyShield`s.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { GroupBanRepository, type BannedPerson } from "@/data/repositories/GroupBanRepository";
import { banDate, bannedByName, bannedLine } from "@/features/profile/bannedLine";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const NOW = new Date(2026, 10, 24, 12, 0, 0);
const NOV_3 = new Date(2026, 10, 3, 9, 30, 0).getTime();

const who = (over: Partial<BannedPerson> = {}): BannedPerson => ({
  conversation_id: "g",
  user_id: "banned",
  banned_by: "admin",
  banned_at: NOV_3,
  server_seq: 7,
  display_name: "Lena",
  username: null,
  handle_verified_for: null,
  profile_state: null,
  profile_picture_url: null,
  avatar_encryption_key: null,
  banned_by_display_name: null,
  banned_by_username: null,
  banned_by_handle_verified_for: null,
  banned_by_profile_state: null,
  banned_by_deleted_at: null,
  ...over,
});

describe("the words of a banned row", () => {
  it("names the admin by their display name, and the day", () => {
    expect(bannedLine(who({ banned_by_display_name: "Maria" }), "me", NOW)).toBe(
      "Banned by Maria · 3 Nov",
    );
  });

  it("never names the admin by a claimed username; a verified handle is a name", () => {
    // MUTATION: a `banned_by_display_name || banned_by_username` fallback.
    const claimed = bannedByName(who({ banned_by_username: "maria_claims" }), "me");
    expect(claimed).not.toContain("maria_claims");
    expect(
      bannedByName(
        who({ banned_by_username: "maria", banned_by_handle_verified_for: "maria" }),
        "me",
      ),
    ).toBe("maria");
  });

  it("names an admin this phone knows no name for as 'an admin', never a placeholder person", () => {
    // MUTATION: peerDisplayName — "Banned by Group member".
    expect(bannedByName(who({ banned_by_profile_state: "profile-grant-missing" }), "me")).toBe(
      "an admin",
    );
    expect(bannedByName(who(), "me")).toBe("an admin");
  });

  it("says 'you' for the viewer's own ban, and a vanished admin as 'an admin'", () => {
    expect(bannedLine(who({ banned_by: "me", banned_by_display_name: "Me" }), "me", NOW)).toBe(
      "Banned by you · 3 Nov",
    );
    expect(
      bannedByName(
        who({ banned_by_display_name: "Old", banned_by_deleted_at: "2026-11-01T00:00:00Z" }),
        "me",
      ),
    ).toBe("an admin");
  });

  it("leaves a date it cannot read out, never the epoch; another year carries its year", () => {
    // MUTATION: `new Date(0)` drawn as "1 Jan 1970".
    expect(bannedLine(who({ banned_by_display_name: "Maria", banned_at: 0 }), "me", NOW)).toBe(
      "Banned by Maria",
    );
    expect(banDate(Number.NaN, NOW)).toBeNull();
    expect(banDate(new Date(2025, 2, 9).getTime(), NOW)).toBe("9 Mar 2025");
  });
});

describe("the list reads the banning admin beside the banned person", () => {
  let f: LocalDbFixture;
  const T = "2026-11-05T10:00:00.000Z";

  beforeEach(async () => {
    f = await makeLocalDb();
  });

  it("joins the admin's name columns, for a public and a private group", async () => {
    f.raw
      .prepare(`INSERT INTO group_bans VALUES ('g', 'p1', 'a1', ?, 3), ('g', 'p2', 'a2', ?, 4)`)
      .run(NOV_3, NOV_3 + 1);
    f.raw.prepare(`INSERT INTO group_admin_state VALUES ('g', 'p3', 1, 'a1', ?)`).run(NOV_3 + 2);
    f.raw
      .prepare(
        `INSERT INTO users (user_id, display_name, username, handle_verified_for, created_at, updated_at)
         VALUES ('a1', 'Maria', 'maria', 'maria', ?, ?)`,
      )
      .run(T, T);
    const people = await new GroupBanRepository(f.db as never).listPeople("g");

    expect(people.map(p => p.user_id)).toEqual(["p3", "p2", "p1"]);
    const byId = Object.fromEntries(people.map(p => [p.user_id, p]));
    expect(byId.p1.banned_by_display_name).toBe("Maria");
    expect(byId.p1.banned_by_handle_verified_for).toBe("maria");
    expect(byId.p3.banned_by_display_name).toBe("Maria");
    expect(bannedLine(byId.p3, "me", NOW)).toBe("Banned by Maria · 3 Nov");
    // An admin this device holds no profile of: nulls, named by its state.
    expect(byId.p2.banned_by_display_name).toBeNull();
    expect(bannedLine(byId.p2, "me", NOW)).toBe("Banned by an admin · 3 Nov");
  });
});

describe("the banned row, read in the source", () => {
  const section = code("src/features/profile/components/BannedMembersSection.tsx");

  it("draws the line through bannedLine, inside a text shield, and never the admin's username", () => {
    expect(section).toMatch(
      /<PrivacyShield kind="text">\s*<Text[\s\S]{0,400}?bannedLine\(person, viewerUserId\)/,
    );
    expect(section).not.toMatch(/banned_by_username|banned_by_display_name/);
    expect(read("src/features/profile/bannedLine.ts")).toContain("knownPeerName(");
  });

  it("keeps the avatar and the name inside their shields", () => {
    expect(section).toMatch(
      /<PrivacyShield kind="avatar"[^>]*>\s*<UserAvatar[\s\S]*?<\/PrivacyShield>/,
    );
    expect(section).toMatch(/<PrivacyShield kind="text">\s*<Text[^>]*>\s*\{name\}/);
  });

  it("asks once more in the row before it unbans", () => {
    // MUTATION: the first Unban calling onUnban directly.
    const first = section.indexOf("onPress={() => setAsking(person.user_id)}");
    const confirm = section.indexOf("onUnban(person.user_id);");
    expect(first).toBeGreaterThan(0);
    expect(confirm).toBeGreaterThan(0);
    expect(section.match(/onUnban\(/g)).toHaveLength(1);
    expect(section).toContain("can ask to join again.");
  });

  it("the screen hands the row the viewer, and the repository joins no username as a name", () => {
    expect(code("src/features/profile/screens/GroupProfileScreen.tsx")).toMatch(
      /<BannedMembersSection[\s\S]*?viewerUserId=\{userId \?\? null\}/,
    );
    const repo = read("src/data/repositories/GroupBanRepository.ts");
    expect(repo).toContain("LEFT JOIN users bu ON bu.user_id = b.banned_by");
    expect(repo).not.toMatch(/COALESCE\(bu\.display_name,\s*bu\.username\)/);
  });
});
