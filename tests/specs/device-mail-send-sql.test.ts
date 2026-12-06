/**
 * device-mail.send's commit, EXECUTED.
 *
 * The exact statements serverless/device-mail-send commits — written to
 * tests/vectors/device-mail-send-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run in sequence against a real SQLite with
 * db/schema.server.sql. What it holds: a profile change notice REPLACES the one
 * waiting for the same device in the same commit, before the bound is counted, so
 * a pair never holds more than one notice and notices never fill the 8 a want needs.
 * A profile GRANT replaces the grants waiting the same way (five
 * blocks in a minute re-granted every holder five times and filled the bound), and
 * only grants: a want, a key bundle and a confirm each say something the next does not.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "device-mail-send-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

/**
 * Run one commit, read as the function reads it: the read back empty is the bound's
 * refusal; the write (the statement before the read) writing nothing is a retry.
 */
function run(name: string): "stored" | "deduped" | "refused-by-the-bound" {
  const ops = VECTORS[name];
  if (!ops) throw new Error(`no vector ${name}`);
  let readBack: unknown[] = [];
  let written = 0;
  db.exec("BEGIN");
  for (const op of ops) {
    const st = db.prepare(op.sql);
    const args = (op.args ?? []) as never[];
    if (op.kind === "query") readBack = st.all(...args);
    else written = Number(st.run(...args).changes);
  }
  db.exec("COMMIT");
  if (readBack.length === 0) return "refused-by-the-bound";
  return written === 0 ? "deduped" : "stored";
}
const send = run;

const waiting = () =>
  db.prepare(`SELECT mail_id, kind FROM device_mail ORDER BY created_at, mail_id`).all() as Array<{
    mail_id: string;
    kind: string;
  }>;

describe("a change notice replaces the one waiting for the same device", () => {
  it("nine notices in a row leave one, the last", () => {
    // MUTATION: no replace — the eighth notice fills the pair, the ninth is refused.
    for (let n = 1; n <= 9; n++) expect([n, send(`notice-${n}`)]).toEqual([n, "stored"]);
    expect(waiting()).toEqual([{ mail_id: "notice-9", kind: "profile.changed" }]);
  });

  it("the bound is untouched by notices: seven wants and any number of notices, and the eighth want still fits", () => {
    for (let n = 1; n <= 7; n++) send(`want-${n}`);
    for (let n = 1; n <= 5; n++) expect(send(`notice-${n}`)).toBe("stored");
    // Seven wants and ONE notice: the pair is full only now.
    expect(waiting().filter(m => m.kind === "profile.changed")).toHaveLength(1);
    expect(waiting()).toHaveLength(8);
    // A further notice replaces its predecessor, before the count: it still lands.
    // MUTATION: the replace after the insert — the count sees the old notice and refuses.
    expect(send("notice-6")).toBe("stored");
    expect(waiting().map(m => m.mail_id)).toContain("notice-6");
    expect(waiting().map(m => m.mail_id)).not.toContain("notice-5");
    // A want over the bound is refused as before: notices did not make room by deleting wants.
    expect(send("want-8")).toBe("refused-by-the-bound");
    expect(waiting().filter(m => m.kind === "profile.want")).toHaveLength(7);
  });

  it("a notice never replaces another kind", () => {
    send("grant-1");
    send("notice-1");
    send("notice-2");
    // MUTATION: the kind not bound in the replace — a notice deletes the waiting grant.
    expect(
      waiting()
        .map(m => m.mail_id)
        .sort(),
    ).toEqual(["grant-1", "notice-2"]);
  });

  it("a retry of the same notice keeps itself", () => {
    expect(send("notice-1")).toBe("stored");
    // MUTATION: `mail_id <> ?` dropped — a retry deletes its own row and stores it again,
    // a new delivery that wakes the recipient a second time.
    expect(send("notice-1")).toBe("deduped");
    expect(waiting()).toEqual([{ mail_id: "notice-1", kind: "profile.changed" }]);
  });
});

describe("a grant replaces the grants waiting for the same device", () => {
  it("nine grants in a row leave one, the last, and none is refused", () => {
    // MUTATION: no replace for grants — the eighth fills the pair, the ninth is refused RATE_LIMITED.
    for (let n = 1; n <= 9; n++) expect([n, send(`grant-${n}`)]).toEqual([n, "stored"]);
    expect(waiting()).toEqual([{ mail_id: "grant-9", kind: "profile.grant" }]);
  });

  it("a grant never replaces a want or a notice, and they never replace it", () => {
    send("want-1");
    send("notice-1");
    send("grant-1");
    // MUTATION: the replace not keyed on the kind — a grant deletes a waiting want.
    send("grant-2");
    expect(
      waiting()
        .map(m => m.mail_id)
        .sort(),
    ).toEqual(["grant-2", "notice-1", "want-1"]);
    send("want-2");
    send("notice-2");
    expect(waiting().map(m => m.mail_id)).toContain("grant-2");
  });

  it("grants do not fill the bound a want needs, and a full pair of wants still takes a grant's turn", () => {
    for (let n = 1; n <= 7; n++) send(`want-${n}`);
    for (let n = 1; n <= 4; n++) send(`grant-${n}`);
    expect(waiting()).toHaveLength(8);
    // The replace is counted before the write: the pair is full of wants and ONE grant, and a
    // further grant still lands over its predecessor.
    expect(send("grant-5")).toBe("stored");
    expect(waiting().filter(m => m.kind === "profile.grant")).toEqual([
      { mail_id: "grant-5", kind: "profile.grant" },
    ]);
    expect(send("want-8")).toBe("refused-by-the-bound");
  });

  it("a retry of the same grant keeps itself", () => {
    expect(send("grant-1")).toBe("stored");
    // MUTATION: `mail_id <> ?` dropped — the retry deletes its own row and stores it again.
    expect(send("grant-1")).toBe("deduped");
    expect(waiting()).toEqual([{ mail_id: "grant-1", kind: "profile.grant" }]);
  });
});
