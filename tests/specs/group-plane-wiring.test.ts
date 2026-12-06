/**
 * The private groups' delivery plane is registered, once, in the app, and the server's deleted ops are not callable from it.
 *
 * Eight packages were built and tested apart; none of them could register itself,
 * and the registry keeps ONE planner per op and ONE applier per type, so a second
 * registration silently replaces the first. Held here:
 * - every `grp.*` op has a planner and every group event type an applier after the one
 *   registration place (`groupPlane.ts`), and `grp.control` is ONE router: the sender-key
 *   rows to the carrier, a `retry.*` to the contacts' planner, everything else to the
 *   flows' (the group log's controls and `group.exempt`);
 * - the composition root makes those registrations, installs the flows, hands the group
 *   half to the transport, starts the tier certificates, and hooks the vanish's half;
 * - no client op of a function S1 deleted is named in src/, so none can be enqueued.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { GROUP_CONTENT_EVENT_TYPES, GROUP_CONTROL_EVENT_TYPES } from "@/data/crypto/v2/groupEvent";
import {
  GRP_OPS,
  applierOf,
  groupApplierOf,
  plannerOf,
  resetDeliveryRegistry,
  type DmPlan,
  type DmRowPlanner,
} from "@/infrastructure/delivery/interfaces";
import {
  groupControlOthers,
  registerGroupContentPlane,
  registerGroupControlPlane,
} from "@/infrastructure/delivery/groupPlane";
import type { OutboxRow } from "@/infrastructure/sync/types";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const ROOT_FILE = "src/infrastructure/CompositionRoot.ts";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const path = join(dir, name);
    if (statSync(join(ROOT, path)).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

const row = (op: string, payload: Record<string, unknown>): OutboxRow =>
  ({ op, payload: JSON.stringify(payload), outbox_id: "o1" }) as unknown as OutboxRow;

const EVENT_ID = "a".repeat(32);

function stub(name: string, seen: string[]): DmRowPlanner {
  return {
    plan: async () => {
      seen.push(`${name}:plan`);
      return {} as DmPlan;
    },
    onPeerJobsSettled: async () => {
      seen.push(`${name}:settled`);
    },
  };
}

function registerAll(seen: string[]) {
  resetDeliveryRegistry();
  registerGroupContentPlane({
    planners: {
      messageRepo: {},
      reactionRepo: {},
      pinRepo: {},
      outbox: {},
      directCrypto: {},
      now: () => 0,
      groupSealer: {
        seal: async () => ({ payload: new Uint8Array(), epoch: 1, messageNumber: 0 }),
      },
      membership: {
        head: async () => null,
        removedAtMs: async () => null,
        knownBehind: async () => false,
        position: async () => null,
      },
    } as never,
    appliers: {
      infra: () => ({}) as never,
      membership: { head: async () => null } as never,
      selfUserId: "me",
      onMessageCardKey: async () => undefined,
    },
  });
  registerGroupControlPlane({
    carrier: {
      codec: { encodeBytes: () => new Uint8Array([1]) },
      openSelfSealed: () => new Uint8Array([2]),
      recipients: { markRefused: async () => undefined },
      nowIso: () => "t",
      keys: {},
      chainFor: async () => ({ kind: "empty" }),
      askForState: async () => undefined,
      keyLanded: () => undefined,
      afterCommit: () => undefined,
    } as never,
    flows: { rt: () => ({}) as never, privacyExceptions: {} as never },
    contactPlanner: stub("contacts", seen),
    groupLog: { onControl: async () => undefined },
  });
}

afterEach(() => resetDeliveryRegistry());

describe("every group op and event type has its one answer", () => {
  it("a planner for each grp.* op and an applier for each group event type", () => {
    registerAll([]);
    // MUTATION: a registration dropped from `registerGroupContentPlane` / `...ControlPlane`
    // — the op or type is `NotWiredError` and the act fails by name at its first use.
    for (const op of GRP_OPS) expect(() => plannerOf(op)).not.toThrow();
    for (const type of GROUP_CONTROL_EVENT_TYPES) expect(() => applierOf(type)).not.toThrow();
    for (const type of GROUP_CONTENT_EVENT_TYPES.filter(
      t => t !== "group.message.new" && t !== "group.message.edited",
    )) {
      expect(() => groupApplierOf(type)).not.toThrow();
    }
    expect(() => groupApplierOf("group.message.new")).not.toThrow();
    expect(() => groupApplierOf("group.message.edited")).not.toThrow();
  });

  it("grp.control is one router: a sender key to the carrier, a retry to the contacts, the rest to the flows", async () => {
    const seen: string[] = [];
    const others = groupControlOthers({
      groupFlows: stub("flows", seen),
      contacts: stub("contacts", seen),
    });
    // MUTATION: everything to one side — a retry request planned as a group flow (refused
    // by name) or a group's want planned as a contact's.
    await others.plan(row("grp.control", { type: "retry.request" }), {} as never);
    await others.plan(row("grp.control", { type: "glog.notice" }), {} as never);
    await others.plan(row("grp.control", { type: "group.exempt" }), {} as never);
    await others.onPeerJobsSettled(
      row("grp.control", { type: "retry.request" }),
      "sent",
      {} as never,
    );
    expect(seen).toEqual(["contacts:plan", "flows:plan", "flows:plan", "contacts:settled"]);
  });

  it("the registered grp.control planner plans a sender-key row itself and hands a retry on", async () => {
    const seen: string[] = [];
    registerAll(seen);
    const key = row("grp.control", {
      type: "group.sender-key",
      peer_user_id: "bob",
      to_device_id: "d1",
      event_id: EVENT_ID,
      body: { self_sealed: "sealed", conversation_id: "g" },
    });
    const plan = await plannerOf("grp.control").plan(key, {} as never);
    // MUTATION: the carrier not first in the router — the key row goes to `others` and
    // is refused as an unknown control.
    expect(plan.peers).toEqual(["bob"]);
    expect(plan.toDevice).toEqual({ userId: "bob", deviceId: "d1" });
    expect(seen).toEqual([]);
    await plannerOf("grp.control").plan(row("grp.control", { type: "retry.request" }), {} as never);
    expect(seen).toEqual(["contacts:plan"]);
  });
});

describe("the composition root makes the registrations", () => {
  const root = read(ROOT_FILE);

  it("registers the content plane beside the DM's, and the control plane with the relations", () => {
    // MUTATION: either call removed — the group ops are NotWiredError for the whole stack.
    expect(root).toMatch(/registerGroupContentPlane\(\{/);
    expect(root).toMatch(/registerGroupControlPlane\(\{/);
    // ONE `grp.control` registration: nothing else registers an op or a type directly.
    expect(root).not.toMatch(/registerDeliveryOp\(/);
    expect(root).toMatch(/contactPlanner: contactRowPlanner\(contactDeps\)/);
  });

  it("hands the transport the group half, the opener late bound until the relations exist", () => {
    // MUTATION: `group:` dropped from wireDelivery — a 0x20 deposit is NotWiredError.
    // `calls:` comes first: the call frames' kinds (0x12-0x14) are opened by the
    // call inbox, beside the group half, never by the DM pipeline.
    expect(root).toMatch(
      /const delivery = wireDelivery\(\{\s*calls: callInbox,\s*group: \{\s*sealer: makeGroupDepositSealer\(/,
    );
    expect(root).toMatch(/groupDepositOpener = makeGroupDepositOpener\(/);
    // The group log's LOCAL membership, never the server's, for the key carrier and the port.
    expect(root).toMatch(
      /chainFor: \(conversationId, tx\) =>\s*privateChainVerdict\(\{ store: groupLogStore \}/,
    );
    expect(root).toMatch(/makeGroupMembershipSource\(\{ store: groupLogStore \}\)/);
  });

  it("installs the flows, starts the tier certificates, stops them with the stack", () => {
    // MUTATION: `installGroupFlows` missing — every private group write is GroupFlowsNotWiredError.
    expect(root).toMatch(/installGroupFlows\(\{/);
    expect(root).toMatch(/installGroupFlows\(null\)/);
    expect(root).toMatch(/const stopTierCerts = tierCerts\.start\(\)/);
    // The foreground renewal and the service's own renewals are jobs of the stack, so shutdown
    // waits for the certificate row they write.
    // MUTATION: `jobs: lifetime` dropped, or the foreground asking `renewIfDue()` bare.
    expect(root).toMatch(/tierCertService\s*\?\.renewInBackground\(\)/);
    expect(root).toMatch(/new TierCertService\(\{[\s\S]*?jobs: lifetime,/);
    // The old introductions are gone with the chain: nothing runs them.
    expect(root).not.toMatch(/introductions\.maintain\(\)/);
    expect(root).toMatch(/certs: tierCerts/);
  });

  it("hooks the vanish's half and tells a late-opened message", () => {
    // MUTATION: the hook dropped — a vanish that leaves its groups listing it.
    expect(read("src/features/settings/services/accountTeardown.ts")).toMatch(
      /leaveGroupsBeforeVanish\(groupFlowsOf\(\)/,
    );
    // A log has no succession: nothing authors one for a vanished owner.
    expect(root).not.toMatch(/authorSuccessionsAfterVanish/);
    // The waiting deposits' two retry sites share one wrap with the teller.
    const wire = read("src/infrastructure/delivery/wireDelivery.ts");
    expect(wire).toMatch(
      /input\.told\.before\(\);\s*await pipeline\.retryWaiting\(\);\s*await input\.told\.after\("retry"\)/,
    );
    expect(wire).not.toMatch(/\bpipeline\.retryWaiting\(\)\)/);
    // The mailbox read to its end is the retry barrier's fact.
    expect(root).toMatch(/drained: startedAtIso => noteRetryFact\(SELF, "mailbox-drained"/);
  });

  it("the late-bound ports forward the group lane and `claim: false` to the targets", () => {
    // MUTATION: `opts` dropped — a 256-member send paced as a DM's, spending one-time prekeys.
    expect(read("src/infrastructure/delivery/accountDelivery.ts")).toMatch(
      /devicesOf: \(userId, door, opts\) =>[\s\S]*?targetOf: \(userId, deviceId, door, opts\) =>/,
    );
  });
});

describe("no client op of a deleted server function is left", () => {
  const OPS = [
    "delivery.ack",
    "delivery.owed",
    "message.resend",
    "message.resends-ack",
    "message.resends-fetch",
    "message.retry-decline",
    "message.retry-pending",
    "message.retry-request",
    "message.session-reset-done",
    "senderkey.ack-shares",
    "senderkey.distribute",
    "senderkey.fetch-shares",
  ];

  it("names none of them as a string in src/ (an op not in the code cannot be enqueued)", () => {
    const hits: string[] = [];
    for (const file of sourceFiles("src")) {
      // Code only: a comment may name the op it replaced.
      const code = read(file)
        .split("\n")
        .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join("\n");
      for (const op of OPS) {
        if (new RegExp(`["']${op.replace(/\./g, "\\.")}["']`).test(code))
          hits.push(`${file}: ${op}`);
      }
    }
    // MUTATION: one caller kept — a row the server answers "function not found".
    expect(hits).toEqual([]);
  });

  it("keeps the public half: the conversation membership snapshot stays called", () => {
    expect(read("src/infrastructure/sync/reconcileConversations.ts")).toMatch(
      /conversation\.membership-snapshot/,
    );
  });
});

describe("what waits for a group's membership is asked again when its log head moves (local 0215)", () => {
  const wire = read("src/infrastructure/delivery/wireDelivery.ts");
  it("the transport wakes `group-state-ahead` rows on the head-moved command and says so when it fails", () => {
    // MUTATION: no subscription — a key that came ahead of its link is applied at the next
    // ten-minute round, and the first messages of the epoch wait that long.
    expect(wire).toContain("declareCommand(GROUP_LOG_HEAD_MOVED)");
    expect(wire).toMatch(/on\(GROUP_LOG_HEAD_MOVED[\s\S]*makeDueForReason\("group-state-ahead"/);
    // MUTATION: only the state waits woken — an invitee's message waits out the retention
    // after its accept landed (local 0216).
    expect(wire).toMatch(/on\(GROUP_LOG_HEAD_MOVED[\s\S]*makeDueForReason\("group-member-pending"/);
    // MUTATION: no subscription — a message that came ahead of its sender's key waits for the
    // ten-minute round.
    expect(wire).toContain("declareCommand(SENDER_KEY_LANDED)");
    expect(wire).toMatch(/on\(SENDER_KEY_LANDED[\s\S]*keyLandedWake\(waiting, payload/);
    expect(wire).toContain("offKey()");
    expect(wire).toContain("offHead()");
  });

  it("a listed sender's held deposit is asked again when the log's tail moves, and when the log freezes", () => {
    // The wait on a head that may miss a departure ends when a page reads the entry (which may
    // move the tail and not the head) or when the log freezes (never behind again).
    const wake = wire.match(/const wakeMembershipWaits = [\s\S]*?\n {2}};/)?.[0] ?? "";
    // MUTATION: only `group-state-ahead` made due on the tail — the member's messages wait out
    //   the retention after the unread entry was read.
    expect(wake).toContain('makeDueForReason("group-member-pending"');
    expect(wire).toMatch(/on\(\s*GROUP_LOG_TAIL_MOVED,\s*wakeMembershipWaits\(/);
    // MUTATION: the freeze not listened to — every message of a frozen group stays parked.
    expect(wire).toContain("declareCommand(GROUP_LOG_FROZEN)");
    expect(wire).toMatch(/on\(\s*GROUP_LOG_FROZEN,\s*wakeMembershipWaits\(/);
    expect(wire).toContain("offFrozen()");
  });
});
