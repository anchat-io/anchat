/**
 * A departure is signed onto the group's chain as the outbox SENDS it
 * (departureSigning), not by the leave action:
 *
 *   - the leave writes locally and returns; nothing waits on the network;
 *   - the link rides inside the op, built on the head the server holds now;
 *   - a link that lost its position (CONFLICT) is signed again from the outbox
 *     row itself, so an app killed in between still sends it;
 *   - a member who keeps taking the position cannot hold a leave off forever;
 *   - a link the gateway refuses as one no member would accept goes again
 *     without the link, so nobody is held in a group.
 */
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { CircuitOpenError, RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import {
  DEPARTURE_SIGNING_KEY,
  MAX_DEPARTURE_RESIGNS,
  afterLinkRefused,
  afterLinkUnacceptable,
  departureSigningRequest,
  readDepartureSigning,
  SIGNED_DEPARTURE_OPS,
} from "@/core/use-cases/groupState/departureSigning";
import { readAdmissionSigning } from "@/core/use-cases/groupState/admissionSigning";
import { SIGNED_ROLE_OPS } from "@/core/use-cases/groupState/roleChangeSigning";
import { makeRow, makeOutbox, makeDeps, type FakeOutbox } from "../helpers/outbox";

/**
 * A bound on the wait, never its length: `settle` returns the moment the
 * flusher has nothing in flight and no pass about to start. The fixed 40 ms
 * this replaced was a guess at how long the passes take, and under a full
 * parallel run a re-sign's second pass had not started when it ran out.
 */
const DRAIN_MS = 5_000;

/** What ends a row's turn: settled, refused, parked, backing off, or gone. */
const SETTLING = new Set([
  "markSynced",
  "markFailed",
  "markParked",
  "scheduleRetry",
  "deferRetry",
  "discard",
  "discardTree",
]);
/** What makes it due again: a re-sign puts it back with its new payload. */
const REQUEUING = new Set(["requeueWithPayload", "resetToPending"]);

/**
 * A row is due until the outbox has ended its turn, as the table holds it — a
 * fake that handed every row back for ever would send it again on each pass the
 * drain waits through. A read hands back a snapshot, as the table does: a row
 * the flusher rewrote mid-send is not the row it is holding.
 */
function dueAsTheTableSays(outbox: FakeOutbox, rows: OutboxRow[]): void {
  outbox.peekDue = async () =>
    rows
      .filter(r => {
        const last = outbox.calls
          .filter(c => c.args[0] === r.outbox_id && (SETTLING.has(c.name) || REQUEUING.has(c.name)))
          .pop();
        return !last || REQUEUING.has(last.name);
      })
      .map(r => ({ ...r }));
}

/** Wait for the fact — every pass the flusher will run has run — then stop it. */
async function settle(flusher: OutboxFlusher): Promise<void> {
  const { drained } = await flusher.drainDue(DRAIN_MS);
  // MUTATION: the bound reached — said here, not as an assertion about sends
  // that had not happened yet.
  expect(drained).toBe(true);
  await flusher.stop();
}

const link = (seq: number) => ({
  seq,
  link_blob: `blob-${seq}`,
  author_sig: `sig-${seq}`,
  created_at: "2026-10-02T10:00:00.000Z",
});

function leaveRow(extra: Record<string, unknown> = {}): OutboxRow {
  return makeRow({
    op: "participant.remove",
    conversation_id: "g1",
    payload: JSON.stringify({
      conversation_id: "g1",
      target_user_id: "me",
      removed_at: "2026-10-02T10:00:00.000Z",
      ...departureSigningRequest(),
      ...extra,
    }),
  });
}

async function run(
  rows: OutboxRow[],
  invoke: (op: string, payload: Record<string, unknown>) => Promise<unknown>,
  sign: (conversationId: string) => Promise<ReturnType<typeof link> | null>,
  raw?: (conversationId: string) => Promise<unknown>,
) {
  const outbox = makeOutbox(rows);
  dueAsTheTableSays(outbox, rows);
  const { deps } = makeDeps(outbox, invoke);
  // A link, or this device cannot sign — unless a test scripts the raw answer.
  const signDeparture =
    raw ??
    (async (id: string) => {
      const l = await sign(id);
      return l ? { kind: "signed", link: l } : { kind: "unsigned", reason: "cannot-sign" };
    });
  const flusher = OutboxFlusher.create({ ...deps, signDeparture } as never, {
    maxAttempts: 8,
    kickDebounceMs: 1,
  });
  await flusher.start();
  await settle(flusher);
  return outbox;
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("a departure is signed as it is sent", () => {
  it("carries the link built then, and never sends the signing request", async () => {
    const sent: Record<string, unknown>[] = [];
    const row = leaveRow();
    await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        return { server_seq: 9 };
      },
      async () => link(4),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].group_state_link).toEqual(link(4));
    expect(DEPARTURE_SIGNING_KEY in sent[0]).toBe(false);
  });

  it("keeps the signed payload, so a retry sends the same link", async () => {
    const sent: Record<string, unknown>[] = [];
    let signs = 0;
    const row = leaveRow();
    const outbox = await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        throw new RpcError({ code: "SERVER_ERROR", message: "boom", retryable: true });
      },
      async () => link(4 + signs++),
    );
    const stored = JSON.parse(row.payload) as Record<string, unknown>;
    expect(stored.group_state_link).toEqual(link(4));
    expect(readDepartureSigning(stored)?.sign).toBe(false);
    expect(outbox.named("updatePayload")).toHaveLength(1);
  });

  it("goes unsigned when it cannot be signed — and keeps asking", async () => {
    const sent: Record<string, unknown>[] = [];
    const row = leaveRow();
    const outbox = await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        return { server_seq: 9 };
      },
      async () => null,
    );
    expect(sent).toHaveLength(1);
    expect("group_state_link" in sent[0]).toBe(false);
    expect(DEPARTURE_SIGNING_KEY in sent[0]).toBe(false);
    // Nothing stored: an attempt that fails to send tries to sign again.
    expect(outbox.named("updatePayload")).toHaveLength(0);
  });

  it("is signed again on the new head after its link lost the position", async () => {
    const sent: Record<string, unknown>[] = [];
    const heads = [link(4), link(5)];
    const row = leaveRow();
    const outbox = await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        if (sent.length === 1) {
          throw new RpcError({ code: "CONFLICT", message: "taken", retryable: false });
        }
        return { server_seq: 9 };
      },
      async () => heads.shift() ?? null,
    );
    expect(sent.map(p => (p.group_state_link as { seq: number } | undefined)?.seq)).toEqual([4, 5]);
    // Not a failure of the departure: nothing compensates, nothing is spent.
    expect(outbox.named("markFailed")).toHaveLength(0);
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
    expect(outbox.named("requeueWithPayload")).toHaveLength(1);
    expect(outbox.named("markSynced")).toHaveLength(1);
  });

  it("does not send a link whose head did not move past the refused one", async () => {
    const sent: Record<string, unknown>[] = [];
    const row = leaveRow();
    await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        if (sent.length === 1) {
          throw new RpcError({ code: "CONFLICT", message: "taken", retryable: false });
        }
        return { server_seq: 9 };
      },
      // The device could not read the head that won: it signs at the same seq.
      async () => link(4),
    );
    expect(sent).toHaveLength(2);
    expect("group_state_link" in sent[1]).toBe(false);
  });

  it("lands unsigned once a member has taken the position too often", async () => {
    const sent: Record<string, unknown>[] = [];
    let seq = 4;
    const row = leaveRow();
    await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        if (p.group_state_link) {
          throw new RpcError({ code: "CONFLICT", message: "taken", retryable: false });
        }
        return { server_seq: 9 };
      },
      async () => link(seq++),
    );
    // The first link and MAX re-signs lose; the next send carries none.
    expect(sent).toHaveLength(MAX_DEPARTURE_RESIGNS + 2);
    expect("group_state_link" in sent[sent.length - 1]).toBe(false);
  });

  it("an unsigned departure's CONFLICT is an ordinary refusal", async () => {
    const row = makeRow({
      op: "participant.remove",
      payload: JSON.stringify({ conversation_id: "g1", target_user_id: "me", removed_at: "t" }),
    });
    const outbox = await run(
      [row],
      async () => {
        throw new RpcError({ code: "CONFLICT", message: "taken", retryable: false });
      },
      async () => link(4),
    );
    expect(outbox.named("requeueWithPayload")).toHaveLength(0);
    expect(outbox.named("markFailed")).toHaveLength(1);
  });

  it("a transfer of ownership is no departure: it is signed as a hand-over, never as a leave", async () => {
    // MUTATION: the transfer kept among the departures — the old owner signs
    // itself out, crowns nobody, and the gateway refuses the link.
    expect(SIGNED_DEPARTURE_OPS.has("conversation.transfer-owner")).toBe(false);
    expect(SIGNED_ROLE_OPS.has("conversation.transfer-owner")).toBe(true);
  });
});

