/**
 * The pure half of the ProVerif check (scripts/proverif-check.mjs
 * runs it; tests/specs/proverif-models.test.ts holds it).
 *
 * A model under docs/proverif/models/ is ONE file; its variants are selected
 * by flags, never by copies that could drift apart:
 *
 *   (*#if FLAG*) … (*#else*) … (*#endif*)   kept when FLAG is set (or not)
 *   (*#id NAME*)                            names the `query` that follows
 *   choice[L, R]                            a biprocess; a `project` run keeps one side
 *   (*@label NAME "string" path *)          the code's label the constant stands for
 *
 * The verdicts are ProVerif's own words, read from its "Verification summary":
 * "true", "false" (a trace was found), "cannot be proved" (neither). A
 * reachability query `query event(E)` is ProVerif's `not event(E)`, so
 * "reachable" is its "false".
 *
 * The non-vacuity rules are `judgeManifest`:
 * every security query has a reachability query beside it and at least one
 * planted break that must make it false; every break leaves the honest run
 * reachable; the base model proves every security query.
 */
"use strict";

const crypto = require("node:crypto");

/** Keep the blocks the flags select; drop the directives. */
function preprocess(text, flags, project) {
  const set = new Set(flags || []);
  const out = [];
  // a stack of { keep: boolean, parentKeep: boolean, seenElse: boolean }
  const stack = [];
  const keeping = () => stack.every(f => f.keep);
  const ids = [];
  let pendingId = null;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // directives may share a line with code: handle them token by token
    const re = /\(\*#(if|else|endif|id)\s*([A-Za-z0-9_]*)\s*\*\)/g;
    let rebuilt = "";
    let last = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      if (keeping()) rebuilt += line.slice(last, m.index);
      last = re.lastIndex;
      const [, dir, arg] = m;
      if (dir === "if") {
        if (!arg) throw new Error(`line ${i + 1}: #if without a flag`);
        stack.push({ keep: set.has(arg), seenElse: false });
      } else if (dir === "else") {
        const top = stack[stack.length - 1];
        if (!top || top.seenElse) throw new Error(`line ${i + 1}: #else without #if`);
        top.keep = !top.keep;
        top.seenElse = true;
      } else if (dir === "endif") {
        if (!stack.pop()) throw new Error(`line ${i + 1}: #endif without #if`);
      } else if (dir === "id") {
        if (!arg) throw new Error(`line ${i + 1}: #id without a name`);
        if (keeping()) pendingId = arg;
      }
    }
    if (keeping()) rebuilt += line.slice(last);
    if (keeping() && /^\s*query\b/.test(rebuilt)) {
      if (!pendingId) throw new Error(`line ${i + 1}: a query without an (*#id NAME*)`);
      ids.push(pendingId);
      pendingId = null;
    }
    out.push(keeping() ? rebuilt : "");
  }
  if (stack.length) throw new Error("an #if is never closed");
  let source = out.join("\n");
  if (project) source = projectChoice(source, project);
  return { source, queryIds: ids };
}

/** Replace every choice[L, R] by one side (balanced brackets and parentheses). */
function projectChoice(text, side) {
  if (side !== "left" && side !== "right") throw new Error(`project: ${side}`);
  let out = "";
  let i = 0;
  for (;;) {
    const j = text.indexOf("choice[", i);
    if (j < 0) return out + text.slice(i);
    out += text.slice(i, j);
    let depth = 0;
    let k = j + "choice[".length;
    const start = k;
    let comma = -1;
    for (; k < text.length; k++) {
      const ch = text[k];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") {
        if (depth === 0) break;
        depth--;
      } else if (ch === "," && depth === 0 && comma < 0) comma = k;
    }
    if (comma < 0 || k >= text.length) throw new Error("a malformed choice[…]");
    const left = text.slice(start, comma).trim();
    const right = text.slice(comma + 1, k).trim();
    out += side === "left" ? left : right;
    i = k + 1;
  }
}

