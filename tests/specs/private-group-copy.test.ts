/**
 * The screens of a private group's owner actions.
 *
 * - A private group never asks for the recovery words: its create, its
 *   accept and the owner's transfer run at once, with no prompt.
 * - An admin never taps to offer (as on main): its phone offers by itself
 *   (`GroupLogRuntime.offerIfOwed`), so no screen has an offer button.
 * - The refusals a person must act on are said by name: the owner cannot leave
 *   (`GROUP_OWNER_CANNOT_LEAVE`), the heir's offer has not landed (`GROUP_TRANSFER_WITHOUT_OFFER`:
 *   try again in a moment).
 * - No word the person reads names an attacker (the encryption notice's rule).
 *
 * This suite renders nothing (jest.config.cjs: Node), so the wiring is read in the source.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DomainError } from "@/core/use-cases/messages";
import {
  GROUP_OWNER_CANNOT_LEAVE,
  GROUP_TRANSFER_WITHOUT_OFFER,
} from "@/core/use-cases/groups/privateGroupFlows";
import {
  ERROR_CODES,
  PRIVATE_GROUP_REFUSALS,
  groupOwnerCannotLeave,
  groupTransferWithoutOffer,
  humanizePrivateGroupError,
  type FriendlyError,
} from "@/shared/errorMessages";
import { PRIVATE_GROUP_TRANSFER_NOTE } from "@/shared/privateGroupCopy";

const SRC = join(__dirname, "..", "..", "src");
const read = (path: string) => readFileSync(join(SRC, path), "utf8");
/** The code without its comments. */
const code = (path: string) =>
  read(path)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const FALLBACK: FriendlyError = { message: "Couldn't do that. Try again.", code: "GRP-999" };