describe("a head that could not be read this time", () => {
  const unreachable = async () => ({
    kind: "unreachable",
    error: new RpcError({ code: "INVOKE_FAILED", message: "cold", retryable: true }),
  });

  it("is retried with the op's backoff, the request kept — not sent unsigned", async () => {
    const sent: Record<string, unknown>[] = [];
    const row = leaveRow();
    const outbox = await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        return { server_seq: 9 };
      },
      async () => null,
      unreachable,
    );
    expect(sent).toHaveLength(0);
    expect(outbox.named("scheduleRetry")).toHaveLength(1);
    expect(readDepartureSigning(JSON.parse(row.payload))?.sign).toBe(true);
  });

  it("gives the signature up only on the last attempts, so the leave still lands", async () => {
    const sent: Record<string, unknown>[] = [];
    const row = { ...leaveRow(), attempts: 6 };
    await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        return { server_seq: 9 };
      },
      async () => null,
      unreachable,
    );
    expect(sent).toHaveLength(1);
    expect("group_state_link" in sent[0]).toBe(false);
  });
});

describe("the signing request never leaves the device", () => {
  it("not even one that could not be read", async () => {
    const sent: Record<string, unknown>[] = [];
    const row = makeRow({
      op: "participant.remove",
      payload: JSON.stringify({
        conversation_id: "g1",
        target_user_id: "me",
        removed_at: "t",
        [DEPARTURE_SIGNING_KEY]: "garbled",
      }),
    });
    await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        return { server_seq: 9 };
      },
      async () => link(4),
    );
    expect(DEPARTURE_SIGNING_KEY in sent[0]).toBe(false);
  });
});