/**
 * The verdicts of one run, in the order ProVerif printed them in its summary:
 * [{ text, verdict }] with verdict "true" | "false" | "cannot be proved", and the
 * equivalence verdict when the run was a biprocess.
 */
function parseSummary(stdout) {
  const at = stdout.lastIndexOf("Verification summary:");
  if (at < 0) throw new Error("no verification summary in ProVerif's output");
  const summary = stdout.slice(at);
  const queries = [];
  const re = /^Query (.*) (is true|is false|cannot be proved)\.$/gm;
  let m;
  while ((m = re.exec(summary)) !== null) {
    queries.push({ text: m[1], verdict: m[2].replace(/^is /, "") });
  }
  let equivalence = null;
  const eq = /^Observational equivalence (is true|is false|cannot be proved)\.$/m.exec(summary);
  if (eq) {
    equivalence = eq[1].replace(/^is /, "");
    // "cannot be proved" alone may be ProVerif giving up; with a trace it is a
    // distinguishing run ProVerif reconstructed, which a planted break must show
    if (equivalence === "cannot be proved" && /^A trace has been found\.$/m.test(stdout)) {
      equivalence = "false (trace found)";
    }
  }
  return { queries, equivalence };
}

const VERDICTS = new Set(["true", "false", "cannot be proved"]);
const EQUIVALENCE_VERDICTS = new Set(["true", "false (trace found)", "cannot be proved"]);

/**
 * The non-vacuity rules over the manifest alone (no run needed). Returns a
 * list of findings; empty means the manifest asks for what the rules ask.
 */
function judgeManifest(manifest) {
  const findings = [];
  for (const model of manifest.models) {
    const where = model.file;
    const qs = new Map(model.queries.map(q => [q.id, q]));
    const security = model.queries.filter(q => q.role === "security");
    const reach = model.queries.filter(q => q.role === "reachability");
    for (const q of model.queries) {
      if (!["security", "reachability", "stated-loss"].includes(q.role)) {
        findings.push(`${where}: ${q.id} has an unknown role ${q.role}`);
      }
      if (!q.claim || q.claim.length < 10) findings.push(`${where}: ${q.id} says no claim`);
    }
    // a loss the protocol states must be FOUND by the base model, or the
    // adversary modelled is weaker than the one described
    for (const q of model.queries.filter(x => x.role === "stated-loss")) {
      const base = model.variants.find(v => v.kind === "base");
      if (!base || base.expect[q.id] !== "false") {
        findings.push(
          `${where}: the base model does not expect the stated loss ${q.id} to be found`,
        );
      }
    }
    if (model.equivalence) {
      if (!model.variants.some(v => v.kind === "base" && v.equivalence === "true")) {
        findings.push(`${where}: no base run expects the equivalence to hold`);
      }
      if (
        !model.variants.some(v => v.kind === "break" && v.equivalence === "false (trace found)")
      ) {
        findings.push(`${where}: no planted break expects the equivalence to fail`);
      }
      for (const side of ["left", "right"]) {
        if (!model.variants.some(v => v.kind === "reach" && v.project === side)) {
          findings.push(`${where}: no reachability run of the ${side} side`);
        }
      }
    } else if (security.length === 0) {
      findings.push(`${where}: no security query`);
    }
    for (const q of security) {
      if (!q.reach || !qs.has(q.reach) || qs.get(q.reach).role !== "reachability") {
        findings.push(`${where}: ${q.id} names no reachability query beside it`);
      }
      const base = model.variants.find(v => v.kind === "base");
      if (!base || base.expect[q.id] !== "true") {
        findings.push(`${where}: the base model does not expect ${q.id} to be true`);
      }
      const breaks = model.variants.filter(v => v.kind === "break" && v.expect[q.id] === "false");
      if (breaks.length === 0) findings.push(`${where}: no planted break makes ${q.id} false`);
    }
    for (const v of model.variants) {
      if (!["base", "break", "strength", "assumption", "residual", "reach"].includes(v.kind)) {
        findings.push(`${where}: variant ${v.name} has an unknown kind ${v.kind}`);
      }
      if (!v.why || v.why.length < 10) findings.push(`${where}: variant ${v.name} says no why`);
      if (v.equivalence !== undefined && !EQUIVALENCE_VERDICTS.has(v.equivalence)) {
        findings.push(`${where}: variant ${v.name} expects the equivalence ${v.equivalence}`);
      }
      if (v.kind === "break" && model.equivalence && v.equivalence !== "false (trace found)") {
        findings.push(`${where}: break ${v.name} must expect a distinguishing trace`);
      }
      for (const [id, verdict] of Object.entries(v.expect || {})) {
        if (!qs.has(id))
          findings.push(`${where}: variant ${v.name} expects an unknown query ${id}`);
        if (!VERDICTS.has(verdict))
          findings.push(`${where}: variant ${v.name}: ${id} expects ${verdict}`);
      }
      // a break must leave the honest run reachable, or it proved nothing
      if ((v.kind === "break" || v.kind === "base") && !model.equivalence) {
        for (const r of reach) {
          if (v.expect[r.id] !== "false") {
            findings.push(`${where}: ${v.kind} ${v.name} does not expect ${r.id} reachable`);
          }
        }
      }
      if (v.kind === "break") {
        const broken = Object.entries(v.expect).filter(
          ([id, verdict]) => qs.get(id) && qs.get(id).role === "security" && verdict === "false",
        );
        if (
          broken.length === 0 &&
          !(model.equivalence && v.equivalence === "false (trace found)")
        ) {
          findings.push(`${where}: break ${v.name} breaks nothing`);
        }
      }
      if (v.kind === "reach") {
        for (const r of reach) {
          if (v.expect[r.id] !== "false")
            findings.push(`${where}: reach ${v.name} does not expect ${r.id} reachable`);
        }
      }
    }
  }
  return findings;
}

