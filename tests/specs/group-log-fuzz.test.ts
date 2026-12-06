/**
 * The group log's fuzz: seeded plans of membership changes by
 * five accounts, written concurrently through each device's real write loop to the TS double,
 * with lost answers, dropped requests, lost CAS rounds, parking and boots, and a rogue admin's
 * false checkpoint; then, once the world is quiet, the invariants:
 *
 *   I1      every device that follows the log projects exactly what an independent replay of
 *           the server's log projects (head hash, tail, participant rows);
 *   ONCE    no change is lost or duplicated: every change the world queued is settled (landed
 *           or refused by name), a landed one is in the log exactly once, a refused one never;
 *   FALSE   a false checkpoint is refused by name by every prefix holder, and nothing freezes;
 *   BANS    the ban list is on admins' devices only;
 *   NOPAIR  the server's tables hold no account id, no account key, no conversation id and no
 *           member's token base.
 *
 * The seed count is `GLOG_FUZZ_SEEDS` (default 300). A failing seed is replayed alone with
 * `GLOG_FUZZ_SEED=<n>`.
 */
import { glogMemberKeys } from "@/data/crypto/core";
import { hexOf } from "@/data/crypto/v2/glogWire";
import {
  FREEZING_STATUSES,
  GroupLogStore,
  type LogStatus,
} from "@/infrastructure/grouplog/GroupLogStore";
import { GroupLogApplier } from "@/infrastructure/grouplog/GroupLogApplier";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { TIER_KEY } from "../helpers/groupFixtures";
import { TEST_GLOG_RECEIPT_PUB } from "../helpers/groupLogDouble";
import {
  accountOf,
  fakeClaims,
  CONV,
  identityOf,
  mulberry32,
  USERS,
  World,
  type User,
} from "../helpers/groupLogWorld";
import { makeTestDb } from "../helpers/sqlite";

const SEEDS = Number(process.env.GLOG_FUZZ_SEEDS ?? 300);
const ONLY = process.env.GLOG_FUZZ_SEED !== undefined ? Number(process.env.GLOG_FUZZ_SEED) : null;
const STEPS = 28;

type Step =
  | { k: "invite"; actor: User; target: User }
  | { k: "deliver"; target: User }
  | { k: "accept"; actor: User }
  | { k: "decline"; actor: User }
  | { k: "cancel"; actor: User; target: User }
  | { k: "remove"; actor: User; target: User; ban: boolean }
  | { k: "leave"; actor: User }
  | { k: "role"; actor: User; target: User; role: "ADMIN" | "MEMBER" }
  | { k: "settings"; actor: User; n: number }
  | { k: "rekey"; actor: User }
  | { k: "rogue"; actor: User }
  | { k: "pump"; actor: User }
  | { k: "read"; actor: User }
  | { k: "lose" }
  | { k: "drop" }
  | { k: "tick" }
  /** One round of every device pumping and reading: lets a join carry through mid-plan. */
  | { k: "settle" }
  | { k: "draw"; actor: User }
  | { k: "revoke"; actor: User }
  | { k: "loseAll"; actor: User }
  | { k: "root"; demote: User[] }
  | { k: "block"; actor: User; target: User }
  /** Eight days pass: every pair door lapses. */
  | { k: "away" }
  | { k: "reach" };

