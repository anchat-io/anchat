/**
 * What an admin is asked before banning someone from a group: it
 * names who will be banned and says what the ban does, and it offers the
 * personal block as a separate choice, off by default — a ban is the group's
 * fact and a block is the admin's own (DMs, calls, requests). One place, so the
 * three places that offer Ban (a join request in the group's profile, the requests
 * screen, a member in the member sheet) say the same thing.
 */

export interface BanFromGroupCopy {
  title: string;
  message: string;
  confirm: string;
  /** The checkbox: the personal block, apart from the ban. */
  alsoBlock: string;
}

export function banFromGroupCopy(name: string, isMember: boolean): BanFromGroupCopy {
  return {
    title: `Ban ${name} from this group?`,
    message: isMember
      ? `${name} will be removed from the group and cannot ask to join again or find it in search. You can lift the ban from the group's Banned list.`
      : `${name}'s request will be declined, and they cannot ask to join again or find the group in search. You can lift the ban from the group's Banned list.`,
    confirm: "Ban",
    alsoBlock: "Also block this person",
  };
}

/** What a requester is told when the group does not take their request. It names
 *  no cause: a ban or a block is never told to the person it keeps out. */
export const JOIN_REQUEST_NOT_ACCEPTED_MESSAGE = "This group is not accepting a request from you.";
