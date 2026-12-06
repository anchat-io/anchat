/**
 * An admission's way from the tap to its key hand-over, as the outbox sends it.
 *
 * `approve_to_sealed` read 5110 ms against a hand-over whose
 * own work was 602 ms, and no line said where the rest went. The hand-over was
 * not held by the outbox (it starts when its parent is SYNCED); the time was the
 * approval's own send — the head read and signing, the approval's round trip —
 * and then the hand-over's chain read, which happened only because the local
 * chain lacked the admission's own link.
 *
 * RULE FOR THIS FILE: every case traces to that round: the link kept at the ack,
 * and `admission.handover_timing` naming each step, null for a step not seen.
 */
import { admissionSigningRequest } from "@/core/use-cases/groupState/admissionSigning";
import { ARCHIVE_HANDOVER_OP, HANDOVER_KEY } from "@/core/use-cases/archive/handOverArchiveKey";
import { logger } from "@/infrastructure/logger";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { AdmissionHandOverTiming } from "@/infrastructure/sync/admissionHandOverTiming";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { makeDeps, makeOutbox, makeRow, type Invoke } from "../helpers/outbox";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const LINK = {
  seq: 4,
  link_blob: "blob",
  author_sig: "sig",
  created_at: "2026-11-27T10:00:00.000Z",
};
const TIMING = { head_fetch_ms: 7, peer_trust_ms: 3, peer_trust_fetches: 1 };

function approvalRow(): OutboxRow {
  return makeRow({
    outbox_id: "ob-approve",
    op: "join-request.approve",
    conversation_id: "g1",
    idempotency_key: "idem-approve",
    payload: JSON.stringify({
      conversation_id: "g1",
      requester_user_id: "newcomer",
      participant_id: "p1",
      approved_at: "2026-11-27T10:00:00.000Z",
      ...admissionSigningRequest(),
    }),
  });
}

function handOverRow(tapMs: number): OutboxRow {
  return makeRow({
    outbox_id: "ob-handover",
    op: ARCHIVE_HANDOVER_OP,
    conversation_id: "g1",
    idempotency_key: "handover:g1:ob-approve",
    parent_outbox_id: "ob-approve",
    payload: JSON.stringify({
      conversation_id: "g1",
      [HANDOVER_KEY]: {
        user_ids: ["newcomer"],
        group_id: "g1",
        admission: { started_ms: tapMs, queued_after_ms: 14, rows: 1 },
      },
    }),
  });
}