describe("a chain link of ours that lost its position", () => {
  const publishRow = () =>
    makeRow({
      op: "group-state.publish",
      payload: JSON.stringify({ conversation_id: "g1", seq: 3, link_blob: "b", author_sig: "s" }),
    });
  const conflict = async () => {
    throw new RpcError({ code: "CONFLICT", message: "taken", retryable: false });
  };
  async function runPublish(row: OutboxRow, rebase: () => Promise<unknown>) {
    const order: string[] = [];
    const outbox = makeOutbox([row]);
    dueAsTheTableSays(outbox, [row]);
    const markFailed = outbox.markFailed;
    outbox.markFailed = (...args: unknown[]) => {
      order.push("markFailed");
      return markFailed(...args);
    };
    const { deps } = makeDeps(outbox, conflict);
    const flusher = OutboxFlusher.create(
      {
        ...deps,
        rebaseGroupStateLink: async () => {
          order.push("rebase");
          return rebase();
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    await settle(flusher);
    return { outbox, order };
  }

  it("signs the change again on the new head BEFORE the refused row is closed", async () => {
    const { order } = await runPublish(publishRow(), async () => ({ kind: "rebased", seq: 4 }));
    expect(order).toEqual(["rebase", "markFailed"]);
  });

  it("an open circuit spends no attempt — a long cold spell must not lose the change", async () => {
    const { outbox, order } = await runPublish(publishRow(), async () => ({
      kind: "unreachable",
      error: new CircuitOpenError("open"),
    }));
    expect(order).toEqual(["rebase"]);
    expect(outbox.named("deferRetry")).toHaveLength(1);
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
  });

  it("never sends the rebase generation", async () => {
    const sent: Record<string, unknown>[] = [];
    const row = makeRow({
      op: "group-state.publish",
      payload: JSON.stringify({ conversation_id: "g1", seq: 3, _rebase_generation: 2 }),
    });
    await run(
      [row],
      async (_op, p) => {
        sent.push(p);
        return { ok: true };
      },
      async () => null,
    );
    expect("_rebase_generation" in sent[0]).toBe(false);
  });

  it("keeps the refused row when the head could not be read, so the change is not lost", async () => {
    const { outbox, order } = await runPublish(publishRow(), async () => ({
      kind: "unreachable",
      error: new RpcError({ code: "TIMEOUT", message: "slow", retryable: true }),
    }));
    expect(order).toEqual(["rebase"]);
    expect(outbox.named("scheduleRetry")).toHaveLength(1);
  });
});

describe("a chain link waiting on its membership op", () => {
  async function lane(childOp: string) {
    const sent: string[] = [];
    const child = makeRow({
      outbox_id: "ob-child",
      op: childOp,
      idempotency_key: "k-child",
      conversation_id: "g1",
      parent_outbox_id: "ob-add",
      payload: JSON.stringify({ conversation_id: "g1", seq: 3 }),
    });
    const message = makeRow({
      outbox_id: "ob-msg",
      op: "message.create",
      idempotency_key: "k-msg",
      conversation_id: "g1",
      payload: JSON.stringify({ message_id: "m1" }),
    });
    const outbox = makeOutbox([child, message]);
    dueAsTheTableSays(outbox, [child, message]);
    // The add is still retrying: queued, not due, not synced.
    outbox.findById = async (id: string) =>
      id === "ob-add" ? makeRow({ outbox_id: "ob-add", status: "PENDING" }) : null;
    const { deps } = makeDeps(outbox, async op => {
      sent.push(op);
      return { server_seq: 1 };
    });
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await settle(flusher);
    return sent;
  }

  it("is passed over: the group's messages are not held behind a retrying add", async () => {
    expect(await lane("group-state.publish")).toEqual(["message.create"]);
  });

  it("any other child still stops the lane, as before", async () => {
    expect(await lane("participant.update-role")).toEqual([]);
  });
});

describe("a link the gateway refuses as one no member would accept", () => {
  const refused = () =>
    new RpcError({
      code: "CHAIN_LINK_REFUSED",
      message: "the group's chain cannot take this link",
      retryable: false,
      details: { reason: "bad_signature" },
    });

  it.each(["participant.remove"])(
    "%s goes again without the link, signed once, and is not failed",
    async op => {
      const sent: Record<string, unknown>[] = [];
      let signs = 0;
      const row = makeRow({
        op,
        conversation_id: "g1",
        payload: JSON.stringify({
          conversation_id: "g1",
          target_user_id: "me",
          ...departureSigningRequest(),
        }),
      });
      const outbox = await run(
        [row],
        async (_op, p) => {
          sent.push(p);
          if (p.group_state_link) throw refused();
          return { server_seq: 9 };
        },
        async () => {
          signs++;
          return link(4);
        },
      );
      expect(sent).toHaveLength(2);
      expect("group_state_link" in sent[1]).toBe(false);
      // This device on this chain would build the same link again.
      expect(signs).toBe(1);
      expect(outbox.named("markFailed")).toHaveLength(0);
      expect(outbox.named("markSynced")).toHaveLength(1);
    },
  );

  it("drops the refused link and asks for no signature again", () => {
    expect(
      afterLinkUnacceptable({
        conversation_id: "g1",
        group_state_link: link(4),
        [DEPARTURE_SIGNING_KEY]: { sign: false, resigns: 1, refusedSeq: 3 },
      }),
    ).toEqual({
      conversation_id: "g1",
      [DEPARTURE_SIGNING_KEY]: { sign: false, resigns: 1, refusedSeq: 3 },
    });
  });

  it("is nothing for a payload that carried no link", () => {
    expect(afterLinkUnacceptable({ conversation_id: "g1" })).toBeNull();
  });
});

describe("afterLinkRefused", () => {
  it("drops the lost link and records the refused position", () => {
    const next = afterLinkRefused({
      conversation_id: "g1",
      group_state_link: link(4),
      [DEPARTURE_SIGNING_KEY]: { sign: false, resigns: 0, refusedSeq: null },
    });
    expect(next).not.toBeNull();
    expect("group_state_link" in next!).toBe(false);
    expect(readDepartureSigning(next!)).toEqual({ sign: true, resigns: 1, refusedSeq: 4 });
  });

  it("is nothing for a payload that carried no link", () => {
    expect(afterLinkRefused({ conversation_id: "g1" })).toBeNull();
  });
});

describe("every departure asks to be signed", () => {
  // Fakes that answer every call: the leave and the transfer are read here only
  // for the op they enqueue.
  const anything = <T extends object>(over: Partial<T> = {}) =>
    new Proxy(over as T, {
      get: (target, key) => (key in target ? target[key as keyof T] : async () => null),
    });
  const tx = anything({ getAll: async () => [] } as Record<string, unknown>);
  const harness = (conv: Record<string, unknown>, participant?: Record<string, unknown>) => {
    const enqueued: { op: string; payload: Record<string, unknown> }[] = [];
    const deps = {
      db: { runInTransaction: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) },
      conversationRepo: anything({ findById: async () => conv }),
      participantRepo: anything({
        getAcceptedRole: async () => "OWNER",
        find: async () => participant ?? null,
      }),
      roomRepo: anything({ listByParent: async () => [] }),
      outbox: anything({
        enqueue: async (_tx: unknown, op: { op: string; payload: Record<string, unknown> }) => {
          enqueued.push(op);
          return { outbox_id: "x" };
        },
        deleteByConversationId: async () => ({ deleted: 0 }),
      }),
    };
    return { enqueued, deps };
  };

  it("a member's leave", async () => {
    const { leaveOrDeleteGroup } = await import("@/core/use-cases/groups");
    const { enqueued, deps } = harness({ conversation_id: "g1", created_by: "owner" });
    await leaveOrDeleteGroup({ conversationId: "g1", userId: "me" }, deps as never);
    const leave = enqueued.find(o => o.op === "participant.remove");
    expect(readDepartureSigning(leave!.payload)).toEqual({
      sign: true,
      resigns: 0,
      refusedSeq: null,
    });
  });

  it("an owner handing the group over", async () => {
    const { transferGroupOwnership } = await import("@/core/use-cases/groups");
    const { enqueued, deps } = harness(
      { conversation_id: "g1", created_by: "me" },
      { participant_id: "p-bob", role: "ADMIN" },
    );
    await transferGroupOwnership(
      { conversationId: "g1", ownerUserId: "me", newOwnerUserId: "bob" },
      deps as never,
    );
    const transfer = enqueued.find(o => o.op === "conversation.transfer-owner");
    // Asked to be signed as a hand-over (roleChangeSigning), never as a leave.
    expect(readAdmissionSigning(transfer!.payload)?.sign).toBe(true);
    expect(readDepartureSigning(transfer!.payload)).toBeNull();
  });
});
