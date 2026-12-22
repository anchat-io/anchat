/**
 * An after-commit job the closing stack does not start is said in every
 * build (`after_commit.not_started { label, why }`, `makeAfterCommit`), and each label is held
 * here to what brings its work back after a restart — or named as NOT brought back.
 *
 * The table is checked against the source: every label a call site hands `makeAfterCommit` is
 * in it (a new label fails until its re-derivation is written here), and every "re-derived"
 * row names the code that does it, which must still be there.
 *
 * Not built here on purpose: a durable queue for the labels that are not re-derived. They are
 * reported (`notRederived` below) for the owner to decide.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { makeAfterCommit } from "@/infrastructure/delivery/deliveryPorts";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** Where a label's work comes back from, with the source that does it (file, text). */
type Rederivation =
  | { kind: "boot"; how: string; evidence: Array<[string, string]> }
  | { kind: "later-fact"; how: string; evidence: Array<[string, string]> }
  | { kind: "not-rederived"; lost: string };

const TABLE: Record<string, Rederivation> = {
  "group.key_trust_ask": {
    kind: "boot",
    how: "the keys owed to members with no copy are re-handed at boot (group.rehand_boot); the next seal in the group raises the trust ask again",
    evidence: [
      ["src/infrastructure/CompositionRoot.ts", '"group.rehand_boot"'],
      ["src/infrastructure/CompositionRoot.ts", "trustWanted: groupKeyTrustWanted({"],
    ],
  },
  "glog.read_for_key": {
    kind: "boot",
    how: "the key stays parked; the duties' start reads every live log to its tail (a group known to be behind first, then every other), and the head's move applies the kept key",
    evidence: [
      ["src/infrastructure/grouplog/wiring.ts", 'this.deps.run("glog.daily", async () => {'],
      ["src/infrastructure/grouplog/wiring.ts", "const read = await this.readBehind().catch("],
      [
        "src/infrastructure/grouplog/GroupLogRuntime.ts",
        "const read = await this.readOrWaitMarked(conv, `daily-${cause}`);",
      ],
    ],
  },
  "group.key_want_answer": {
    kind: "boot",
    how: "the want's answer re-owes the asking device in the apply's transaction (oweAgain) and queues the message keys there; only the re-hand runs after commit, and the keys owed again are re-handed at boot (group.rehand_boot)",
    evidence: [["src/infrastructure/CompositionRoot.ts", '"group.rehand_boot"']],
  },
  "group.sender_key_landed": {
    kind: "boot",
    how: "the key is stored in the deposit's transaction; the reopen of conversations awaiting a key runs at every boot and reconnect. Its profile grant's fetch (grant-stored) is only partly: the stale sweep sends the have hint",
    evidence: [["src/infrastructure/CompositionRoot.ts", 'await awaitingKeyPass("boot");']],
  },
  "profile.message_card_key": {
    kind: "boot",
    how: "the card key a group message carried is stored in the message's own transaction; only the fetch of its author's profile runs after the commit, and a conversation's open asks for every member whose profile is missing",
    evidence: [
      ["src/infrastructure/profile/ProfileSync.ts", 'this.request(due, "conversation-open");'],
    ],
  },
  "delivery.anchor_raise": {
    kind: "later-fact",
    how: "the Keychain send-high-water anchor lags the stored session (lower, never higher); the session's next commit raises it to the current high-water",
    evidence: [["src/data/crypto/v2/ratchetSessionStore.ts", "raiseSendHighwater("]],
  },
  "glog.follow_as_sibling": {
    kind: "boot",
    how: "the sibling's group.secret is kept sealed (group_log_sibling_follows) in the control's transaction; the duties' start follows every kept row (followKeptSiblings), and a key's ask loads it (readForKey)",
    evidence: [
      [
        "src/infrastructure/grouplog/GroupLogRuntime.ts",
        "const kept = await this.keepSiblingSecret(target, from.deviceId, secret, tx);",
      ],
      [
        "src/infrastructure/grouplog/wiring.ts",
        '["sibling_follows", () => this.deps.stack.runtime.followKeptSiblings()],',
      ],
      ["src/infrastructure/grouplog/wiring.ts", 'this.deps.run("glog.daily", async () => {'],
    ],
  },
  "glog.held_invitations": {
    kind: "boot",
    how: "the invitation is kept in the store; the daily read at the duties' start runs the held-invitation pass",
    evidence: [
      [
        "src/infrastructure/grouplog/wiring.ts",
        '["invitations", () => this.deps.stack.runtime.dailyInvitations()],',
      ],
    ],
  },
  "glog.follow_invitation": {
    kind: "boot",
    how: "as glog.held_invitations: the invitation is put in the store in the deposit's transaction",
    evidence: [
      [
        "src/infrastructure/grouplog/wiring.ts",
        '["invitations", () => this.deps.stack.runtime.dailyInvitations()],',
      ],
    ],
  },
  "glog.read_on_notice": {
    kind: "boot",
    how: "the notice's receipt is HELD in the store in the control's transaction (noteReceipt, or noteHeldNoticeReceipt while the log is not attached and its attach follows in this run); the start reads every group holding a receipt above its tail at once (readBehind), then every live group's tail",
    evidence: [
      [
        "src/infrastructure/grouplog/GroupLogRuntime.ts",
        "await this.deps.applier.noteReceipt(conv, c.rev, c.entryHash, c.receipt, tx);",
      ],
      [
        "src/infrastructure/grouplog/control.ts",
        'if (c.type === "glog.notice" && this.deps.attachFollows?.()) {',
      ],
      ["src/infrastructure/grouplog/wiring.ts", 'this.deps.run("glog.daily", async () => {'],
      ["src/infrastructure/grouplog/wiring.ts", "this.deps.store.behindConversations(tx),"],
    ],
  },
  "glog.secret_reread": {
    kind: "boot",
    how: "the owed row (group_log_secret_wants, migration 0327) is written in the transaction that makes the unopened state and deleted only by the run that judges it; the stack's attach and the daily duties run every owed row",
    evidence: [
      ["src/infrastructure/CompositionRoot.ts", "await stack.runtime.secretWantsOwed();"],
      [
        "src/infrastructure/grouplog/wiring.ts",
        '["secret_wants", () => this.deps.stack.runtime.secretWantsOwed()],',
      ],
    ],
  },
  "glog.reach_on_slot": {
    kind: "boot",
    how: "a wake has something to read only when a slot or a box was written since the group's last settled look (the server's change mark moved) or when that look did not settle (no mark was kept); either way the start's check runs the reach pass, and for every group when the server names no mark",
    evidence: [
      [
        "src/infrastructure/grouplog/GroupLogRuntime.ts",
        'const due = cause === "daily" || read.mark === null || kept !== lookMark(read.mark);',
      ],
      [
        "src/infrastructure/grouplog/GroupLogRuntime.ts",
        'await this.reachNow(conv, "daily", stale);',
      ],
      [
        "src/infrastructure/grouplog/GroupLogRuntime.ts",
        "else await this.deps.store.clearReachMark(conv, tx);",
      ],
    ],
  },
  "glog.recovery_announce": {
    kind: "boot",
    how: "the announce is kept (group_log_announces_in) in the transaction; retryAnnounces runs on the daily read at start, within 30 days of the recovery",
    evidence: [
      [
        "src/infrastructure/grouplog/wiring.ts",
        '["announces_in", () => this.deps.stack.runtime.retryAnnounces()],',
      ],
    ],
  },
  "glog.rejoin_request": {
    kind: "not-rederived",
    lost: "an admin's judgement of a co-member's rejoin request: nothing kept here; only a requester on the recovery-announce road asks again (its retryAnnounces)",
  },
  "glog.rejoin_ask": {
    kind: "not-rederived",
    lost: "a co-member's ask that this device request its rejoin: nothing kept; asked again only if the asker sends it again",
  },
  "glog.leave_request": {
    kind: "not-rederived",
    lost: "an admin's relay of a member's signed leave: nothing kept here; the member's leave waits until it asks again",
  },
};

