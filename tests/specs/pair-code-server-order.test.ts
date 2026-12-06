/**
 * ONE source of the account's pair code on every device, ordered
 * by the server's version — the seq on the account's settings topic at which the server held
 * it (`user_settings.invite_code_seq`, migration 0305).
 *
 *  A. A clear reaches a sibling: the settings event says whether a code is held
 *     (`invite_code_set`), and a held code accepted before it is dropped — the upsert used to
 *     keep it (COALESCE) and the sibling showed a code the server had dropped.
 *  B. Two devices' codes land in the server's order whichever mail arrives last: a mail
 *     carries the seq its code was accepted at, a rotation announced on the settings topic
 *     drops an older held code, and the newer commit wins.
 *  C. (a pair-code mail from a device with no profile root) is in profile-mail.test.ts and
 *     profile-distribution.test.ts.
 *
 * Real SQLite with every local migration, the real repository and apply handlers.
 */
import {
  UserRepository,
  UserSettingsRepository,
  type UserSettingsSyncRow,
} from "@/data/repositories/UserRepositories";
import {
  applyStealthCodeRotated,
  applyUserSettingsUpdated,
} from "@/infrastructure/sync/applyHandlers/settingsBackground";
import { settlePairCodeWrite } from "@/infrastructure/sync/pairCodeAck";
import { setStealthMode } from "@/core/use-cases/settings";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import { pairCodeAtSeq } from "@/infrastructure/profile/profileMail";
import { pairCodeShown } from "@/shared/pairCodeShown";
import { pairCodeOnItsWay } from "@/shared/errorMessages";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
let db: TestDb;
let settings: UserSettingsRepository;
const deps = () => ({
  userRepo: new UserRepository(db as never),
  userSettingsRepo: settings,
  selfUserId: () => ME,
});

beforeEach(() => {
  db = makeTestDb();
  settings = new UserSettingsRepository(db as never);
  db.raw
    .prepare(
      `INSERT INTO user_settings (user_id, invite_only_enabled, invite_code, invite_code_seq, server_seq)
       VALUES (?, 1, 'K7M2QA', 5, 5)`,
    )
    .run(ME);
});
afterEach(() => db.close());

const held = () =>
  db.raw
    .prepare(
      `SELECT invite_code AS code, invite_code_seq AS seq FROM user_settings WHERE user_id = ?`,
    )
    .get(ME) as { code: string | null; seq: number | null };

/** The settings event as user-settings-update builds it (payload.go), at `seq`. */
function settingsEvent(seq: number, over: Partial<UserSettingsSyncRow> = {}): UserSettingsSyncRow {
  const row = db.raw
    .prepare(`SELECT * FROM user_settings WHERE user_id = ?`)
    .get(ME) as unknown as UserSettingsSyncRow;
  const {
    invite_code: _code,
    invite_code_seq: _seq,
    ...rest
  } = row as UserSettingsSyncRow & {
    calls_disabled_global?: number;
  };
  // The event carries no code: the server holds only its tag.
  return { ...rest, invite_code: null, server_seq: seq, ...over } as UserSettingsSyncRow;
}
const applySettings = (event: UserSettingsSyncRow) =>
  db.runInTransaction(tx =>
    applyUserSettingsUpdated(deps())(event as never, tx as never, {} as never),
  );
const applyRotated = (seq: number) =>
  db.runInTransaction(tx =>
    applyStealthCodeRotated(deps())(
      { user_id: ME, server_seq: seq } as never,
      tx as never,
      {} as never,
    ),
  );
const mail = (code: string | null, seq: number) =>
  db.runInTransaction(tx => settings.adoptServerPairCode(ME, code, seq, tx as never));

/** A rotation this device drew and has not had answered: its row in the outbox, unsettled. */
async function drawHere(code: string, key: string): Promise<string> {
  // The draw lives in its row only: the settings row is not touched.
  const outbox = new OutboxRepository(db as never, ME);
  const { outbox_id } = await db.runInTransaction(tx =>
    outbox.enqueue(tx as never, {
      op: "user-settings.rotate-stealth-code",
      idempotency_key: key,
      payload: { user_id: ME, invite_code: code, pair_code_attempt: 1 },
    }),
  );
  return outbox_id;
}
const awaited = () =>
  db.raw
    .prepare(
      `SELECT invite_code AS code, invite_code_seq AS seq, invite_code_awaited AS awaited FROM user_settings WHERE user_id = ?`,
    )
    .get(ME) as { code: string | null; seq: number | null; awaited: number };
