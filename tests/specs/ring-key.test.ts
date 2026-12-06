/**
 * The ring key `K_ring`, held to vectors computed with Node's own HKDF
 * (`tests/vectors/ring-key.json`, `tests/scripts/ring-vectors.mjs`), and the keys the phone's
 * notification directory holds to open rings with.
 *
 * MUTATIONS (each fails the named case):
 *   - the root's info or the key's label changed              → "derives every vector"
 *   - the generation left out of the key's info               → "derives every vector"
 *   - a co-member or a request listed as a key                → "lists the active contacts, the own key, and nothing else"
 *   - the previous generation kept for ever / never           → "keeps the previous generation for 7 days, then drops it"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import {
  LABEL_RING_KEY,
  RING_KEY_PREVIOUS_KEEP_MS,
  deriveRingKey,
  deriveRingRoot,
  handedRingKey,
  ringKeyDirectoryEntries,
} from "@/data/crypto/v2/ringKey";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";

const vectors = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "ring-key.json"), "utf8"),
) as {
  records_root_hex: string;
  ring_root_hex: string;
  self_user_id: string;
  cases: {
    name: string;
    peer_user_id: string;
    generation: number;
    info_hex: string;
    key_b64: string;
  }[];
};
const recordsRoot = () => new Uint8Array(Buffer.from(vectors.records_root_hex, "hex"));
const keyOf = (peer: string, generation: number) =>
  vectors.cases.find(c => c.peer_user_id === peer && c.generation === generation)!.key_b64;

describe("K_ring (vectors)", () => {
  it("derives every vector", () => {
    const root = deriveRingRoot(recordsRoot());
    expect(toHex(root)).toBe(vectors.ring_root_hex);
    for (const c of vectors.cases) {
      expect(toHex(canonicalBytes([LABEL_RING_KEY, c.peer_user_id, c.generation]))).toBe(
        c.info_hex,
      );
      expect([c.name, toBase64(deriveRingKey(root, c.peer_user_id, c.generation))]).toEqual([
        c.name,
        c.key_b64,
      ]);
      expect(handedRingKey(recordsRoot(), c.peer_user_id, c.generation)).toEqual({
        key: c.key_b64,
        generation: c.generation,
      });
    }
  });

  it("refuses a root that is not 32 bytes, an empty peer and a bad generation", () => {
    expect(() => deriveRingRoot(new Uint8Array(31))).toThrow(/32 bytes/);
    const root = deriveRingRoot(recordsRoot());
    expect(() => deriveRingKey(root, "", 0)).toThrow(/peer/);
    expect(() => deriveRingKey(root, "a", -1)).toThrow(/generation/);
    expect(() => deriveRingKey(root, "a", 1.5)).toThrow(/generation/);
  });
});

describe("the directory's ring keys", () => {
  const now = 1_763_390_000_000;
  const self = vectors.self_user_id;

  it("lists the active contacts, the own key, and nothing else", () => {
    const entries = ringKeyDirectoryEntries({
      recordsRoot: recordsRoot(),
      selfUserId: self,
      nowMs: now,
      contacts: [
        {
          peerUserId: "alice-7f3a",
          generation: 1,
          state: "active",
          stateAt: now - 30 * 86_400_000,
        },
        { peerUserId: "dave-00c1", generation: 0, state: "active", stateAt: now },
        { peerUserId: "carol-19be", generation: 3, state: "co_member", stateAt: now },
        { peerUserId: "erin-0001", generation: 0, state: "requested_in", stateAt: now },
        { peerUserId: "frank-0002", generation: 0, state: "requested_out", stateAt: now },
        { peerUserId: "gina-0003", generation: 2, state: "closed", stateAt: now },
      ],
    });
    expect(entries).toEqual([
      { peer_user_id: "alice-7f3a", key: keyOf("alice-7f3a", 1), generation: 1 },
      { peer_user_id: "dave-00c1", key: keyOf("dave-00c1", 0), generation: 0 },
      { peer_user_id: self, key: keyOf(self, 0), generation: 0 },
    ]);
  });

  it("keeps the previous generation for 7 days, then drops it", () => {
    const at = (stateAt: number) =>
      ringKeyDirectoryEntries({
        recordsRoot: recordsRoot(),
        selfUserId: self,
        nowMs: now,
        contacts: [{ peerUserId: "carol-19be", generation: 3, state: "active", stateAt }],
      })
        .filter(e => e.peer_user_id === "carol-19be")
        .map(e => e.generation);
    expect(at(now - RING_KEY_PREVIOUS_KEEP_MS + 1)).toEqual([2, 3]);
    expect(at(now - RING_KEY_PREVIOUS_KEEP_MS)).toEqual([3]);
  });
});