/** The files whose call sites hand `makeAfterCommit` a label. */
const SITES = [
  "src/infrastructure/CompositionRoot.ts",
  "src/infrastructure/grouplog/GroupLogRuntime.ts",
  "src/infrastructure/grouplog/keyTrust.ts",
];

/** Every label in an `afterCommit(…, "label")` call or an `afterCommit.labelled("label")`. */
function labelsIn(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/afterCommit\.labelled\("([^"]+)"\)/g)) out.push(m[1]);
  const call = /(?:afterCommit\.afterCommit|deps\.afterCommit)\(/g;
  for (let m = call.exec(source); m; m = call.exec(source)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")") depth--;
    }
    const args = source.slice(m.index + m[0].length, i - 1);
    const last = /"([a-z_]+\.[a-z_.]+)"\s*,?\s*$/.exec(args);
    if (last) out.push(last[1]);
  }
  return out;
}

describe("every after-commit label and what brings its work back", () => {
  const found = new Set(SITES.flatMap(f => labelsIn(read(f))));

  it("every label a call site hands the port is in the table, and no row is stale", () => {
    // MUTATION: a new label with no row — a dropped job nobody has said is re-derived.
    expect([...found].sort()).toEqual(Object.keys(TABLE).sort());
  });

  it.each(Object.entries(TABLE).filter(([, r]) => r.kind !== "not-rederived"))(
    "%s: the code that re-derives it is still there",
    (_label, r) => {
      if (r.kind === "not-rederived") return;
      for (const [file, text] of r.evidence) expect(read(file)).toContain(text);
    },
  );

  it("names the labels NOT re-derived (reported, no durable queue built)", () => {
    const notRederived = Object.entries(TABLE)
      .filter(([, r]) => r.kind === "not-rederived")
      .map(([label]) => label)
      .sort();
    expect(notRederived).toEqual(["glog.leave_request", "glog.rejoin_ask", "glog.rejoin_request"]);
  });

  it("friend_qr.mark_verified is no job any more: the verification is the request's transaction's", () => {
    // Recorded IN the apply's transaction (friend-qr-both-sides.test.ts), so
    // there is nothing left after the commit to lose.
    // MUTATION: the after-commit job back — a process killed after the commit loses it again.
    expect(found.has("friend_qr.mark_verified")).toBe(false);
    expect(read("src/core/use-cases/dm/requestDm.ts")).toContain(
      "const result = await recordVerificationWithin(",
    );
  });

  it("the boot road runs: the group log's duties start with the daily read", () => {
    const wiring = read("src/infrastructure/grouplog/wiring.ts");
    // MUTATION: a kept time or a rest before the reads — the boot road is skipped or late.
    expect(wiring).toMatch(
      /start\(\): void \{\s*this\.deps\.run\("glog\.daily", async \(\) => \{\s*const read = await this\.readBehind\(\)\.catch\([\s\S]{0,900}?await this\.daily\("start", read\);/,
    );
  });
});

describe("a job not started is said in every build, by its label", () => {
  function port(lifetime: InfraLifetime) {
    const handlers = new Map<string, (p: unknown) => void>();
    const ac = makeAfterCommit(
      {
        declareCommand: () => undefined,
        on: (t, h) => {
          handlers.set(t, h);
          return () => handlers.delete(t);
        },
      },
      lifetime,
    );
    const emitted: unknown[] = [];
    const tx = { emit: (_t: string, p: unknown) => emitted.push(p) } as never;
    const fire = () => {
      const h = [...handlers.values()][0];
      for (const p of emitted.splice(0)) h(p);
    };
    return { ac, tx, fire };
  }
  afterEach(() => jest.restoreAllMocks());

  it("a commit landing after the stack closed: logger.info, not the development-only line", () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const lifetime = new InfraLifetime();
    const { ac, tx, fire } = port(lifetime);
    const work = jest.fn(async () => undefined);
    ac.afterCommit(tx, work, "glog.leave_request");
    lifetime.close();
    fire();
    expect(work).not.toHaveBeenCalled();
    // MUTATION: left to the lifetime's teardownLog — a production build says nothing.
    expect(info).toHaveBeenCalledWith("after_commit.not_started", {
      label: "glog.leave_request",
      why: "stack_closing",
    });
    expect(info).not.toHaveBeenCalledWith("infra.job_not_started", expect.anything());
    ac.dispose();
  });

  it("a job committed and not dispatched when the port is disposed is said by its label", () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { ac, tx } = port(new InfraLifetime());
    ac.afterCommit(tx, async () => undefined, "glog.rejoin_ask");
    ac.dispose();
    expect(info).toHaveBeenCalledWith("after_commit.not_started", {
      label: "glog.rejoin_ask",
      why: "disposed",
    });
  });
});