const shownRow = () => {
  const a = awaited();
  return { invite_code: a.code, invite_code_awaited: a.awaited };
};
const settle = (outboxId: string) =>
  db.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(outboxId);
/** The ack of an own rotation of `code` at `seq`, the row already marked SYNCED (as the flusher does). */
const ack = (code: string, seq: number, outboxId = "o-ack") =>
  db.runInTransaction(tx =>
    settlePairCodeWrite(
      settings,
      {
        row: { op: "user-settings.rotate-stealth-code", user_id: ME, outbox_id: outboxId },
        payload: { user_id: ME, invite_code: code },
        ack: { rotated: true, server_seq: seq },
      },
      tx as never,
    ),
  );

describe("A: a clear reaches the owner's other devices", () => {
  it("Invite Only off on another device: its clear drops the code here", async () => {
    // MUTATION (COALESCE again): the sibling keeps K7M2QA, a code nobody finds it by.
    await applySettings(settingsEvent(8, { invite_only_enabled: 0, invite_code_set: 0 }));
    expect(held()).toEqual({ code: null, seq: 8 });
    expect(db.emitted.map(e => e.topic)).toContain(`user_settings_changed:${ME}`);
  });

  it("an event that holds a code, or says nothing of it (an older server), moves nothing", async () => {
    await applySettings(settingsEvent(8, { theme: "DARK", invite_code_set: 1 }));
    await applySettings(settingsEvent(9, { theme: "LIGHT" }));
    expect(held()).toEqual({ code: "K7M2QA", seq: 5 });
  });

  it("a clear older than the held code drops nothing (the code came after it)", async () => {
    await mail("P3Q4R5", 12);
    await applySettings(settingsEvent(10, { invite_code_set: 0 }));
    expect(held()).toEqual({ code: "P3Q4R5", seq: 12 });
  });

  it("a draw of this device's waiting for its answer is never the code shown: a server change drops the held code", async () => {
    // MUTATION (the draw written to the settings row): the device shows a code the server holds
    // for no one, and the change below would leave it standing.
    await drawHere("N3WC0D", "rot-1");
    expect(held()).toEqual({ code: "K7M2QA", seq: 5 });
    await applySettings(settingsEvent(8, { invite_code_set: 0 }));
    expect(held()).toEqual({ code: null, seq: 8 });
  });
  it("a code with no seq (held from before migration 0305) is no server state: a change drops it", async () => {
    // A code held from before migration 0305 (seen on a Seeker).
    // MUTATION (a code with no seq kept): it stays shown for good beside the owner's new code.
    db.raw
      .prepare(
        `UPDATE user_settings SET invite_code = 'L3GACY', invite_code_seq = NULL WHERE user_id = ?`,
      )
      .run(ME);
    const info = jest.spyOn(logger, "info");
    await applyRotated(32);
    expect(held()).toEqual({ code: null, seq: 32 });
    expect(info).toHaveBeenCalledWith("settings.pair_code_server_changed", {
      seq: 32,
      held_seq: null,
      outcome: "dropped",
      awaited: true,
    });
    await applyRotated(32);
    expect(info).toHaveBeenLastCalledWith("settings.pair_code_server_changed", {
      seq: 32,
      held_seq: 32,
      outcome: "held-newer",
      awaited: false,
    });
    info.mockRestore();
  });
  it("the snapshot's settings row says it too (the same upsert)", async () => {
    await db.runInTransaction(tx =>
      settings.upsertFromSync(settingsEvent(20, { invite_code_set: 0 }), tx as never),
    );
    expect(held()).toEqual({ code: null, seq: 20 });
  });

  it("the device that clears shows the server's code until its ack takes none at its seq", async () => {
    await setStealthMode(
      { userId: ME, enabled: false },
      {
        db: db as never,
        userSettingsRepo: settings,
        outbox: new OutboxRepository(db as never, ME),
      },
    );
    // MUTATION (the clear written to the settings row at the tap): this device shows no code
    // while every other still shows the one the server holds.
    expect(held()).toEqual({ code: "K7M2QA", seq: 5 });
    await db.runInTransaction(tx =>
      settlePairCodeWrite(
        settings,
        {
          row: { op: "user-settings.update", user_id: ME, outbox_id: "o1" },
          payload: { user_id: ME, changes: { invite_code: null } },
          ack: { server_seq: 9 },
        },
        tx as never,
      ),
    );
    expect(held()).toEqual({ code: null, seq: 9 });
  });
});