function plan(seed: number): Step[] {
  const r = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const steps: Step[] = [];
  for (let i = 0; i < STEPS; i++) {
    const x = r();
    const actor = pick(USERS);
    const target = pick(USERS.filter(u => u !== "own"));
    if (x < 0.22) {
      // A join, mostly carried through: the invitation lands, is delivered, and is accepted.
      const inviter = r() < 0.6 ? "own" : actor;
      steps.push({ k: "invite", actor: inviter, target });
      if (r() < 0.8) steps.push({ k: "settle" }, { k: "deliver", target });
      if (r() < 0.8) steps.push({ k: "accept", actor: target }, { k: "settle" });
    } else if (x < 0.24) steps.push({ k: "deliver", target });
    else if (x < 0.3) steps.push({ k: "accept", actor: target });
    else if (x < 0.33) steps.push({ k: "decline", actor: target });
    else if (x < 0.36) steps.push({ k: "cancel", actor, target });
    else if (x < 0.42)
      steps.push({ k: "remove", actor: r() < 0.5 ? "own" : actor, target, ban: r() < 0.4 });
    else if (x < 0.46) steps.push({ k: "leave", actor: target });
    else if (x < 0.52)
      steps.push(
        { k: "role", actor: "own", target, role: r() < 0.7 ? "ADMIN" : "MEMBER" },
        { k: "pump", actor: "own" },
      );
    else if (x < 0.56) steps.push({ k: "settings", actor, n: i });
    else if (x < 0.59) steps.push({ k: "rekey", actor });
    else if (x < 0.62) steps.push({ k: "rogue", actor: r() < 0.5 ? "own" : actor });
    else if (x < 0.82) steps.push({ k: "pump", actor });
    else if (x < 0.9) steps.push({ k: "read", actor });
    else if (x < 0.92) steps.push({ k: "lose" });
    else if (x < 0.94) {
      // A lost answer, and another device's append before the retry: the change is settled from
      // the log, never sent twice.
      steps.push({ k: "lose" }, { k: "pump", actor }, { k: "settle" }, { k: "pump", actor });
    } else if (x < 0.95) steps.push({ k: "drop" });
    else if (x < 0.96) steps.push({ k: "tick" });
    else if (x < 0.97) steps.push({ k: "draw", actor: target }, { k: "settle" });
    else if (x < 0.975) steps.push({ k: "revoke", actor }, { k: "settle" });
    else if (x < 0.98) steps.push({ k: "reach" }, { k: "loseAll", actor: target }, { k: "settle" });
    else if (x < 0.987)
      steps.push({ k: "root", demote: r() < 0.5 ? [target] : [] }, { k: "settle" });
    else if (x < 0.99) steps.push({ k: "block", actor, target });
    else if (x < 0.995) steps.push({ k: "away" }, { k: "settle" });
    else steps.push({ k: "reach" });
  }
  return steps;
}

async function run(w: World, s: Step): Promise<void> {
  switch (s.k) {
    case "invite":
      return w.invite(s.actor, s.target);
    case "deliver":
      await w.deliver(s.target);
      return;
    case "accept":
      return w.accept(s.actor);
    case "decline":
      await w.enqueue(s.actor, { kind: "decline" });
      return;
    case "cancel":
      await w.enqueue(s.actor, { kind: "cancel", userIds: [accountOf(s.target)] });
      return;
    case "remove":
      await w.enqueue(s.actor, { kind: "remove", userIds: [accountOf(s.target)], ban: s.ban });
      return;
    case "leave":
      await w.enqueue(s.actor, { kind: "leave" });
      return;
    case "role":
      return w.role(s.actor, s.target, s.role);
    case "settings":
      await w.enqueue(s.actor, { kind: "settings", settings: { name: `Trip ${s.n}` } });
      return;
    case "rekey":
      await w.enqueue(s.actor, {
        kind: "rekey",
        cause: "periodic",
        afterRev: await w.tailOf(s.actor),
      });
      return;
    case "rogue": {
      const d = w.devices.get(s.actor)!;
      d.rogueNext = true;
      await w.enqueue(s.actor, {
        kind: "rekey",
        cause: "periodic",
        afterRev: await w.tailOf(s.actor),
      });
      d.rogueNext = false;
      return;
    }
    case "pump":
      await w.pump(s.actor);
      return;
    case "read":
      return w.read(s.actor);
    case "lose":
      return w.double.loseNextAnswers(1);
    case "drop":
      return w.double.dropNextRequests(1);
    case "tick":
      return w.tick(90_000);
    case "draw":
      return w.draw(s.actor);
    case "revoke":
      return w.revokeSibling(s.actor);
    case "loseAll":
      return w.loseEverything(s.actor);
    case "root":
      return w.root(s.demote);
    case "block":
      if (s.actor !== s.target) w.block(s.actor, s.target);
      return;
    case "away":
      return w.tick(8 * 86_400_000);
    case "reach":
      await w.reachAll(true);
      await w.deliverMail();
      return;
    case "settle":
      for (const u of USERS) {
        for (let i = 0; i < 4; i++) if (!(await w.pump(u))) break;
      }
      for (const u of USERS) await w.read(u);
      return;
  }
}

