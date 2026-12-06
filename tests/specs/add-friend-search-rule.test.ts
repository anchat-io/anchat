/**
 * The add-friend search: who is never shown, and who is shown as already
 * related.
 *
 * `main` left out everyone this account already had something with, so a
 * lookup that FOUND a friend, someone asked or someone asking drew "No one has
 * the username…". Those three are listed now, each with its line, and cannot be
 * selected. This account itself and a block in either direction are still never
 * shown: found or not, the result is "No one has…".
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FOUND_RELATION_NOTE,
  addFriendSearchRule,
  foundRowNote,
  userSearchEmptyState,
} from "@/shared/userSearchQuery";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const NOTHING = {
  selfUserId: "me",
  blockedUserIds: [] as string[],
  blockedByUserIds: [] as string[],
  friendUserIds: [] as string[],
  requestedInUserIds: [] as string[],
  requestedOutUserIds: [] as string[],
};

/** What `useUsers.searchUsers` does with the lookup's answer: the excluded ids are dropped. */
const listed = (found: string[], excluded: string[]) => found.filter(id => !excluded.includes(id));

describe("a found friend, sent request or received request is drawn as what it is", () => {
  const rule = addFriendSearchRule({
    ...NOTHING,
    friendUserIds: ["friend"],
    requestedInUserIds: ["asker"],
    requestedOutUserIds: ["pix1"],
  });

  it("is not excluded, so the lookup's answer keeps it", () => {
    // MUTATION: friends or requests back in the excluded ids — the search of
    // someone already asked says "No one has…" again.
    for (const id of ["friend", "asker", "pix1"]) {
      expect(rule.excludedUserIds).not.toContain(id);
      expect(listed([id], rule.excludedUserIds)).toEqual([id]);
    }
  });

  it("each has its own line", () => {
    expect(FOUND_RELATION_NOTE).toEqual({
      active: "Already in your chats",
      "requested-in": "Wants to chat with you",
      "requested-out": "Request sent. Waiting for them to accept",
    });
    expect(foundRowNote(rule.relations.get("friend"))).toBe("Already in your chats");
    expect(foundRowNote(rule.relations.get("asker"))).toBe("Wants to chat with you");
    // MUTATION: no line for a relation — someone already asked reads as a stranger.
    expect(foundRowNote(rule.relations.get("pix1"))).toBe(
      "Request sent. Waiting for them to accept",
    );
  });

  it("a stranger keeps the stranger's row", () => {
    expect(rule.relations.get("stranger")).toBeUndefined();
    // MUTATION: a line under a stranger again — "Name appears when they accept",
    // which the owner took out.
    expect(foundRowNote(undefined)).toBeNull();
  });

  it("one account, one relation: a chat before a request, theirs before ours", () => {
    const both = addFriendSearchRule({
      ...NOTHING,
      friendUserIds: ["x"],
      requestedInUserIds: ["x", "y"],
      requestedOutUserIds: ["x", "y"],
    });
    expect(both.relations.get("x")).toBe("active");
    expect(both.relations.get("y")).toBe("requested-in");
  });

  it("the row cannot be selected: no Start Chat, no second request", () => {
    const panel = read("src/features/friends/components/UserSearchPanel.tsx");
    // MUTATION: the relation check after the toggle — the row is selected and
    // "Start Chat" sends the person to the request screen again.
    const press = panel.slice(
      panel.indexOf("onPress={() => {"),
      panel.indexOf("handleUserToggle(item);"),
    );
    expect(press).toMatch(/if \(relation\) return;/);
    // A tap goes nowhere: the row is the line and nothing else.
    expect(press).not.toMatch(/router|onRelationPress/);
    // Nothing is initiated, so the tier gate does not lock the row either.
    expect(panel).toContain("searchRowTier(myTier, theirTier, !friendsOnly && !relation)");
  });
});

describe("this account and a block are never shown, found or not", () => {
  const rule = addFriendSearchRule({
    ...NOTHING,
    blockedUserIds: ["blocked"],
    blockedByUserIds: ["blocker"],
    // Each of them is ALSO a friend or in a request: the block and self win.
    friendUserIds: ["blocked", "me"],
    requestedInUserIds: ["blocker"],
    requestedOutUserIds: ["blocked"],
  });

  it("they are excluded, so a lookup that finds them lists nobody", () => {
    // MUTATION: self or a blocked account moved to the relations (out of the
    // excluded ids) — the search shows one's own account, or a blocked person.
    expect([...rule.excludedUserIds].sort()).toEqual(["blocked", "blocker", "me"]);
    for (const id of ["me", "blocked", "blocker"]) {
      expect(listed([id], rule.excludedUserIds)).toEqual([]);
    }
  });

  it("and they have no relation line, whatever else the pair holds", () => {
    // MUTATION: the excluded check dropped from the relations — a blocked
    // friend is a relation row the moment something lists it.
    for (const id of ["me", "blocked", "blocker"]) expect(rule.relations.has(id)).toBe(false);
    expect(rule.relations.size).toBe(0);
  });

  it("the empty list then says what main says", () => {
    expect(userSearchEmptyState("E8DKM9", "E8DKM9", null)).toEqual({
      kind: "none-found",
      text: 'No one has the username or invite code "E8DKM9"',
    });
  });

  it("the hook still drops the excluded ids from the lookup's answer", () => {
    const hook = read("src/presentation/hooks/useUsers.ts");
    // MUTATION: `setUsers(merged)` — self and blocked accounts are listed.
    expect(hook).toContain(
      "setUsers(exclude ? merged.filter(u => !exclude.has(u.user_id!)) : merged);",
    );
  });

  it("one hook feeds both hosts, from the device's own state", () => {
    const hook = read("src/features/friends/hooks/useAddFriendSearchRule.ts");
    expect(hook).toContain("blockedUserIds: ids(blockedUsers.map(u => u.blocked_user_id))");
    expect(hook).toContain("blockedByUserIds: ids(blockedByUsers.map(u => u.blocker_user_id))");
    expect(hook).not.toMatch(/getLocalFirstInfra|rpc|fetch\(/);
  });
});

describe("the pickers that leave people out still do", () => {
  it("a friends picker passes its exclusions to the friends list and has no relation rows", () => {
    // MUTATION: the friends list ignoring `excludeUserIds` — the add-member
    // picker offers people who are already in the group.
    expect(read("src/presentation/hooks/useFriends.ts")).toMatch(
      /exclude \? rows\.filter\(u => !exclude\.has\(u\.user_id!\)\) : rows/,
    );
    const panel = read("src/features/friends/components/UserSearchPanel.tsx");
    expect(panel).toMatch(
      /useFriends\(\{\s*userId: userId \|\| "",\s*excludeUserIds: excludeUserIdsMemo,/,
    );
    expect(panel).toContain(
      "const relation = friendsOnly || !item.user_id ? undefined : relations?.get(item.user_id);",
    );
    for (const picker of [
      "src/features/profile/screens/GroupProfileScreen.tsx",
      "src/features/chats/components/NewGroupMemberPicker.tsx",
    ]) {
      const src = read(picker);
      expect(src).toMatch(/<UserSearchModal[\s\S]*?excludeUserIds=\{[\s\S]*?friendsOnly=\{true\}/);
      expect(src).not.toContain("relations=");
    }
  });
});
