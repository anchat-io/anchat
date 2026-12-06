/**
 * A request this device answered (`approving` / `denying`) moved
 * only on its outbox row's refusal or the server's `device.join_answered`. With
 * the row landed and the event missed (the events log is a 7-day ring), or the
 * row gone, nothing ever moved it: the card stayed answered-and-waiting for
 * good. The reconcile now settles such a row from the server's list — and
 * leaves alone an answer still on its way. Real SQLite, a real outbox.
 */
import { reconcileJoinRequests } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const USER = "11111111-1111-4111-8111-111111111111";
const ASKED = "2026-10-28T20:21:32.000Z";
const LATER = "2026-10-28T20:30:00.000Z";

let db: TestDb;
let repo: AccountJoinRequestRepository;
let outbox: OutboxRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new AccountJoinRequestRepository(db);
  outbox = new OutboxRepository(db as never, USER);
});
afterEach(() => db.close());

async function answered(device: string, status: "approving" | "denying") {
  await repo.upsertRequested(
    {
      user_id: USER,
      device_id: device,
      display_name: "Phone",
      platform: "ios",
      expires_at_ms: Date.parse(ASKED) + 600_000,
      created_at: ASKED,
    },
    false,
    db.tx() as never,
  );
  await repo.setStatus(USER, device, status, ASKED, db.tx() as never);
}

const wire = (device: string, status: "pending" | "approved" | "denied" | "expired") => ({
  device_id: device,
  credential: "Y3JlZA==",
  request_sig: "c2ln",
  platform: "ios",
  display_name: "Phone",
  commit: "Y29tbWl0",
  nonce_a: null,
  nonce_d: null,
  status,
  created_at: ASKED,
  expires_at_ms: Date.parse(ASKED) + 600_000,
});

// The server's list: open requests in `requests`, what ended requests became in `answered`
// (device-join-list — it never served an answered row among the open ones).
const reconcile = (
  list: ReturnType<typeof wire>[],
  answeredList: Array<{ device_id: string; status: string }> = [],
) =>
  reconcileJoinRequests(
    { userId: USER, nowIso: LATER },
    {
      db: db as never,
      rpc: { invoke: async () => ({ requests: list, answered: answeredList }) } as never,
      joinRequests: repo,
      outbox,
    },
  );

const statusOf = async (device: string) => (await repo.find(USER, device))?.status;

describe("an answer with no row left to send it takes the server's word", () => {
  it("approved, denied, expired, or absent from the list", async () => {
    await answered("a", "approving");
    await answered("b", "denying");
    await answered("c", "approving");
    await answered("d", "denying");
    await reconcile(
      [],
      [
        { device_id: "a", status: "approved" },
        { device_id: "b", status: "denied" },
        { device_id: "c", status: "expired" },
      ],
    );
    // MUTATION: the healer removed — every one stays approving/denying for good.
    // MUTATION: `answered` not read — a landed approve reads "expired".
    expect(await statusOf("a")).toBe("approved");
    expect(await statusOf("b")).toBe("denied");
    expect(await statusOf("c")).toBe("expired");
    expect(await statusOf("d")).toBe("expired");
  });

  it("still pending on the server: put back to be answered", async () => {
    await answered("a", "denying");
    await reconcile([wire("a", "pending")]);
    expect(await statusOf("a")).toBe("pending");
  });
});

describe("an answer still on its way is its row's", () => {
  it("is not put back to pending by the server's list", async () => {
    await answered("a", "denying");
    await answered("b", "approving");
    await db.runInTransaction(async tx => {
      await outbox.enqueue(
        tx as never,
        {
          op: "device.deny",
          idempotency_key: "deny-a",
          payload: { device_id: "a" },
        } as never,
      );
      await outbox.enqueue(
        tx as never,
        {
          op: "device.approve",
          idempotency_key: "approve-b",
          payload: { device_id: "b" },
        } as never,
      );
    });
    await reconcile([wire("a", "pending"), wire("b", "pending")]);
    // MUTATION: the outbox check dropped — the card just answered comes back.
    expect(await statusOf("a")).toBe("denying");
    expect(await statusOf("b")).toBe("approving");
  });
});
