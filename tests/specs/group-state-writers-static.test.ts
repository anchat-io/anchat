/**
 * Who writes a public group's chain, held where a grep can hold it.
 *
 *   1. A genesis is written only by the group's creation (`createGroup`): the
 *      safety indicator no longer writes one on an empty chain, where any member
 *      could have crowned itself.
 *   2. Every production reader of a public chain is handed the check a
 *      succession needs; a reader without it refuses every succession, and a
 *      group whose owner vanished would read as refused on that device.
 *   3. Every production reader names the group it is reading, as the id it
 *      asked the chain under: never an id read back from the links themselves,
 *      which would hold any chain to the group it happens to name.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..", "..", "src");

/** Whole comment lines removed, nothing else: a comment may explain what was deleted. */
function code(text: string): string {
  return text
    .split("\n")
    .filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}
const read = (rel: string) => code(readFileSync(join(SRC, rel), "utf8"));

describe("a genesis is written by the creation alone", () => {
  it("the safety indicator writes nothing on an empty chain", () => {
    const hook = read("presentation/hooks/useGroupState.ts");
    // MUTATION: the lazy branch restored — a member writes a genesis naming every
    // member it finds, itself the owner.
    expect(hook).not.toMatch(/appendGroupStateLink|buildGroupStateLink|seq: 0/);
    expect(hook).not.toMatch(/SeedStorage|deriveAccountIdentity/);
  });

  it("only createGroup builds a link at seq 0", () => {
    const groups = read("core/use-cases/groups/index.ts");
    expect(groups).toMatch(/buildGroupStateLink\(\s*\{\s*conversationId,\s*seq: 0,/);
    for (const rel of [
      "core/use-cases/groupState/extendGroupState.ts",
      "core/use-cases/groupState/drainGroupDepartures.ts",
      "infrastructure/crypto/groupStateSigning.ts",
    ]) {
      expect(read(rel)).not.toMatch(/seq: 0/);
    }
  });
});

describe("every production reader can judge a succession", () => {
  it("the composition root hands the check to every chain reader and writer it builds", () => {
    const root = read("infrastructure/CompositionRoot.ts");
    // Every chain reader or writer — not the succession lookup, which reads the
    // held head's owner and verifies nothing (its object ends at the repository).
    const repos = root.match(/groupState: groupStateRepo,\n(?!\s*\}\))/g) ?? [];
    const checks =
      root.match(/groupState: groupStateRepo,\n\s*vanishProofHolds: chainVanishProofHolds,/g) ?? [];
    // MUTATION: one wiring left without it — that path refuses a chain past a succession.
    expect(repos.length).toBeGreaterThan(0);
    expect(checks).toHaveLength(repos.length);
  });

  it("the safety indicator and an admin's removal hand it too", () => {
    for (const rel of [
      "presentation/hooks/useGroupState.ts",
      "features/groups/services/recordMembershipChange.ts",
    ]) {
      expect(read(rel)).toMatch(/vanishProofHolds: chainVanishProofHolds/);
    }
  });

  it("the group crypto adapter passes it to both of its chain reads", () => {
    const adapter = read("infrastructure/crypto/GroupMessageCryptoAdapter.ts");
    expect(adapter.match(/vanishProofHolds: config\.vanishProofHolds/g)).toHaveLength(2);
  });
});

describe("every chain read is held to the group it was asked under", () => {
  // The file, and the id it hands the verifier: the id its rows were read under.
  const READERS: Record<string, RegExp> = {
    "core/use-cases/groupState/refreshGroupState.ts":
      /verifyGroupStateChain\(\s*input\.conversationId,\s*links,/,
    "core/use-cases/groupState/recordOwnAdmissionLink.ts":
      /verifyGroupStateChain\(\s*input\.conversationId,\s*links,/,
    "core/use-cases/groupState/extendGroupState.ts":
      /verifyGroupStateChain\(\s*input\.conversationId,\s*links,/,
    "infrastructure/crypto/GroupMessageCryptoAdapter.ts":
      /verifyGroupStateChain\(\s*conversationId,\s*links,/,
  };

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const at = join(dir, name);
      if (statSync(at).isDirectory()) return sources(at);
      return /\.tsx?$/.test(name) ? [at] : [];
    });
  }

  it("each reader passes the id its chain was read under", () => {
    for (const [rel, call] of Object.entries(READERS)) {
      const text = read(rel);
      // MUTATION: `links[0].conversationId` handed in — every chain names its own group.
      expect(text).toMatch(call);
      expect(text.match(/verifyGroupStateChain\(/g)).toHaveLength(1);
    }
  });

  it("nothing else in the app verifies a chain: a new reader is added here, with its id", () => {
    const callers = sources(SRC)
      .filter(at => /verifyGroupStateChain\(/.test(code(readFileSync(at, "utf8"))))
      .map(at => relative(SRC, at))
      .filter(rel => rel !== "data/crypto/v2/groupState.ts")
      .sort();
    expect(callers).toEqual(Object.keys(READERS).sort());
  });

  it("the adapter reads the stored rows and the verdict under one id, the chain owner's", () => {
    const adapter = read("infrastructure/crypto/GroupMessageCryptoAdapter.ts");
    // A room has no chain: both of its reads go to its group's.
    // MUTATION: the room's id handed to either read — every room's chain reads empty.
    expect(adapter.match(/this\.verifyLocalChain\(chainOwner, config, timing\)/g)).toHaveLength(2);
    expect(adapter).not.toMatch(/this\.verifyLocalChain\(conversationId/);
    expect(adapter).toMatch(/conversationId: chainOwner,\n\s*selfUserId: config\.selfUserId,/);
  });
});
