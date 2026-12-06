/**
 * What each kind of chat protects, in the app's own words.
 *
 * Two places say it: the sheet a tap on the in-chat encryption notice opens
 * (`ChatProtectionSheet`), and the private/public choice when a group is created
 * (`CreateGroupModal`). One module, so the two cannot drift, and so the spec
 * (`tests/specs/chat-protection-copy.test.ts`) reads every sentence the user sees.
 *
 * THE NOTICE'S RULES HOLD HERE (`EncryptionNotice.tsx`): state the guarantee,
 * never describe an attacker, promise nothing that has not shipped. Each sentence
 * below was checked against the code that makes it true; where it rests, in brief:
 *
 * - "Post-quantum end-to-end encrypted", for EVERY kind. A DM and a private group's
 *   sender keys run over PQXDH sessions and the PQ triple ratchet (X25519 with
 *   ML-KEM-768 at the handshake and on every turn: `pqxdh.ts`, `ratchetRoot.ts`).
 *   A public group's messages are sealed with a 256-bit symmetric archive key
 *   (`archiveKey.ts`, XSalsa20-Poly1305), and that key reaches a member only
 *   sealed inside the same pairwise sessions (`prepareArchiveHandOver` and
 *   `answerArchiveWants` both seal through `sealToDevices`). The suite every one of
 *   them names is X25519 + ML-KEM-768 (`cipherSuite.ts`).
 * - A DM: the server stores deposits keyed by the recipient's mailbox and doors
 *   keyed by the recipient alone (`mailbox_doors.user_id`, migration 0204/0205;
 *   `door-mint`: "never to whom a door is handed"); the sender is named only inside
 *   the seal. The sentence is about MESSAGES on purpose: a 1:1 call still writes a
 *   `call_history` row naming both parties.
 * - A private group is an opaque log on the server (`createPrivateGroup`):
 *   members, names and settings travel sealed inside it, so it has no search entry,
 *   no handle and no join request (`join-request-create` and
 *   `discovery-search-groups` take `is_public = 1` only). What the server sees of it
 *   is counts and the times they change, never who.
 * - A private group's new member reads from the entry that invited it on: its join floor is
 *   that entry's rev (`GroupLogApplier`, `belowLogFloor`), so earlier messages are
 *   owed to nobody invited later, while what is written between the invite and the
 *   acceptance stays readable.
 * - A public group: the server holds its members (it enforces approvals and
 *   removals: `join-request-approve`, the participant rows) and anyone can find it
 *   (`discovery-search-groups`). Its history is open to everyone admitted
 *   (`archiveKey.ts`: "anyone an admin approves can read everything").
 *
 * Forward secrecy is not mentioned: it holds for DMs and private groups and,
 * by design, not for a public group's archive, and the sheet is short.
 */

import {
  FREE_GROUP_MEMBER_LIMIT,
  PRIVATE_GROUP_MAX_MEMBERS,
  PUBLIC_GROUP_MAX_MEMBERS,
} from "@/features/subscription/constants";

/** The three kinds the notice and its sheet speak for. A group's room is its group's kind. */
export type ChatProtectionKind = "direct" | "private-group" | "public-group";

/**
 * Which kind a chat is. `privateGroup` is the answer of `isPrivateGroupIn` (the
 * conversation's `crypto_model`, fixed at creation, inherited by a room), or null
 * while it has not been read. Null means "not known yet", never a guess: the sheet
 * waits for it rather than describe a group as the wrong kind.
 */
export function chatProtectionKindOf(input: {
  conversationType: string | null | undefined;
  privateGroup: boolean | null;
}): ChatProtectionKind | null {
  if (input.conversationType === "DIRECT") return "direct";
  if (input.conversationType === "GROUP" || input.conversationType === "CHANNEL") {
    if (input.privateGroup === null) return null;
    return input.privateGroup ? "private-group" : "public-group";
  }
  return null;
}

/** The notice's own words, the same for every kind (each is post-quantum, see above). */
export const ENCRYPTION_NOTICE_TITLE = "Post-quantum end-to-end encrypted";
export const ENCRYPTION_NOTICE_TEXT = "Only the people in this chat can read these messages.";
/** The notice's tap target: it opens the sheet. */
export const ENCRYPTION_NOTICE_ACTION = "What this chat protects";

/**
 * The icon drawn beside a line: an SF Symbol name the app's `IconSymbol` maps on
 * every platform. Named here so the copy and its icon stay one table.
 */
export type ChatProtectionIcon =
  | "lock.fill"
  | "lock.shield.fill"
  | "eye.slash.fill"
  | "photo.fill"
  | "person.crop.circle"
  | "internaldrive.fill"
  | "checkmark.seal.fill"
  | "hand.raised.fill"
  | "person.slash"
  | "magnifyingglass"
  | "person.2.fill"
  | "person.3.fill"
  | "clock";

export interface ChatProtectionLine {
  icon: ChatProtectionIcon;
  text: string;
}

export interface ChatProtectionCopy {
  /** The kind, named, above the title. */
  kindLabel: string;
  title: string;
  /** One short sentence each, in order, each with its icon. */
  lines: readonly ChatProtectionLine[];
  /** A DM's key check, offered in the sheet. Absent for a group. */
  verifyLabel?: string;
  closeLabel: string;
}

