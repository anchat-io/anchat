/**
 * The outbox payload flag of a row that ANNOUNCES the end of this account's membership (a
 * private group's leave, the hand-over before it, a delete, a decline): queued in the act
 * that arms the erase, it must outlive the erase, or the members never learn the account
 * left (an owner's hand-over went, its leave was erased with the group,
 * and the new owner kept the old one as a member). Every other row of the conversation
 * queued before the arming is still cancelled by it.
 *
 * A leaf module: the erase builds its statements from it when its module loads, and an
 * import through `conversationWipes` left it undefined at boot (an import cycle).
 */
export const ENDS_MEMBERSHIP_KEY = "ends_membership";