describe("B: two devices rotating — the server's order, whichever mail lands last", () => {
  it("the newer commit's code wins in either order of the mails", async () => {
    // MUTATION (the mail stored as it lands, no seq): the older code, landing last, wins, and
    // the primary publishes a record under a code whose tag the server no longer holds.
    await mail("BBBBBB", 9);
    await mail("AAAAAA", 7);
    expect(held()).toEqual({ code: "BBBBBB", seq: 9 });

    db.raw.prepare(`UPDATE user_settings SET invite_code = 'K7M2QA', invite_code_seq = 5`).run();
    await mail("AAAAAA", 7);
    await mail("BBBBBB", 9);
    expect(held()).toEqual({ code: "BBBBBB", seq: 9 });
  });

  it("a rotation on the settings topic drops the older held code, and its own mail is taken after", async () => {
    // MUTATION (the rotated event writes nothing): the dead code stays shown and published
    // until the mail arrives, if it ever does.
    await applyRotated(9);
    expect(held()).toEqual({ code: null, seq: 9 });
    // An older rotation's mail is never taken over it; the rotation's own is.
    await mail("AAAAAA", 7);
    expect(held()).toEqual({ code: null, seq: 9 });
    await mail("BBBBBB", 9);
    expect(held()).toEqual({ code: "BBBBBB", seq: 9 });
    // The rotating device's own event moves nothing it holds at that seq.
    await applyRotated(9);
    expect(held()).toEqual({ code: "BBBBBB", seq: 9 });
  });

  it("this device's own ack yields to a newer code a sibling's mail already brought", async () => {
    await mail("BBBBBB", 11);
    await db.runInTransaction(tx =>
      settlePairCodeWrite(
        settings,
        {
          row: { op: "user-settings.rotate-stealth-code", user_id: ME, outbox_id: "o2" },
          payload: { user_id: ME, invite_code: "AAAAAA" },
          ack: { rotated: true, server_seq: 10 },
        },
        tx as never,
      ),
    );
    expect(held()).toEqual({ code: "BBBBBB", seq: 11 });
  });

  it("a burst on another device converges on the last seq whatever order the mails and events take", async () => {
    const orders: Array<Array<["mail", string, number] | ["rotated", number]>> = [
      [
        ["mail", "C32", 32],
        ["mail", "C33", 33],
        ["mail", "C34", 34],
        ["rotated", 32],
        ["rotated", 33],
        ["rotated", 34],
      ],
      [
        ["rotated", 32],
        ["rotated", 33],
        ["rotated", 34],
        ["mail", "C34", 34],
        ["mail", "C32", 32],
        ["mail", "C33", 33],
      ],
      [
        ["mail", "C33", 33],
        ["rotated", 34],
        ["mail", "C32", 32],
        ["mail", "C34", 34],
        ["rotated", 32],
      ],
      [
        ["mail", "C34", 34],
        ["rotated", 33],
        ["mail", "C33", 33],
        ["rotated", 34],
        ["mail", "C32", 32],
      ],
    ];
    for (const order of orders) {
      db.raw.prepare(`UPDATE user_settings SET invite_code = 'K7M2QA', invite_code_seq = 5`).run();
      for (const step of order) {
        if (step[0] === "mail") await mail(step[1], step[2]);
        else await applyRotated(step[1]);
      }
      expect({ order, held: held() }).toEqual({ order, held: { code: "C34", seq: 34 } });
    }
  });

  it("a mail of an intermediate code is dropped by name, never left held", async () => {
    // MUTATION (adopt whichever lands last): the older code is held, a code nobody finds.
    await mail("C34", 34);
    expect(await mail("C32", 32)).toEqual({ outcome: "older", heldSeq: 34 });
    expect(await mail("C34", 34)).toEqual({ outcome: "same", heldSeq: 34 });
    expect(held()).toEqual({ code: "C34", seq: 34 });
  });

  it("a burst on THIS device: each code the server accepts is shown in turn, the last drawn at its own ack", async () => {
    // (The screen shows what the server holds, never a draw.)
    const r1 = await drawHere("C1C1C1", "rot-1");
    const r2 = await drawHere("C2C2C2", "rot-2");
    const r3 = await drawHere("C3C3C3", "rot-3");
    const info = jest.spyOn(logger, "info");
    // MUTATION (an ack held back while a newer draw waits, as option 2 did): the device shows a
    // code no other device shows, and the accepted one nowhere.
    settle(r1);
    await ack("C1C1C1", 32, r1);
    expect(held()).toEqual({ code: "C1C1C1", seq: 32 });
    settle(r2);
    await ack("C2C2C2", 33, r2);
    expect(held()).toEqual({ code: "C2C2C2", seq: 33 });
    settle(r3);
    await ack("C3C3C3", 34, r3);
    expect(held()).toEqual({ code: "C3C3C3", seq: 34 });
    expect(
      info.mock.calls
        .filter(c => c[0] === "settings.pair_code_accepted")
        .map(c => (c[1] as { outcome: string }).outcome),
    ).toEqual(["applied", "applied", "applied"]);
    info.mockRestore();
  });

  it("the drawing device's own rotation event before its ack: on its way for a moment, then the ack shows it", async () => {
    await drawHere("C1C1C1", "rot-1");
    await applyRotated(32);
    expect(awaited()).toEqual({ code: null, seq: 32, awaited: 1 });
    // MUTATION (an equal seq never taken): the device that drew the code waits for ever for a
    // mail that only the others get.
    await ack("C1C1C1", 32);
    expect(awaited()).toEqual({ code: "C1C1C1", seq: 32, awaited: 0 });
  });
  it("an ack with no seq is refused, never settled", async () => {
    await expect(
      db.runInTransaction(tx =>
        settlePairCodeWrite(
          settings,
          {
            row: { op: "user-settings.rotate-stealth-code", user_id: ME, outbox_id: "o3" },
            payload: { user_id: ME, invite_code: "AAAAAA" },
            ack: { rotated: true },
          },
          tx as never,
        ),
      ),
    ).rejects.toThrow(/no server_seq/);
    expect(held()).toEqual({ code: "K7M2QA", seq: 5 });
  });
});

