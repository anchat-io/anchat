/**
 * A pending join request is admins-only data, on the server.
 *
 * A request's events used to ride the group's topic, which every member syncs:
 * a member's device stored other people's requests, and a member promoted to
 * admin later showed one the owner had long closed (the ban's decline never
 * reached that topic). The rule now (oramahost/grouprequests.go): every event
 * that opens or closes a request rides the group's ADMINS' topic, built by one
 * helper (OweJoinRequestEvent), and none rides `conversation/<id>` — the
 * approval's MEMBERSHIP event apart, which members must hear.
 *
 * "A rule that lives in one writer is a rule the next writer
 * will break". A static scan of `serverless/`, comments stripped: a new function
 * that touches a request row, or a request event put back on the group's topic,
 * is a failing test rather than a device that shows a stale request.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// A mutation check points the scan at a mutated copy of the tree.
const SERVERLESS = process.env.JOIN_REQUEST_WRITERS_SRC ?? resolve(__dirname, "../../serverless");

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "node_modules") out.push(...files(p));
    } else if (name.endsWith(".go") && !name.endsWith("_test.go") && !/testsupport/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

/** The source without its comments: a writer is what the code does, not what it says. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

const sources = files(SERVERLESS).map(p => ({ path: relative(SERVERLESS, p), text: code(p) }));
const touching = (re: RegExp) =>
  sources
    .filter(s => re.test(s.text))
    .map(s => s.path)
    .sort();
const source = (path: string) => {
  const s = sources.find(x => x.path === path);
  if (!s) throw new Error(`no ${path}`);
  return s.text;
};

/** The request events: a request opened, or ended without admission. */
const REQUEST_EVENT = /"join-request\.(created|rejected|closed)"/;

