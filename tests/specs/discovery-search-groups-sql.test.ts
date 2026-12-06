/**
 * discovery.search-groups' read, EXECUTED.
 *
 * The statement serverless/discovery-search-groups sends — written to
 * tests/vectors/discovery-search-groups-ops.json by its vectors_test.go, which
 * fails when the code stops producing it — run against a real SQLite with
 * db/schema.server.sql.
 *
 * The rules: the person's text is matched as text (`%` and `_` match
 * themselves), and a non-member is served a public group's public columns by
 * name — never its avatar key, settings or background.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Vector {
  name: string;
  sql: string;
  args: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "discovery-search-groups-ops.json"), "utf8"),
    ) as Vector[]
  ).map(v => [v.name, v]),
);

type Rows = Record<string, unknown>[];
let db: DatabaseSync;

const search = (name: string) => {
  const v = VECTORS[name];
  return db.prepare(v.sql).all(...(v.args as never[])) as Rows;
};
const group = (id: string, name: string) =>
  db
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at,
                                  status, is_public, avatar_encryption_key, settings, background_id)
       VALUES (?, 'GROUP', ?, 'owner', 't', 't', 'ACTIVE', 1, 'secret-key', '{"x":1}', 'aurora')`,
    )
    .run(id, name);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  group("g-percent", "100% whales");
  group("g-plain", "1000 whales");
  group("g-under", "my_group");
});
afterEach(() => db.close());

test("a % in the query matches a % in the name, not anything", () => {
  // MUTATION: the query spliced in as a pattern — "100%" also finds "1000 whales".
  expect(search("search 100%").map(r => r.conversation_id)).toEqual(["g-percent"]);
});

test("a lone _ matches an underscore, not every group", () => {
  // MUTATION: unescaped — "_" lists every public group there is.
  expect(search("search _").map(r => r.conversation_id)).toEqual(["g-under"]);
});

test("a match is served its public columns only", () => {
  const [row] = search("search whales").filter(r => r.conversation_id === "g-percent");
  // MUTATION: SELECT c.* back — the avatar key and settings reach non-members.
  expect(row).not.toHaveProperty("avatar_encryption_key");
  expect(row).not.toHaveProperty("settings");
  expect(row).not.toHaveProperty("background_id");
  expect(row).toMatchObject({ name: "100% whales", is_public: 1, join_allowed_tiers: "" });
});