/** Compare one run's verdicts with what the variant expects. */
function judgeRun(model, variant, queryIds, parsed) {
  const findings = [];
  const got = {};
  if (parsed.queries.length !== queryIds.length) {
    findings.push(
      `${model.file} [${variant.name}]: ${queryIds.length} queries declared, ${parsed.queries.length} verdicts`,
    );
  }
  queryIds.forEach((id, i) => {
    if (parsed.queries[i]) got[id] = parsed.queries[i].verdict;
  });
  for (const [id, want] of Object.entries(variant.expect || {})) {
    if (got[id] !== want) {
      findings.push(
        `${model.file} [${variant.name}]: ${id} is ${got[id] ?? "absent"}, expected ${want}`,
      );
    }
  }
  for (const id of queryIds) {
    if (!(id in (variant.expect || {}))) {
      findings.push(`${model.file} [${variant.name}]: ${id} ran with no expectation`);
    }
  }
  if (variant.equivalence) {
    if (parsed.equivalence !== variant.equivalence) {
      findings.push(
        `${model.file} [${variant.name}]: equivalence is ${parsed.equivalence ?? "absent"}, expected ${variant.equivalence}`,
      );
    }
    got.equivalence = parsed.equivalence;
  }
  return { findings, got };
}

/** The labels a model claims, read from its (*@label NAME "string" path *) lines. */
function modelLabels(text) {
  const out = [];
  const re = /\(\*@label\s+(\S+)\s+"([^"]+)"\s+(\S+)\s*\*\)/g;
  let m;
  while ((m = re.exec(text)) !== null) out.push({ name: m[1], label: m[2], file: m[3] });
  return out;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

module.exports = {
  preprocess,
  projectChoice,
  parseSummary,
  judgeManifest,
  judgeRun,
  modelLabels,
  sha256,
};
