/**
 * The pair code is drawn ON THE DEVICE and the
 * server never stores it. The device generates it from the CSPRNG over the 32-symbol alphabet and
 * sends it once; a tag another account holds comes back as the named refusal `invite_code_taken` and
 * the device draws another (five at most); the reply and the recorded answer hold no code; the
 * owner's other devices hear it only once the server accepted it.
 *
 * Real SQLite, the real repositories, use cases and flusher; the server is a scripted answer.
 */
import {
  rotateStealthCode,
  setStealthMode,
  PAIR_CODE_MAX_ATTEMPTS,
} from "@/core/use-cases/settings";
import {
  PAIR_CODE_ROTATE_OP,
  replaceTakenPairCode,
} from "@/core/use-cases/settings/replaceTakenPairCode";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { UserSettingsRepository } from "@/data/repositories/UserRepositories";
import { generateStealthCode, looksLikeStealthCode } from "@/features/subscription/stealthCode";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { PAIR_CODE_ORDER_KEY } from "@/infrastructure/sync/outboxOrder";
import { PAIR_CODE_BUDGET_REASON, pairCodeWaitingNote } from "@/shared/errorMessages";
import { RpcError } from "@/infrastructure/sync/types";
import { settlePairCodeWrite } from "@/infrastructure/sync/pairCodeAck";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
let f: LocalDbFixture;
let outbox: OutboxRepository;
let settings: UserSettingsRepository;
let flusher: OutboxFlusher | null = null;

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  settings = new UserSettingsRepository(f.db as never);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
});

interface Raw {
  outbox_id: string;
  op: string;
  payload: string;
  status: string;
  terminal: number;
}
const rows = () =>
  f.raw
    .prepare(
      `SELECT outbox_id, op, payload, status, terminal FROM outbox ORDER BY enqueued_at, rowid`,
    )
    .all() as unknown as Raw[];
const rotations = () => rows().filter(r => r.op === PAIR_CODE_ROTATE_OP);
const localCode = () =>
  (
    f.raw.prepare(`SELECT invite_code AS c FROM user_settings WHERE user_id = ?`).get(ME) as
      { c: string | null } | undefined
  )?.c ?? null;
const deps = () => ({ db: f.db, userSettingsRepo: settings, outbox });

describe("the generator: the CSPRNG over the 32-symbol alphabet", () => {
  it("draws six symbols of the alphabet, never an ambiguous one, and reaches all 32", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      const code = generateStealthCode();
      expect(looksLikeStealthCode(code)).toBe(true);
      for (const c of code) seen.add(c);
    }
    // MUTATION: `b % 31`, a shorter alphabet or a mask of 0x0f leaves symbols out; an alphabet with
    // I, O, 0 or 1 puts a look-alike in.
    expect(seen.size).toBe(32);
    for (const bad of ["I", "O", "0", "1"]) expect(seen.has(bad)).toBe(false);
  });
});

/** The code the server holds, as the settings row took it (accepted at seq 5). */
function holdActive(code = "ACTV22") {
  f.raw
    .prepare(
      `INSERT INTO user_settings (user_id, invite_code, invite_code_seq) VALUES (?, ?, 5)
       ON CONFLICT(user_id) DO UPDATE SET invite_code = excluded.invite_code, invite_code_seq = 5`,
    )
    .run(ME, code);
}
const pairWrites = () =>
  f.raw
    .prepare(`SELECT op, payload FROM outbox WHERE order_key = ? ORDER BY rowid`)
    .all(PAIR_CODE_ORDER_KEY) as { op: string; payload: string }[];

