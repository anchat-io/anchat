/**
 * What each kind of chat protects.
 *
 * - A tap on the in-chat encryption notice opens a sheet for EVERY kind of chat: a
 *   direct message, a private group, a public group; a room is its group's kind.
 *   This suite renders nothing (jest.config.cjs: Node, stylesheets only), so the
 *   sheet is held through what decides it: the kind of each chat
 *   (`chatProtectionKindOf`), the copy of each kind (`chatProtectionCopy`), and the
 *   wiring in the source — the notice's tap is required and unconditional, and the
 *   chat screen hands it the sheet for whatever kind the chat is.
 * - A DM's sheet keeps "Verify this contact", which the notice opened directly
 *   before; a group's has none.
 * - No word the user reads names an attacker (the notice's rule,
 *   `EncryptionNotice.tsx`): every sentence of the copy module, and the text of the
 *   notice and the sheet, which take all their words from it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  chatProtectionCopy,
  chatProtectionKindOf,
  ENCRYPTION_NOTICE_ACTION,
  ENCRYPTION_NOTICE_TEXT,
  ENCRYPTION_NOTICE_TITLE,
  GROUP_TYPE_CHOICE_COPY,
  type ChatProtectionKind,
} from "@/shared/chatProtectionCopy";
import {
  FREE_GROUP_MEMBER_LIMIT,
  PRIVATE_GROUP_MAX_MEMBERS,
  PUBLIC_GROUP_MAX_MEMBERS,
} from "@/features/subscription/constants";

const SRC = join(__dirname, "..", "..", "src");
const read = (path: string) => readFileSync(join(SRC, path), "utf8");
/** The code without its comments: the notice's header discusses attackers on purpose. */
const code = (path: string) =>
  read(path)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const KINDS: readonly ChatProtectionKind[] = ["direct", "private-group", "public-group"];

/**
 * Words that describe someone working against the user, or what they do. A stem
 * matches every word it starts (`attack` → attacker, attacks), case-insensitive.
 */
const ATTACKER_WORDS = [
  "attack",
  "hack",
  "adversar",
  "thief",
  "thiev",
  "theft",
  "steal",
  "stole",
  "spy",
  "spie",
  "spying",
  "spyware",
  "malware",
  "government",
  "state actor",
  "police",
  "law enforcement",
  "authorities",
  "agenc",
  "nsa",
  "fbi",
  "subpoena",
  "warrant",
  "court order",
  "criminal",
  "crook",
  "eavesdrop",
  "intercept",
  "snoop",
  "surveil",
  "wiretap",
  "tap your",
  "recording",
  "monitor",
  "tracking",
  "stalk",
  "abuser",
  "scam",
  "fraud",
  "phish",
  "malicious",
  "threat",
  "compromis",
  "breach",
  "leak",
  "seize",
  "seizure",
  "intrud",
  "infiltrat",
  "exploit",
  "enemy",
  "enemies",
  "bad actor",
  "rogue",
  "impersonat",
  "man-in-the-middle",
  "middleman",
  "quantum computer",
  "harvest",
  "decrypt later",
  "break into",
  "broken into",
];

function attackerWordsIn(text: string): string[] {
  return ATTACKER_WORDS.filter(stem => new RegExp(`\\b${stem}`, "i").test(text));
}

function allCopy(): string[] {
  const out = [
    ENCRYPTION_NOTICE_TITLE,
    ENCRYPTION_NOTICE_TEXT,
    ENCRYPTION_NOTICE_ACTION,
    GROUP_TYPE_CHOICE_COPY.private,
    GROUP_TYPE_CHOICE_COPY.public,
    GROUP_TYPE_CHOICE_COPY.free,
  ];
  for (const kind of KINDS) {
    for (const peerName of ["Alex", null]) {
      const copy = chatProtectionCopy(kind, { peerName });
      out.push(copy.kindLabel, copy.title, copy.closeLabel, ...copy.lines.map(l => l.text));
      if (copy.verifyLabel) out.push(copy.verifyLabel);
    }
  }
  return [...new Set(out)];
}

