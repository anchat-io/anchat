/**
 * An admission carries its own link on the group's chain, signed as the outbox
 * sends it (admissionSigning).
 *
 * The scar: the link was signed once, when the admin tapped, and when that one
 * attempt could not sign — offline, a keychain not readable yet — nothing tried
 * again. The server listed the member, the chain did not, no member handed them
 * a key, and only the admin who admitted them could ever sign them in.
 *
 * RULE FOR THIS FILE: every case traces to that scar, or to a property stated in
 * `admissionSigning.ts`.
 */
import {
  ADMISSION_SIGNING_KEY,
  CHAIN_POSITION_TAKEN,
  LINK_ADDS_CURRENT_MEMBER,
  MAX_ADMISSION_RESIGNS,
  admissionSigningRequest,
  admittedUserIds,
  afterAdmissionLinkRefused,
} from "@/core/use-cases/groupState/admissionSigning";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { makeDeps, makeOutbox, makeRow, type Invoke } from "../helpers/outbox";
import { makeTestDb } from "../helpers/sqlite";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const LINK = {
  seq: 4,
  link_blob: "blob",
  author_sig: "sig",
  created_at: "2026-10-04T10:00:00.000Z",
};

function admissionRow(over: Record<string, unknown> = {}): OutboxRow {
  return makeRow({
    outbox_id: "ob-add",
    op: "participant.add",
    conversation_id: "g1",
    payload: JSON.stringify({
      conversation_id: "g1",
      admin_user_id: "admin-1",
      user_ids: ["newcomer"],
      joined_at: "2026-10-04T10:00:00.000Z",
      ...admissionSigningRequest(),
      ...over,
    }),
  });
}

function approvalRow(over: Record<string, unknown> = {}): OutboxRow {
  return makeRow({
    outbox_id: "ob-approve",
    op: "join-request.approve",
    conversation_id: "g1",
    payload: JSON.stringify({
      conversation_id: "g1",
      participant_id: "g1:newcomer",
      requester_user_id: "newcomer",
      approved_at: "2026-10-04T10:00:00.000Z",
      ...admissionSigningRequest(),
      ...over,
    }),
  });
}