describe("the device draws the code and sends it ONCE; every device shows the code the server holds", () => {
  it("rotating queues the drawn code in its row and leaves the code shown as the server holds it", async () => {
    holdActive();
    await rotateStealthCode({ userId: ME }, deps());
    const [row] = rotations();
    const payload = JSON.parse(row.payload);
    expect(payload).toMatchObject({ user_id: ME, pair_code_attempt: 1 });
    expect(looksLikeStealthCode(payload.invite_code)).toBe(true);
    // MUTATION (the draw written to the settings row, as before): this device shows a code the
    // server may refuse, and no other device shows it.
    expect(localCode()).toBe("ACTV22");
  });

  it("turning Invite Only on draws a code the same way and the update row carries none", async () => {
    await setStealthMode({ userId: ME, enabled: true }, deps());
    const update = rows().find(r => r.op === "user-settings.update")!;
    expect(JSON.parse(update.payload).changes).not.toHaveProperty("invite_code");
    const [rot] = rotations();
    expect(looksLikeStealthCode(JSON.parse(rot.payload).invite_code)).toBe(true);
    expect(localCode()).toBeNull();
  });

  it("turning it off queues the clear and shows the server's code until the clear is accepted", async () => {
    holdActive();
    await setStealthMode({ userId: ME, enabled: true }, deps());
    await setStealthMode({ userId: ME, enabled: false }, deps());
    expect(localCode()).toBe("ACTV22");
    expect(rotations()).toHaveLength(1);
  });

  it("turning it off is two rows: the switch under the settings' key, then the clear under the code's", async () => {
    await setStealthMode({ userId: ME, enabled: true }, deps());
    await setStealthMode({ userId: ME, enabled: false }, deps());
    const off = f.raw
      .prepare(
        `SELECT payload, order_key FROM outbox WHERE op = 'user-settings.update' ORDER BY rowid`,
      )
      .all()
      .slice(1) as { payload: string; order_key: string }[];
    // MUTATION: the clear carried in the switch's row again — one row naming the code and the
    // switches, refused at enqueue (or, keyed as settings, overtaking a waiting rotation).
    expect(off.map(r => [JSON.parse(r.payload).changes, r.order_key])).toEqual([
      [
        {
          touch_reveal_enabled: 0,
          voice_mask_enabled: 0,
          invite_only_enabled: 0,
          wallet_cloak_enabled: 0,
        },
        "user-settings",
      ],
      [{ invite_code: null }, PAIR_CODE_ORDER_KEY],
    ]);
    expect(pairWrites().map(r => r.op)).toEqual([
      "user-settings.rotate-stealth-code",
      "user-settings.update",
    ]);
  });

  it("off, then quickly on again: a new rotation goes behind the clear, never folded into the rotation before it", async () => {
    await setStealthMode({ userId: ME, enabled: true }, deps());
    await setStealthMode({ userId: ME, enabled: false }, deps());
    await setStealthMode({ userId: ME, enabled: true }, deps());
    // MUTATION (the newest rotation replaced whatever follows it): rotation, clear — the clear
    // lands last and the account is Invite Only with no code.
    expect(pairWrites().map(r => r.op)).toEqual([
      "user-settings.rotate-stealth-code",
      "user-settings.update",
      "user-settings.rotate-stealth-code",
    ]);
  });
});

describe("at most ONE pending rotation per device", () => {
  it("a second tap before the first is sent replaces its code in the same row: no second row", async () => {
    await rotateStealthCode({ userId: ME }, deps());
    const [first] = rotations();
    const drawn = await rotateStealthCode({ userId: ME }, deps());
    expect(drawn.kind).toBe("replaced");
    // MUTATION (a second row queued): two rotations each charge the budget, and the older code
    // can land after the newer one was drawn.
    expect(rotations()).toHaveLength(1);
    const [row] = rotations();
    expect(row.outbox_id).toBe(first.outbox_id);
    expect(JSON.parse(row.payload).invite_code).toBe((drawn as { code: string }).code);
  });

  it("a tap while the rotation waits on the pair-code budget replaces it in place, attempts and wait kept", async () => {
    await rotateStealthCode({ userId: ME }, deps());
    const [row] = rotations();
    const later = new Date(Date.now() + 20 * 60_000).toISOString();
    f.raw
      .prepare(
        `UPDATE outbox SET failed_reason = ?, next_attempt_at = ?, attempts = 1 WHERE outbox_id = ?`,
      )
      .run(PAIR_CODE_BUDGET_REASON, later, row.outbox_id);
    const drawn = await rotateStealthCode({ userId: ME }, deps());
    expect(drawn.kind).toBe("replaced");
    const after = f.raw
      .prepare(
        `SELECT payload, attempts, next_attempt_at, failed_reason FROM outbox WHERE outbox_id = ?`,
      )
      .get(row.outbox_id) as {
      payload: string;
      attempts: number;
      next_attempt_at: string;
      failed_reason: string;
    };
    expect(JSON.parse(after.payload).invite_code).toBe((drawn as { code: string }).code);
    expect([after.attempts, after.next_attempt_at, after.failed_reason]).toEqual([
      1,
      later,
      PAIR_CODE_BUDGET_REASON,
    ]);
    expect(rotations()).toHaveLength(1);
  });

  it("a rotation on its way, or whose answer may be lost, is not replaced and nothing is drawn", async () => {
    await rotateStealthCode({ userId: ME }, deps());
    const [row] = rotations();
    const code = JSON.parse(row.payload).invite_code;
    f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(row.outbox_id);
    expect(await rotateStealthCode({ userId: ME }, deps())).toEqual({ kind: "in-flight" });
    // A send that failed on the connection may have landed: the server may hold its code.
    f.raw
      .prepare(
        `UPDATE outbox SET status = 'PENDING', attempts = 1, failed_reason = 'NOT_CONNECTED' WHERE outbox_id = ?`,
      )
      .run(row.outbox_id);
    // MUTATION (any PENDING row replaced): a code the server may already hold is replaced on the
    // device, which then shows and mails neither.
    expect(await rotateStealthCode({ userId: ME }, deps())).toEqual({ kind: "in-flight" });
    expect(rotations()).toHaveLength(1);
    expect(JSON.parse(rotations()[0].payload).invite_code).toBe(code);
  });
});

