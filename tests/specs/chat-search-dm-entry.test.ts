/**
 * In-chat search lives in the chat itself, for every chat.
 *
 * It used to be reached from a profile (group info and a DM's profile, each
 * through the pending store and back to the chat). The search button is now in the chat's
 * own header, beside a DM's calls and alone in a group's, and the profiles carry none. The
 * search is the chat's own (`useConversationSearch` over `listSearchPage`) and takes any
 * conversation id: nothing in it is a group's.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(__dirname, "../../src", rel), "utf8");

describe("the chat's search is in its header, in every chat", () => {
  it("ChatScreen hands the header its search for any conversation, not a group's alone", () => {
    const chat = read("features/chats/screens/ChatScreen.tsx");
    // MUTATION: `isGroupChat ? … : undefined` — a DM has no search.
    expect(chat).toMatch(
      /onSearch=\{\(\) => \{\s*Keyboard\.dismiss\(\);\s*setIsSearchOpen\(true\);/,
    );
  });

  it("the header draws the search beside a DM's calls, and alone where there are none", () => {
    const header = read("ui/ChatHeader/ChatHeader.tsx");
    expect(header).toMatch(/renderCallButtons = \(\) => \([\s\S]{0,200}onSearch &&/);
    expect(header).toMatch(/: onSearch \? \(\s*renderGlassButton\(\s*onSearch/);
  });

  it("neither profile carries a search any more", () => {
    expect(read("features/profile/screens/UserProfileScreen.tsx")).not.toMatch(/key: "search"/);
    expect(read("features/profile/screens/GroupProfileScreen.tsx")).not.toMatch(/key: "search"/);
  });

  it("ChatScreen still opens a search asked from elsewhere for the conversation it shows", () => {
    const chat = read("features/chats/screens/ChatScreen.tsx");
    expect(chat).toMatch(/pendingSearchFor === id/);
  });
});
