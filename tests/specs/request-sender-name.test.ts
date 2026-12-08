/**
 * On a phone: the Pixel's request card said "Unknown". "Unknown" read
 * as "this person has no name" when the truth was "their profile has not reached
 * this device" — two facts. The card draws the name, else the
 * verified handle, else the NAMED state of the missing profile.
 */
// The chat-list preview is pure; its file's hook imports the screen layer, which is not.
jest.mock("@/shared/hooks", () => ({ useAuthUser: () => ({ userId: null }) }));

import fs from "node:fs";
import path from "node:path";

import {
  knownPeerName,
  peerDisplayName,
  profilePlaceholder,
  requesterDisplayName,
} from "@/shared/formatters/userDisplay";
import { chatListPreview } from "@/shared/hooks/useChatListItemData";
import type { ConversationSummary } from "@/presentation/hooks";

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("the name of someone who asked to message this account", () => {
  it("is their display name when the profile arrived", () => {
    expect(requesterDisplayName({ display_name: "Marta K", profile_state: null })).toBe("Marta K");
  });

  it("is the verified handle before any profile (a request found by name)", () => {
    expect(
      requesterDisplayName({
        username: "marta",
        handle_verified_for: "marta",
        profile_state: "profile-grant-missing",
      }),
    ).toBe("marta");
  });

  it("an UNVERIFIED username is a claim, not a name: the named state is drawn instead", () => {
    // MUTATION: the verified check dropped — a blob's claimed handle would be drawn as a name.
    expect(
      requesterDisplayName({
        username: "marta",
        handle_verified_for: null,
        profile_state: "profile-grant-missing",
      }),
    ).toBe("User");
  });

  it("a pending grant is a plain label, and is never 'Unknown'", () => {
    // MUTATION: the default fallback back ("Unknown").
    expect(requesterDisplayName({ profile_state: "profile-grant-missing" })).toBe("User");
    expect(requesterDisplayName(null)).not.toBe("Unknown");
    expect(requesterDisplayName({})).not.toBe("Unknown");
  });

  it("each named state has its own text; none is empty or 'Unknown'", () => {
    const states = [
      "profile-grant-missing",
      "profile-key-stale",
      "profile-not-published",
      "profile-signer-unknown",
      "profile-signature-invalid",
      "profile-decrypt-failed",
      "profile-malformed",
      "profile-rolled-back",
      "profile-unsupported-suite",
      "no_shared_conversation",
    ];
    for (const s of states) {
      const text = profilePlaceholder(s);
      expect(text).not.toBe("");
      expect(text).not.toBe("Unknown");
    }
    // No profile on the server when asked says nothing about the person (a first publish may land
    // a moment later): the neutral placeholder, the same as for a key on its way.
    // MUTATION: the sentence back — a sentence about the person on a requester who has a profile.
    expect(profilePlaceholder("profile-not-published")).toBe("User");
    expect(profilePlaceholder("profile-not-published", true)).toBe("Group member");
    expect(requesterDisplayName({ profile_state: "profile-not-published" })).toBe("User");
    expect(requesterDisplayName({ profile_state: "profile-not-published" }, true)).toBe(
      "Group member",
    );
    // A person this device holds only an id for.
    expect(profilePlaceholder(null)).toBe("User");
  });

  it("a vanished account keeps the deleted-account label", () => {
    expect(requesterDisplayName({ username: "[deleted]", display_name: null })).toBe(
      "Deleted Account",
    );
  });
});

describe("the request card's wiring", () => {
  it("the incoming DM card draws requesterDisplayName and the query selects the profile state", () => {
    // MUTATION: the card back on resolveUserDisplayName, or the columns not selected.
    const screen = read("features/chats/screens/MessageRequestsScreen.tsx");
    const start = screen.indexOf('type="DIRECT"');
    const card = screen.slice(start, start + 700);
    expect(card).toContain("requesterDisplayName(");
    expect(card).not.toContain("resolveUserDisplayName(");
    const hook = read("presentation/hooks/useMessageRequests.ts");
    expect(hook).toContain("u.profile_state AS sender_profile_state");
    expect(hook).toContain("u.handle_verified_for AS sender_handle_verified_for");
  });
});

