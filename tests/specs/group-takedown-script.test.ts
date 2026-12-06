/**
 * Scripts/group-takedown-lib.cjs: the command line of `pnpm
 * takedown` and the requests it builds. The function (group-takedown-admin,
 * Go tests) is the authority; this says a typo before anything is sent.
 */
interface Lib {
  REASONS: string[];
  DEFAULT_REASON: string;
  findRequest(o: { slug?: string; name?: string }): Record<string, string>;
  takedownRequest(o: {
    id?: string;
    conversationId?: string;
    reason?: string;
  }): Record<string, string>;
  commandWords(argv: string[]): string[];
  argumentProblems(argv: string[]): string[];
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/group-takedown-lib.cjs");

const ID = "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c";

describe("group-takedown-lib", () => {
  it("finds by a canonical slug or by a name, one of them", () => {
    expect(lib.findRequest({ slug: " Held-Slug " })).toEqual({ slug: "held-slug" });
    expect(lib.findRequest({ name: " Some Group " })).toEqual({ name: "Some Group" });
    expect(() => lib.findRequest({})).toThrow(/one of them/);
    expect(() => lib.findRequest({ slug: "a-b", name: "x" })).toThrow(/one of them/);
    expect(() => lib.findRequest({ slug: "a" })).toThrow(/3-30/);
    expect(() => lib.findRequest({ slug: "a--b" })).toThrow(/3-30/);
  });

  it("a takedown carries its id, the group and a reason from the fixed set (terms by default)", () => {
    expect(lib.takedownRequest({ id: ID, conversationId: "conv-1" })).toEqual({
      action: "takedown",
      takedown_id: ID,
      conversation_id: "conv-1",
      reason: "terms",
    });
    expect(lib.takedownRequest({ id: ID, conversationId: "conv-1", reason: "spam" }).reason).toBe(
      "spam",
    );
    expect(lib.REASONS).toEqual(["terms", "illegal", "spam", "impersonation", "other"]);
    // MUTATION: any reason passed through — the server refuses it after the operator waited.
    expect(() =>
      lib.takedownRequest({ id: ID, conversationId: "conv-1", reason: "because" }),
    ).toThrow(/--reason/);
    expect(() => lib.takedownRequest({ id: ID.toUpperCase(), conversationId: "conv-1" })).toThrow(
      /--id/,
    );
    expect(() => lib.takedownRequest({ id: "not-an-id", conversationId: "conv-1" })).toThrow(
      /--id/,
    );
    expect(() => lib.takedownRequest({ id: ID })).toThrow(/group's id/);
  });

  it("reads its command line strictly", () => {
    expect(
      lib.argumentProblems(["--network", "n", "--namespace", "s", "find", "--slug", "a-b"]),
    ).toEqual([]);
    expect(lib.commandWords(["--network", "n", "takedown", "conv-1", "--reason", "spam"])).toEqual([
      "takedown",
      "conv-1",
    ]);
    expect(lib.argumentProblems(["find", "--slug"])).toEqual(["--slug needs a value"]);
    expect(lib.argumentProblems(["takedown", "conv-1", "--force"])).toEqual([
      "unknown flag --force",
    ]);
    expect(lib.argumentProblems(["restore-name", "x"])).toEqual([
      "the command is find, takedown, list",
    ]);
  });
});
