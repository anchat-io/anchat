/**
 * A friend made by QR is never a REQUEST, on either phone (`main` showed no request anywhere: "You are now friends" on both phones,
 * nothing on the Requests page).
 *
 *   showing phone  the scan's `dm.request` is accepted in the commit that applies
 *                  it, so it lays no PENDING row: the Requests list, and the
 *                  notification a pull owes for a request (`owedNotifications`),
 *                  both read PENDING and find nothing;
 *   scanning phone its `requested_out` waits for the accept's round trip; the
 *                  record names the code it scanned (`scanned_qr`) and the Sent
 *                  list leaves it out (`scannedRequests`). An ordinary request
 *                  carries no such name and stays listed.
 *
 * The wake itself is NOT silent: `tellOf("dm.request")` is REQUEST and so urgent
 * (the showing phone must be woken to accept) — see deposit-tell.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { requestByFriendQr } from "@/core/use-cases/friends/friendQr";
import { requestDm } from "@/core/use-cases/dm/requestDm";
import {
  notificationMark,
  owedNotifications,
} from "@/infrastructure/delivery/depositNotifications";
import { contactState, deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let A: Party;
let B: Party;

beforeEach(async () => {
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

async function scan(): Promise<{ conversationId: string }> {
  const qr = await B.doors.mintQrDoor();
  return requestByFriendQr(
    {
      userId: B.userId,
      deviceId: B.deviceId,
      door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
      secret: qr.secret,
      fingerprint: "A".repeat(40),
    },
    A.deps,
    null,
  );
}

describe("the phone that showed the code", () => {
  it("is owed no notification and holds no pending request after the scan's request lands", async () => {
    const { conversationId } = await scan();
    const mark = await notificationMark(B.db);
    await deliver(A, B);
    const to = await notificationMark(B.db);
    // MUTATION: the QR request laid as an ordinary request (no auto-accept) —
    // the showing phone posts "wants to message you" for a friend it just made.
    expect(await owedNotifications(B.db, B.userId, mark, to)).toEqual([]);
    const pending = await B.db.getAll(
      `SELECT 1 FROM conversation_participants WHERE conversation_id = ? AND acceptance_status = 'PENDING'`,
      [conversationId],
    );
    expect(pending).toEqual([]);
  });

  it("an ordinary request IS owed, so the check above can fail", async () => {
    const mark = await notificationMark(B.db);
    const qr = await B.doors.mintQrDoor();
    // A scan whose secret this device does not hold: an ordinary request.
    await requestByFriendQr(
      {
        userId: B.userId,
        deviceId: B.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: "0".repeat(32),
        fingerprint: "A".repeat(40),
      },
      A.deps,
      null,
    );
    await deliver(A, B);
    const owed = await owedNotifications(B.db, B.userId, mark, await notificationMark(B.db));
    expect(owed.map(o => o.kind)).toEqual(["request"]);
  });
});

describe("the phone that scanned", () => {
  it("names the scanned code on the request and lists it as no sent request until it is accepted", async () => {
    const { conversationId } = await scan();
    // MUTATION: `scanned_qr` not written — the Sent requests page shows "Request sent" for the scan.
    expect(await A.doors.scannedRequests()).toEqual(new Set([conversationId]));
    await deliver(A, B);
    await deliver(B, A);
    // Active: a friend, and no longer a request of any kind.
    expect((await A.doors.scannedRequests()).size).toBe(0);
  });

  it("an ordinary request is not a scan: it stays in the Sent list", async () => {
    const intro = JSON.parse(
      (
        B.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
          body: string;
        }
      ).body,
    );
    await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: intro, peerTier: "FREE" } },
      A.deps,
    );
    // MUTATION: every requested_out counted as a scan — an ordinary request vanishes from Sent.
    expect((await A.doors.scannedRequests()).size).toBe(0);
    expect(contactState(A, B.userId)?.state).toBe("requested_out");
  });

  it("the Sent list reads the scan from the records, not from the row", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/presentation/hooks/useMessageRequests.ts"),
      "utf8",
    );
    // MUTATION: the filter dropped — the scan is back in Sent requests.
    expect(hook).toContain("await infra.relations.doors.scannedRequests()");
    expect(hook).toContain(".filter(r => !scanned.has(r.conversation_id))");
  });
});
