/**
 * The history read asks the server only once the server counts the account a
 * member.
 *
 * Seen on a phone: accepting a DM request opened the chat at once,
 * while the accept was still in the outbox, and `messages.history` was answered
 * "not a participant"; a public group's join requester asked before the
 * approval. The hook used to ask, take the refusal, and retry against a budget.
 * It now asks the one gate (`senderKeyReconcileGate`, the same the sender-key
 * reconcile reads) first, and waits for the event that stamps the participant
 * row: `participants_changed` re-arms the probe.
 *
 * The REAL `useMessages` (react-dom/client with a stub container) over real
 * SQLite and the REAL participant repository; the rest of the infra is a fake
 * that records the history requests. The change emitter is the fixture's own, so
 * the repository's `participants_changed` is what the hook hears.
 */
import * as React from "react";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  ConversationParticipantRepository,
  type ParticipantSyncInput,
} from "@/data/repositories/ParticipantRoomRepositories";
import { logger } from "@/infrastructure/logger";

const mockInfra: { current: any } = { current: null };
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    if (!mockInfra.current) throw new Error("no infra");
    return mockInfra.current;
  },
}));
jest.mock("@/features/chats/hooks/useGroupRooms", () => ({
  clearGroupRoomsCache: () => undefined,
}));
jest.mock("@/shared/attachmentCache", () => ({}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  historyDeviceId: async () => "device-1",
}));

import { useMessages } from "@/presentation/hooks/useMessages";
import { MessageRangeRepository } from "@/data/repositories/messageRanges";
import { MessageRepository } from "@/data/repositories/MessageRepository";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

const CONV = "c1";
const ME = "me";

let f: LocalDbFixture;
let participants: ConversationParticipantRepository;
let root: { render(el: React.ReactElement): void; unmount(): void };
let history: jest.Mock;
let view: ReturnType<typeof useMessages>;
let info: jest.SpyInstance;
/** The conversation the hook reads: a group's history is the server's, a DM's is not. */
let convType: "DIRECT" | "GROUP";
let seqDomain: "server" | "author";

function Probe(props: { conversationId: string }): null {
  view = useMessages({ conversationId: props.conversationId, userId: ME });
  return null;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r));
  });
}

async function open(): Promise<void> {
  await act(async () => {
    root.render(React.createElement(Probe, { conversationId: CONV }));
  });
  await settle();
}

const wire = (
  over: Partial<ParticipantSyncInput> & { server_seq: number },
): ParticipantSyncInput => ({
  participant_id: `${CONV}:${ME}`,
  conversation_id: CONV,
  user_id: ME,
  role: "MEMBER",
  acceptance_status: "PENDING",
  joined_at: "t0",
  left_at: null,
  invited_by: "alice",
  requested_by: null,
  last_read_at: null,
  last_read_message_id: null,
  last_read_seq: null,
  join_seq: null,
  last_seen_reaction_at: null,
  last_seen_mention_at: null,
  ghost_trail_exempt: 0,
  ...over,
});

/** A synced membership event, applied the way the SyncEngine applies it. */
async function event(over: Partial<ParticipantSyncInput> & { server_seq: number }): Promise<void> {
  await act(async () => {
    await f.db.runInTransaction(tx => participants.upsertFromSync(wire(over), tx));
  });
  await settle();
}

/** The recipient taps accept. */
async function tap(): Promise<void> {
  await act(async () => {
    await f.db.runInTransaction(tx =>
      participants.updateAcceptanceLocal(`${CONV}:${ME}`, "ACCEPTED", "t-tap", tx),
    );
  });
  await settle();
}

