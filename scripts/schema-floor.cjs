/**
 * schema-floor — the functions go out only onto the schema they were written for.
 *
 * A function names the columns and tables of the server migrations in the same
 * tree. Deployed onto a namespace whose database has not applied one of them,
 * every statement that names the new column fails: the members' read of a
 * backfill and every participant event at once, for as long as the deploy
 * stands. Nothing in the deploy path looked: `pnpm deploy:functions` sent the
 * builds whatever the database held, and the order (migrations first) lived in
 * the operator's head.
 *
 * So a deploy (scripts/deploy-run.cjs) first asks the target which migrations it
 * has applied (`migrate` status, `applied_all`: every row of its
 * schema_migrations) and refuses, before anything is built or sent, while any
 * server migration of this tree is missing there. A migration that must come
 * AFTER the functions (one whose data the new code is what stops refilling) is
 * named with `--hold NNNN,…`, the same word `db:migrate apply` takes for the
 * same order: those, and only those, may still be pending. A held number this
 * tree does not have, or one the target has applied already, is refused: it
 * would hold nothing, and say otherwise.
 *
 * `--migrate` (deploying the migrate function itself) is never held to it:
 * migrate is how the floor is reached.
 */

const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/i;
const TARGET = /--\s*@target:\s*([^\n\r]+)/i;

/** This tree's server migrations, by name (`NNNN_name`), in order. A file with
 *  no @target is `server,local`, as both runners read it. */
function serverMigrations(root) {
  const dir = join(root, "db", "migrations");
  return readdirSync(dir)
    .filter(f => FILE.test(f))
    .sort()
    .filter(f => {
      const m = TARGET.exec(readFileSync(join(dir, f), "utf8"));
      const targets = m ? m[1].split(",").map(t => t.trim().toLowerCase()) : ["server", "local"];
      return targets.includes("server");
    })
    .map(f => f.replace(/\.sql$/i, ""));
}

/**
 * The refusal, or null when the target stands on this tree's schema: `applied`
 * is the target's applied list (names), `hold` the numbers the operator holds
 * for after the functions.
 */
function schemaRefusal({ root, applied, hold }) {
  if (!Array.isArray(applied) || !applied.every(a => typeof a === "string")) {
    return "the target's applied migrations could not be read";
  }
  // By number, as the migrate runner applies them: a namespace older than the
  // baseline squash records 0002 under the name the old chain gave it, and the
  // runner counts it as the baseline (a number taken by another name is
  // db-migrate-preflight's to refuse).
  const numberOf = name => Number.parseInt(name.slice(0, 4), 10);
  const done = new Set(applied.map(numberOf));
  const ours = serverMigrations(root);
  for (const n of hold) {
    const held = ours.find(name => numberOf(name) === n);
    if (!held)
      return `--hold ${String(n).padStart(4, "0")}: this tree has no such server migration`;
    if (done.has(n)) return `--hold ${held}: the target has applied it already`;
  }
  const missing = ours.filter(name => !done.has(numberOf(name)) && !hold.includes(numberOf(name)));
  if (missing.length === 0) return null;
  return (
    `the target has not applied ${missing.join(", ")}; the functions name what ` +
    `${missing.length === 1 ? "it creates" : "they create"}. Deploy and run migrate first ` +
    "(pnpm db:deploy, then pnpm db:migrate), or name a migration that must follow the " +
    "functions with --hold NNNN"
  );
}

/** The `applied_all` list out of `migrate` status's answer as the CLI prints it.
 *  Throws when there is none: a deploy never goes out on a schema it could not read. */
function appliedFromStatus(out) {
  const start = String(out).indexOf("{");
  if (start === -1) throw new Error("migrate status printed no JSON");
  const applied = JSON.parse(String(out).slice(start))?.result?.applied_all;
  if (!Array.isArray(applied)) throw new Error("migrate status names no applied_all list");
  return applied;
}

module.exports = { serverMigrations, schemaRefusal, appliedFromStatus };