describe("the join, invitation and every card follow a profile that lands later", () => {
  it('the join card and the group\'s join section draw requesterDisplayName, never `|| "User"`', () => {
    // MUTATION: `title={request.requester_display_name || "User"}` back on the join card.
    const screen = read("features/chats/screens/MessageRequestsScreen.tsx");
    // The join card's title is the name requesterDisplayName gives (the
    // screen reads it once, for the title and the Block confirmation).
    const start = screen.indexOf("const requesterName = requesterDisplayName(");
    expect(start).toBeGreaterThan(-1);
    const card = screen.slice(start, start + 1300);
    expect(card).toContain("profile_state: request.requester_profile_state");
    expect(card).toContain('type="JOIN"');
    expect(card).toContain("title={requesterName}");
    const section = read("features/profile/components/IncomingJoinRequestsSection.tsx");
    expect(section).toContain("requesterDisplayName(");
    expect(section).not.toMatch(/requester_display_name\s*\|\|/);
  });

  it("the invitation names its inviter by the same rule", () => {
    // MUTATION: the invitation's subtitle back on a plain display_name/username pair.
    const screen = read("features/chats/screens/MessageRequestsScreen.tsx");
    const start = screen.indexOf("Invited by");
    expect(screen.slice(start, start + 400)).toContain(
      "profile_state: request.requested_by_profile_state",
    );
  });

  it("the queries select the requester's and the inviter's profile state and handle", () => {
    // MUTATION: the columns dropped from the join SQL or from the invitation query.
    const sql = read("data/sql/incomingJoinRequests.ts");
    expect(sql).toContain("u.profile_state AS requester_profile_state");
    expect(sql).toContain("u.handle_verified_for AS requester_handle_verified_for");
    // The invitation query is its own module, read by the hook.
    expect(read("presentation/hooks/useMessageRequests.ts")).toContain("GROUP_INVITATIONS_SQL");
    const invitations = read("data/sql/groupInvitations.ts");
    expect(invitations).toContain("u.profile_state AS inviter_profile_state");
    expect(invitations).toContain("u.handle_verified_for AS inviter_handle_verified_for");
  });

  it("the request lists re-read on users_changed, as do the call history and the pins", () => {
    // MUTATION: the `users_changed` listener removed from useMessageRequests (the cards
    // kept "a placeholder" after the profile landed), useCallHistory or usePinnedMessages.
    for (const rel of [
      "presentation/hooks/useMessageRequests.ts",
      "features/calls/hooks/useCallHistory.ts",
      "presentation/hooks/usePinnedMessages.ts",
    ]) {
      expect([rel, /emitter\.on\(\s*"users_changed"/.test(read(rel))]).toEqual([rel, true]);
    }
  });

  it("the call history selects the caller's profile state and draws peerDisplayName", () => {
    // MUTATION: `profile_state` dropped from CallHistoryService's users query.
    const service = read("calling/services/CallHistoryService.ts");
    expect(service).toMatch(
      /SELECT user_id, display_name, username, handle_verified_for, profile_state/,
    );
    expect(service).toContain("peerDisplayName(other)");
  });
});

describe("a peer's name outside the request card", () => {
  it("is the named state of a missing profile, never 'Unknown', 'Chat' or blank", () => {
    // MUTATION: peerDisplayName's last step back to a caller's fallback ("Unknown").
    expect(peerDisplayName({ profile_state: "profile-grant-missing" })).toBe("User");
    expect(peerDisplayName({ profile_state: "profile-key-stale" })).toBe("User");
    expect(peerDisplayName({ profile_state: "profile-key-stale" }, true)).toBe("Group member");
    expect(peerDisplayName(null)).toBe("User");
    expect(peerDisplayName(undefined)).not.toBe("Unknown");
  });

  it("a vanished account is its label with no check at the call site", () => {
    // MUTATION: the isDeletedUser step removed from peerDisplayName.
    expect(peerDisplayName({ username: "[deleted]", display_name: "Old name" })).toBe(
      "Deleted Account",
    );
    expect(peerDisplayName({ deleted_at: "2026-11-01T00:00:00Z", display_name: "x" })).toBe(
      "Deleted Account",
    );
    expect(knownPeerName({ username: "[deleted]", display_name: "Old name" })).toBeNull();
  });

  it("an unverified username is never the name; a verified one is", () => {
    // MUTATION: the verified check dropped from knownPeerName.
    expect(knownPeerName({ username: "support", handle_verified_for: null })).toBeNull();
    expect(peerDisplayName({ username: "support", handle_verified_for: null })).toBe("User");
    expect(knownPeerName({ username: "marta", handle_verified_for: "marta" })).toBe("marta");
    expect(knownPeerName({ display_name: "Marta K", username: "x" })).toBe("Marta K");
  });

  it("a group's last-message prefix never draws a claimed username", () => {
    // MUTATION: getSenderName back on `sender?.username || null`.
    const summary = (sender: Record<string, unknown>) =>
      ({
        conversation: { conversation_id: "g", conversation_type: "GROUP" },
        lastMessage: { sender_id: "u-b", content_type: "TEXT", encrypted_content: "" },
        lastMessageDecrypted: "hello",
        participants: [{ user_id: "u-b", ...sender }],
        creationParked: false,
      }) as unknown as ConversationSummary;
    expect(
      chatListPreview(summary({ username: "support", handle_verified_for: null }), false, "me"),
    ).toBe("hello");
    expect(
      chatListPreview(summary({ username: "bob", handle_verified_for: "bob" }), false, "me"),
    ).toBe("bob: hello");
    expect(chatListPreview(summary({ display_name: "Bob B" }), false, "me")).toBe("Bob B: hello");
  });
});
