/**
 * Add friend → Search is a screen of its own, and the search lives ONCE: `UserSearchPanel`, hosted by the modal every
 * picker opens and by the Search screen. Neither host has search logic of its own.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const PANEL = "src/features/friends/components/UserSearchPanel.tsx";
const MODAL = "src/features/friends/components/UserSearchModal.tsx";
const SCREEN = "src/features/friends/screens/FriendSearchScreen.tsx";

/** What only the search itself does: the lookup, the submit rule, the selection, the tier gate. */
const SEARCH_LOGIC = [
  /useUsers\(/,
  /useFriends\(/,
  /createSearchSubmit\(/,
  /useUserSearchFlow\(/,
  /searchRowTier\(/,
  /PrivateTextInput/,
  /UpgradeRequiredModal/,
];

describe("Add friend → Search opens a screen", () => {
  it("the choice screen pushes /friend/search, so back from the search returns to it", () => {
    const choice = read("src/features/friends/screens/AddFriendChoiceScreen.tsx");
    // MUTATION: back to the tab and its modal - the hand-off this screen replaced.
    expect(choice).toMatch(
      /const chooseSearch = useCallback\(\(\) => router\.push\("\/friend\/search" as never\), \[router\]\);/,
    );
    expect(choice).toContain("onPress={chooseSearch}");
    expect(existsSync(join(ROOT, "src/features/friends/userSearchRequest.ts"))).toBe(false);
  });

  it("the route exists, is declared in the stack, and is the Search screen", () => {
    expect(read("src/app/friend/search.tsx")).toContain(
      'export { default } from "@/features/friends/screens/FriendSearchScreen";',
    );
    expect(read("src/app/_layout.tsx")).toContain('name="friend/search"');
    const screen = read(SCREEN);
    expect(screen).toContain("<InnerGlassHeader");
    expect(screen).toContain('router.replace("/(tabs)/friends" as never)');
  });
});

describe("the search lives once: UserSearchPanel", () => {
  it("the modal is AppModal + the panel, with nothing of the search in it", () => {
    const modal = read(MODAL);
    expect(modal).toMatch(/<AppModal[\s\S]*<UserSearchPanel[\s\S]*<\/AppModal>/);
    // A close from outside the panel drops the lookup as a confirmed selection does.
    expect(modal).toMatch(
      /const handleClose = \(\) => \{\s*panel\.current\?\.reset\(\);\s*onClose\(\);/,
    );
    expect(modal).toContain("active={visible}");
    // MUTATION: a second copy of any part of the search inside the modal.
    for (const logic of SEARCH_LOGIC) expect(modal).not.toMatch(logic);
  });

  it("the panel holds the whole search, and no AppModal", () => {
    const panel = read(PANEL);
    for (const logic of SEARCH_LOGIC) expect(panel).toMatch(logic);
    expect(panel).not.toMatch(/<AppModal/);
  });

  it("the screen hosts the panel with the tab's exclusions and selection outcome, opening the chat in its place", () => {
    const screen = read(SCREEN);
    expect(screen).toMatch(/<UserSearchPanel[\s\S]*onSelectUsers=\{handleSelectUsers\}/);
    expect(screen).toContain("autoFocus");
    expect(screen).toContain("maxSelection={1}");
    for (const logic of SEARCH_LOGIC) expect(screen).not.toMatch(logic);
    // MUTATION: "push" here - back from the chat would return to the search.
    expect(screen).toMatch(/useConversationCreation\([\s\S]*?"replace",\s*\)/);
    expect(screen).toContain("useAddFriendSearchRule(userId, filteredSummaries)");
    expect(screen).toContain("excludeUserIds={excludeUserIds}");
    expect(screen).toContain("relations={relations}");
    // The tab hosts no search of its own: its empty state
    // and its "+" open the chooser, which leads here or to the QR code.
    const tab = read("src/features/friends/screens/FriendsScreen.tsx");
    // MUTATION: the empty state opening the search modal again — no QR from it.
    expect(tab).not.toContain("UserSearchModal");
    expect(tab).toContain('emptyStateAction={{ label: "Add friend", onPress: openAddFriend }}');
    expect(tab).toContain('router.push("/friend/add" as never)');
  });

  it("the creation hook opens the chat or the request screen by the navigation it was given", () => {
    const hook = read("src/features/friends/hooks/useConversationCreation.ts");
    expect(hook).toContain('navigation: ConversationNavigation = "push"');
    // MUTATION: a hard-coded router.push ignores the screen's "replace".
    expect(hook).not.toMatch(/router\.push\(/);
    expect(hook.match(/router\[navigation\]\(/g)).toHaveLength(2);
  });
});