const CLOSE_LABEL = "Close";
/** Who a DM is with when no name is known yet: never a placeholder drawn as a name. */
const UNNAMED_PEER = "the other person";

/**
 * Every line is a fact the code holds (say plainly what is
 * in the user's favour): the strongest classical encryption with post-quantum on top
 * (crypto v2, hybrid ML-KEM), sealed delivery that names no sender, files
 * sealed like text, an account with no phone number or email, a SQLCipher database
 * on the phone (`dbKey.ts`), the safety-code check, a removal that rekeys.
 */
const POST_QUANTUM_LINE: ChatProtectionLine = {
  icon: "lock.shield.fill",
  text: "They are locked with today's strongest encryption plus post-quantum encryption, built to stay unreadable in the years to come.",
};
const FILES_LINE: ChatProtectionLine = {
  icon: "photo.fill",
  text: "Photos, files and voice messages are protected the same way.",
};
const DEVICE_LINE: ChatProtectionLine = {
  icon: "internaldrive.fill",
  text: "On your phone, your chats are kept in an encrypted database.",
};

export function chatProtectionCopy(
  kind: ChatProtectionKind,
  options: { peerName?: string | null } = {},
): ChatProtectionCopy {
  switch (kind) {
    case "direct": {
      const name = options.peerName?.trim() || UNNAMED_PEER;
      return {
        kindLabel: "Direct message",
        title: ENCRYPTION_NOTICE_TITLE,
        lines: [
          {
            icon: "lock.fill",
            text: `Only you and ${name} can read these messages. Not even AnChat can.`,
          },
          POST_QUANTUM_LINE,
          {
            icon: "eye.slash.fill",
            text: "AnChat carries them without knowing who sent them, and keeps no record of who talks to whom.",
          },
          FILES_LINE,
          {
            icon: "person.crop.circle",
            text: "Your account needs no phone number and no email.",
          },
          DEVICE_LINE,
          {
            icon: "checkmark.seal.fill",
            text: `Compare safety codes with ${name} to be sure you are talking to the right person.`,
          },
        ],
        verifyLabel: "Verify this contact",
        closeLabel: CLOSE_LABEL,
      };
    }
    case "private-group":
      return {
        kindLabel: "Private group",
        title: ENCRYPTION_NOTICE_TITLE,
        lines: [
          {
            icon: "lock.fill",
            text: "Only members can read these messages. Not even AnChat can.",
          },
          POST_QUANTUM_LINE,
          {
            icon: "hand.raised.fill",
            text: "Nobody can find this group or ask to join it. People join only when they are invited.",
          },
          {
            icon: "clock",
            text: "New members see only messages written after they were invited. Earlier messages stay unreadable to them.",
          },
          {
            icon: "eye.slash.fill",
            text: "AnChat has no list of the members. It only sees how many there are and when that number changes.",
          },
          {
            icon: "person.3.fill",
            text: `Up to ${PRIVATE_GROUP_MAX_MEMBERS} members, invitations included.`,
          },
          {
            icon: "person.slash",
            text: "Someone who leaves or is removed cannot read anything written after that.",
          },
          FILES_LINE,
          DEVICE_LINE,
        ],
        closeLabel: CLOSE_LABEL,
      };
    case "public-group":
      return {
        kindLabel: "Public group",
        title: ENCRYPTION_NOTICE_TITLE,
        lines: [
          {
            icon: "lock.fill",
            text: "Only members can read these messages. Not even AnChat can.",
          },
          POST_QUANTUM_LINE,
          {
            icon: "magnifyingglass",
            text: "Anyone can find this group and ask to join it.",
          },
          {
            icon: "clock",
            text: "Anyone admitted can also read the group's earlier messages.",
          },
          {
            icon: "person.2.fill",
            text: "AnChat keeps the list of members, so it can handle join requests and removals. It sees which accounts are members, but not their names or photos.",
          },
          {
            icon: "person.3.fill",
            text: `Up to ${PUBLIC_GROUP_MAX_MEMBERS} members.`,
          },
          {
            icon: "person.slash",
            text: "Someone who leaves or is removed cannot read anything written after that.",
          },
          FILES_LINE,
          DEVICE_LINE,
        ],
        closeLabel: CLOSE_LABEL,
      };
  }
}

/**
 * The two lines under the private/public choice when a group is created, each with
 * how many the group holds (`PRIVATE_GROUP_MAX_MEMBERS`,
 * `PUBLIC_GROUP_MAX_MEMBERS`), and the line a Free account sees under both: its
 * plan's cap, and that a public group needs a paid plan (`canCreatePublicGroup`).
 */
export const GROUP_TYPE_CHOICE_COPY = {
  private: `Hidden and invite only. AnChat keeps no list of its members. New members see only what is written after they are invited. Up to ${PRIVATE_GROUP_MAX_MEMBERS} members.`,
  public: `Anyone can find it and ask to join. AnChat keeps its member list, without names. Anyone admitted can read the whole history. Up to ${PUBLIC_GROUP_MAX_MEMBERS} members.`,
  free: `On the Free plan a group holds up to ${FREE_GROUP_MEMBER_LIMIT} members, you included, and public groups need Premium or VIP.`,
} as const;