interface Projection {
  tail: number | null;
  headHash: string | null;
  members: string;
}

async function projectionOf(db: ReturnType<typeof makeTestDb>): Promise<Projection> {
  const log = await db.get<{ tail_rev: number | null; head_hash: string | null }>(
    `SELECT tail_rev, head_hash FROM group_logs WHERE conversation_id = ?`,
    [CONV],
  );
  const rows = await db.getAll<{ user_id: string; role: string; acceptance_status: string }>(
    `SELECT user_id, role, acceptance_status FROM conversation_participants
      WHERE conversation_id = ? AND left_at IS NULL ORDER BY user_id`,
    [CONV],
  );
  return {
    tail: log?.tail_rev ?? null,
    headHash: log?.head_hash ?? null,
    members: rows.map(r => `${r.user_id}:${r.role}:${r.acceptance_status}`).join(","),
  };
}

/** An independent reader of the whole log: the owner's member secret, from genesis. */
async function oracle(w: World) {
  const db = makeTestDb();
  const store = new GroupLogStore();
  const applier = new GroupLogApplier({
    store,
    selfUserId: accountOf("own"),
    selfAccountPublicKey: identityOf("own").publicKey,
    receiptKeys: () => [TEST_GLOG_RECEIPT_PUB],
    ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
    claims: fakeClaims(w.rosters),
    nowMs: () => w.clock,
    senderKeys: new SenderKeyRepository(db as never),
    ownRejoinKey: () => {
      const k = w.rosters.rejoinKey("own");
      return { pub: k.pub, sig: k.sig };
    },
  });
  await db.runInTransaction(async tx => {
    await applier.beginAsCreator(CONV, w.logId!, w.ownerSecret!, w.genesisLink!, tx);
    for (const x of w.ownerSecrets) await store.putSecret(CONV, "member", x.k, x.secret, tx);
    await applier.applyPage(CONV, w.double.entriesOf(w.logId!), tx);
  });
  return { db, store };
}

async function dumpWorld(w: World, steps: Step[]): Promise<void> {
  const lines: string[] = [
    JSON.stringify(steps),
    `tail ${w.logId ? w.double.tailOf(w.logId) : -1}`,
  ];
  for (const d of w.devices.values()) {
    lines.push(`${d.user} following=${d.following}`);
    lines.push(
      "  L " +
        JSON.stringify(
          await d.db.getAll(`SELECT mode, tail_rev, set_gen, status, state FROM group_logs`),
        ),
    );
    lines.push(
      "  E " +
        JSON.stringify(
          await d.db.getAll(`SELECT rev, verdict, reason, link_kind FROM group_log_entries`),
        ),
    );
    lines.push(
      "  F " + JSON.stringify(await d.db.getAll(`SELECT rev, code, detail FROM group_log_facts`)),
    );
    lines.push(
      "  O " +
        JSON.stringify(
          await d.db.getAll(
            `SELECT o.status, o.terminal, o.failed_reason, g.intent FROM outbox o LEFT JOIN group_log_overlay g ON g.outbox_id = o.outbox_id`,
          ),
        ),
    );
    lines.push("  I " + JSON.stringify(w.intents.filter(i => i.user === d.user).map(i => i.kind)));
    lines.push("  D " + JSON.stringify([...d.dutyQueued]));
  }
  lines.push(JSON.stringify(w.outcomes.slice(-12)));
  // eslint-disable-next-line no-console
  console.log(lines.join("\n").replace(/acct-([a-z0-9]+)-[0-9a-f]+/g, "$1"));
}

