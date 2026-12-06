/**
 * A membership change that lost its chain position is signed again on the head
 * that won (rebaseLostLinkAsThisAccount): what it changed is read back from the
 * signed link against the state it extended, and carried only as far as the server still agrees.
 */
import nacl from "tweetnacl";

import { changeOfLink, stillAgreed } from "@/core/use-cases/groupState/lostLinkChange";
import { GENESIS_PREV_HASH, groupStateHash, signGroupStateLink } from "@/data/crypto/v2/groupState";
import type { GroupStateLinkFields } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const kp = (seed: number) => {
  const k = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  return { publicKey: k.publicKey, secretKey: k.secretKey };
};
const ME = kp(0x11);
const BOB = kp(0x22);
const CAROL = kp(0x33);
const member = (userId: string, k: { publicKey: Uint8Array }) => ({
  userId,
  accountPublicKey: k.publicKey,
  role: userId === "me" ? ("OWNER" as const) : ("MEMBER" as const),
});

const genesisFields: GroupStateLinkFields = {
  suite: CURRENT_SUITE.id,
  conversationId: "g-1",
  // The state a lost link extended: not a genesis, which names its creator alone.
  seq: 1,
  prevStateHash: GENESIS_PREV_HASH.map(() => 1),
  members: [member("me", ME), member("bob", BOB)],
  proof: null,
  authorUserId: "me",
  createdAt: "2026-10-01T00:00:00.000Z",
};
const genesis = signGroupStateLink(genesisFields, ME);

const extending = (members: GroupStateLinkFields["members"]) =>
  signGroupStateLink(
    {
      ...genesisFields,
      seq: 2,
      prevStateHash: groupStateHash(genesis),
      members,
      createdAt: "2026-10-02T00:00:00.000Z",
    },
    ME,
  );

describe("changeOfLink", () => {
  it("reads an add and a removal off the link, against the state it extended", () => {
    const lost = extending([member("me", ME), member("carol", CAROL)]);
    expect(changeOfLink(lost, [genesis])).toEqual({ add: ["carol"], remove: ["bob"] });
  });

  it("is nothing for a same-membership link (a re-key, which its own drain proposes again)", () => {
    expect(changeOfLink(extending(genesisFields.members), [genesis])).toEqual({
      add: [],
      remove: [],
    });
  });

  it("does not guess when the state it extended is not on this device", () => {
    const lost = extending([member("me", ME), member("carol", CAROL)]);
    expect(changeOfLink(lost, [])).toBeNull();
  });
});

describe("stillAgreed", () => {
  it("drops an add for someone gone since, and a removal of someone back since", () => {
    const change = { add: ["carol", "dan"], remove: ["bob", "eve"] };
    // carol is in, dan was removed meanwhile; bob is out, eve was re-added.
    const current = new Set(["me", "carol", "eve"]);
    expect(stillAgreed(change, current)).toEqual({ add: ["carol"], remove: ["bob"] });
  });
});
