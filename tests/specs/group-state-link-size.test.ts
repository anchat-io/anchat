/**
 * What a role costs a public group's link, at the size a public group may reach.
 *
 * A public group holds up to 1024 members (`PublicGroupMaxMembers`), and every
 * link lists every member. The socket carries one frame of 256 KiB, and
 * `group-state.fetch` serves the chain in pages of at most 192 KiB, the answer's
 * own wrapping counted, each holding at least one link. A role adds a few bytes
 * per member; a succession's proof a few KB, once.
 */
import nacl from "tweetnacl";

import { serializeGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import type { GroupStateLinkFields, PublicGroupRole } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const FRAME_BYTES = 256 * 1024;
const PAGE_BYTES = 192 * 1024;
const MAX_MEMBERS = 1024;
const KEY = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7)).publicKey;
// A user id as the server mints them: a UUID.
const uuid = (i: number) => `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;

function link(members: number, role: PublicGroupRole | null): string {
  const fields: GroupStateLinkFields = {
    suite: CURRENT_SUITE.id,
    conversationId: uuid(999_999),
    seq: 41,
    prevStateHash: new Uint8Array(32).fill(1),
    members: Array.from({ length: members }, (_, i) => ({
      userId: uuid(i),
      accountPublicKey: KEY,
      role: i === 0 ? "OWNER" : (role ?? "MEMBER"),
    })),
    proof: null,
    authorUserId: uuid(0),
    createdAt: "2026-12-05T12:00:00.000Z",
  };
  const blob = serializeGroupStateLinkBlob(fields);
  if (role !== null) return blob;
  // The role-less shape, for the comparison: the same blob without the roles.
  const w = JSON.parse(blob) as { members: Array<Record<string, unknown>>; proof?: unknown };
  delete w.proof;
  for (const m of w.members) delete m.role;
  return JSON.stringify(w);
}

describe("a link of a full public group", () => {
  const withRoles = Buffer.byteLength(link(MAX_MEMBERS, "MEMBER"));
  const without = Buffer.byteLength(link(MAX_MEMBERS, null));

  it("costs a role about 16 bytes per member", () => {
    const perMember = (withRoles - without) / MAX_MEMBERS;
    expect(perMember).toBeGreaterThan(10);
    // MUTATION: the role spelled out at length on the wire — a full group's link grows past a frame.
    expect(perMember).toBeLessThan(20);
  });

  it("fits one frame on its own, with room for a succession's proof", () => {
    // ~139 KB: one link of a full group stays inside a 256 KiB frame, and a proof
    // (a few KB, bounded at 32 KiB by the gateway) does not change that.
    expect(withRoles).toBeLessThan(FRAME_BYTES - 32 * 1024 - 4 * 1024);
  });

  it("is served in a page of its own at most, never split", () => {
    // Escaped as a JSON string inside the answer (~151 KB at 1,024 members), one page still holds
    // it: the largest group's link is never served alone over the budget.
    expect(Buffer.byteLength(JSON.stringify(link(MAX_MEMBERS, "MEMBER"))) + 1024).toBeLessThan(
      PAGE_BYTES,
    );
  });
});

describe("a chain grown one admission at a time", () => {
  // The bytes the whole chain takes when every link lists one member more.
  const wholeChain = (members: number) => {
    let total = 0;
    for (let n = 1; n <= members; n++) {
      total += Buffer.byteLength(JSON.stringify(link(n, "MEMBER"))) + 160;
    }
    return total;
  };

  it("passes one frame at about sixty members — which is why it is served in pages", () => {
    let members = 1;
    while (wholeChain(members) <= FRAME_BYTES) members++;
    // MUTATION: the threshold stated as before roles' 'two full links' — off by an order of magnitude.
    expect(members).toBeGreaterThanOrEqual(55);
    expect(members).toBeLessThanOrEqual(70);
  });
});