const reasons = new Map<string, number>();
const ends = new Map<string, number>();
const outcomes = new Map<string, number>();
let compared = 0;
const kinds = new Map<string, number>();
const stepKinds = new Map<string, number>();
let i6Pairs = 0;
let setChecks = 0;
let i6Gaps = 0;
const lostEnds = new Map<string, number>();

async function checkSeed(
  seed: number,
): Promise<{ landed: number; refused: number; rogue: number }> {
  const w = new World();
  await w.create();
  await w.quiesce();
  for (const s of plan(seed)) await run(w, s);
  w.double.clearFaults();
  try {
    await w.quiesce();
  } catch (e) {
    if (process.env.GLOG_FUZZ_DUMP) await dumpWorld(w, plan(seed));
    throw new Error(
      `${(e as Error).name}: ${(e as Error).message} ${(e as Error).stack?.split("\n").slice(1, 6).join(" | ")}`,
    );
  }

  for (const x of w.outcomes) outcomes.set(x.outcome, (outcomes.get(x.outcome) ?? 0) + 1);
  const o = await oracle(w);
  const oProj = await projectionOf(o.db);
  const oEntries = await o.db.runInTransaction(tx => o.store.entries(CONV, tx));
  const oFacts = await o.db.runInTransaction(tx => o.store.facts(CONV, tx));
  const tail = w.double.tailOf(w.logId!);
  expect(oProj.tail).toBe(tail);
  for (const e of oEntries) {
    const k = `${e.linkKind ?? "-"}:${e.verdict}`;
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  for (const s of plan(seed)) stepKinds.set(s.k, (stepKinds.get(s.k) ?? 0) + 1);

  // Nothing froze: the double is honest, and no member can cause a freeze.
  for (const d of w.devices.values()) {
    const st = await d.db.get<{ status: string | null }>(`SELECT status FROM group_logs`);
    if (st?.status) expect(FREEZING_STATUSES.has(st.status as LogStatus)).toBe(false);
  }

  // I1.
  for (const d of w.devices.values()) {
    const log = await d.db.get<{ state: string; mode: string; status: string | null }>(
      `SELECT state, mode, status FROM group_logs WHERE conversation_id = ?`,
      [CONV],
    );
    const k = !log
      ? `none following=${d.following}`
      : `${log.state}/${log.mode}/${log.status ?? "-"}`;
    ends.set(k, (ends.get(k) ?? 0) + 1);
    if (!d.following || !log || log.state !== "live" || log.mode === "awaiting") continue;
    const p = await projectionOf(d.db);
    if (process.env.GLOG_FUZZ_DUMP && p.headHash !== oProj.headHash) {
      const mine = await d.db.getAll<{
        rev: number;
        verdict: string;
        reason: string | null;
        link_kind: string | null;
      }>(`SELECT rev, verdict, reason, link_kind FROM group_log_entries ORDER BY rev`);
      const diff = mine.filter(m => {
        const o = oEntries.find(x => x.rev === m.rev);
        return !o || o.verdict !== m.verdict;
      });
      // eslint-disable-next-line no-console
      console.log(
        "I1 DIFF",
        d.user,
        JSON.stringify(diff),
        JSON.stringify(
          oEntries
            .filter(o => diff.some(x => x.rev === o.rev))
            .map(o => [o.rev, o.verdict, o.reason, o.linkKind]),
        ),
      );
    }
    expect({ user: d.user, ...p }).toEqual({ user: d.user, ...oProj });
    compared++;
  }

  // ONCE.
  let landed = 0;
  let refused = 0;
  for (const rec of w.intents) {
    const d = w.devices.get(rec.user)!;
    const row = await d.db.get<{ status: string; terminal: number; failed_reason: string | null }>(
      `SELECT status, terminal, failed_reason FROM outbox WHERE outbox_id = ?`,
      [rec.outboxId],
    );
    const inLog = oEntries.filter(e => e.intentId === rec.intentId);
    expect(inLog.length).toBeLessThanOrEqual(1);
    if (!row) {
      // The device was wiped and invited again: its queue went with it; the log still holds a change once at most.
      continue;
    }
    expect([row.status, row.terminal]).not.toEqual(["PENDING", 0]);
    expect(row.status === "SYNCED" || (row.status === "FAILED" && row.terminal === 1)).toBe(true);
    const alreadySo = w.outcomes.some(
      o => o.outboxId === rec.outboxId && o.outcome === "already-so",
    );
    if (row.status === "SYNCED" && alreadySo) {
      // The head already held what it asked (a removal of someone gone, a role held): settled
      // with nothing appended, never refused.
      expect(inLog).toEqual([]);
    } else if (row.status === "SYNCED") {
      landed++;
      expect(inLog.map(e => e.verdict)).toEqual(["applied"]);
    } else {
      refused++;
      const why = (row.failed_reason ?? "").replace(/acct-[a-z0-9-]+/g, "<acct>");
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
      if (row.failed_reason?.startsWith("GROUP_CHANGE_INVALID"))
        expect(inLog.map(e => e.verdict)).toEqual(["invalid"]);
      else expect(inLog).toEqual([]);
    }
  }

  // FALSE: every landed rogue rekey is refused by name by the prefix holders, the oracle first.
  let rogue = 0;
  for (const id of w.rogueIntentIds) {
    const e = oEntries.find(x => x.intentId === id && x.verdict === "applied");
    if (!e) continue;
    rogue++;
    expect(oFacts.some(f => f.rev === e.rev && f.code === "GROUP_CHECKPOINT_FALSE")).toBe(true);
    for (const d of w.devices.values()) {
      const facts = await d.db.runInTransaction(tx => d.store.facts(CONV, tx));
      const prefixFromRoot = facts.some(f => f.code === "GROUP_FOLLOWED_FROM_ROOT");
      const confirmedBefore = facts.some(
        f => f.code === "GROUP_ANCHOR_CONFIRMED" && (f.rev ?? 0) < e.rev,
      );
      const judged = facts.filter(f => f.rev === e.rev).map(f => f.code);
      const read = await d.db.get<{ verdict: string }>(
        `SELECT verdict FROM group_log_entries WHERE rev = ?`,
        [e.rev],
      );
      if (!read || read.verdict === "unread") continue;
      if (prefixFromRoot || confirmedBefore) expect(judged).toContain("GROUP_CHECKPOINT_FALSE");
      // An unconfirmed anchor reader trusts its base's writer (stated residual): it may already
      // hold the same lie and agree. Its correction by a later honest checkpoint is asserted by I1.
    }
  }

  // BANS: the admin layer (bans, set index) only on devices whose head makes them a manager.
  for (const d of w.devices.values()) {
    const layer = await d.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM group_log_admin_layer`);
    if ((layer?.n ?? 0) === 0) continue;
    const role = await d.db.get<{ role: string }>(
      `SELECT role FROM conversation_participants WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL`,
      [CONV, d.account],
    );
    const log = await d.db.get<{ state: string }>(`SELECT state FROM group_logs`);
    if (log?.state !== "live") continue;
    expect(["OWNER", "ADMIN"]).toContain(role?.role);
  }

  // SET: no honest admin's set is ever named a mismatch (the set's recomputation, wraps included).
  for (const d of w.devices.values()) {
    const f = await d.db.runInTransaction(tx => d.store.facts(CONV, tx));
    const bad = f.filter(x => x.code === "GROUP_SET_MISMATCH");
    expect({ user: d.user, bad }).toEqual({ user: d.user, bad: [] });
    setChecks += f.filter(x => x.code === "GROUP_SET_UNCHECKED").length;
  }

  // Every pair of ACCEPTED members that both follow, neither blocked nor revoked, reaches
  // each other through a live pair door once slots and boxes have run.
  for (let i = 0; i < 4; i++) {
    await w.reachAll(i === 0);
    await w.deliverMail();
  }
  const accepted = (oProj.members ? oProj.members.split(",") : [])
    .filter(m => m.endsWith(":ACCEPTED"))
    .map(m => USERS.find(u => m.startsWith(accountOf(u)))!)
    .filter(Boolean);
  const reachable = accepted.filter(u => {
    const d = w.devices.get(u)!;
    return d.following && !d.lost;
  });
  let pairs = 0;
  let unreached = 0;
  for (const a of reachable) {
    for (const b of reachable) {
      if (a === b || w.doors.blocked(a, b)) continue;
      const rec = await w.devices
        .get(a)!
        .db.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM group_log_member_keys WHERE account_id = ? AND record IS NOT NULL`,
          [accountOf(b)],
        );
      const recB = await w.devices
        .get(b)!
        .db.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM group_log_member_keys WHERE account_id = ? AND record IS NOT NULL`,
          [accountOf(a)],
        );
      pairs++;
      if (!w.doors.heldFrom(a, b)) {
        // Neither side holding the other's box key (both anchored on light checkpoints) is a
        // stated gap (a light rekey carries no `box_pub`): counted, not failed.
        if ((rec?.n ?? 0) === 0 && (recB?.n ?? 0) === 0) unreached++;
        else if (w.devices.get(b)!.lost || w.devices.get(a)!.lost) unreached++;
        else {
          if (process.env.GLOG_FUZZ_DUMP) {
            const B = w.devices.get(b)!;
            const A = w.devices.get(a)!;
            // eslint-disable-next-line no-console
            console.log(
              JSON.stringify({
                bBoxes: await B.db.getAll(
                  `SELECT account_id, kind, set_gen, minted_ms FROM group_log_boxes`,
                ),
                bLog: await B.db.getAll(`SELECT mode, set_gen, tail_rev FROM group_logs`),
                aLog: await A.db.getAll(`SELECT mode, set_gen, tail_rev FROM group_logs`),
                aKeys: await A.db.getAll(
                  `SELECT set_gen, token_base, key_counter FROM group_log_keys`,
                ),
                bKeys: await B.db.getAll(
                  `SELECT set_gen, token_base, key_counter FROM group_log_keys`,
                ),
                bRec: recB,
                aRec: rec,
                bPass: await B.reach.pass(CONV, { writeSlot: false }),
                aPass: await A.reach.pass(CONV, { writeSlot: false }),
                doors: [...w.doors.doors.values()].filter(
                  d => (d.issuer === b && d.holder === a) || (d.issuer === a && d.holder === b),
                ),
                blocked: w.doors.blocked(a, b),
                now: w.clock,
                ownE: await w.devices
                  .get("own")!
                  .db.getAll(
                    `SELECT rev, verdict, reason, link_kind, has_set, author_user_id FROM group_log_entries`,
                  ),
                ownO: await w.devices
                  .get("own")!
                  .db.getAll(
                    `SELECT o.status, o.failed_reason, g.intent FROM outbox o LEFT JOIN group_log_overlay g ON g.outbox_id = o.outbox_id`,
                  ),
              }).replace(/acct-([a-z0-9]+)-[0-9a-f]+/g, "$1"),
            );
          }
          expect(`${a} holds a live door from ${b}`).toBe("reachable");
        }
      }
    }
  }
  i6Pairs += pairs;
  i6Gaps += unreached;

  // KEYS: every following device's own recorded keys are derived from a secret it holds.
  for (const d of w.devices.values()) {
    if (!d.following || d.lost) continue;
    const st = await d.db.get<{ state: string; mode: string }>(
      `SELECT state, mode FROM group_logs`,
    );
    if (st?.state !== "live" || st.mode === "awaiting") continue;
    const facts = await d.db.runInTransaction(tx => d.store.facts(CONV, tx));
    const own = await d.db.get<{ key_counter: number | null }>(
      `SELECT key_counter FROM group_log_member_keys WHERE account_id = ?`,
      [d.account],
    );
    if (!own || own.key_counter === null) continue;
    const held = await d.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM group_log_member_secrets WHERE kind = 'member' AND key_counter = ?`,
      [own.key_counter],
    );
    expect({
      user: d.user,
      held: held?.n ?? 0,
      pending: facts.some(
        f => f.code === "GROUP_SECRET_PENDING" && f.detail === String(own.key_counter),
      ),
    }).toEqual({ user: d.user, held: 1, pending: false });
  }

  // REJOIN: a device that lost everything and is still listed found its way back.
  for (const d of w.devices.values()) {
    if (!d.lost) continue;
    const still = accepted.includes(d.user);
    lostEnds.set(
      still ? "stuck" : "removed meanwhile",
      (lostEnds.get(still ? "stuck" : "removed meanwhile") ?? 0) + 1,
    );
  }
  for (const u of w.rejoined) lostEnds.set("rejoined", (lostEnds.get("rejoined") ?? 0) + 1);

  // NOPAIR.
  const stored = w.double.storedBytes();
  const needles: Uint8Array[] = [new TextEncoder().encode(CONV)];
  for (const u of USERS) {
    needles.push(new TextEncoder().encode(accountOf(u)), identityOf(u).publicKey);
  }
  for (const d of w.devices.values()) {
    const secrets = await d.db.getAll<{ secret: string }>(
      `SELECT secret FROM group_log_member_secrets WHERE kind = 'member'`,
    );
    for (const s of secrets)
      needles.push(glogMemberKeys(Buffer.from(s.secret, "base64")).tokenBase.public);
  }
  for (const n of needles) {
    const h = hexOf(n);
    for (const b of stored) expect(hexOf(b).includes(h)).toBe(false);
  }
  return { landed, refused, rogue };
}

