/**
 * The group's safety check names someone nobody added only on the SERVER's word, never on this
 * device's own stale list: what only this device holds is converged, never reported.
 *
 * Seen on a second device: "Someone is in this group that nobody added" for a member who had
 * left: the check compared the verified chain with this device's participant rows, a cache that
 * kept the departure it missed. The finding now is the members the server seats (read with the
 * chain) that the chain does not name; what only this device holds is converged silently.
 *
 * The judge, with its reads scripted.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unattestedMembers, type MembersRead } from "@/core/use-cases/groupState/unattestedMembers";
import type { ServedMember } from "@/core/use-cases/groupState/refreshGroupState";
import { logger } from "@/infrastructure/logger";

const seated = (...ids: string[]): ServedMember[] =>
  ids.map(userId => ({ userId, role: "MEMBER", accepted: true, invited: false }));

function judge(opts: {
  first: MembersRead;
  local: string[][];
  again?: MembersRead | null | Error;
  reconcileFails?: boolean;
}) {
  const calls = { reconcile: 0, refetch: 0 };
  let local = 0;
  const deps = {
    localActive: async () => opts.local[Math.min(local++, opts.local.length - 1)],
    reconcile: async () => {
      calls.reconcile += 1;
      if (opts.reconcileFails) throw new Error("offline");
    },
    refetch: async () => {
      calls.refetch += 1;
      if (opts.again instanceof Error) throw opts.again;
      return opts.again === undefined ? opts.first : opts.again;
    },
  };
  return { run: () => unattestedMembers("g1", opts.first, deps), calls };
}

beforeEach(() => {
  for (const m of ["info", "warn"] as const) jest.spyOn(logger, m).mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("the finding is the server's word, read with the chain", () => {
  it("a member only this device holds is converged, never the finding", async () => {
    const j = judge({
      first: { chain: ["a", "b"], served: seated("a", "b") },
      local: [
        ["a", "b", "se"],
        ["a", "b"],
      ],
      // Nothing to read again for: a second read that fails would leave a finding standing.
      again: new Error("offline"),
    });
    // MUTATION: the local list compared with the chain — "se" reads as injected, in red.
    expect(await j.run()).toEqual([]);
    expect(j.calls.reconcile).toBe(1);
  });

  it("a member the server omits from the chain's read but the group read whole keeps is the finding", async () => {
    // A hostile server: X is active here, outside the chain, missing from group-state.fetch —
    // and the participants snapshot keeps X.
    const j = judge({
      first: { chain: ["a", "b"], served: seated("a", "b") },
      local: [
        ["a", "b", "x"],
        ["a", "b", "x"],
      ],
    });
    // MUTATION: the list not read again after the reconcile — the check is silenced, "verified".
    // MUTATION: X filtered by the second read's served members — the same omission hides X again.
    expect(await j.run()).toEqual(["x"]);
    expect(j.calls.reconcile).toBe(1);
  });

  it("someone the server seats outside the chain is the finding, after a second read", async () => {
    const j = judge({
      first: { chain: ["a", "b"], served: seated("a", "b", "x") },
      local: [["a", "b"]],
    });
    expect(await j.run()).toEqual(["x"]);
    // MUTATION: not read again — a member approved a moment ago flashes the finding.
    expect(j.calls.refetch).toBe(1);
  });

  it("a member approved a moment ago: the second read holds their link, and nothing is found", async () => {
    const j = judge({
      first: { chain: ["a", "b"], served: seated("a", "b", "new") },
      local: [["a", "b"]],
      again: { chain: ["a", "b", "new"], served: seated("a", "b", "new") },
    });
    expect(await j.run()).toEqual([]);
  });

  it("a second read that fails leaves the first standing: a blip silences nothing", async () => {
    const j = judge({
      first: { chain: ["a"], served: seated("a", "x") },
      local: [["a"]],
      again: new Error("offline"),
    });
    expect(await j.run()).toEqual(["x"]);
  });

  it("a reconcile that fails changes nothing: no finding, the status stays verified", async () => {
    const j = judge({
      first: { chain: ["a", "b"], served: seated("a", "b") },
      local: [["a", "b", "se"]],
      reconcileFails: true,
    });
    expect(await j.run()).toEqual([]);
  });
});

describe("an older server that serves no members", () => {
  it("the device's list is judged only after a reconcile confirmed it", async () => {
    const healed = judge({
      first: { chain: ["a", "b"], served: null },
      local: [
        ["a", "b", "se"],
        ["a", "b"],
      ],
    });
    expect(await healed.run()).toEqual([]);
    expect(healed.calls.reconcile).toBe(1);

    const confirmed = judge({
      first: { chain: ["a", "b"], served: null },
      local: [
        ["a", "b", "x"],
        ["a", "b", "x"],
      ],
    });
    expect(await confirmed.run()).toEqual(["x"]);

    const offline = judge({
      first: { chain: ["a", "b"], served: null },
      local: [["a", "b", "x"]],
      reconcileFails: true,
    });
    // MUTATION: judged without a reconcile — the red finding on a list nobody confirmed.
    expect(await offline.run()).toEqual([]);
  });
});

describe("the hook judges with it", () => {
  it("useGroupState asks the judge with the server's members, never listActive minus the chain", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src/presentation/hooks/useGroupState.ts"),
      "utf8",
    );
    expect(src).toMatch(/unattestedMembers\(\s*conversationId,\s*\{ chain: verdict\.members/);
    expect(src).toContain("served: servedMembers");
    expect(src).toContain(
      "reconcile: () => reconcileConversationParticipants(infra, conversationId)",
    );
    expect(src).not.toMatch(/listActive\(conversationId\);\s*const strangers/);
  });
});
