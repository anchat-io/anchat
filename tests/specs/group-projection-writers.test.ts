/**
 * One writer of a private group's projection.
 *
 * `conversation_participants`, `conversations` and `group_rooms` of a private group are
 * projections of the head of its log, written only by `GroupLogApplier` (`projection.ts`).
 * A second writer is a second opinion about who is in the group, and the log would not be
 * the authority any more.
 *
 * Holds, in the house pattern:
 *  - the old chain's link store is gone (local 0238) and nothing names it;
 *  - the files that still write the participant and room tables are a FROZEN list of
 *    legacy writers (public groups, DMs, wipes, rollbacks of server-answered writes). It can
 *    only shrink: the packages that move private groups off those paths remove the file
 *    from the list in the same change, and a new file here fails this test.
 */
import fs from "node:fs";
import path from "node:path";

const SRC = path.join(__dirname, "..", "..", "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * The code of a file: its block and line comments taken out. A comment that names a table
 * (a reader's header saying where its data comes from) is neither a writer nor a second
 * place that knows the table; it used to be counted as one because the scan looked at the
 * file's first line for a comment marker instead of at its comments.
 */
const codeOf = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const FILES = walk(SRC).map(f => {
  const text = fs.readFileSync(f, "utf8");
  return { rel: path.relative(SRC, f), text, code: codeOf(text) };
});

describe("who writes a private group's projection", () => {
  it("the old chain's link store is gone: no file names `group_links_v4` or `group_links_waiting` in code", () => {
    // A private group is its log; the chain's tables are dropped.
    // MUTATION: a reader or writer of the old chain comes back and fails this.
    const namers = FILES.filter(f => /\bgroup_links_(v4|waiting)\b/.test(f.code))
      .map(f => f.rel)
      .sort();
    expect(namers).toEqual([]);
  });

  const LEGACY_WRITERS_OF_PARTICIPANTS_AND_ROOMS = [
    "core/use-cases/conversations/rollbackFailedGroupConversation.ts",
    "core/use-cases/conversations/rollbackRefusedGroupAccept.ts",
    "core/use-cases/conversations/wipeConversation.ts",
    "core/use-cases/dm/dmRelation.ts",
    "core/use-cases/groups/rollbackRefusedAdmission.ts",
    "data/repositories/ConversationPrivacyExceptionRepository.ts",
    "data/repositories/ParticipantRoomRepositories.ts",
    "data/repositories/conversationWipes.ts",
    "features/settings/services/vanishMessagesService.ts",
    "features/settings/services/vanishUserService.ts",
    "infrastructure/records/recordProjections.ts",
    "infrastructure/sync/applyHandlers/account.ts",
    "infrastructure/sync/backfillSnapshot.ts",
  ];

  it("no new file writes the participant or room tables beside the applier", () => {
    const writes =
      /(INSERT (OR [A-Z]+ )?INTO|UPDATE|DELETE FROM|REPLACE INTO) (conversation_participants|group_rooms)\b/;
    const found = FILES.filter(f => writes.test(f.text)).map(f => f.rel);
    const allowed = new Set([
      ...LEGACY_WRITERS_OF_PARTICIPANTS_AND_ROOMS,
      // The log's projection (the group's head and its rooms), called by
      // `GroupLogApplier` alone (checked below).
      "infrastructure/grouplog/projection.ts",
    ]);
    // MUTATION: a new file with such a statement fails here; a name left in the list after
    // its writer is gone fails the next test.
    expect(found.filter(f => !allowed.has(f))).toEqual([]);
  });

  it("the log's projection is written by the GroupLogApplier alone", () => {
    const callers = FILES.filter(f =>
      /\b(projectPrivateGroupHead|projectRooms|eraseForLog|projectBans)\b/.test(f.code),
    )
      .map(f => f.rel)
      .sort();
    // MUTATION: a second caller of the log's projection appears here and fails this.
    expect(callers).toEqual([
      "infrastructure/grouplog/GroupLogApplier.ts",
      "infrastructure/grouplog/projection.ts",
    ]);
  });

  it("the frozen list names only files that still write (it can only shrink)", () => {
    const writes =
      /(INSERT (OR [A-Z]+ )?INTO|UPDATE|DELETE FROM|REPLACE INTO) (conversation_participants|group_rooms)\b/;
    const stale = LEGACY_WRITERS_OF_PARTICIPANTS_AND_ROOMS.filter(rel => {
      const f = FILES.find(x => x.rel === rel);
      return !f || !writes.test(f.text);
    });
    expect(stale).toEqual([]);
  });
});
