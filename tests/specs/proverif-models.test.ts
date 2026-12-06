/**
 * The ProVerif models of the sealed deposit and suite 2 (docs/proverif/), held
 * to its non-vacuity rules WITHOUT running ProVerif
 * (`node scripts/proverif-check.mjs` runs it; CI has no ProVerif):
 *
 *   - the manifest asks for what the rules ask: every security query beside a
 *     reachability query, a base run expected to prove it, a planted break
 *     expected to make it false, the honest run reachable in every break;
 *   - every flag a variant sets changes the model (a flag that selects
 *     nothing would be a "break" that breaks nothing and still "passes"), and
 *     every flag the model has is run by some variant;
 *   - the recorded results (docs/proverif/results.json) are of THESE model
 *     files (sha256) and say, per variant, exactly what the manifest expects:
 *     a model edited without a re-run fails here;
 *   - every label a model names is the string the code it cites holds.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const DIR = join(ROOT, "docs", "proverif");

interface Query {
  id: string;
  role: "security" | "reachability" | "stated-loss";
  reach?: string;
  claim: string;
}
interface Variant {
  name: string;
  kind: string;
  flags: string[];
  project?: "left" | "right";
  expect: Record<string, string>;
  equivalence?: string;
  why: string;
}
interface Model {
  file: string;
  title: string;
  equivalence?: string;
  queries: Query[];
  variants: Variant[];
}
interface Manifest {
  models: Model[];
}
interface Results {
  proverif: string;
  models: Record<
    string,
    {
      sha256: string;
      variants: Record<string, { ms: number; verdicts?: Record<string, string>; error?: string }>;
    }
  >;
}

const lib: {
  preprocess(
    text: string,
    flags: string[],
    project?: string,
  ): { source: string; queryIds: string[] };
  projectChoice(text: string, side: string): string;
  parseSummary(stdout: string): {
    queries: { text: string; verdict: string }[];
    equivalence: string | null;
  };
  judgeManifest(m: Manifest): string[];
  modelLabels(text: string): { name: string; label: string; file: string }[];
  sha256(text: string): string;
} = require("../../scripts/proverif-lib.cjs");

const manifest: Manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8"));
const results: Results = JSON.parse(readFileSync(join(DIR, "results.json"), "utf8"));
const modelText = (file: string) => readFileSync(join(DIR, "models", file), "utf8");
const flagsOf = (text: string) =>
  new Set([...text.matchAll(/\(\*#if\s+([A-Z0-9_]+)\s*\*\)/g)].map(m => m[1]));

describe("the manifest asks what the rules ask", () => {
  it("passes the non-vacuity rules", () => {
    expect(lib.judgeManifest(manifest)).toEqual([]);
  });

  it("names every model file in docs/proverif/models, and no other", () => {
    const files = readdirSync(join(DIR, "models"))
      .filter(f => f.endsWith(".pv"))
      .sort();
    expect(manifest.models.map(m => m.file).sort()).toEqual(files);
  });

  it("refuses a manifest whose security query has no planted break", () => {
    const m = JSON.parse(JSON.stringify(manifest)) as Manifest;
    const deposit = m.models.find(x => x.file === "deposit.pv")!;
    deposit.variants = deposit.variants.filter(v => v.kind !== "break");
    expect(lib.judgeManifest(m).join("\n")).toMatch(/no planted break makes S_body_secret false/);
  });

  it("refuses a break that does not keep the honest run reachable", () => {
    const m = JSON.parse(JSON.stringify(manifest)) as Manifest;
    const fs = m.models.find(x => x.file === "ratchet_fs.pv")!;
    fs.variants.find(v => v.kind === "break")!.expect.R_a_got_m3 = "true";
    expect(lib.judgeManifest(m).join("\n")).toMatch(/does not expect R_a_got_m3 reachable/);
  });
});

describe.each(manifest.models.map(m => [m.file, m] as const))("%s", (file, model) => {
  const text = modelText(file);
  const modelFlags = flagsOf(text);

  it("declares, in every variant, exactly the queries the manifest expects", () => {
    for (const v of model.variants) {
      const { queryIds } = lib.preprocess(text, v.flags, v.project);
      expect({ variant: v.name, ids: [...queryIds].sort() }).toEqual({
        variant: v.name,
        ids: Object.keys(v.expect).sort(),
      });
      for (const id of queryIds) expect(model.queries.map(q => q.id)).toContain(id);
    }
  });

  it("sets only flags the model has, each of which changes it", () => {
    const base = lib.preprocess(text, []).source;
    for (const v of model.variants) {
      for (const f of v.flags) {
        expect({ variant: v.name, flag: f, known: modelFlags.has(f) }).toEqual({
          variant: v.name,
          flag: f,
          known: true,
        });
        expect({
          variant: v.name,
          flag: f,
          changes: lib.preprocess(text, [f]).source !== base,
        }).toEqual({
          variant: v.name,
          flag: f,
          changes: true,
        });
      }
    }
  });

  it("runs every flag the model has in some variant", () => {
    const used = new Set(model.variants.flatMap(v => v.flags));
    expect([...modelFlags].filter(f => !used.has(f))).toEqual([]);
  });

  it("projects to two different processes when it is a biprocess", () => {
    if (!model.equivalence) {
      expect(text).not.toMatch(/choice\[/);
      return;
    }
    const left = lib.preprocess(text, [], "left").source;
    const right = lib.preprocess(text, [], "right").source;
    expect(left).not.toMatch(/choice\[/);
    expect(left).not.toEqual(right);
  });

  it("has recorded results of this very file", () => {
    const rec = results.models[file];
    expect(rec).toBeDefined();
    expect(rec.sha256).toBe(lib.sha256(text));
  });

  it("recorded, for every variant, the verdicts the manifest expects", () => {
    const rec = results.models[file];
    expect(Object.keys(rec.variants).sort()).toEqual(model.variants.map(v => v.name).sort());
    for (const v of model.variants) {
      const got = rec.variants[v.name];
      expect({ variant: v.name, error: got.error }).toEqual({ variant: v.name, error: undefined });
      const want: Record<string, string> = { ...v.expect };
      if (v.equivalence) want.equivalence = v.equivalence;
      expect({ variant: v.name, verdicts: got.verdicts }).toEqual({
        variant: v.name,
        verdicts: want,
      });
    }
  });

  it("names labels the cited code holds, each on a constant it declares", () => {
    const labels = lib.modelLabels(text);
    for (const l of labels) {
      expect(text).toMatch(new RegExp(`const ${l.name}: bitstring\\.`));
      const path = join(ROOT, l.file);
      expect({ label: l.label, file: l.file, exists: existsSync(path) }).toEqual({
        label: l.label,
        file: l.file,
        exists: true,
      });
      expect({
        label: l.label,
        inCode: readFileSync(path, "utf8").includes(`"${l.label}"`),
      }).toEqual({
        label: l.label,
        inCode: true,
      });
    }
  });
});

describe("the README's trace table", () => {
  const readme = readFileSync(join(DIR, "README.md"), "utf8");
  it("names every model, every query and every label", () => {
    for (const m of manifest.models) {
      expect(readme).toContain(m.file);
      for (const q of m.queries) expect(readme).toContain(q.id);
      for (const l of lib.modelLabels(modelText(m.file))) expect(readme).toContain(l.label);
    }
  });
});

describe("the runner's reading of ProVerif", () => {
  it("keeps and drops flag blocks, nested", () => {
    const text = "a\n(*#if X*)b\n(*#if Y*)c(*#else*)d(*#endif*)\n(*#else*)e(*#endif*)\nf";
    expect(lib.preprocess(text, []).source.replace(/\n+/g, "|")).toBe("a|e|f");
    expect(lib.preprocess(text, ["X"]).source.replace(/\n+/g, "|")).toBe("a|b|d|f");
    expect(lib.preprocess(text, ["X", "Y"]).source.replace(/\n+/g, "|")).toBe("a|b|c|f");
    expect(() => lib.preprocess("(*#if X*) a", [])).toThrow(/never closed/);
    expect(() => lib.preprocess("query attacker(s).", [])).toThrow(/without an/);
  });

  it("projects a biprocess", () => {
    expect(lib.projectChoice("out(c, choice[f(a, b), g[1]]);", "left")).toBe("out(c, f(a, b));");
    expect(lib.projectChoice("out(c, choice[f(a, b), g[1]]);", "right")).toBe("out(c, g[1]);");
  });

  it("reads the summary, and tells a found trace from giving up", () => {
    const trace = [
      "A trace has been found.",
      "Verification summary:",
      "",
      "Query not attacker(m[]) is true.",
      "",
      "Query event(A(x)) ==> event(B(x)) is false.",
      "",
      "Query not event(C) cannot be proved.",
      "",
      "Observational equivalence cannot be proved.",
    ].join("\n");
    const p = lib.parseSummary(trace);
    expect(p.queries.map(q => q.verdict)).toEqual(["true", "false", "cannot be proved"]);
    expect(p.equivalence).toBe("false (trace found)");
    expect(lib.parseSummary(trace.replace("A trace has been found.", "")).equivalence).toBe(
      "cannot be proved",
    );
    expect(() => lib.parseSummary("no summary")).toThrow(/no verification summary/);
  });
});