describe("between another device's rotation and its mail: the code is on its way", () => {
  it("a rotation drops the held code and marks the new one awaited; its mail shows it and ends the wait", async () => {
    await applyRotated(9);
    // MUTATION (awaited not set): a null code reads as "cleared", and the screen says nothing.
    expect(awaited()).toEqual({ code: null, seq: 9, awaited: 1 });
    expect(pairCodeShown(shownRow(), null, 0)).toEqual({ code: null, note: pairCodeOnItsWay });
    await mail("BBBBBB", 9);
    // MUTATION (the mail not ending the wait): the code shows beside "on its way".
    expect(awaited()).toEqual({ code: "BBBBBB", seq: 9, awaited: 0 });
    expect(pairCodeShown(shownRow(), null, 0)).toEqual({ code: "BBBBBB", note: null });
  });

  it("a clear is no wait: nothing is on its way", async () => {
    await applySettings(settingsEvent(8, { invite_code_set: 0 }));
    // MUTATION (a clear marked awaited): the screen promises a code that will never come.
    expect(awaited()).toEqual({ code: null, seq: 8, awaited: 0 });
    await applyRotated(9);
    await applySettings(settingsEvent(10, { invite_code_set: 0 }));
    expect(awaited()).toEqual({ code: null, seq: 10, awaited: 0 });
  });

  it('an awaited code is mailed to no sibling as "no code"', () => {
    // MUTATION (awaited not read): a sibling takes "no code" at the rotation's seq.
    expect(
      pairCodeAtSeq({ invite_code: null, invite_code_seq: 9, invite_code_awaited: 1 }),
    ).toEqual({
      code: "",
      seq: 0,
    });
    expect(
      pairCodeAtSeq({ invite_code: null, invite_code_seq: 8, invite_code_awaited: 0 }),
    ).toEqual({
      code: "",
      seq: 8,
    });
    expect(
      pairCodeAtSeq({ invite_code: "BBBBBB", invite_code_seq: 9, invite_code_awaited: 0 }),
    ).toEqual({
      code: "BBBBBB",
      seq: 9,
    });
  });
});
