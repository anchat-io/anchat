/**
 * The server schema (db/schema.server.sql) as a spec fixture holds it.
 *
 * Since migration 0212 the server holds archives only: the schema's
 * triggers `no_private_membership` and `no_private_conversation` refuse a
 * conversation or a participant of any other crypto model. The column's own
 * default is still `'sender-keys'` (a column default cannot be changed without
 * rebuilding the table), so a fixture that inserts a group and names no model
 * would abort. Every group a spec of the server's SQL builds stands for a public
 * group, so here the default is the archive — and the triggers stay in, so a
 * spec that means to try them (tests/specs/no-private-membership.test.ts) still
 * meets them, naming its model.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_MODEL = "crypto_model TEXT NOT NULL DEFAULT 'sender-keys'";

export function serverSchemaSql(): string {
  const sql = readFileSync(join(__dirname, "..", "..", "db", "schema.server.sql"), "utf8");
  // A schema that stopped carrying the default this swaps would pass on nothing.
  if (!sql.includes(DEFAULT_MODEL)) {
    throw new Error(
      "db/schema.server.sql no longer carries the crypto_model default this fixture swaps",
    );
  }
  return sql.replace(DEFAULT_MODEL, "crypto_model TEXT NOT NULL DEFAULT 'archive'");
}