describe("the refusals a private group's screens say by name", () => {
  it("are keyed by the codes the core throws", () => {
    expect(Object.keys(PRIVATE_GROUP_REFUSALS).sort()).toEqual(
      [GROUP_OWNER_CANNOT_LEAVE, GROUP_TRANSFER_WITHOUT_OFFER].sort(),
    );
  });

  it.each([
    [GROUP_OWNER_CANNOT_LEAVE, groupOwnerCannotLeave],
    [GROUP_TRANSFER_WITHOUT_OFFER, groupTransferWithoutOffer],
  ])("%s is its own copy, not the site's fallback", (thrown, expected) => {
    expect(humanizePrivateGroupError(new DomainError(thrown, "core text"), FALLBACK)).toBe(
      expected,
    );
  });

  it("the owner is told how to leave: delete the group or hand it to an admin", () => {
    expect(groupOwnerCannotLeave.message).toMatch(/delete the group/i);
    expect(groupOwnerCannotLeave.message).toMatch(/hand it to an admin/i);
  });

  it("the owner is told to try again in a moment, never to have anyone tap anything", () => {
    // MUTATION: the old copy ("tap \"Offer to take ownership\"") — a button that is gone.
    expect(groupTransferWithoutOffer.message).toMatch(/try again in a moment/i);
    for (const s of [groupTransferWithoutOffer.message, PRIVATE_GROUP_TRANSFER_NOTE]) {
      expect(s).not.toMatch(/\btap\b|offer to take|group's info/i);
    }
  });

  it("anything else keeps the cross-cutting shapes and the site's fallback", () => {
    expect(humanizePrivateGroupError(new DomainError("NOT_ALLOWED", "no"), FALLBACK)).toBe(
      FALLBACK,
    );
    expect(humanizePrivateGroupError(new Error("Network request failed"), FALLBACK).code).toBe(
      "NET-001",
    );
  });

  it("every code is in the support registry, once; the words' codes are retired", () => {
    const codes = [groupOwnerCannotLeave, groupTransferWithoutOffer].map(fe => fe.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of [...codes, "GRP-037", "GRP-038"]) {
      expect(ERROR_CODES[c]).toBeDefined();
    }
    // GRP-036 was the offer button's failure: the button is gone.
    for (const c of ["GRP-034", "GRP-035", "GRP-036", "GRP-041"]) {
      expect(ERROR_CODES[c]).toBeUndefined();
    }
  });
});

describe("no private-group action asks for the recovery words", () => {
  const sites = [
    "features/chats/components/CreateGroupModal/CreateGroupModal.tsx",
    "features/chats/screens/MessageRequestsScreen.tsx",
    "features/chats/screens/ChatsScreen.tsx",
    "features/profile/screens/GroupProfileScreen.tsx",
    "features/groups/hooks/useGroupExitFlow.ts",
    "presentation/hooks/useConversations.ts",
    "presentation/hooks/useMessageRequests.ts",
    "core/use-cases/groups/index.ts",
    "app/_layout.tsx",
  ];

  it.each(sites)("%s hands no words to a group action and renders no words prompt", path => {
    const src = code(path);
    expect(src).not.toMatch(/GroupWordsPrompt|useGroupWordsGate|GroupIndexFullNotice/);
    expect(src).not.toMatch(/\bwords:|skipWords|runWithWords/);
  });

  it("the create and the accept call the core directly", () => {
    expect(code("features/chats/components/CreateGroupModal/CreateGroupModal.tsx")).toMatch(
      /await createConversation\(\{\s*type: "GROUP"/,
    );
    expect(code("features/chats/screens/MessageRequestsScreen.tsx")).toContain(
      "await acceptGroupRequest(conversationId);",
    );
    expect(code("presentation/hooks/useMessageRequests.ts")).toContain(
      "acceptPrivateInvitation(groupFlowsOf(), { conversationId })",
    );
  });

  it("no sentence about a group mentions the recovery words", () => {
    const sentences = [
      PRIVATE_GROUP_TRANSFER_NOTE,
      groupOwnerCannotLeave.message,
      groupTransferWithoutOffer.message,
    ];
    for (const s of sentences) expect(s).not.toMatch(/recovery words|6 words|six words/i);
  });
});

describe("the wiring, read in the source", () => {
  it("leave, delete and transfer say the refusals by name", () => {
    const exit = code("features/groups/hooks/useGroupExitFlow.ts");
    expect(exit).toContain("humanizePrivateGroupError");
    expect(exit).not.toMatch(/\bhumanizeError\(/);
  });

  it("blocking a group says the owner's refusal by name", () => {
    const screen = code("features/chats/screens/MessageRequestsScreen.tsx");
    expect(screen).toMatch(
      /blockGroupRequest\(conversationId\);[\s\S]*?humanizePrivateGroupError\(error/,
    );
  });

  it("no screen offers an admin a button to offer to take the group", () => {
    // MUTATION: the button back on the group's info — an admin is asked to do what its phone does.
    const screen = code("features/profile/screens/GroupProfileScreen.tsx");
    expect(screen).not.toMatch(/OfferOwnership|ownershipOffer|Offer to take ownership/);
    expect(code("core/use-cases/groups/index.ts")).not.toMatch(
      /offerGroupOwnership|offerPrivateOwnership/,
    );
  });
});

/**
 * Words that describe someone working against the user, or what they do (the list of
 * `chat-protection-copy.test.ts`). A stem matches every word it starts.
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
  "malware",
  "government",
  "police",
  "law enforcement",
  "authorities",
  "agenc",
  "subpoena",
  "warrant",
  "criminal",
  "eavesdrop",
  "intercept",
  "snoop",
  "surveil",
  "wiretap",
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
  "exploit",
  "enemy",
  "enemies",
  "bad actor",
  "rogue",
  "impersonat",
  "man-in-the-middle",
];

describe("no word the person reads names an attacker", () => {
  const sentences = [
    PRIVATE_GROUP_TRANSFER_NOTE,
    groupOwnerCannotLeave.message,
    groupTransferWithoutOffer.message,
  ];

  it.each(sentences)("%s", sentence => {
    expect(ATTACKER_WORDS.filter(stem => new RegExp(`\\b${stem}`, "i").test(sentence))).toEqual([]);
  });
});
