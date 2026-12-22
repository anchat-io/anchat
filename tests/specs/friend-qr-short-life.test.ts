/**
 * A friend code lives ten minutes on the server, and every judgement of its time is the server's:
 * the code's end is the door's own (`expires_min`), read on the server's clock as this phone
 * reads it; a scan the server took in time is accepted however late this phone reads it; a code
 * that ran out is kept a day for that late read and then dropped, never revoked; and a minted door
 * that outlives a code's life is refused at once.
 */
import {
  type QrDoor,
  QrServerTimeUnknownError,
  QR_KEPT_AFTER_END_MIN,
  QR_MAX_HELD,
  QrDoorLifeMismatchError,
} from "@/infrastructure/delivery/doorKeeper";
import { goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let B: Party;
const revoked = () =>
  B.ops("door.revoke").flatMap(q => (q.payload as { door_ids: string[] }).door_ids);
const serverMin = () => Math.floor((B.clock.now + (B.clock.serverAheadMs ?? 0)) / 60_000);

beforeEach(async () => {
  B = makeParty("bob");
  await goLive(B);
});

describe("a friend code's ten minutes", () => {
  it("ends when the server's door ends, never at this phone's clock plus a constant", async () => {
    const qr = await B.doors.mintQrDoor();
    expect(qr.valid_until_min).toBe(qr.expires_min);
    expect(qr.valid_until_min - serverMin()).toBe(10);
  });

  it("a door that outlives a code's life is refused by name and withdrawn at once", async () => {
    // A server minting the old day-long door.
    const rpc = (B.doors as unknown as { deps: { rpc: { invoke: unknown } } }).deps.rpc;
    const real = rpc.invoke as (op: string, p: Record<string, unknown>) => Promise<unknown>;
    rpc.invoke = async (op: string, p: Record<string, unknown>) => {
      const res = (await real(op, p)) as { doors: Array<{ expires_min: number }> };
      for (const d of res.doors) d.expires_min = serverMin() + 24 * 60;
      return res;
    };
    // MUTATION: kept — a code that lives a day on a server this build was not written for.
    await expect(B.doors.mintQrDoor()).rejects.toBeInstanceOf(QrDoorLifeMismatchError);
    expect(revoked()).toHaveLength(1);
  });

  it("is judged on the server's clock: a phone fifteen minutes ahead changes nothing", async () => {
    B.clock.serverAheadMs = -15 * 60_000;
    const qr = await B.doors.mintQrDoor();
    // MUTATION: the device clock — the phone ahead hides a live code.
    expect(await B.doors.heldQr(qr.door_id)).not.toBeNull();
    B.clock.now += 11 * 60_000;
    expect(await B.doors.heldQr(qr.door_id)).toBeNull();
  });
});

describe("a scan in time, read late", () => {
  it("is accepted by the minute the server took it, however late this phone reads it", async () => {
    const qr = await B.doors.mintQrDoor();
    B.clock.now += 60 * 60_000;
    // MUTATION: judged by the clock at apply — a scan in time read late is a request card.
    const taken = await B.db.runInTransaction(tx =>
      B.doors.takeQrBySecret(tx as never, qr.secret, qr.valid_until_min - 1),
    );
    expect(taken?.door_id).toBe(qr.door_id);
    // One-shot: taken, it is gone.
    expect(
      await B.db.runInTransaction(tx =>
        B.doors.takeQrBySecret(tx as never, qr.secret, qr.valid_until_min - 1),
      ),
    ).toBeNull();
  });

  it("a deposit taken at the code's end or later is not the code's", async () => {
    const qr = await B.doors.mintQrDoor();
    expect(
      await B.db.runInTransaction(tx =>
        B.doors.takeQrBySecret(tx as never, qr.secret, qr.valid_until_min),
      ),
    ).toBeNull();
  });
});

describe("a code that ran out", () => {
  it("is kept a day unseen, never revoked, then dropped", async () => {
    const qr = await B.doors.mintQrDoor();
    const before = revoked().length;
    B.clock.now += 11 * 60_000;
    expect(await B.doors.heldQr(qr.door_id)).toBeNull();
    expect(await B.doors.expireQrDoors()).toEqual({ expired: 0 });
    B.clock.now += QR_KEPT_AFTER_END_MIN * 60_000;
    expect(await B.doors.expireQrDoors()).toEqual({ expired: 1 });
    // MUTATION: revoked at its end — one more call to the server, timed to this phone.
    expect(revoked().length).toBe(before);
  });

  it("a withdrawal revokes only the codes still live", async () => {
    const old = await B.doors.mintQrDoor();
    B.clock.now += 6 * 60_000;
    const live = await B.doors.mintQrDoor();
    B.clock.now += 5 * 60_000;
    await B.doors.withdrawQr([old.door_id, live.door_id]);
    expect(revoked()).toEqual([live.door_id]);
    expect(await B.doors.heldQr(live.door_id)).toBeNull();
  });

  it(`a code past ${QR_MAX_HELD} held drops the oldest first`, async () => {
    const codes: QrDoor[] = [];
    for (let i = 0; i < QR_MAX_HELD + 1; i++) {
      codes.push(await B.doors.mintQrDoor());
      B.clock.now += 3 * 60_000;
    }
    // The oldest ran out long ago: it went first, with no revoke.
    expect(revoked()).toEqual([]);
    expect(
      await B.db.runInTransaction(tx =>
        B.doors.takeQrBySecret(tx as never, codes[0].secret, codes[0].valid_until_min - 1),
      ),
    ).toBeNull();
    expect(
      await B.db.runInTransaction(tx =>
        B.doors.takeQrBySecret(tx as never, codes[1].secret, codes[1].valid_until_min - 1),
      ),
    ).not.toBeNull();
  });
});

describe("our scanned request whose code is gone (DoorKeeper.requestDoorGone)", () => {
  it("is gone once the scanned door ran out on the server's clock, and only for a scanned request", async () => {
    const A = makeParty("alice");
    await goLive(A);
    const qr = await B.doors.mintQrDoor();
    const { requestByFriendQr } = await import("@/core/use-cases/friends/friendQr");
    await requestByFriendQr(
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
    expect(await A.doors.requestDoorGone(B.userId)).toBe(false);
    A.clock.now += 11 * 60_000;
    // MUTATION: the rule not asked — the scanner spins for a month.
    expect(await A.doors.requestDoorGone(B.userId)).toBe(true);
    expect(await A.doors.requestDoorGone("nobody")).toBe(false);
  });

  it("a scanning phone whose clock runs ahead still sends through a live code", async () => {
    const A = makeParty("alice");
    await goLive(A);
    // One server, fifteen minutes behind the scanning phone's own clock.
    A.clock.serverAheadMs = -15 * 60_000;
    B.clock.serverAheadMs = -15 * 60_000;
    const qr = await B.doors.mintQrDoor();
    const { requestByFriendQr } = await import("@/core/use-cases/friends/friendQr");
    await requestByFriendQr(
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
    // MUTATION: the device clock — a phone ahead sends nothing through a live code.
    expect((await A.doors.openDoorFor(B.userId, { firstContact: true }))?.doorId).toBe(qr.door_id);
  });
});

describe("an unmeasured server clock judges no code's minutes", () => {
  it("no code is minted: refused by name before the mint, nothing spent, nothing revoked", async () => {
    B.clock.measured = false;
    const mints = B.mints.length;
    // MUTATION: judged on the device clock — the mint goes and its bound is the phone's word.
    await expect(B.doors.mintQrDoor()).rejects.toBeInstanceOf(QrServerTimeUnknownError);
    expect(B.mints.length).toBe(mints);
    expect(revoked()).toEqual([]);
  });

  it("our scanned request is not judged gone by the phone's clock, only by the server's close", async () => {
    const A = makeParty("alice");
    await goLive(A);
    const qr = await B.doors.mintQrDoor();
    const { requestByFriendQr } = await import("@/core/use-cases/friends/friendQr");
    await requestByFriendQr(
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
    A.clock.measured = false;
    A.clock.now += 11 * 60_000;
    // MUTATION: judged unmeasured — a phone clock ahead refuses a live scan as gone.
    expect(await A.doors.requestDoorGone(B.userId)).toBe(false);
    // The server answers the deposit itself: the door is asked, not judged here.
    expect((await A.doors.openDoorFor(B.userId, { firstContact: true }))?.doorId).toBe(qr.door_id);
    // The server's own word that the door closed still counts, measured or not.
    await A.doors.markClosedNow(B.userId, qr.door_id);
    // MUTATION: "not gone" whatever closed it — a dead scanned request waits a month.
    expect(await A.doors.requestDoorGone(B.userId)).toBe(true);
  });
});
