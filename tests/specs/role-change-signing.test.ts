/**
 * A promotion, a demotion and an owner's hand-over carry their own link on the
 * group's chain, signed as the outbox sends them (roleChangeSigning).
 *
 * The role in the chain is the one every member judges acts by; the role in
 * the rows is the one the server gates on. A role op sent without its link
 * would move one and not the other — so it is never sent without it: not
 * signable yet is retried, never signable fails visibly, a lost position is
 * signed again on the head that won, and a locked device holds the row.
 */
import {
  ADMISSION_SIGNING_KEY,
  CHAIN_POSITION_TAKEN,
} from "@/core/use-cases/groupState/admissionSigning";
import {
  roleChangeOf,
  roleChangeSigningRequest,
  roleChangeWantsSigning,
} from "@/core/use-cases/groupState/roleChangeSigning";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { AccountIdentityLockedError } from "@/data/crypto/v2/accountIdentityStore";
import { makeDeps, makeOutbox, makeRow, type Invoke } from "../helpers/outbox";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const LINK = {
  seq: 4,
  link_blob: "blob",
  author_sig: "sig",
  created_at: "2026-10-04T10:00:00.000Z",
};

function roleRow(op: string, over: Record<string, unknown> = {}): OutboxRow {
  return makeRow({
    outbox_id: `ob-${op}`,
    op,
    conversation_id: "g1",
    payload: JSON.stringify({
      conversation_id: "g1",
      admin_user_id: "owner",
      target_user_id: "bob",
      new_owner_user_id: "bob",
      ...roleChangeSigningRequest(),
      ...over,
    }),
  });
}

async function flush(rows: OutboxRow[], sign: () => Promise<unknown>, invoke: Invoke) {
  const outbox = makeOutbox(rows);
  const { deps } = makeDeps(outbox, invoke);
  const signed: unknown[][] = [];
  const flusher = OutboxFlusher.create(
    {
      ...deps,
      signRoleChange: async (...args: unknown[]) => {
        signed.push(args);
        return sign();
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  await flusher.start();
  await sleep(30);
  await flusher.stop();
  return { outbox, signed };
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("what a role op asks to have signed", () => {
  it("names the move its payload makes", () => {
    expect(roleChangeOf("participant.promote", { target_user_id: "bob" })).toEqual({
      kind: "set-role",
      userId: "bob",
      role: "ADMIN",
    });
    expect(roleChangeOf("participant.demote", { target_user_id: "bob" })).toEqual({
      kind: "set-role",
      userId: "bob",
      role: "MEMBER",
    });
    expect(roleChangeOf("conversation.transfer-owner", { new_owner_user_id: "bob" })).toEqual({
      kind: "hand-over",
      to: "bob",
    });
    expect(roleChangeOf("participant.promote", {})).toBeNull();
  });

  it("is signed even for a row queued before role changes carried links", () => {
    // MUTATION: a request-less row sent as it is — the server refuses it without its link.
    expect(roleChangeWantsSigning({ conversation_id: "g1" })).toBe(true);
    expect(roleChangeWantsSigning({ group_state_link: LINK })).toBe(false);
  });
});

describe.each(["participant.promote", "participant.demote", "conversation.transfer-owner"])(
  "%s as the outbox sends it",
  op => {
    it("is signed at send and carries the link — never the request", async () => {
      const sent: Record<string, unknown>[] = [];
      const { signed } = await flush(
        [roleRow(op)],
        async () => ({ kind: "signed", link: LINK }),
        async (_op, payload) => {
          sent.push(payload);
          return { ok: true };
        },
      );
      expect(signed[0]?.[0]).toBe("g1");
      expect(sent[0].group_state_link).toEqual(LINK);
      expect(sent[0][ADMISSION_SIGNING_KEY]).toBeUndefined();
    });

    it("is never sent when signing returned nothing it can carry", async () => {
      // MUTATION: the op sent when signing returned nothing — the rows move and the chain does not.
      const sent: unknown[] = [];
      const { outbox } = await flush(
        [roleRow(op)],
        async () => ({ kind: "cannot", reason: "change-not-allowed" }),
        async o => {
          sent.push(o);
          return { ok: true };
        },
      );
      expect(sent).toHaveLength(0);
      expect(outbox.named("markFailed")).toHaveLength(1);
    });

    it("waits, unsent, while it cannot be signed yet", async () => {
      const sent: unknown[] = [];
      const { outbox } = await flush(
        [roleRow(op)],
        async () => ({ kind: "retry", reason: "identity-unavailable" }),
        async o => {
          sent.push(o);
          return { ok: true };
        },
      );
      expect(sent).toHaveLength(0);
      expect(outbox.named("scheduleRetry").length).toBeGreaterThan(0);
      expect(outbox.named("markFailed")).toHaveLength(0);
    });

    it("holds the row on a locked device, unsent and unfailed", async () => {
      const sent: unknown[] = [];
      const { outbox } = await flush(
        [roleRow(op)],
        async () => {
          throw new AccountIdentityLockedError();
        },
        async o => {
          sent.push(o);
          return { ok: true };
        },
      );
      expect(sent).toHaveLength(0);
      expect(outbox.named("markFailed")).toHaveLength(0);
    });

    it("is signed again when its link lost its position", async () => {
      const sent: Record<string, unknown>[] = [];
      let signs = 0;
      const { outbox } = await flush(
        [roleRow(op)],
        async () => {
          signs++;
          return { kind: "signed", link: { ...LINK, seq: 3 + signs } };
        },
        async (_o, payload) => {
          sent.push(payload);
          if (sent.length === 1) {
            throw new RpcError({
              code: "CONFLICT",
              message: "taken",
              retryable: false,
              details: { reason: CHAIN_POSITION_TAKEN },
            });
          }
          return { ok: true };
        },
      );
      expect(outbox.named("requeueWithPayload")).toHaveLength(1);
      const next = outbox.named("requeueWithPayload")[0].args[1] as Record<string, unknown>;
      expect("group_state_link" in next).toBe(false);
      expect((next[ADMISSION_SIGNING_KEY] as { sign: boolean }).sign).toBe(true);
    });
  },
);

describe("a role row queued before role changes carried links", () => {
  it("is signed as it is sent, and carries the link", async () => {
    // MUTATION: a row with no signing request sent as it is — the server refuses
    // it for good, and the role the owner set is rolled back.
    const row = makeRow({
      outbox_id: "ob-old",
      op: "participant.promote",
      conversation_id: "g1",
      payload: JSON.stringify({ conversation_id: "g1", target_user_id: "bob" }),
    });
    const sent: Record<string, unknown>[] = [];
    const { signed } = await flush(
      [row],
      async () => ({ kind: "signed", link: LINK }),
      async (_op, payload) => {
        sent.push(payload);
        return { ok: true };
      },
    );
    expect(signed).toHaveLength(1);
    expect(sent[0].group_state_link).toEqual(LINK);
  });
});

describe("a role the chain holds already", () => {
  it("settles the row as done, and leaves what waits on it standing", async () => {
    // MUTATION: the admission's discardTree — a transfer behind its promotion is thrown away with it.
    const { outbox } = await flush(
      [roleRow("participant.promote")],
      async () => ({ kind: "already-recorded" }),
      async () => ({ ok: true }),
    );
    expect(outbox.named("markSynced")).toHaveLength(1);
    expect(outbox.named("discardTree")).toHaveLength(0);
  });
});
