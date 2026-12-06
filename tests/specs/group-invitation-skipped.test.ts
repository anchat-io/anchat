/**
 * An invitation the inviter does not send is said by name: a person left
 * out of an invite (this account, someone the log already lists) is `glog.invitation_skipped`
 * with the conversation and why, never the person; an owed invitation that cannot go yet is
 * `glog.invitation_waiting`, one that ended is `glog.invitation_dropped`
 * (`GroupLogRuntime.sendLandedInvitations`). Nothing is skipped without a word.
 *
 * Real phones' code over the private-group world (`helpers/privateGroupWorld.ts`).
 */
import {
  createPrivateGroup,
  invitePrivateMembers,
} from "@/core/use-cases/groups/privateGroupFlows";
import { logger } from "@/infrastructure/logger";
import { ACCOUNT, PrivateGroupWorld } from "../helpers/privateGroupWorld";

const CONV = "5c1b0000-5b00-4a00-8000-00000000ce7e";

let w: PrivateGroupWorld;
let infos: Array<[string, unknown]>;

beforeEach(() => {
  w = new PrivateGroupWorld();
  infos = [];
  jest.spyOn(logger, "info").mockImplementation((m: string, f?: unknown) => {
    infos.push([m, f]);
  });
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  await w.close();
  jest.restoreAllMocks();
});

const skips = () => infos.filter(([m]) => m === "glog.invitation_skipped").map(([, f]) => f);

describe("an invitation left out is said by name", () => {
  it("this account and a member the log already lists are skipped by name, without their id", async () => {
    await w.addPhone("A");
    await w.addPhone("B");
    await w.befriend("A", "B");
    await createPrivateGroup(w.phone("A").rt, {
      creatorUserId: ACCOUNT.A,
      name: "Trip",
      memberUserIds: [ACCOUNT.A, ACCOUNT.B],
      conversationId: CONV,
    });
    // MUTATION: the creator left out of its own invite without a word.
    expect(skips()).toEqual([{ conversation_id: CONV, reason: "GROUP_INVITEE_SELF" }]);
    await w.settle();

    infos.length = 0;
    const out = await invitePrivateMembers(w.phone("A").rt, {
      conversationId: CONV,
      userIdsToAdd: [ACCOUNT.B],
    });
    expect(out).toEqual({ added: [], skipped: [ACCOUNT.B] });
    // MUTATION: a person the log lists dropped from the invite silently — a device test cannot
    // tell an invitation never queued from one lost on the way.
    expect(skips()).toEqual([{ conversation_id: CONV, reason: "GROUP_INVITEE_ALREADY_LISTED" }]);
    // The person is never named in the line.
    expect(JSON.stringify(skips())).not.toContain(ACCOUNT.B);
  });
});
