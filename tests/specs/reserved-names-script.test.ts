/**
 * Scripts/reserved-names-lib.cjs: the command line of `pnpm
 * reserved-names`, the requests it builds and the list file. No reserved name
 * is in the repo: the list lives in a file outside it, and a path inside the
 * repo is refused. The names here are invented.
 */
import { mkdtempSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface Lib {
  CHUNK: number;
  MAX_HOURS: number;
  isCanonical(name: string, kind: string): boolean;
  holdable(name: string): boolean;
  commandWords(argv: string[]): string[];
  argumentProblems(argv: string[]): string[];
  listFileProblem(path: string, root: string, realpath: (p: string) => string): string;
  namesOf(text: string): string[];
  chunks(names: string[]): string[][];
  holdRequest(name: string | undefined, note?: string): Record<string, string>;
  holdPatternRequest(pattern: string | undefined, note?: string): Record<string, string>;
  standingRequest(action: string, to: string | undefined): Record<string, string>;
  grantRequest(o: {
    name?: string;
    kind?: string;
    to?: string;
    hours?: string;
  }): Record<string, unknown>;
  revokeRequest(name: string | undefined, kind: string | undefined): Record<string, string>;
  sumCounts(answers: Record<string, unknown>[], keys?: string[]): Record<string, number>;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/reserved-names-lib.cjs");

const ROOT = resolve(__dirname, "../..");

describe("reserved-names-lib", () => {
  it("a list file outside the repo is read; one inside it, or a link into it, is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "reserved-"));
    const outside = join(dir, "names.txt");
    writeFileSync(outside, "reservedname\n");
    expect(lib.listFileProblem(outside, ROOT, realpathSync)).toBe("");
    // MUTATION: the guard dropped — the list committed to the open-source repo.
    expect(lib.listFileProblem(join(ROOT, "package.json"), ROOT, realpathSync)).toMatch(
      /inside the repo/,
    );
    expect(lib.listFileProblem("package.json", ROOT, realpathSync)).toMatch(/inside the repo/);
    const link = join(dir, "link.txt");
    symlinkSync(join(ROOT, "package.json"), link);
    expect(lib.listFileProblem(link, ROOT, realpathSync)).toMatch(/inside the repo/);
    expect(lib.listFileProblem(join(dir, "missing.txt"), ROOT, realpathSync)).toMatch(
      /no such file/,
    );
  });

  it("reads one name a line, canonicalised; blank lines and comments skipped; sent in parts", () => {
    expect(lib.namesOf("# ours\nReservedName\n\n  held-slug  \r\nBad Name\n")).toEqual([
      "reservedname",
      "held-slug",
      "bad name",
    ]);
    const many = Array.from({ length: lib.CHUNK + 3 }, (_, i) => `name${i}`);
    expect(lib.chunks(many).map(c => c.length)).toEqual([lib.CHUNK, 3]);
  });

  it("sums the function's counts and refuses an answer without them", () => {
    const a = { held_now: 2, held_already: 1, refused: 1, group_holds: 0, account_holds: 1 };
    expect(lib.sumCounts([a, a])).toEqual({
      held_now: 4,
      held_already: 2,
      refused: 2,
      group_holds: 0,
      account_holds: 2,
    });
    expect(() => lib.sumCounts([{ held_now: 1 }])).toThrow(/held_already/);
  });

  it("names are canonical for their kind", () => {
    expect(lib.isCanonical("reserved_name", "username")).toBe(true);
    expect(lib.isCanonical("ReservedName", "username")).toBe(false);
    expect(lib.isCanonical("held-slug", "slug")).toBe(true);
    expect(lib.isCanonical("held_slug", "slug")).toBe(false);
    expect(lib.holdable("held-slug")).toBe(true);
    expect(lib.holdable("Held-Slug")).toBe(false);
    expect(lib.holdRequest("reservedname", "brand")).toEqual({
      action: "hold",
      name: "reservedname",
      note: "brand",
    });
    expect(() => lib.holdRequest("Bad Name")).toThrow(/canonical/);
  });

  it("a grant is to an account by its current username, at most 72 hours", () => {
    expect(
      lib.grantRequest({ name: "reservedname", kind: "username", to: "Maria_V", hours: "24" }),
    ).toEqual({
      action: "grant",
      name: "reservedname",
      kind: "username",
      to_username: "Maria_V",
      hours: 24,
    });
    // MUTATION: a wallet taken for the grantee — a grant is an account's.
    expect(() =>
      lib.grantRequest({
        name: "reservedname",
        kind: "username",
        to: "11111111111111111111111111111111",
        hours: "1",
      }),
    ).toThrow(/--to-username/);
    expect(() =>
      lib.grantRequest({ name: "held-slug", kind: "slug", to: "maria_v", hours: "73" }),
    ).toThrow(/--hours/);
    expect(() =>
      lib.grantRequest({ name: "held-slug", kind: "group", to: "maria_v", hours: "1" }),
    ).toThrow(/--kind/);
    expect(() =>
      lib.grantRequest({ name: "held_slug", kind: "slug", to: "maria_v", hours: "1" }),
    ).toThrow(/canonical/);
    expect(lib.revokeRequest("held-slug", "slug")).toEqual({
      action: "revoke",
      name: "held-slug",
      kind: "slug",
    });
  });

  it("reads its command line strictly", () => {
    expect(lib.argumentProblems(["hold", "--from-file", "/x/names.txt"])).toEqual([]);
    expect(lib.argumentProblems(["hold", "--contains", "--from-file", "/x/p.txt"])).toEqual([]);
    expect(lib.commandWords(["hold", "--contains", "zzbrand"])).toEqual(["hold", "zzbrand"]);
    expect(lib.argumentProblems(["grant", "--all", "--to-username", "maria_v"])).toEqual([]);
    expect(lib.argumentProblems(["grant", "x", "--wallet", "w"])).toEqual([
      "unknown flag --wallet",
    ]);
    expect(lib.argumentProblems(["restore-name", "x"])).toEqual([
      "the command is hold, release, grant, revoke, list",
    ]);
  });

  it("a pattern is 3-20 lower-case letters and digits; a standing grant is to an account by its username", () => {
    expect(lib.holdPatternRequest("zzbrand", "brand")).toEqual({
      action: "hold-pattern",
      pattern: "zzbrand",
      note: "brand",
    });
    for (const bad of ["zz", "zz_brand", "ZZBRAND", "z".repeat(21), undefined]) {
      expect(() => lib.holdPatternRequest(bad)).toThrow(/--contains/);
    }
    expect(lib.standingRequest("grant-all", "Maria_V")).toEqual({
      action: "grant-all",
      to_username: "Maria_V",
    });
    expect(() => lib.standingRequest("revoke-all", undefined)).toThrow(/--to-username/);
    expect(
      lib.sumCounts(
        [{ held_now: 1, held_already: 0, refused: 2 }],
        ["held_now", "held_already", "refused"],
      ),
    ).toEqual({ held_now: 1, held_already: 0, refused: 2 });
  });
});
