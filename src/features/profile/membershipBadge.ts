/**
 * What the group screen's membership badge says (owner):
 * pure, so the words for each answer are held by a spec. The badge and the
 * finding's card are drawn by components/GroupSafetySection.tsx.
 */
import type { GroupStateStatus } from "@/presentation/hooks/useGroupState";

type Status = GroupStateStatus;

/** A finding: someone the members never signed for, or a record that does not hold. */
export function isMembershipAlarm(status: Status): boolean {
  return status === "unattested-members" || status === "broken";
}

export interface PillCopy {
  tone: "success" | "neutral";
  icon: "checkmark.seal.fill" | "shield.fill";
  label: string;
  title: string;
  body: string;
}

/**
 * What the pill says for an answer that is not a finding; null while loading and
 * for a finding (the card says those). Every answer has its own words: "not
 * checked" is never drawn as "signed".
 */
export function membershipPillCopy(status: Status): PillCopy | null {
  switch (status) {
    case "verified":
      return {
        tone: "success",
        icon: "checkmark.seal.fill",
        label: "MEMBERSHIP SIGNED",
        title: "Membership signed",
        body: "Everyone here was added by a member of this group, and each addition is signed. Checked automatically each time you open this screen.",
      };
    case "unknown-member":
      return {
        tone: "neutral",
        icon: "shield.fill",
        label: "MEMBERSHIP UNCHECKED",
        title: "Membership not checked",
        body: "A member's account key is not on this device yet, so the signed membership cannot be checked. Not a sign that anything is wrong, but nothing has been verified either.",
      };
    case "error":
      // NEVER BLANK ON A FAILURE. A badge that hides when it cannot answer is
      // indistinguishable from one saying all is well.
      return {
        tone: "neutral",
        icon: "shield.fill",
        label: "MEMBERSHIP UNCHECKED",
        title: "Membership could not be checked",
        body: "This device could not read the signed membership just now. Not a sign that anything is wrong, but nothing has been verified either.",
      };
    case "unwritten":
      return {
        tone: "neutral",
        icon: "shield.fill",
        label: "RECORDING MEMBERSHIP",
        title: "Recording this group's membership",
        body: "Being written down so it can be checked from now on.",
      };
    case "loading":
      // Drawn from the start, as pending, and replaced in place by the answer:
      // a badge that appears only once the check ends moves everything under it.
      return {
        tone: "neutral",
        icon: "shield.fill",
        label: "CHECKING MEMBERSHIP",
        title: "Checking membership",
        body: "This device is checking the group's signed membership. It takes a moment.",
      };
    case "unattested-members":
    case "broken":
      return null;
  }
}