async function flush(
  rows: OutboxRow[],
  invoke: Invoke,
  recordOwnAdmissionLink: (conversationId: string, link: unknown, ack: unknown) => Promise<unknown>,
) {
  const outbox = makeOutbox(rows);
  // SYNCED as the table would hold it, so a child sees its parent settled.
  const markSynced = outbox.markSynced;
  outbox.markSynced = (...args: unknown[]) => {
    const row = rows.find(r => r.outbox_id === args[0]);
    if (row) row.status = "SYNCED";
    return markSynced(...args);
  };
  const { deps } = makeDeps(outbox, invoke);
  const recorded: unknown[][] = [];
  const flusher = OutboxFlusher.create(
    {
      ...deps,
      signAdmission: async () => ({ kind: "signed", link: LINK, timing: TIMING }),
      recordOwnAdmissionLink: async (...args: [string, unknown, unknown]) => {
        recorded.push(args);
        return recordOwnAdmissionLink(...args);
      },
      prepareArchiveHandOver: async () => ({
        kind: "send",
        wire: { conversation_id: "g1", key_id: "k1", entries: [] },
      }),
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  await flusher.start();
  await sleep(40);
  await flusher.stop();
  return { outbox, recorded };
}

let info: jest.SpyInstance;
let warn: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(logger, "info").mockImplementation(() => {});
  warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const linesNamed = (spy: jest.SpyInstance, name: string) =>
  spy.mock.calls.filter(c => c[0] === name).map(c => c[1] as Record<string, unknown>);

describe("an acknowledged admission's link", () => {
  it("is handed to be kept as the local head, with the group and the link it carried", async () => {
    const { recorded, outbox } = await flush(
      [approvalRow()],
      async () => ({ ok: true }),
      async () => ({ kind: "stored", seq: 4 }),
    );
    // With the answer, which names the link the server holds.
    expect(recorded).toEqual([["g1", LINK, { ok: true }]]);
    expect(outbox.named("markSynced").map(c => c.args[0])).toEqual(["ob-approve"]);
  });

  it("is not kept when the admission was refused: the server holds no such link", async () => {
    const { recorded } = await flush(
      [approvalRow()],
      async () => {
        throw new RpcError({ code: "CONFLICT", message: "not pending", retryable: false });
      },
      async () => ({ kind: "stored", seq: 4 }),
    );
    expect(recorded).toEqual([]);
  });

  it("not kept for a failure is said by name, and the admission stays acknowledged", async () => {
    const { outbox } = await flush(
      [approvalRow()],
      async () => ({ ok: true }),
      async () => {
        throw new Error("disk full");
      },
    );
    expect(outbox.named("markSynced").map(c => c.args[0])).toEqual(["ob-approve"]);
    expect(linesNamed(warn, "admission.own_link_not_kept")[0]).toMatchObject({
      op: "join-request.approve",
      reason: "failed",
    });
  });
});

describe("admission.handover_timing", () => {
  it("names every step from the tap to the hand-over acknowledged", async () => {
    const tap = Date.now() - 50;
    await flush(
      [approvalRow(), handOverRow(tap)],
      async () => ({ ok: true }),
      async () => ({ kind: "stored", seq: 4 }),
    );
    const lines = linesNamed(info, "admission.handover_timing");
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line).toMatchObject({
      conversationId: "g1",
      sign_head_fetch_ms: 7,
      sign_peer_trust_ms: 3,
      sign_peer_trust_fetches: 1,
      own_link: "stored",
      approve_sends: 1,
    });
    for (const field of [
      "tap_to_sign_ms",
      "sign_ms",
      "approve_rpc_ms",
      "ack_to_handover_ms",
      "handover_prepare_ms",
      "handover_rpc_ms",
      "approve_to_delivered_ms",
    ]) {
      expect(typeof line[field]).toBe("number");
    }
    expect(line.tap_to_sign_ms as number).toBeGreaterThanOrEqual(50);
    expect(line.approve_to_delivered_ms as number).toBeGreaterThanOrEqual(50);
  });
});

describe("the clock itself", () => {
  it("reads null, never 0, for a step it did not see", () => {
    let now = 1000;
    const clock = new AdmissionHandOverTiming(() => now);
    clock.signed("a", { startedAt: 900 });
    now = 1200;
    // Never acknowledged in this process (a restart between the steps).
    clock.handOverStarted("h", "a", null);
    now = 1300;
    clock.handOverAcked({ outboxId: "h", conversationId: "g1" });
    const line = linesNamed(info, "admission.handover_timing")[0];
    expect(line).toMatchObject({
      sign_ms: 100,
      sign_head_fetch_ms: null,
      approve_rpc_ms: null,
      ack_to_handover_ms: null,
      own_link: null,
      handover_prepare_ms: null,
      handover_rpc_ms: null,
      tap_to_sign_ms: null,
      approve_to_delivered_ms: null,
    });
  });

  it("times the approval's round trip from its last attempt, never across a failure", () => {
    let now = 1000;
    const clock = new AdmissionHandOverTiming(() => now);
    clock.signed("a", { startedAt: 990 });
    // The first send failed in transport; the backoff passed; sent again.
    now = 9000;
    clock.resent("a");
    now = 9120;
    clock.acked("a", "stored");
    clock.handOverStarted("h", "a", 900);
    clock.handOverAcked({ outboxId: "h", conversationId: "g1" });
    expect(linesNamed(info, "admission.handover_timing")[0]).toMatchObject({
      approve_rpc_ms: 120,
      approve_sends: 2,
    });
  });

  it("logs nothing for a hand-over whose admission it never saw sent", () => {
    const clock = new AdmissionHandOverTiming();
    clock.handOverStarted("h", "not-seen", 1);
    clock.handOverAcked({ outboxId: "h", conversationId: "g1" });
    expect(linesNamed(info, "admission.handover_timing")).toEqual([]);
  });
});
