/**
 * Small settings-screen corrections.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { blockedGroupTitle } from "@/shared/errorMessages";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("copying the own @username", () => {
  it("copies what the row shows: @ + username, not the display name", () => {
    const hero = read("src/features/settings/components/ProfileHero/ProfileHero.tsx");
    const handler = hero.slice(
      hero.indexOf("const handleCopyUsername"),
      hero.indexOf("// --- Bio edit"),
    );
    // MUTATION: the display name back in the clipboard text.
    expect(handler).toContain("Clipboard.setString(`@${user.username}`)");
    expect(handler).not.toContain("display_name");
  });
});

describe("the notifications switch follows the local settings row", () => {
  const hook = read("src/features/settings/hooks/useSettingsFlow.ts");

  it("re-reads on user_settings_changed, through the write connection", () => {
    // MUTATION: a read on mount only, and the switch of another device never shows.
    expect(hook).toContain("`user_settings_changed:${userId}`");
    expect(hook).toContain("userSettingsRepo.findByUserIdFresh(userId)");
    expect(hook).not.toContain("userSettingsRepo.findByUserId(userId)");
  });

  it("reads the row fresh: the repository asks the write connection", () => {
    const repo = read("src/data/repositories/UserRepositories.ts");
    const fresh = repo.slice(repo.indexOf("async findByUserIdFresh"));
    expect(fresh.slice(0, fresh.indexOf("\n  }"))).toContain("this.db.getFresh<UserSettingsRow>");
  });

  it("goes through useInfra(), not getLocalFirstInfra(), for the render-side read", () => {
    expect(hook).toContain("useInfra()");
  });
});

describe("blocked lists", () => {
  const users = read("src/features/settings/screens/BlockedUsersScreen.tsx");
  const groups = read("src/features/settings/screens/BlockedGroupsScreen.tsx");

  it("both lists scroll, with the header offset applied once", () => {
    // MUTATION: scrollEnabled={false} leaves every row past the screen out of reach.
    expect(users).not.toContain("scrollEnabled");
    expect(groups).not.toContain("scrollEnabled");
    for (const styles of [
      "src/features/settings/screens/BlockedUsersScreen.styles.ts",
      "src/features/settings/screens/BlockedGroupsScreen.styles.ts",
    ]) {
      const content = read(styles).match(/content: \{[^}]*\}/)![0];
      expect(content).not.toContain("paddingTop");
    }
    expect(users).toContain("paddingTop: insets.top + HEADER_CLEARANCE");
    expect(groups).toContain("paddingTop: insets.top + HEADER_CLEARANCE");
  });

  it("the unblock text names the user as the row's title does", () => {
    expect(users).toContain("handleUnblock(blockedId, peerDisplayName(item))");
    expect(users).not.toContain("displayName || username");
  });

  it("the groups list is loading until the first read resolves", () => {
    const query = read("src/presentation/hooks/useRequestsBlocksQuery.ts");
    // MUTATION: the hard-coded `loading = false` flashes "No blocked groups".
    expect(groups).not.toMatch(/loading = false/);
    expect(groups).toContain("const loading = blockedGroupsRead === null");
    expect(query).toContain("useLocalQuery<BlockedGroupListItem[] | null>(fetcher, topics, null)");
  });

  it("an unknown group keeps its stored name, else says the name is not held", () => {
    expect(blockedGroupTitle("Book club")).toBe("Book club");
    expect(blockedGroupTitle(null)).toBe("A group whose name this device does not hold");
    expect(blockedGroupTitle("")).toBe("A group whose name this device does not hold");
    expect(groups).not.toContain("Unknown Group");
    expect(groups).toContain("blockedGroupTitle(item.name)");
  });
});

describe("the Notifications info text lists only what is pushed", () => {
  const screen = read("src/features/settings/screens/SettingsScreen.tsx");
  const text = screen.match(/label="Notifications"\s*infoDescription="([^"]+)"/)![1];

  it("promises no reaction, mention-only or friend-request push", () => {
    // MUTATION: the old text, which promised reactions.
    expect(text).not.toMatch(/reaction|friend request|mention/i);
  });

  it("names each kind that a push handler sends", () => {
    const wake = read("serverless/oramahost/pushwake.go");
    const kinds: Array<[RegExp, string, string]> = [
      [/new messages/, "WakeMessage ", "message-push-handler"],
      [/pinned messages/, "WakeMessagePinned", "message-push-handler"],
      // A call rings as a ring deposit's wake; a missed call is posted by the
      // phone the ring was missed on (`noticeMissedCall`), no push says it.
      [/calls and missed calls/, "WakeRing", "mailbox-push-handler"],
      [/group invitations/, "WakeGroupInvite", "invitation-push-handler"],
      [/join requests/, "WakeJoinRequest", "join-request-push-handler"],
      [/Spaces that start/, "WakeSpaceStarted", "space-push-broadcaster"],
    ];
    const triggers = read("serverless/triggers.json");
    for (const [phrase, constant, handler] of kinds) {
      expect(text).toMatch(phrase);
      expect(wake).toContain(constant);
      expect(triggers).toContain(`"${handler}"`);
    }
    expect(read("src/calling/missedCallNotice.ts")).toMatch(/title: "Missed call"/);
  });

  it("says the switch stops every notification except calls", () => {
    // MUTATION: the old wording, which only listed what the switch delivered.
    expect(text).toMatch(/stops every notification on this phone except calls/);
  });

  it("is true on the server: every handler but the call's gates on the shared switch read", () => {
    const gated = [
      "message-push-handler",
      "space-push-broadcaster",
      "invitation-push-handler",
      "join-request-push-handler",
      // Its deposit path; its ring path is the call's, below.
      "mailbox-push-handler",
    ];
    for (const handler of gated) {
      // MUTATION: the gate removed from one handler.
      expect(read(`serverless/${handler}/function.go`)).toMatch(
        /NotificationsO(n|ff)SQL|WithNotificationsOn/,
      );
    }
    // Calls ring with the switch off: never gated. A ring is
    // mailbox-push-handler's ring path (`pushRing`, its owner read `ringOwnerSQL`); the
    // deposit path beside it is gated (above, through `ownerSQL`).
    const mailbox = read("serverless/mailbox-push-handler/function.go")
      .split("\n")
      .filter(line => !line.trim().startsWith("//"))
      .join("\n");
    const ringOwner = mailbox.match(/const ringOwnerSQL = `[^`]*`/)?.[0];
    const pushRing = mailbox.slice(mailbox.indexOf("func pushRing("));
    expect(ringOwner).toBeDefined();
    expect(pushRing).toMatch(/oh\.Query\(ringOwnerSQL, mailboxID\)/);
    // MUTATION: the switch read into the ring path — a phone with notifications off never rings.
    for (const code of [ringOwner!, pushRing.slice(0, pushRing.indexOf("\n}\n"))]) {
      expect(code).not.toMatch(/NotificationsO(n|ff)SQL|WithNotificationsOn|notifications_enabled/);
    }
  });
});