describe("a tag another account holds: the device draws another, five at most", () => {
  async function refuseLatest() {
    const r = rotations().at(-1)!;
    f.raw
      .prepare(`UPDATE outbox SET status = 'FAILED', terminal = 1 WHERE outbox_id = ?`)
      .run(r.outbox_id);
    return replaceTakenPairCode(r.outbox_id, { db: f.db, outbox });
  }

  it("replaces the refused code with a new one in a new row; the code shown stays the server's", async () => {
    holdActive();
    await rotateStealthCode({ userId: ME }, deps());
    const first = JSON.parse(rotations()[0].payload).invite_code;
    const out = await refuseLatest();
    expect(out).toEqual({ kind: "replaced", attempt: 2 });
    const second = JSON.parse(rotations()[1].payload);
    expect(second.pair_code_attempt).toBe(2);
    expect(second.invite_code).not.toBe(first);
    expect(localCode()).toBe("ACTV22");
  });

  it("gives up at the fifth: no sixth row, and the code the server holds stays shown", async () => {
    holdActive();
    await rotateStealthCode({ userId: ME }, deps());
    let last: unknown;
    for (let i = 1; i < PAIR_CODE_MAX_ATTEMPTS; i++) last = await refuseLatest();
    expect(last).toEqual({ kind: "replaced", attempt: PAIR_CODE_MAX_ATTEMPTS });
    expect(await refuseLatest()).toEqual({ kind: "gave-up", attempts: PAIR_CODE_MAX_ATTEMPTS });
    // MUTATION: `>` for `>=` draws a sixth; clearing the settings row on giving up (as before)
    // leaves this device with no code while every other shows the active one.
    expect(rotations()).toHaveLength(PAIR_CODE_MAX_ATTEMPTS);
    expect(localCode()).toBe("ACTV22");
  });

  it("a refusal of a rotation the user has rotated past replaces nothing", async () => {
    await rotateStealthCode({ userId: ME }, deps());
    const stale = rotations()[0];
    f.raw
      .prepare(`UPDATE outbox SET status = 'FAILED', terminal = 1 WHERE outbox_id = ?`)
      .run(stale.outbox_id);
    // A tap after it was refused: a new rotation.
    await rotateStealthCode({ userId: ME }, deps());
    // MUTATION (superseded read from the settings row): the code shown never equals a draw, so
    // every refusal would be "superseded" — or none would.
    const out = await replaceTakenPairCode(stale.outbox_id, { db: f.db, outbox });
    expect(out).toEqual({ kind: "superseded" });
    expect(rotations()).toHaveLength(2);
  });
});