const waitLines = () =>
  info.mock.calls.filter(([name]) => name === "messages.history.waits_for_server_acceptance");

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  convType = "GROUP";
  seqDomain = "server";
  f = await makeLocalDb();
  participants = new ConversationParticipantRepository(f.db as never);
  history = jest.fn(async (op: string) => {
    if (op !== "messages.history") throw new Error(`unexpected rpc ${op}`);
    return { messages: [], from_seq: 0, to_seq: 0 };
  });
  mockInfra.current = {
    db: f.db,
    outboxRepo: { creationUnsettled: async () => false },
    conversationRepo: {
      findById: async () => ({
        conversation_id: "c1",
        conversation_type: convType,
        seq_domain: seqDomain,
      }),
    },
    messageRepo: new MessageRepository(f.db as never),
    messageRangeRepo: new MessageRangeRepository(f.db as never),
    emitter: f.emitter,
    rpc: { invoke: history },
    devicePrekeySecretRepo: {},
  };
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  mockInfra.current = null;
  jest.restoreAllMocks();
  await f.close();
});

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("accepting an invitation", () => {
  it("asks nothing at the tap, says why once, and asks when the acceptance event lands", async () => {
    await event({ server_seq: 4 }); // the invitation: PENDING, already stamped
    await open();
    expect(history).not.toHaveBeenCalled();
    expect(view.hasMore).toBe(true);

    // Another event on the invitation (a newer PENDING copy) re-arms the probe:
    // it waits again for the same reason and does not say so again.
    await event({ server_seq: 5 });
    expect(history).not.toHaveBeenCalled();
    expect(waitLines()).toHaveLength(1);

    await tap(); // ACCEPTED here, the op still in the outbox
    // MUTATION: the announcement is not deduplicated — the line comes at every
    // re-arm. MUTATION: the gate reads acceptance_status only — the tap sends
    // messages.history and the server answers "not a participant".
    expect(history).not.toHaveBeenCalled();

    await event({ server_seq: 9, acceptance_status: "ACCEPTED" }); // message-request.accepted
    expect(history).toHaveBeenCalledTimes(1);
    expect(history.mock.calls[0][0]).toBe("messages.history");
    expect(view.hasMore).toBe(false);

    // Logged once by name per reason, with the state the gate saw: the invitation
    // (not accepted) and then the tap (unconfirmed) are two different waits.
    const lines = waitLines();
    expect(lines.map(([, fields]) => fields.why)).toEqual([
      "not_accepted",
      "acceptance_unconfirmed",
    ]);
    expect(lines[1][1]).toMatchObject({
      conversationId: CONV,
      acceptanceStatus: "ACCEPTED",
      acceptedSeq: null,
      serverSeq: 5,
      kind: "scroll_back",
    });
  });

  it("a wait is not a failure: no history_failed, no latch left behind", async () => {
    await event({ server_seq: 4 });
    await tap();
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    await open();
    expect(warn.mock.calls.filter(([name]) => name === "messages.history_failed")).toEqual([]);
    await event({ server_seq: 9, acceptance_status: "ACCEPTED" });
    expect(history).toHaveBeenCalledTimes(1);
  });
});

describe("a public group's join requester", () => {
  it("asks nothing before the approval, at any step of the request", async () => {
    await open(); // no participant row: the request is only in the outbox
    expect(history).not.toHaveBeenCalled();

    await event({ server_seq: 5, requested_by: ME, invited_by: null }); // join-request.created, PENDING
    expect(history).not.toHaveBeenCalled();

    await event({
      server_seq: 8,
      acceptance_status: "ACCEPTED",
      requested_by: ME,
      invited_by: null,
    }); // approved-self
    expect(history).toHaveBeenCalledTimes(1);
    expect(waitLines().map(([, fields]) => fields.why)).toEqual([
      "no_participant_row",
      "not_accepted",
    ]);
  });
});

describe("a confirmed member", () => {
  it("asks at once, and says nothing about waiting", async () => {
    await event({ server_seq: 3, acceptance_status: "ACCEPTED" });
    await open();
    expect(history).toHaveBeenCalledTimes(1);
    expect(waitLines()).toEqual([]);
  });

  it("who later left asks no more", async () => {
    await event({ server_seq: 3, acceptance_status: "ACCEPTED" });
    await event({ server_seq: 7, acceptance_status: "ACCEPTED", left_at: "t-left" });
    await open();
    expect(history).not.toHaveBeenCalled();
    expect(waitLines()[0][1]).toMatchObject({ why: "left" });
  });
});

describe("a DM's history is on no server", () => {
  it("never asks for a page, nor tries to: the window ends at the start of what it holds", async () => {
    convType = "DIRECT";
    seqDomain = "author";
    await event({ server_seq: 3, acceptance_status: "ACCEPTED" });
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    await open();
    // MUTATION: the fill without its domain check — a DM asks messages.history.
    expect(history).not.toHaveBeenCalled();
    // MUTATION: an empty DM's older edge a "gap" again — a fill is tried, refused
    // by name, and the chat draws a loading row that never ends (seen on a phone).
    expect(warn.mock.calls.filter(([name]) => name === "messages.history_not_on_server")).toEqual(
      [],
    );
    expect(warn.mock.calls.filter(([name]) => name === "messages.history_failed")).toEqual([]);
  });

  it("answers a jump to a message it does not hold as missing, without asking", async () => {
    convType = "DIRECT";
    seqDomain = "author";
    await event({ server_seq: 3, acceptance_status: "ACCEPTED" });
    await open();
    let outcome: string | null = null;
    await act(async () => {
      outcome = await view.showAroundMessage("m-old");
    });
    expect(history).not.toHaveBeenCalled();
    expect(outcome).toBe("missing");
  });
});

describe("a jump to a message", () => {
  it("is not sent to the server before the membership is confirmed, and says why", async () => {
    await event({ server_seq: 4 });
    await tap();
    await open();
    let outcome: string | null = null;
    await act(async () => {
      outcome = await view.showAroundMessage("m-old");
    });
    expect(history).not.toHaveBeenCalled();
    // Not "missing": the message may well exist — it could not be asked for.
    expect(outcome).toBe("failed");
    expect(waitLines().some(([, fields]) => fields.kind === "around")).toBe(true);
  });
});