describe("the kind of each chat", () => {
  it.each([
    ["DIRECT", null, "direct"],
    ["DIRECT", true, "direct"],
    ["GROUP", true, "private-group"],
    ["GROUP", false, "public-group"],
    // A room keeps its group's crypto model, so it is its group's kind.
    ["CHANNEL", true, "private-group"],
    ["CHANNEL", false, "public-group"],
  ] as const)("%s (private: %s) is %s", (conversationType, privateGroup, kind) => {
    expect(chatProtectionKindOf({ conversationType, privateGroup })).toBe(kind);
  });

  it("a group whose kind is not read yet has none — never a guess", () => {
    // MUTATION: `privateGroup ? "private-group" : "public-group"` with null → public.
    expect(chatProtectionKindOf({ conversationType: "GROUP", privateGroup: null })).toBeNull();
    expect(chatProtectionKindOf({ conversationType: "CHANNEL", privateGroup: null })).toBeNull();
    expect(chatProtectionKindOf({ conversationType: undefined, privateGroup: null })).toBeNull();
  });
});

describe("each kind has its sheet", () => {
  it.each(KINDS)("%s: a label, the guarantee and what it means", kind => {
    const copy = chatProtectionCopy(kind, { peerName: "Alex" });
    expect(copy.kindLabel.length).toBeGreaterThan(0);
    expect(copy.title).toBe(ENCRYPTION_NOTICE_TITLE);
    expect(copy.lines.length).toBeGreaterThanOrEqual(2);
    for (const line of copy.lines) {
      expect(line.text.trim().length).toBeGreaterThan(0);
      expect(line.icon.length).toBeGreaterThan(0);
    }
    expect(copy.closeLabel.length).toBeGreaterThan(0);
  });

  it("the three kinds say three different things", () => {
    const texts = KINDS.map(kind =>
      chatProtectionCopy(kind)
        .lines.map(l => l.text)
        .join(" "),
    );
    expect(new Set(texts).size).toBe(3);
  });

  it("a DM names the person and keeps the key check", () => {
    const copy = chatProtectionCopy("direct", { peerName: "Alex" });
    expect(copy.lines[0].text).toContain("Alex");
    expect(copy.verifyLabel).toBe("Verify this contact");
  });

  it("a DM whose peer has no known name draws no placeholder as a name", () => {
    for (const peerName of [null, undefined, "", "   "]) {
      const copy = chatProtectionCopy("direct", { peerName });
      expect(copy.lines[0].text).toBe(
        "Only you and the other person can read these messages. Not even AnChat can.",
      );
    }
  });

  it.each(["private-group", "public-group"] as const)("a %s offers no key check", kind => {
    expect(chatProtectionCopy(kind).verifyLabel).toBeUndefined();
  });

  it("a private group says its members are not stored; a public group says they are", () => {
    const priv = chatProtectionCopy("private-group")
      .lines.map(l => l.text)
      .join(" ");
    const pub = chatProtectionCopy("public-group")
      .lines.map(l => l.text)
      .join(" ");
    expect(priv).toMatch(/has no list of the members/);
    expect(pub).toMatch(/keeps the list of members/);
    expect(GROUP_TYPE_CHOICE_COPY.private).toMatch(/keeps no list of its members/);
    expect(GROUP_TYPE_CHOICE_COPY.public).toMatch(/keeps its member list, without names/);
  });

  it("the choice says how many each kind holds, and the Free plan's own limits", () => {
    // MUTATION: a number typed again instead of the limit that is enforced.
    expect(GROUP_TYPE_CHOICE_COPY.private).toMatch(
      new RegExp(`Up to ${PRIVATE_GROUP_MAX_MEMBERS} members\\.$`),
    );
    expect(GROUP_TYPE_CHOICE_COPY.public).toMatch(
      new RegExp(`Up to ${PUBLIC_GROUP_MAX_MEMBERS} members\\.$`),
    );
    expect([PRIVATE_GROUP_MAX_MEMBERS, PUBLIC_GROUP_MAX_MEMBERS]).toEqual([256, 1024]);
    expect(GROUP_TYPE_CHOICE_COPY.free).toBe(
      `On the Free plan a group holds up to ${FREE_GROUP_MEMBER_LIMIT} members, you included, and public groups need Premium or VIP.`,
    );
    // Shown only where a Free account chooses.
    const modal = code("features/chats/components/CreateGroupModal/CreateGroupModal.tsx");
    expect(modal).toMatch(/creatorTier === "FREE" && \([\s\S]*?\{GROUP_TYPE_CHOICE_COPY\.free\}/);
  });

  it("nothing promises forward secrecy (it does not hold for a public group's archive)", () => {
    for (const text of allCopy()) expect(text).not.toMatch(/forward secre|past messages stay/i);
  });
});

describe("the notice opens the sheet for every kind", () => {
  const notice = code("features/chats/components/EncryptionNotice.tsx");
  const sheet = code("features/chats/components/ChatProtectionSheet.tsx");
  const screen = code("features/chats/screens/ChatScreen.tsx");

  it("the notice's tap is required, and the whole notice is the button", () => {
    // MUTATION: `onPress?: () => void` — a kind could be drawn untappable again.
    expect(notice).toMatch(/\bonPress: \(\) => void;/);
    expect(notice).not.toMatch(/onVerifyPress/);
    expect(notice).toMatch(/<TouchableOpacity[\s\S]*?onPress=\{onPress\}/);
  });

  it("the chat screen hands the notice the sheet, whatever the kind", () => {
    const uses = screen.match(/<EncryptionNotice[^>]*\/>/g) ?? [];
    expect(uses).toEqual(["<EncryptionNotice onPress={openProtectionSheet} />"]);
    expect(screen).toMatch(/useChatProtectionKind\(/);
    const sheetUse = screen.match(/<ChatProtectionSheet[\s\S]*?\/>/)?.[0] ?? "";
    expect(sheetUse).toContain("visible={protectionSheetOpen}");
    expect(sheetUse).toContain("kind={protectionKind}");
    // The key check goes with a DM alone.
    expect(sheetUse).toMatch(/onVerifyPress=\{protectionKind === "direct" && verifyPeerId/);
    expect(screen).toMatch(/router\.push\(`\/profile\/verify\/\$\{verifyPeerId\}`\)/);
  });

  it("the sheet and the notice write no words of their own", () => {
    // Every <Text> child is an expression from the copy module, never a literal.
    for (const source of [notice, sheet]) {
      const literals = [...source.matchAll(/<Text[^>]*>([^<{]*[A-Za-z][^<{]*)</g)].map(m => m[1]);
      expect(literals).toEqual([]);
    }
    expect(sheet).toMatch(/chatProtectionCopy\(kind, \{ peerName \}\)/);
  });

  it("the group creation choice reads its two lines from the copy module", () => {
    const create = code("features/chats/components/CreateGroupModal/CreateGroupModal.tsx");
    expect(create).toContain("{GROUP_TYPE_CHOICE_COPY.private}");
    expect(create).toContain("{GROUP_TYPE_CHOICE_COPY.public}");
  });
});

describe("no word names an attacker", () => {
  it("the word list catches what it is for", () => {
    // The list must be able to fail: each of these is the kind of sentence it exists to stop.
    expect(attackerWordsIn("so an attacker cannot read them")).toEqual(["attack"]);
    expect(attackerWordsIn("safe from hackers and spies")).toEqual(["hack", "spie"]);
    expect(attackerWordsIn("No government can intercept it")).toEqual(["government", "intercept"]);
    expect(attackerWordsIn("even if your phone is stolen")).toEqual(["stole"]);
    expect(attackerWordsIn("Only members can read these messages.")).toEqual([]);
  });

  it.each(allCopy().map(text => [text]))("%s", text => {
    expect(attackerWordsIn(text)).toEqual([]);
  });

  it("nor does any string in the notice, the sheet or the copy module", () => {
    for (const path of [
      "features/chats/components/EncryptionNotice.tsx",
      "features/chats/components/ChatProtectionSheet.tsx",
      "shared/chatProtectionCopy.ts",
    ]) {
      const strings = [...code(path).matchAll(/(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g)].map(m => m[2]);
      for (const s of strings)
        expect({ path, s, words: attackerWordsIn(s) }).toEqual({ path, s, words: [] });
    }
  });
});
