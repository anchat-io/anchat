/**
 * The static rules of the directory and
 * of the render path, held where a grep can hold them:
 *
 *   1. `users/global` is closed: no client code subscribes to it or names it.
 *   2. `user.search` is gone: the only way to find a stranger is `user.lookup`.
 *   3. The `@handle` of ANOTHER person is drawn only through `verifiedHandle`
 *      (the username inside a blob is its owner's claim, A13/A20), and a claimed
 *      username is never a person's name (`display_name || username`).
 *   4. Another person's name is drawn only through `peerDisplayName` (or
 *      `requesterDisplayName`): no screen falls back from `display_name` by hand,
 *      so a missing profile reads as its NAMED state everywhere, never as a
 *      caller's "Unknown", "Chat" or blank.
 *
 * The allowlists are frozen: they can only shrink. A new site that needs to be on
 * one is a decision, made in this file, with its reason.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..", "..", "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

/** Code with comments removed: a comment may explain what was deleted. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const files = walk(SRC).map(f => ({ rel: relative(SRC, f), text: readFileSync(f, "utf8") }));

describe("users/global is closed on the client", () => {
  it("no code names it", () => {
    // MUTATION: restoring `users/global` in CompositionRoot's idle topics makes this list non-empty.
    const offenders = files.filter(f => code(f.text).includes("users/global")).map(f => f.rel);
    expect(offenders).toEqual([]);
  });
});

describe("user.search is gone", () => {
  it("no code sends it", () => {
    const offenders = files
      .filter(f => /["'`]user\.search["'`]/.test(code(f.text)))
      .map(f => f.rel);
    expect(offenders).toEqual([]);
  });
});

describe("another person's @handle goes through verifiedHandle (A13/A20)", () => {
  // JSX `@{x.username}` and template `@${x.username}`, and the list-row style `@{row.username}`.
  const RAW_HANDLE = /@\{[\w.?]*username\}|`@\$\{[\w.?]*username\}`/;

  /** The accounts whose OWN username is shown to them, or text typed by the user: not a claim. */
  const OWN_OR_TYPED: Record<string, string> = {
    "features/settings/components/ProfileHero/ProfileHero.tsx": "the signed-in user's own profile",
    "features/auth/components/AccountPickerStep.tsx":
      "the accounts stored on this device, before sign-in",
    "features/auth/components/NameForm.tsx": "the username the user is typing",
    "ui/ChatInput/ChatInput.tsx": "the token a mention inserts (resolved by id, not by this text)",
    "shared/formatters/userDisplay.ts": "verifiedHandle itself: the one place the text is made",
  };

  it("no screen draws `@username` of a peer by hand", () => {
    const offenders = files
      .filter(f => !(f.rel in OWN_OR_TYPED) && RAW_HANDLE.test(code(f.text)))
      .map(f => f.rel);
    // MUTATION: putting `@{item.username}` back into UserSearchPanel makes this list non-empty.
    expect(offenders).toEqual([]);
  });

  it("the pattern really matches what it is meant to catch", () => {
    expect(RAW_HANDLE.test("<Text>@{item.username}</Text>")).toBe(true);
    expect(RAW_HANDLE.test("copy(`@${user.username}`)")).toBe(true);
    expect(RAW_HANDLE.test("<Text>{verifiedHandle(item)}</Text>")).toBe(false);
  });

  it("a claimed username is never the fallback of a person's name", () => {
    const NAME_FALLBACK = /display_name\s*\|\|\s*[\w.?]*username\b/;
    // Own-profile sites (the call screens' `selfProfile`) are the user's own claim, not a peer's.
    const own = new Set([
      "calling/components/AdminCallScreen.tsx",
      "calling/components/GlobalCallOverlay.tsx",
      "app/call/[id].tsx",
      "shared/userCreateRequest.ts",
    ]);
    const offenders = files
      .filter(f => !own.has(f.rel) && NAME_FALLBACK.test(code(f.text)))
      .map(f => f.rel);
    expect(offenders).toEqual([]);
  });
});