describe("a join request's events ride the group's admins' topic alone", () => {
  it("every server file that touches a request row is named here, with what it does", () => {
    // MUTATION: a new function reading or writing `requested_by` — a request
    // writer or reader nobody has judged against this rule.
    expect(
      touching(
        /requested_by|JoinRequestRowSQL|NotOthersJoinRequestSQL|RequestSeenOnlyByAdminsSQL|OweJoinRequestEvent|OweRequestEndsOfDelete|requestEndsOfDeleteOps/,
      ),
    ).toEqual([
      // a vanish closes the account's open requests on the admins' topic, and
      // its purge tells neither side of a request
      "account-vanish/function.go",
      // a requester who blocks the group withdraws the request: its end on the
      // admins' topic, and the member-visible departure held to a member's
      "block-group/departure.go",
      // a deleted group's requests end on their requesters' feeds alone
      "conversation-delete/function.go",
      // reads: served only as the rule says (NotOthersJoinRequestSQL / the admins' list)
      "conversation-participants-snapshot/function.go",
      // reads: each group's membership seq over the rows the participants snapshot serves the
      // caller — another person's request counted only for an owner or admin
      // (NotOthersJoinRequestSQL)
      "conversation-sync-summary/function.go",
      // a refusal's restore and an update's "not an admin" restore go only to an accepted
      // member or a pending invitee, never to a join request
      "conversation-update/function.go",
      // opens or closes a request: its event through OweJoinRequestEvent
      "group-ban/function.go",
      // reads: other people's requests only for an accepted owner or admin
      // (NotOthersJoinRequestSQL)
      "group-state-fetch/function.go",
      // the operator's takedown of a public group ends its requests as
      // conversation-delete does (OweRequestEndsOfDelete)
      "group-takedown-admin/function.go",
      // reads the requester's own row (the admins it may show itself to)
      "join-request-admins/function.go",
      "join-request-approve/function.go",
      "join-request-create/function.go",
      "join-request-reject/function.go",
      // tells an invitation from a request, writes none
      "message-request-accept/function.go",
      // the audience: a pending requester is told nothing of the group
      "oramahost/audiences.go",
      // a vanishing owner's deleted group ends its requests as conversation-delete does
      "oramahost/groupownership.go",
      // the rule itself
      "oramahost/grouprequests.go",
      // the requester's own key access while its request is pending, and a
      // requester's keys reached by the group's admins alone (RequestSeenOnlyByAdminsSQL)
      "oramahost/keyaccess.go",
      "oramahost/keyaccessamong.go",
      // a requester is owed no key in the mailbox, writes none
      "oramahost/keymailbox.go",
      // a departure that was a request's end (participant-remove)
      "oramahost/memberremoval.go",
      // a requester's change of tier told to the group's admins alone
      "oramahost/tierchanged.go",
      // a requester's tier and vanish asked about by the group's admins alone
      "oramahost/userrelation.go",
      // the row's shape, and the members' snapshot that leaves requests out
      "oramahost/wakesql.go",
      // an admin answers a request by inviting: the row becomes an invitation
      // (participants.added carries no request), requested_by cleared
      "participant-add/function.go",
      // a refused room edit's restore goes only to an accepted member or a
      // pending invitee of the group, never to a join request
      "room-update/function.go",
      // the snapshot: other people's requests left out, the admins' list apart
      "sync-backfill/function.go",
    ]);
  });

  it("every server file that ends a participant row is named here, with what it does to a request", () => {
    // A row left (`left_at` set) may be an open request: its end is the
    // admins' alone, never a departure the members hear. block-group's leave
    // ended a requester's request as a member's departure, on the group's topic
    // and every member's feed, while touching no request column — so the scan
    // above never saw it.
    // MUTATION: a new function that leaves participant rows, judged by nobody.
    expect(touching(/UPDATE conversation_participants\s+SET[^`]*?left_at\s*=/)).toEqual([
      // a vanish leaves every row of the account: an open request closed on the
      // admins' topic at its group's seq (OweJoinRequestEventAcross); it tells
      // no group of a departure, and its purge tells neither side of a request
      "account-vanish/function.go",
      // a requester's block: the request's end on the admins' topic alone
      // (departure.go, named above)
      "block-group/leave.go",
      // a ban declines an open request on the admins' topic (named above)
      "group-ban/function.go",
      // the reject: its event through OweJoinRequestEvent (named above)
      "join-request-reject/function.go",
      // an owner's hand-over and a group's deletion: the owner's row, and every
      // row of a group that is gone — its open requests ended on their
      // requesters' feeds alone (OweRequestEndsOfDelete)
      "oramahost/groupownership.go",
      // a member's departure or a request's withdrawal (named above)
      "oramahost/memberremoval.go",
      // the group's rooms: a requester is in none
      "oramahost/rooms.go",
      "room-delete/function.go",
    ]);
  });

  it("the writers owe their request event through OweJoinRequestEvent, and nothing else does", () => {
    // MUTATION: a writer that stops calling it — its event reaches no admin.
    expect(touching(/OweJoinRequestEvent\(/)).toEqual([
      "block-group/departure.go",
      "group-ban/function.go",
      "join-request-approve/function.go",
      "join-request-create/function.go",
      "join-request-reject/function.go",
      "oramahost/grouprequests.go",
      "oramahost/memberremoval.go",
    ]);
    const writes = {
      "join-request-create/function.go": "join-request.created",
      "join-request-reject/function.go": "join-request.rejected",
      "join-request-approve/function.go": "join-request.approved",
      "group-ban/function.go": "join-request.rejected",
      "oramahost/memberremoval.go": "join-request.closed",
      "block-group/departure.go": "join-request.closed",
    };
    for (const [path, type] of Object.entries(writes)) {
      expect(source(path)).toMatch(
        new RegExp(`OweJoinRequestEvent\\([^)]*"${type.replace(".", "\\.")}"`),
      );
    }
  });

  it("a vanish closes the account's open requests through the admins' helper", () => {
    // MUTATION: the vanish's close dropped — an admin's inbox holds the
    // request of an account that is gone, now that the purge no longer reaches
    // members of a group the account only asked to join.
    expect(touching(/OweJoinRequestEventAcross\(/)).toEqual([
      "account-vanish/function.go",
      "oramahost/grouprequests.go",
    ]);
    expect(source("account-vanish/function.go")).toMatch(
      /OweJoinRequestEventAcross\(openRequests, "join-request\.closed"/,
    );
    expect(source("oramahost/grouprequests.go")).toMatch(
      /func \(w ClientWrite\) OweJoinRequestEventAcross[\s\S]*?GroupAdminsTopicSQL\("p"\), ParticipantJSON\("p"\)/,
    );
  });

  it("the helper's topic is the group's admins' topic, its row stamped on the conversation's axis", () => {
    const helper = source("oramahost/grouprequests.go");
    // MUTATION: the topic expression drifting from GroupAdminsTopic — the events
    // land on a topic nobody reads.
    expect(helper).toMatch(/return `'group\/' \|\| ` \+ p \+ `\.conversation_id \|\| '\/admins'`/);
    expect(source("oramahost/groupbans.go")).toMatch(
      /return "group\/" \+ conversationID \+ "\/admins"/,
    );
    expect(helper).toMatch(/Topic: GroupAdminsTopicSQL\("p"\)/);
    expect(helper).toMatch(/Stamp: StampServerSeq/);
  });

  it("no request event is a write's home event, nor a copy owed any other way", () => {
    for (const { path, text } of sources) {
      // The home event goes to `conversation/<id>`: never a request's.
      // MUTATION: join-request-create's EventFrom put back.
      const home = text.match(/\.(EventFrom|Event)\(\s*\w+,\s*"join-request\.[a-z-]+"/g) ?? [];
      for (const call of home) {
        expect([path, call]).toEqual([path, expect.stringMatching(/"join-request\.approved"$/)]);
      }
      // A copy of a request event is owed only by the helper — the push trigger
      // apart, published to the global `requests:join` for the push handler,
      // which no device reads.
      for (const m of text.matchAll(
        /(Kind:\s*(?:oh\.)?(\w+),\s*)?EventType:\s*("join-request\.[a-z-]+")/g,
      )) {
        if (!REQUEST_EVENT.test(m[3])) continue;
        if (m[2] === "CopyPublish") {
          expect([path, m[3]]).toEqual([
            "join-request-create/function.go",
            '"join-request.created"',
          ]);
          continue;
        }
        expect([path, m[3]]).toEqual(["oramahost/grouprequests.go", m[3]]);
      }
    }
  });

  it("an admin's own request inbox is owed no request event: only the requester's is", () => {
    for (const { path, text } of sources) {
      // Every OweRows/OweTo statement whose topic is a `/requests` inbox.
      for (const m of text.matchAll(/EventType:\s*"([^"]+)"[\s\S]{0,400}?'\/requests'/g)) {
        // MUTATION: the per-admin copies kept beside the admins' topic.
        if (m[1].startsWith("join-request.")) {
          expect([path, m[1]]).toEqual([path, expect.stringMatching(/-self$/)]);
        }
      }
    }
  });
});

/**
 * Requesters are never in a member audience.
 * Someone who only asked to join is no member and learns nothing of the group;
 * the members learn nothing of the requester. Every audience a member event is
 * told to is held here to the request condition (JoinRequestRowSQL, or the
 * older spelling in ParticipantFeeds); the executed SQL is in
 * group-change-sql, conversation-delete-sql and account-vanish-peers-sql.
 */
describe("a requester is in no member audience", () => {
  it("a whole-group change reads its audience without the requests", () => {
    const own = source("oramahost/groupownership.go");
    const rule = source("oramahost/grouprequests.go");
    // MUTATION: GroupAudienceFor back on a `left_at IS NULL` read — a requester
    // is told the new owner, or that the group was deleted.
    expect(own).toMatch(/func GroupAudienceFor[\s\S]*?DBQueryInto\(groupAudienceSQL,/);
    expect(rule).toMatch(
      /groupAudienceSQL = `[^`]*left_at IS NULL AND NOT ` \+ JoinRequestRowSQL\("p"\)/,
    );
    // The read that named every current row is gone: nothing can reach for it.
    expect(
      touching(/ConversationParticipantUserIDsStrict|GetAllConversationParticipantUserIDs/),
    ).toEqual([]);
  });

  it("a deleted group's requesters hear only that their request is over", () => {
    // MUTATION: a delete that stops calling it — the requester's device keeps a
    // request for a group that is gone.
    expect(source("conversation-delete/function.go")).toMatch(
      /w\.OweRequestEndsOfDelete\(req\.ConversationID, req\.DeletedAt\)/,
    );
    expect(source("oramahost/groupownership.go")).toMatch(
      /requestEndsOfDeleteOps\(c\.ChangeKey, a\.ConversationID, c\.DeletedAt, held\)/,
    );
    expect(source("oramahost/grouprequests.go")).toMatch(
      /func requestEndsOfDeleteOps[\s\S]*?EventType: "participant\.removed-self"[\s\S]*?'user\/' \|\| p\.user_id \|\| '\/feed'[\s\S]*?AND ` \+ JoinRequestRowSQL\("p"\)/,
    );
  });

  it("a vanish's purge reads neither side of a request as a member", () => {
    // MUTATION: either condition dropped — the members of a group the account
    // only asked to join learn its id, or a requester learns a member's.
    const vanish = source("account-vanish/function.go");
    expect(vanish).toMatch(/p1\.ever_member = 1 OR NOT ` \+ oh\.JoinRequestRowSQL\("p1"\)/);
    expect(vanish).toMatch(/AND NOT ` \+ oh\.JoinRequestRowSQL\("p2"\)/);
  });

  it("the other feed audiences of a group leave a pending request out", () => {
    // A departure's members (block-group), the remaining participants
    // (ParticipantFeeds, the older spelling: an open row PENDING with
    // requested_by set), the accepted members (AcceptedFeeds).
    // MUTATION: any of them without its request condition.
    expect(source("block-group/departure.go")).toMatch(
      /o\.left_at IS NULL\s+AND NOT ` \+ oh\.JoinRequestRowSQL\("o"\)/,
    );
    const audiences = source("oramahost/audiences.go");
    expect(audiences).toMatch(
      /func ParticipantFeeds[\s\S]*?NOT \(COALESCE\(acceptance_status, 'ACCEPTED'\) = 'PENDING' AND requested_by IS NOT NULL\)/,
    );
    expect(audiences).toMatch(
      /func AcceptedFeeds[\s\S]*?COALESCE\(acceptance_status, 'ACCEPTED'\) = 'ACCEPTED'/,
    );
  });
});

/**
 * A requester is no member in any relation either: a plain member learns nothing of a pending requester — its keys,
 * roster and profile (KeyAccess, KeyAccessAmong), its tier and vanish
 * (RelatedUsers), a change of its tier (TierChangedFeeds) — and the admins
 * deciding on it learn what the approval needs. One condition, carried by every
 * relation statement on its PENDING-target term; the executed SQL is in
 * key-access-sql, related-users-sql and tier-changed-audience-sql.
 */
describe("a requester is reached by the group's admins alone", () => {
  const statements: Record<string, RegExp> = {
    "oramahost/keyaccess.go":
      /keyAccessSQL = `[\s\S]*?` \+ RequestSeenOnlyByAdminsSQL\("me", "them"\) \+ `/,
    "oramahost/keyaccessamong.go":
      /keyAccessAmongSQL = `[\s\S]*?` \+ RequestSeenOnlyByAdminsSQL\("me", "them"\) \+ `/,
    "oramahost/userrelation.go":
      /relatedUsersSQL = `[\s\S]*?` \+ RequestSeenOnlyByAdminsSQL\("me", "them"\) \+ `/,
    "oramahost/tierchanged.go":
      /tierChangedFeedsSQL = `[\s\S]*?` \+ RequestSeenOnlyByAdminsSQL\("me", "them"\) \+ `/,
  };

  it("every relation statement carries the condition on its PENDING-target term", () => {
    for (const [path, re] of Object.entries(statements)) {
      // MUTATION: the condition dropped from one statement — every member reaches the requester there.
      expect([path, re.test(source(path))]).toEqual([path, true]);
    }
    // Nothing else builds a relation on it unseen.
    expect(touching(/RequestSeenOnlyByAdminsSQL\(/)).toEqual([
      "oramahost/grouprequests.go",
      ...Object.keys(statements).sort(),
    ]);
  });

  it("the condition is a join request's row, seen by the group's owner or admin", () => {
    const rule = source("oramahost/grouprequests.go");
    // MUTATION: the role term dropped — a plain member reaches it. (That the
    // admin's own row is accepted and current is each statement's caller term.)
    expect(rule).toMatch(
      /func RequestSeenOnlyByAdminsSQL[^}]*?`\(NOT ` \+ JoinRequestRowSQL\(them\) \+ ` OR ` \+ me \+ `\.role IN \('OWNER', 'ADMIN'\)\)`/,
    );
  });
});
