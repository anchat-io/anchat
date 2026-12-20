/**
 * How many a group holds, one number on each side.
 *
 * - A PUBLIC group (the server's): up to 1024 accepted members, whatever the
 *   plan — `oh.PublicGroupMaxMembers`, held in the commit of every write that
 *   takes a seat (`oh.GroupHasRoom`); `PUBLIC_GROUP_MAX_MEMBERS` here.
 * - A PRIVATE group (its log): up to 256 members and invitees together —
 *   `oh.PrivateGroupMaxMembers` = `GlogMaxSetTokens`; `PRIVATE_GROUP_MAX_MEMBERS`
 *   and the chain rule's `GROUP_MAX_MEMBERS` here.
 * - A group of a FREE owner: 5, creator included — `freeGroupMemberLimit`;
 *   `FREE_GROUP_MEMBER_LIMIT` and the chain rule's `FREE_GROUP_MAX_MEMBERS`.
 *
 * A number on one side the other does not hold is a limit the app shows and the
 * server refuses at another place: these read the Go source and fail on drift.
 * The commits that hold the public ceiling are run in participant-add-sql,
 * join-request-approve-sql and message-request-accept-sql.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FREE_GROUP_MEMBER_LIMIT,
  GROUP_MEMBER_LIMIT,
  PRIVATE_GROUP_MAX_MEMBERS,
  PUBLIC_GROUP_MAX_MEMBERS,
  PUBLIC_GROUP_MAX_ROOMS,
  PUBLIC_GROUPS_OWNED_LIMIT,
} from "@/features/subscription/constants";
import { FREE_GROUP_MAX_MEMBERS, GROUP_MAX_MEMBERS } from "@/data/crypto/v2/groupRules";
import { tierPerks } from "@/features/subscription/tierPerks";

const OH = join(__dirname, "..", "..", "serverless", "oramahost");
const go = (file: string) => readFileSync(join(OH, file), "utf8");
const goConst = (file: string, name: string): string => {
  const m = go(file).match(new RegExp(`\\b${name}\\s*=\\s*([A-Za-z0-9_]+)`));
  if (!m) throw new Error(`${name} not found in ${file}`);
  return m[1];
};

describe("the limits are the server's", () => {
  it("a public group: 1024", () => {
    expect(PUBLIC_GROUP_MAX_MEMBERS).toBe(1024);
    expect(Number(goConst("grouplimits.go", "PublicGroupMaxMembers"))).toBe(
      PUBLIC_GROUP_MAX_MEMBERS,
    );
  });

  it("a private group: 256, the group log's set and the chain's rule alike", () => {
    expect(PRIVATE_GROUP_MAX_MEMBERS).toBe(256);
    expect(Number(goConst("grouplimits.go", "PrivateGroupMaxMembers"))).toBe(
      PRIVATE_GROUP_MAX_MEMBERS,
    );
    // MUTATION: the group log's set bound given a number of its own again.
    expect(goConst("glog.go", "GlogMaxSetTokens")).toBe("PrivateGroupMaxMembers");
    expect(GROUP_MAX_MEMBERS).toBe(PRIVATE_GROUP_MAX_MEMBERS);
  });

  it("a Free owner's group: 5, the server's plan cap and the chain's", () => {
    expect(Number(goConst("rpc.go", "freeGroupMemberLimit"))).toBe(FREE_GROUP_MEMBER_LIMIT);
    expect(FREE_GROUP_MAX_MEMBERS).toBe(FREE_GROUP_MEMBER_LIMIT);
    expect(GROUP_MEMBER_LIMIT.FREE).toBe(FREE_GROUP_MEMBER_LIMIT);
  });

  it("the old shared ceiling is gone: no number decides both kinds", () => {
    // MUTATION: GroupMaxParticipantsCeiling brought back, read by one kind and meant for both.
    expect(go("grouplimits.go")).not.toMatch(/GroupMaxParticipantsCeiling/);
  });
});

describe("a paid plan lifts its cap, never the group's", () => {
  it("the perk says the ceiling, never 'any size'", () => {
    const line = tierPerks("PREMIUM").find(p => p.id === "group-size")?.line;
    // MUTATION: "Groups of any size" — a promise the server refuses at 1025.
    expect(line).toBe("Groups of up to 1024 members (256 in a private group)");
    expect(tierPerks("FREE").find(p => p.id === "group-size")).toBeUndefined();
  });
});

describe("the public group limits the plans show are the server's", () => {
  it("owned public groups: Premium 10, VIP 50, Free none", () => {
    expect(Number(goConst("grouplimits.go", "publicGroupsOwnedPremium"))).toBe(
      PUBLIC_GROUPS_OWNED_LIMIT.PREMIUM,
    );
    expect(Number(goConst("grouplimits.go", "publicGroupsOwnedVIP"))).toBe(
      PUBLIC_GROUPS_OWNED_LIMIT.VIP,
    );
    expect(PUBLIC_GROUPS_OWNED_LIMIT.FREE).toBe(0);
  });

  it("rooms per public group: 20", () => {
    expect(Number(goConst("grouplimits.go", "PublicGroupMaxRooms"))).toBe(PUBLIC_GROUP_MAX_ROOMS);
  });

  it("each paid plan's perk line names its own figures", () => {
    const line = (t: "PREMIUM" | "VIP") => tierPerks(t).find(p => p.id === "public-groups")?.line;
    // MUTATION: one figure for both plans — VIP's 50 shown as Premium's 10.
    expect(line("PREMIUM")).toBe("Create up to 10 public groups, with up to 20 rooms each");
    expect(line("VIP")).toBe("Create up to 50 public groups, with up to 20 rooms each");
  });
});