async function flush(rows: OutboxRow[], signAdmission: () => Promise<unknown>, invoke: Invoke) {
  const outbox = makeOutbox(rows);
  const { deps, emitted } = makeDeps(outbox, invoke);
  const signed: unknown[][] = [];
  const flusher = OutboxFlusher.create(
    {
      ...deps,
      signAdmission: async (...args: unknown[]) => {
        signed.push(args);
        return signAdmission();
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  await flusher.start();
  await sleep(30);
  await flusher.stop();
  return { outbox, emitted, signed };
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("an admission as the outbox sends it", () => {
  it("is signed at send, for the members it admits, and carries the link — never the request", async () => {
    const sent: Record<string, unknown>[] = [];
    const { outbox, signed } = await flush(
      [admissionRow()],
      async () => ({ kind: "signed", link: LINK }),
      async (_op, payload) => {
        sent.push(payload);
        return { ok: true };
      },
    );
    expect(signed[0]).toEqual(["g1", ["newcomer"]]);
    expect(sent[0].group_state_link).toEqual(LINK);
    expect(sent[0][ADMISSION_SIGNING_KEY]).toBeUndefined();
    // Stored signed, so a retry sends this link again instead of signing anew.
    const stored = outbox.named("updatePayload")[0].args[1] as Record<string, unknown>;
    expect(stored.group_state_link).toEqual(LINK);
    expect((stored[ADMISSION_SIGNING_KEY] as { sign: boolean }).sign).toBe(false);
  });

  it("is retried, not sent, while it cannot be signed yet", async () => {
    // The scar itself: offline, or a keychain not readable at that moment.
    const sent: unknown[] = [];
    const { outbox } = await flush(
      [admissionRow()],
      async () => ({ kind: "retry", reason: "seed-unavailable" }),
      async op => {
        sent.push(op);
        return { ok: true };
      },
    );
    expect(sent).toHaveLength(0);
    expect(outbox.named("scheduleRetry").length).toBeGreaterThan(0);
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("fails visibly, unsent, when it can never be signed — never admitted unsigned", async () => {
    const sent: unknown[] = [];
    const { outbox, emitted } = await flush(
      [admissionRow()],
      async () => ({ kind: "cannot", reason: "forked" }),
      async op => {
        sent.push(op);
        return { ok: true };
      },
    );
    expect(sent).toHaveLength(0);
    const failed = outbox.named("markFailed");
    expect(failed).toHaveLength(1);
    expect(outbox.named("markParked")).toHaveLength(0);
    const ev = emitted.filter(e => e.topic === "outbox_op_failed");
    expect((ev[0].payload as { code: string }).code).toBe("CHAIN_UNSIGNABLE");
  });

  it("is done, unsent and unfailed, when everyone it admits is a current member already", async () => {
    // Two approvals of one request (two admin devices): the first admitted the
    // newcomer, and the second finds nothing left to sign.
    const info = jest.spyOn(logger, "info");
    const error = jest.spyOn(logger, "error");
    const sent: unknown[] = [];
    const { outbox, emitted, signed } = await flush(
      [approvalRow()],
      async () => ({ kind: "already-recorded" }),
      async op => {
        sent.push(op);
        return { ok: true };
      },
    );
    expect(signed[0]).toEqual(["g1", ["newcomer"]]);
    expect(sent).toHaveLength(0);
    // MUTATION: `already-recorded` handled as `cannot` — CHAIN_UNSIGNABLE, and
    // the admin told nobody was added.
    expect(outbox.named("markFailed")).toHaveLength(0);
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toEqual([]);
    expect(error.mock.calls.map(c => c[0])).not.toContain("outbox.admission_unsignable");
    // Removed with what waits on it (its hand-over), and said by name.
    expect(outbox.named("discardTree").map(c => c.args[0])).toEqual(["ob-approve"]);
    expect(info.mock.calls.find(c => c[0] === "outbox.admission_already_recorded")?.[1]).toEqual({
      outbox_id: "ob-approve",
      op: "join-request.approve",
    });
    info.mockRestore();
    error.mockRestore();
  });

  it("still fails visibly when it admits nobody", async () => {
    const sent: unknown[] = [];
    const { outbox, emitted, signed } = await flush(
      [approvalRow({ requester_user_id: undefined })],
      async () => ({ kind: "already-recorded" }),
      async op => {
        sent.push(op);
        return { ok: true };
      },
    );
    expect(signed).toEqual([]);
    expect(sent).toHaveLength(0);
    expect(outbox.named("discardTree")).toHaveLength(0);
    expect(outbox.named("markFailed")).toHaveLength(1);
    const ev = emitted.filter(e => e.topic === "outbox_op_failed");
    expect((ev[0].payload as { code: string }).code).toBe("CHAIN_UNSIGNABLE");
  });

  it("fails visibly, named, when the gateway refuses its link", async () => {
    // Nobody was added: the gateway wrote neither the link nor the admission.
    const { outbox, emitted } = await flush(
      [admissionRow()],
      async () => ({ kind: "signed", link: LINK }),
      async () => {
        throw new RpcError({
          code: "CHAIN_LINK_REFUSED",
          message: "the group's chain cannot take this link",
          retryable: false,
          details: { reason: "member_key_mismatch" },
        });
      },
    );
    expect(outbox.named("requeueWithPayload")).toHaveLength(0);
    expect(outbox.named("markFailed")).toHaveLength(1);
    const ev = emitted.filter(e => e.topic === "outbox_op_failed");
    expect(ev[0].payload).toMatchObject({
      code: "CHAIN_LINK_REFUSED",
      reason: "member_key_mismatch",
    });
  });

  it("goes without a link into a group that has no chain at all", async () => {
    const sent: Record<string, unknown>[] = [];
    await flush(
      [admissionRow()],
      async () => ({ kind: "unlinked", reason: "no-chain" }),
      async (_op, payload) => {
        sent.push(payload);
        return { ok: true };
      },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].group_state_link).toBeUndefined();
  });

  it("is signed again when its link lost the position, without spending an attempt", async () => {
    const { outbox } = await flush(
      [
        admissionRow({
          group_state_link: LINK,
          [ADMISSION_SIGNING_KEY]: { sign: false, resigns: 0, refusedSeq: null },
        }),
      ],
      async () => ({ kind: "signed", link: { ...LINK, seq: 5 } }),
      async () => {
        throw new RpcError({
          code: "CONFLICT",
          message: "a group state link already holds this position",
          retryable: false,
          details: { reason: CHAIN_POSITION_TAKEN },
        });
      },
    );
    const requeued = outbox.named("requeueWithPayload");
    expect(requeued.length).toBeGreaterThan(0);
    const next = requeued[0].args[1] as Record<string, unknown>;
    expect(next.group_state_link).toBeUndefined();
    expect(next[ADMISSION_SIGNING_KEY]).toEqual({ sign: true, resigns: 1, refusedSeq: 4 });
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("is signed again when its link added a current member, on the head as it stands", async () => {
    let refusedOnce = false;
    const { outbox } = await flush(
      [
        admissionRow({
          group_state_link: LINK,
          [ADMISSION_SIGNING_KEY]: { sign: false, resigns: 0, refusedSeq: null },
        }),
      ],
      async () => ({ kind: "signed", link: LINK }),
      async () => {
        if (refusedOnce) return { ok: true };
        refusedOnce = true;
        throw new RpcError({
          code: "CONFLICT",
          message: "link_adds_current_member",
          retryable: false,
          details: { reason: LINK_ADDS_CURRENT_MEMBER },
        });
      },
    );
    const requeued = outbox.named("requeueWithPayload");
    expect(requeued.length).toBeGreaterThan(0);
    const next = requeued[0].args[1] as Record<string, unknown>;
    expect(next.group_state_link).toBeUndefined();
    // No refused position: the head need not move for the new signature, which
    // leaves the current member out.
    expect(next[ADMISSION_SIGNING_KEY]).toEqual({ sign: true, resigns: 1, refusedSeq: null });
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("is not signed again for a CONFLICT that is not about its link", async () => {
    // An approval of a request nobody is waiting on any more.
    const row = makeRow({
      outbox_id: "ob-approve",
      op: "join-request.approve",
      conversation_id: "g1",
      payload: JSON.stringify({
        conversation_id: "g1",
        requester_user_id: "newcomer",
        group_state_link: LINK,
        [ADMISSION_SIGNING_KEY]: { sign: false, resigns: 0, refusedSeq: null },
      }),
    });
    const { outbox } = await flush(
      [row],
      async () => ({ kind: "signed", link: LINK }),
      async () => {
        throw new RpcError({
          code: "CONFLICT",
          message: "no pending join request to approve",
          retryable: false,
        });
      },
    );
    expect(outbox.named("requeueWithPayload")).toHaveLength(0);
    expect(outbox.named("markFailed")).toHaveLength(1);
  });

  it("is not sent on a head that has not moved past the position refused", async () => {
    const sent: unknown[] = [];
    const { outbox } = await flush(
      [admissionRow({ [ADMISSION_SIGNING_KEY]: { sign: true, resigns: 1, refusedSeq: 4 } })],
      async () => ({ kind: "signed", link: LINK }),
      async op => {
        sent.push(op);
        return { ok: true };
      },
    );
    expect(sent).toHaveLength(0);
    expect(outbox.named("scheduleRetry").length).toBeGreaterThan(0);
  });
});

describe("the payload after a lost position", () => {
  it("drops the lost link and counts the loss", () => {
    const next = afterAdmissionLinkRefused({
      user_ids: ["newcomer"],
      group_state_link: LINK,
      [ADMISSION_SIGNING_KEY]: { sign: false, resigns: 2, refusedSeq: 3 },
    });
    expect(next).toEqual({
      user_ids: ["newcomer"],
      [ADMISSION_SIGNING_KEY]: { sign: true, resigns: 3, refusedSeq: 4 },
    });
  });

  it("keeps the position refused before when the link added a current member", () => {
    const next = afterAdmissionLinkRefused(
      {
        user_ids: ["newcomer", "member"],
        group_state_link: LINK,
        [ADMISSION_SIGNING_KEY]: { sign: false, resigns: 1, refusedSeq: 3 },
      },
      LINK_ADDS_CURRENT_MEMBER,
    );
    expect(next).toEqual({
      user_ids: ["newcomer", "member"],
      [ADMISSION_SIGNING_KEY]: { sign: true, resigns: 2, refusedSeq: 3 },
    });
  });

  it("gives up past the limit, so a member who keeps taking the position cannot hold this device signing", () => {
    expect(
      afterAdmissionLinkRefused({
        group_state_link: LINK,
        [ADMISSION_SIGNING_KEY]: { sign: false, resigns: MAX_ADMISSION_RESIGNS, refusedSeq: 3 },
      }),
    ).toBeNull();
  });

  it("names whom each admission admits", () => {
    expect(admittedUserIds("participant.add", { user_ids: ["a", "b"] })).toEqual(["a", "b"]);
    expect(admittedUserIds("join-request.approve", { requester_user_id: "r" })).toEqual(["r"]);
    expect(admittedUserIds("participant.remove", { target_user_id: "x" })).toEqual([]);
  });
});

describe("a link of ours on its way", () => {
  it("includes an admission carrying its link, for that group only, until it lands", async () => {
    // What the departure drain waits on: a member closing a departure must not
    // race this device's admission for the same position.
    const db = makeTestDb();
    try {
      const outbox = new OutboxRepository(db, "me");
      const { outbox_id } = await outbox.enqueue(db.tx() as never, {
        op: "participant.add",
        idempotency_key: "g1:add:t",
        conversation_id: "g1",
        payload: { conversation_id: "g1", user_ids: ["newcomer"] },
      });
      expect(await outbox.hasOwnChainLinkInFlight("g1")).toBe(true);
      expect(await outbox.hasOwnChainLinkInFlight("g2")).toBe(false);
      await outbox.markSynced(outbox_id);
      expect(await outbox.hasOwnChainLinkInFlight("g1")).toBe(false);
    } finally {
      db.close();
    }
  });
});
