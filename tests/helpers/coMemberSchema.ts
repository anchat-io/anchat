/**
 * The local `contacts` table with a `co_member` state. The
 * migration that relaxes the CHECK is C1's 0213; until it is in the generated
 * set, a spec calls this to rebuild the table without the CHECK, and once it
 * is, the probe finds the table already accepting and does nothing.
 */
export function allowCoMemberState(raw: { exec(sql: string): void }): void {
  try {
    raw.exec(
      `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
       VALUES ('__probe__', 'c', 1, 'co_member', 0); DELETE FROM contacts WHERE peer_user_id = '__probe__';`,
    );
    return;
  } catch {
    // the CHECK of 0207 refuses it: rebuild below
  }
  raw.exec(`
    DROP TABLE contacts;
    CREATE TABLE contacts (
      peer_user_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, generation INTEGER NOT NULL,
      state TEXT NOT NULL, updated_ms INTEGER NOT NULL);`);
}
