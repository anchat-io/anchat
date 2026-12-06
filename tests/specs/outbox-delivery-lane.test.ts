/**
 * The account's deliveries with no conversation go beside its awaited writes,
 * not behind them.
 *
 * A friend QR took 15-20 s on the scanner. The phone that showed the code
 * accepted at once, but its door hand-over (and the accept behind it) sat in
 * the GLOBAL lane behind two record puts, a door revoke and the presence flags,
 * each awaited for its round trip (~1 s on devnet): 4.5 s before the hand-over
 * was even started. A delivery row is only started by the pass; what orders it
 * is its order key and parent link, which hold in any lane.
 *
 * The REAL flusher; the outbox and the transport are scripted.
 */
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 1_000) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

let flusher: OutboxFlusher | null = null;
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
});

it("starts a delivery while an awaited write ahead of it is still on the wire", async () => {
  const revoke = makeRow({
    outbox_id: "ob-revoke",
    op: "door.revoke",
    idempotency_key: "k-revoke",
    conversation_id: null,
    payload: JSON.stringify({ door_ids: ["d1"] }),
  });
  const accept = makeRow({
    outbox_id: "ob-accept",
    op: "dm.accept",
    idempotency_key: "k-accept",
    conversation_id: null,
    payload: JSON.stringify({ peer_user_id: "bob" }),
  });
  const outbox = makeOutbox([revoke, accept]);

  // The awaited write's round trip does not end until the test says so.
  let answer: (() => void) | null = null;
  const invoked: string[] = [];
  const { deps } = makeDeps(outbox, async op => {
    invoked.push(op);
    await new Promise<void>(resolve => (answer = resolve));
    return {};
  });
  const started: string[] = [];
  flusher = OutboxFlusher.create(
    {
      ...deps,
      deliveries: {
        run: async (row: { outbox_id: string }) => {
          started.push(row.outbox_id);
        },
        stop: async () => {},
      },
    } as never,
    { kickDebounceMs: 1 },
  );
  await flusher.start();

  await until(() => invoked.length > 0 && started.length > 0);
  // MUTATION: the delivery in the GLOBAL lane — it starts only after the revoke's answer.
  expect(invoked).toEqual(["door.revoke"]);
  expect(started).toEqual(["ob-accept"]);
  expect(answer).not.toBeNull();
  answer!();
});
