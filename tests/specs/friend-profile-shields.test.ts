/**
 * The friend profile and the public group page,
 * read from the source (this suite renders no native view).
 *
 * 1. Every avatar, name, handle, bio and tier stays inside its `PrivacyShield`: the
 *    friend profile hands them to the cover hero and the title panel, the public
 *    page to the shared card (which shield them, `profile-card-privacy.test.ts`), and
 *    draws none of them bare. The avatar's ring names the tier, so it stays neutral
 *    while Touch Reveal is on.
 * 2. The tabs' new rows (a picture, a file name, a group's avatar and name) are each
 *    inside the shield of their kind; pictures go through `SealedImage`, never a bare
 *    image; a locked history is drawn as locked.
 * 3. The tabs have no Links tab, P-3 no black shadow on scroll; PG-2 does not scroll and
 *    never draws an absent member count as 0.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";

import { fileSizeLabel } from "@/features/profile/components/fileSizeLabel";
import { mediaColumns } from "@/features/profile/components/mediaColumns";

const SRC = join(__dirname, "..", "..", "src");
const read = (p: string) => readFileSync(join(SRC, p), "utf8");
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");

const SCREEN = "features/profile/screens/UserProfileScreen.tsx";
const TABS = "features/profile/components/FriendSharedTabs.tsx";
const PUBLIC = "app/g/[slug].tsx";

type Kind = "text" | "image" | "avatar";

/** Each `{expr}` JSX child (or JSX element tag) in `wanted`, with its nearest shield's kind. */
function shieldsOf(source: string, wanted: readonly string[]): Map<string, (Kind | null)[]> {
  const sf = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = new Map<string, (Kind | null)[]>();
  const kindOf = (node: ts.Node): Kind | null => {
    for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
      if (ts.isJsxElement(p) && p.openingElement.tagName.getText(sf) === "PrivacyShield") {
        for (const attr of p.openingElement.attributes.properties) {
          if (
            ts.isJsxAttribute(attr) &&
            attr.name.getText(sf) === "kind" &&
            attr.initializer &&
            ts.isStringLiteral(attr.initializer)
          ) {
            return attr.initializer.text as Kind;
          }
        }
        return null;
      }
    }
    return null;
  };
  const add = (key: string, node: ts.Node) =>
    found.set(key, [...(found.get(key) ?? []), kindOf(node)]);
  const visit = (n: ts.Node): void => {
    if (ts.isJsxExpression(n) && n.expression && ts.isJsxElement(n.parent)) {
      const text = n.expression.getText(sf);
      if (wanted.includes(text)) add(text, n);
    }
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = `<${n.tagName.getText(sf)}>`;
      if (wanted.includes(tag)) add(tag, n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe("the friend profile hands the person to the shielded cover hero", () => {
  const src = code(SCREEN);

  it("draws the person through the cover hero and the title panel", () => {
    expect(src).toMatch(/<ProfileCoverHero\b/);
    expect(src).not.toMatch(/<ProfileIdentityCard\b|<ProfileActionBar\b/);
    expect(src).toMatch(/<ProfileTitlePanel\b[^>]*name=\{peerDisplayName\(user\)\}/);
    expect(src).toMatch(/name=\{peerDisplayName\(user\)\}/);
    expect(src).toMatch(/const handle = verifiedHandle\(user\)/);
    expect(src).toMatch(/handle=\{handle\}/);
    expect(src).toMatch(/tierLabel=\{tierLabel\}/);
    expect(src).toMatch(/bio=\{user\.bio \|\| null\}/);
    expect(src).toMatch(/meta=\{joinedLabel \? `Joined \$\{joinedLabel\}` : null\}/);
  });

  it("draws no avatar, name, handle or bio of the person outside a shield", () => {
    const found = shieldsOf(read(SCREEN), [
      "peerDisplayName(user)",
      "verifiedHandle(user)",
      "user.bio",
      "joinedLabel",
      "tierLabel",
    ]);
    // MUTATION: `<Text>{peerDisplayName(user)}</Text>` drawn beside the hero — [null].
    for (const [expr, kinds] of found) expect([expr, kinds.includes(null)]).toEqual([expr, false]);
    // The cover and the avatar are drawn by the hero from the source it is handed; the
    // compact title's avatar is handed to it as a prop. Nothing else draws the person.
    expect(src).toMatch(/source=\{\{\s*avatarUrl: user\.profile_picture_url/);
    expect(src).toMatch(/const smallAvatar = \(\s*<UserAvatar/);
    expect(src.match(/<UserAvatar\b/g)).toHaveLength(1);
  });

  it("the avatar's ring (the tier colour) is neutral while Touch Reveal is on", () => {
    expect(src).toMatch(/const shieldsOn = useTouchRevealContext\(\)\?\.enabled === true/);
    expect(src).toMatch(/const cardAccent = shieldsOn \? null : tierAccent/);
    expect(src).toMatch(/accentColor=\{cardAccent\}/);
    // MUTATION: `accentColor={tierAccent}` — the tier shows under the shields.
    expect(src).not.toMatch(/accentColor=\{tierAccent\}/);
  });

  it("Message, Call, Video and Search keep their handlers, colours and states", () => {
    expect(src).toMatch(
      /key: "message",[\s\S]{0,200}kind: "pill",[\s\S]{0,160}color: "#3B82F6",\s*onPress: handleStartChat,\s*busy: isStarting/,
    );
    expect(src).toMatch(
      /key: "call",[\s\S]{0,120}kind: "pill",[\s\S]{0,160}color: "#10B981",\s*onPress: \(\) => void handleCall\("AUDIO"\),\s*disabled: !existingConversation/,
    );
    expect(src).toMatch(
      /key: "video",[\s\S]{0,120}kind: "pill",[\s\S]{0,160}color: "#8B5CF6",\s*onPress: \(\) => void handleCall\("VIDEO"\),\s*disabled: !existingConversation/,
    );
    // The search moved into the chat's header.
    expect(src).not.toMatch(/key: "search"/);
    expect(src).toMatch(
      /<ProfileCoverActions testID="friend-profile-actions" buttons=\{actions\} \/>/,
    );
  });

  it("the cover reads the scroll view's own scroll, and nothing draws a black shadow", () => {
    expect(src).toMatch(
      /<Animated\.ScrollView\s+ref=\{scroll\.scrollRef\}\s+onScroll=\{scroll\.onScroll\}/,
    );
    expect(src).toMatch(/<ProfileCoverHero[\s\S]{0,120}scroll=\{scroll\}/);
    expect(src).toMatch(/<InnerGlassHeader\s+title="Profile"\s+overCover/);
    // MUTATION: the old top / bottom `rgba(0, 0, 0, 0.75)` gradients put back.
    expect(src).not.toMatch(/LinearGradient/);
    expect(src).not.toMatch(/rgba\(0, 0, 0/);
    expect(src).not.toMatch(/shadow(Color|Opacity|Radius|Offset)|elevation/);
  });

  it("opens a group in common with dismissTo, never a second copy of its chat", () => {
    expect(src).toMatch(/onOpenGroup=\{groupId => router\.dismissTo\(`\/chat\/\$\{groupId\}`/);
    expect(src).not.toMatch(/router\.push\(`\/chat\//);
  });

  it("keeps every row and Delete friend", () => {
    for (const label of [
      '"Chat background"',
      '"Unmute notifications" : "Mute notifications"',
      'label: "Block calls"',
      "verificationRowLabel(peerTrust.status)",
      '"Unblock friend" : "Block friend"',
      ">Clear chat<",
      ">Delete friend<",
    ]) {
      expect([label, src.includes(label)]).toEqual([label, true]);
    }
  });
});

describe("the tabs: Media / Files / Groups, from this phone, each row shielded", () => {
  const src = code(TABS);

  it("has no Links tab", () => {
    expect(src).toMatch(/key: "media", label: "Media"/);
    expect(src).toMatch(/key: "files", label: "Files"/);
    expect(src).toMatch(/key: "groups", label: "Groups"/);
    expect(src).not.toMatch(/Links/);
  });

  it("draws pictures through SealedImage only, never a bare image", () => {
    expect(src).toMatch(/<SealedImage\b/);
    expect(src).not.toMatch(/from "expo-image"|<Image\b/);
  });

  it("each picture, file name, group avatar and group name is inside its shield", () => {
    const found = shieldsOf(read(TABS), [
      "<SealedImage>",
      "<UserAvatar>",
      'item.file_name || "File"',
      "name",
    ]);
    expect(found.get("<SealedImage>")).toEqual(["image"]);
    expect(found.get("<UserAvatar>")).toEqual(["avatar"]);
    expect(found.get('item.file_name || "File"')).toEqual(["text"]);
    expect(found.get("name")).toEqual(["text"]);
  });

  it("a locked history is drawn as locked, loading and a failure as themselves", () => {
    expect(src).toMatch(/case "locked":\s*return <Note icon="lock\.fill"/);
    expect(src).toMatch(/case "loading":\s*return <Waiting \/>/);
    expect(src).toMatch(/case "failed":\s*return <Retry/);
    // Both failed reads offer Try again: the attachments' and the groups'.
    expect(src).toMatch(/<Retry text="Couldn't read what you share" onPress=\{loadMore\} \/>/);
    expect(src).toMatch(/<Retry text="Couldn't read your groups" onPress=\{retry\} \/>/);
  });

  it("reads through the hooks (useInfra), never the network or the infra directly", () => {
    expect(src).toMatch(/useConversationAttachments\(conversationId, MEDIA_KINDS\)/);
    expect(src).toMatch(/useConversationAttachments\(conversationId, FILE_KINDS\)/);
    expect(src).toMatch(/useGroupsInCommon\(myUserId, peerUserId\)/);
    expect(src).not.toMatch(/getLocalFirstInfra|fetch\(|rpc\./);
  });

  it("a few media sit side by side; the rows grow to three only as the media need", () => {
    const shape = (n: number) =>
      mediaColumns(Array.from({ length: n }, (_, i) => i)).map(c => c.length);
    // MUTATION: always three rows — two media go down one column beside an empty panel.
    expect(shape(2)).toEqual([1, 1]);
    expect(shape(3)).toEqual([1, 1, 1]);
    expect(shape(4)).toEqual([2, 2]);
    expect(shape(6)).toEqual([2, 2, 2]);
    expect(shape(7)).toEqual([3, 3, 1]);
    expect(shape(12)).toEqual([3, 3, 3, 3]);
    expect(shape(0)).toEqual([]);
  });

  it("a file's size is never drawn as 0 when it is not known", () => {
    expect(fileSizeLabel(null)).toBeNull();
    expect(fileSizeLabel(undefined)).toBeNull();
    expect(fileSizeLabel(0)).toBe("0 B");
    expect(fileSizeLabel(2048)).toBe("2.0 KB");
    expect(fileSizeLabel(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});

describe("the public group page", () => {
  const src = code(PUBLIC);

  it("is one fixed screen in the cover's shape, no scroll", () => {
    // The only scroll view is the "more" sheet's; the page itself never scrolls.
    expect(src.match(/<ScrollView\b/g)).toHaveLength(1);
    expect(src).toMatch(/<SheetModal[\s\S]{0,200}<ScrollView\b/);
    // The cover is the group's own picture, blurred and shielded as an avatar; no card.
    expect(src).toMatch(
      /<PrivacyShield kind="avatar"[^>]*>[\s\S]{0,400}<UserAvatar[\s\S]{0,200}backdrop/,
    );
    expect(src).not.toMatch(/ProfileIdentityCard/);
    // The back button alone: no "Group" title panel.
    expect(src).toMatch(/<InnerGlassHeader title="" overCover onBackPress=\{goBack\} \/>/);
    expect(src).toMatch(/Request to Join/);
  });

  it("draws the group's avatar, name, handle and description only through shields", () => {
    const found = shieldsOf(read(PUBLIC), [
      "conversation.name",
      'conversation.name || "Untitled Group"',
      "conversation.slug",
      "conversation.public_description || conversation.description",
    ]);
    // MUTATION: `<Text>{conversation.name || "Untitled Group"}</Text>` back — a bare name.
    expect([...found.keys()]).toEqual([]);
    expect(src).not.toMatch(/<UserAvatar[\s\S]{0,40}\/>\s*<\/View>\s*<Text/);
    expect(src).toMatch(
      /<PrivacyShield kind="text" style=\{styles\.stretch\}>\s*<Text style=\{styles\.name\}[^>]*>\s*\{name\}/,
    );
    expect(src).toMatch(
      /<PrivacyShield kind="text" style=\{styles\.stretch\}>\s*<Text style=\{styles\.handle\}[^>]*>\s*\{`@\$\{conversation\.slug\}`\}/,
    );
    // The description is clamped inside the card, shielded, and in full in the sheet, shielded.
    expect(src).not.toMatch(/bio=/);
    const shown = shieldsOf(read(PUBLIC), ["text", "description", "name"]);
    expect(shown.get("description")).toEqual(["text"]);
    // The name on the page and in the "more" sheet, both shielded.
    expect(shown.get("name")).toEqual(["text", "text"]);
    // The clamped copy is shielded; the invisible full copy only measures (opacity 0).
    expect(shown.get("text")).toEqual([null, "text"]);
    expect(src).toMatch(/style=\{\[styles\.description, styles\.measure\]\}/);
    expect(src).toMatch(/measure: \{[^}]*opacity: 0/);
  });

  it("clamps the description so Join always fits, with more opening it in full", () => {
    expect(src).toMatch(/export const DESCRIPTION_LINES = 3;/);
    expect(src).toMatch(/numberOfLines=\{DESCRIPTION_LINES\}/);
    expect(src).toMatch(/setCut\(e\.nativeEvent\.lines\.length > DESCRIPTION_LINES\)/);
    expect(src).toMatch(/onMore=\{\(\) => setDescriptionOpen\(true\)\}/);
    // MUTATION: the description back as the card's bio — unclamped, Join pushed off.
    expect(src.indexOf("<ClampedDescription")).toBeLessThan(src.indexOf("Request to Join"));
  });

  it("keeps the join, pending, cancel and tier-lock states and their words", () => {
    for (const s of [
      'isPending ? "Cancel request" : "Request to Join"',
      "joinLockFor(membershipStatus, myTier, conversation.join_allowed_tiers)",
      "() => setUpgradeVisible(true)",
      "handleCancelRequest",
      "handleRequestJoin",
      "JOIN_PRESET_HELP[joinTiersToPreset(conversation.join_allowed_tiers)]",
      "Your request is pending the group owner's approval.",
      "You'll be added once the group owner approves your request.",
    ]) {
      expect([s, src.includes(s)]).toEqual([s, true]);
    }
  });

  it("never draws an absent member count as 0", () => {
    expect(src).toMatch(/useState<number \| null>\(null\)/);
    expect(src).toMatch(/result\.member_count : null\)/);
    // MUTATION: `: 0)` back in the load — "0 members" for a count the server did not say.
    expect(src).not.toMatch(/result\.member_count : 0\)/);
    expect(src).toMatch(/memberCount !== null/);
  });
});