describe("another person's name goes through peerDisplayName", () => {
  // `display_name || …` and `display_name ?? …`: a hand-made fallback for a name.
  const HAND_FALLBACK = /display_name\s*(\|\||\?\?)/;

  /**
   * FROZEN: the files where such a fallback is not a peer's name drawn as text. A new
   * entry is a decision, with its reason; a peer's name drawn by hand is fixed instead.
   */
  const NOT_A_PEER_NAME: Record<string, string> = {
    "calling/components/AdminCallScreen.tsx": "`selfProfile`: the signed-in user's own name",
    "calling/components/GlobalCallOverlay.tsx": "`currentUserProfile`: the user's own name",
    "app/call/[id].tsx": "`currentUserProfile`: the user's own name",
    "features/settings/screens/SettingsScreen.tsx": "the user's own name, in its editor",
    "providers/useDeviceAccountAvatarSync.ts":
      "the user's own name, for the account registry (its one writer)",
    "features/auth/hooks/useAuthFlow.ts": "the user's own name, at sign-in and finalize",
    "features/auth/services/registerSignedInAccount.ts":
      "the user's own name, for the account registry at sign-in",
    "core/use-cases/profile/profileContent.ts": "the owner's own profile content, sealed",
    "features/settings/components/JoinRequestAlert.tsx": "a DEVICE's name, not a person's",
    "ui/ChatInput/mentionEligibility.ts": "a match key for the mention query, not drawn",
    "ui/ChatInput/ChatInput.tsx": "a match key for the mention query, not drawn",
    "features/chats/components/CreateGroupModal/CreateGroupModal.tsx":
      "a filter key for the friend search, not drawn",
    "features/chats/hooks/useChatListFlow.ts": "a filter key for the chat search, not drawn",
    "presentation/hooks/useMessageRequests.ts": "a SQL row's null mapped to a field, not a name",
  };

  it("no screen draws a peer's name with a fallback of its own", () => {
    const offenders = files
      .filter(f => !(f.rel in NOT_A_PEER_NAME) && HAND_FALLBACK.test(code(f.text)))
      .map(f => f.rel);
    // MUTATION: `title={request.requester_display_name || "User"}` back in
    // MessageRequestsScreen (or IncomingJoinRequestsSection) makes this list non-empty.
    expect(offenders).toEqual([]);
  });

  it("the allowlist only names files that still need it", () => {
    const stale = Object.keys(NOT_A_PEER_NAME).filter(rel => {
      const f = files.find(x => x.rel === rel);
      return !f || !HAND_FALLBACK.test(code(f.text));
    });
    expect(stale).toEqual([]);
  });

  it("the pattern really matches what it is meant to catch", () => {
    expect(HAND_FALLBACK.test('{req.requester_display_name || "User"}')).toBe(true);
    expect(HAND_FALLBACK.test("other?.display_name ?? 'Unknown'")).toBe(true);
    expect(HAND_FALLBACK.test("{peerDisplayName(req)}")).toBe(false);
  });

  it("the old helper with an 'Unknown' default is gone", () => {
    // MUTATION: re-exporting `resolveUserDisplayName` and calling it from a screen.
    const offenders = files
      .filter(f => /\bresolveUserDisplayName\b/.test(code(f.text)))
      .map(f => f.rel);
    expect(offenders).toEqual([]);
  });

  it("a claimed username is never drawn as a name by hand", () => {
    // `x?.username ?? "…"` / `x?.username || null` as a label: the group's safety
    // section and remove confirmation, and the chat list's sender prefix, did it.
    const RAW_USERNAME_NAME = /\?\.username\s*(\?\?|\|\|)\s*("[^"]*"|null)/;
    const own = new Set([
      "features/settings/screens/SettingsScreen.tsx", // the user's own username, in its editor
      "features/chats/hooks/useChatListFlow.ts", // a filter key for the chat search, not drawn
      "calling/components/AdminCallScreen.tsx", // `selfProfile`: the user's own
      "data/repositories/UserRepositories.ts", // `usernameOf`: the stored value read, not drawn
      "providers/DatabaseRefusedScreen.tsx", // the account's own registry entry, as the picker names it
    ]);
    const offenders = files
      .filter(f => !own.has(f.rel) && RAW_USERNAME_NAME.test(code(f.text)))
      .map(f => f.rel);
    // MUTATION: `?.username ?? "Unknown account"` back in GroupProfileScreen, or
    // `sender?.username || null` back in useChatListItemData, makes this non-empty.
    expect(offenders).toEqual([]);
    expect(RAW_USERNAME_NAME.test('p?.username ?? "Unknown account"')).toBe(true);
    expect(RAW_USERNAME_NAME.test("return sender?.username || null;")).toBe(true);
  });
});

describe("the NFT collection label of a PEER is gone", () => {
  it("no code draws a peer's DeBros collection label or colour, or names the helper that fed them", () => {
    // MUTATION: re-adding `getNftCollectionColor(prefs.nft_collection_type)` to MentionSuggestions,
    // MessageBubble or CallHistoryService, or a 'DeBros Team Member' label, makes this non-empty.
    const offenders = files
      .filter(f =>
        /getNftCollectionColor|DeBros Team Member|DeBros Member"|nftBadgeColor|otherBadgeColor/.test(
          code(f.text),
        ),
      )
      .map(f => f.rel);
    expect(offenders).toEqual([]);
  });

  it("`nft_collection_type` is read only where the OWNER's own tier is (the account's own row), never in a render of another person", () => {
    const allowed = new Set([
      // the parse of the owner's own `users.preferences` (own tier, PremiumSection / ProfileHero)
      "features/subscription/tier.ts",
    ]);
    const offenders = files
      .filter(
        f =>
          code(f.text).includes("nft_collection_type") && !allowed.has(f.rel.replace(/\\/g, "/")),
      )
      .map(f => f.rel);
    expect(offenders).toEqual([]);
  });
});