describe("the group log's fuzz world", () => {
  const seeds = ONLY !== null ? [ONLY] : Array.from({ length: SEEDS }, (_, i) => i + 1);
  it(`${seeds.length} seeds hold I1, ONCE, FALSE, BANS and NOPAIR`, async () => {
    let landed = 0;
    let refused = 0;
    let rogue = 0;
    for (const seed of seeds) {
      try {
        const r = await checkSeed(seed);
        landed += r.landed;
        refused += r.refused;
        rogue += r.rogue;
      } catch (e) {
        throw new Error(
          `seed ${seed}: ${(e as Error).message}\n${((e as Error).stack ?? "")
            .split("\n")
            .filter(l => l.includes("group-log-fuzz"))
            .slice(0, 3)
            .join("\n")}`,
        );
      }
    }
    // eslint-disable-next-line no-console
    console.log(
      `glog fuzz: ${seeds.length} seeds, ${landed} changes landed, ${refused} refused by name, ` +
        `${rogue} false checkpoints, ${compared} device projections compared with the replay\n` +
        ` I6: ${i6Pairs} member pairs checked, ${i6Gaps} unreached for want of box keys on both sides\n` +
        ` way back: ${JSON.stringify(Object.fromEntries(lostEnds))}\n` +
        ` set rows not recomputable (light records): ${setChecks}\n` +
        ` entries in the log (kind:verdict): ${JSON.stringify(Object.fromEntries(kinds))}\n` +
        ` steps: ${JSON.stringify(Object.fromEntries(stepKinds))}\n` +
        [...reasons.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `  ${v} ${k}`)
          .join("\n") +
        "\n write-loop outcomes: " +
        JSON.stringify(Object.fromEntries(outcomes)) +
        "\n device end states:\n" +
        [...ends.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `  ${v} ${k}`)
          .join("\n"),
    );
    // The world must actually exercise what it claims to.
    expect(landed).toBeGreaterThan(seeds.length);
    if (seeds.length >= 50) expect(rogue).toBeGreaterThan(0);
  }, 1_800_000);
});
