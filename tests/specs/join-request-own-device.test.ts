/**
 * The "new device wants to join" alert never offers a device its
 * own request.
 *
 * Seen on phones: the joining phone, admitted a few seconds before
 * its own `device.join_answered` event reached it, was a member whose own
 * request was still `pending` in the local table: the alert asked it to review
 * itself, for ~7 s, then closed. The exclusion is ONE read of the repository —
 * every list of requests to answer goes through it — on REAL SQLite.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { reconcileJoinRequests } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const USER = "11111111-1111-4111-8111-111111111111";
const THIS_DEVICE = "ios-this";
const OTHER_DEVICE = "android-other";
const ASKED = "2026-10-28T20:21:32.000Z";
const NOW = Date.parse(ASKED) + 60_000;
const WINDOW_MS = 10 * 60 * 1000;

let db: TestDb;
let repo: AccountJoinRequestRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new AccountJoinRequestRepository(db);
});
afterEach(() => db.close());

const heard = (device: string, createdAt = ASKED) => ({
  user_id: USER,
  device_id: device,
  display_name: "Phone",
  platform: "ios",
  expires_at_ms: Date.parse(createdAt) + WINDOW_MS,
  created_at: createdAt,
});

describe("the list of requests to answer", () => {
  it("is empty when the only pending request is this device's own", async () => {
    // The device's own `device.join_requested` event, applied like any other.
    await repo.upsertRequested(heard(THIS_DEVICE), false, db.tx() as never);

    // MUTATION: dropping `device_id != ?` from the read lists the request again.
    expect(await repo.listPendingFromOtherDevices(USER, THIS_DEVICE, NOW)).toEqual([]);
  });

  it("shows another device's request, and only that one, next to this device's own", async () => {
    await repo.upsertRequested(heard(THIS_DEVICE), false, db.tx() as never);
    await repo.upsertRequested(heard(OTHER_DEVICE), false, db.tx() as never);

    const rows = await repo.listPendingFromOtherDevices(USER, THIS_DEVICE, NOW);

    expect(rows.map(r => r.device_id)).toEqual([OTHER_DEVICE]);
  });

  it("still leaves out answered and lapsed requests of other devices", async () => {
    await repo.upsertRequested(heard("a"), false, db.tx() as never);
    await repo.upsertRequested(heard("b"), false, db.tx() as never);
    await repo.setStatus(USER, "b", "approved", ASKED, db.tx() as never);

    const lapsed = NOW + WINDOW_MS;

    expect(await repo.listPendingFromOtherDevices(USER, THIS_DEVICE, NOW)).toHaveLength(1);
    expect(await repo.listPendingFromOtherDevices(USER, THIS_DEVICE, lapsed)).toEqual([]);
  });

  it("is the account's own: another account's request is not listed", async () => {
    await repo.upsertRequested(
      { ...heard(OTHER_DEVICE), user_id: "22222222-2222-4222-8222-222222222222" },
      false,
      db.tx() as never,
    );

    expect(await repo.listPendingFromOtherDevices(USER, THIS_DEVICE, NOW)).toEqual([]);
  });
});

describe("the reconcile against the server's list", () => {
  it("does not bring this device's own request onto the alert, whoever the server lists", async () => {
    // A request this device sent and never saw answered (a recovery listed it
    // instead) can still be open on the server. The local table mirrors the
    // server; the read decides what this device may answer.
    const wire = (device: string) => ({
      device_id: device,
      credential: "Y3JlZA==",
      request_sig: "c2ln",
      platform: "ios",
      display_name: "Phone",
      commit: "Y29tbWl0",
      nonce_a: null,
      nonce_d: null,
      status: "pending" as const,
      created_at: ASKED,
      expires_at_ms: Date.parse(ASKED) + WINDOW_MS,
    });
    const rpc = {
      invoke: jest.fn().mockResolvedValue({
        requests: [wire(THIS_DEVICE), wire(OTHER_DEVICE)],
        answered: [],
      }),
    };

    await reconcileJoinRequests(
      { userId: USER, nowIso: ASKED },
      {
        db: db as never,
        rpc: rpc as never,
        joinRequests: repo,
        outbox: { unsettledOrParkedPayloads: async () => [] } as never,
      },
    );

    const rows = await repo.listPendingFromOtherDevices(USER, THIS_DEVICE, NOW);
    expect(rows.map(r => r.device_id)).toEqual([OTHER_DEVICE]);
  });
});

describe("every consumer reads through the one exclusion", () => {
  const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

  it("the repository has no read of pending requests that does not name this device", () => {
    const source = read("src/data/repositories/AccountJoinRequestRepository.ts");
    // MUTATION: re-adding an unfiltered `listPending` is a second place.
    expect(source).not.toMatch(/async listPending\(/);
  });

  it("the alert's hook lists through it, with this device's own id", () => {
    const hook = read("src/presentation/hooks/useJoinRequests.ts");
    expect(hook).toContain("listPendingFromOtherDevices(");
    expect(hook).toContain("readDeviceInstallId(infra.devicePrekeySecretRepo)");
  });
});