describe("the flusher: the reply holds no code, and siblings hear only an accepted code", () => {
  async function run(
    answer: () => Promise<unknown>,
    opts: { taps?: number; restart?: boolean } = {},
  ) {
    for (let i = 0; i < (opts.taps ?? 1); i++) await rotateStealthCode({ userId: ME }, deps());
    // A restart: the flusher of a new process, over a new repository on the same database.
    const sending = opts.restart ? new OutboxRepository(f.db as never, ME) : outbox;
    const base = makeDeps(makeOutbox([]), async () => ({})).deps;
    const emitted: string[] = [];
    f.emitter.on("profile_pair_code_changed", () => emitted.push("changed"));
    const failed: unknown[] = [];
    f.emitter.on("outbox_op_failed", (p?: unknown) => failed.push(p));
    const sent: unknown[] = [];
    flusher = OutboxFlusher.create(
      {
        ...base,
        outbox: sending,
        db: f.db,
        emitter: f.emitter,
        sentCallCount: () => 0,
        settlePairCodeWrite: (input: never, tx: never) => settlePairCodeWrite(settings, input, tx),
        rpc: {
          invoke: async (op: string, payload: unknown) => {
            sent.push({ op, payload });
            return answer();
          },
          subscribe: () => () => {},
          onStateChange: () => () => {},
          getConnectionState: () => "connected",
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    // Until the send has settled (not PENDING, not INFLIGHT), by wall time: under the full
    // suite's load the INFLIGHT → FAILED commit landed after a fixed 30 ms and the case failed at
    // random. A row that stays to be sent again ends the wait at the bound.
    const settleBy = Date.now() + 2_000;
    while (["PENDING", "INFLIGHT"].includes(rotations()[0]?.status ?? "") && Date.now() < settleBy)
      await new Promise(r => setTimeout(r, 5));
    await new Promise(r => setTimeout(r, 30));
    return { emitted, failed, sent };
  }

  it("accepted: SYNCED with an answer that carries no code; siblings are told once", async () => {
    const { emitted, sent } = await run(async () => {
      // Before the answer the draw is in its row only, never the code shown.
      expect(localCode()).toBeNull();
      return { rotated: true, server_seq: 3 };
    });
    expect(rotations()[0].status).toBe("SYNCED");
    // The code left the device once, in the request.
    expect(sent).toHaveLength(1);
    expect((sent[0] as { payload: { invite_code: string } }).payload.invite_code).toBe(localCode());
    // MUTATION: telling siblings at queue time (before the server accepted) emits on a refused code too.
    expect(emitted).toEqual(["changed"]);
    // The code is the server's at the ack's seq, taken with SYNCED.
    // MUTATION: the ack's seq not recorded — the publisher never publishes the code, and no
    // sibling is handed it (a code with no seq is no one's).
    expect(f.raw.prepare(`SELECT invite_code_seq AS s FROM user_settings`).get()).toEqual({ s: 3 });
  });

  it("the draw survives a restart: the new process sends the row's code, and its ack shows it on this device", async () => {
    const { sent } = await run(async () => ({ rotated: true, server_seq: 4 }), { restart: true });
    const code = (sent[0] as { payload: { invite_code: string } }).payload.invite_code;
    // MUTATION (the ack not adopting the code): the accepted code is shown nowhere.
    expect(
      f.raw.prepare(`SELECT invite_code AS c, invite_code_seq AS s FROM user_settings`).get(),
    ).toEqual({
      c: code,
      s: 4,
    });
  });

  it("several taps before the send: ONE rotation sent, with the newest draw", async () => {
    const { sent } = await run(async () => ({ rotated: true, server_seq: 6 }), { taps: 3 });
    // MUTATION (a row per tap): three sends, the older draws among them after the newer.
    expect(sent).toHaveLength(1);
    expect((sent[0] as { payload: { invite_code: string } }).payload.invite_code).toBe(localCode());
  });

  it("an ack that names no seq is not settled; the row stays to be sent again", async () => {
    const { emitted } = await run(async () => ({ rotated: true }));
    expect(rotations()[0].status).not.toBe("SYNCED");
    expect(emitted).toEqual([]);
  });

  it("refused as taken: FINAL, said with its reason, and siblings are told nothing", async () => {
    const { emitted, failed } = await run(async () => {
      throw new RpcError({
        code: "CONFLICT",
        message: "taken",
        retryable: false,
        details: { reason: "invite_code_taken" },
      });
    });
    expect(rotations()[0]).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(failed[0]).toMatchObject({ op: PAIR_CODE_ROTATE_OP, reason: "invite_code_taken" });
    expect(emitted).toEqual([]);
    // The refused draw was never the code shown: nothing to put back.
    expect(localCode()).toBeNull();
  });
});

describe("the handler is wired", () => {
  it("a taken code reaches replaceTakenPairCode, only for the rotation op and that reason", () => {
    const fs = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "src/presentation/hooks/useOutboxFailureHandler.ts"),
      "utf8",
    );
    // MUTATION: dropping the reason test sends every refusal of a rotation to a re-draw.
    expect(src).toMatch(/p\.op === PAIR_CODE_ROTATE_OP && p\.reason === PAIR_CODE_TAKEN_REASON/);
  });
});

describe("Settings says when a code waiting on its budget becomes active", () => {
  const NOW = Date.parse("2026-11-20T10:00:00.000Z");
  const at = (ms: number) => new Date(NOW + ms).toISOString();

  it("names the minutes left of the server's wait", () => {
    const note = pairCodeWaitingNote(
      { failed_reason: PAIR_CODE_BUDGET_REASON, next_attempt_at: at(29 * 60_000 + 1) },
      NOW,
    );
    expect(note).toMatchObject({ code: "PROF-008" });
    expect(note!.message).toContain("in 30 minutes");
  });

  it("says nothing for another wait, no row, or a wait that has passed", () => {
    expect(pairCodeWaitingNote(null, NOW)).toBeNull();
    expect(
      pairCodeWaitingNote({ failed_reason: "REQUEST_NOT_SENT", next_attempt_at: at(60_000) }, NOW),
    ).toBeNull();
    expect(
      pairCodeWaitingNote({ failed_reason: PAIR_CODE_BUDGET_REASON, next_attempt_at: null }, NOW),
    ).toBeNull();
    expect(
      pairCodeWaitingNote({ failed_reason: PAIR_CODE_BUDGET_REASON, next_attempt_at: at(-1) }, NOW),
    ).toBeNull();
  });
});
