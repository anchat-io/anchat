/**
 * The account keeps itself findable (DirectoryPublisher).
 *
 * ANY device of the account publishes: it evaluates the account's
 * name and code privately (one lookup token for both), keeps `y` in the `directory-secret`
 * record, and queues one `directory.publish` per form that changed, a sealed, signed record a
 * finder opens with the name, naming the tag it is sealed for and its intro door's expiry. The
 * server orders the records by what it holds (directory-publish): a record for a tag that is
 * not the current one, or not newer than the held record, is `DIRECTORY_RECORD_STALE`.
 *
 * Real SQLite for the own row, the real crypto core, the in-process RFC 9497 evaluator behind
 * the anonymous call; C4's records and the outbox are recording doubles of their pinned
 * interfaces. The server, where it matters, is a real SQLite with db/schema.server.sql run by
 * the exact statements directory-publish and directory-find send (their Go tests' vectors).
 */
import * as core from "@/data/crypto/core";
import {
  directoryInput,
  directoryTag,
  introRecordKey,
  openIntroRecord,
  verifyIntroRecord,
  type DirectoryForm,
} from "@/data/crypto/v2/directoryLookup";
import { validateRecordBody } from "@/data/crypto/v2/accountRecord";
import { orderKeyOf } from "@/infrastructure/sync/outboxOrder";
import type { IntroToken } from "@/data/crypto/v2/introToken";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { AnonymousInvoke } from "@/core/use-cases/directory/privateLookup";
import {
  DIRECTORY_PUBLISH_OP,
  DirectoryPublisher,
  type DirectorySecretBody,
} from "@/infrastructure/directory/DirectoryPublisher";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { applyUserSettingsUpdated } from "@/infrastructure/sync/applyHandlers/settingsBackground";
import {
  UserRepository,
  UserSettingsRepository,
  type UserSettingsRow,
} from "@/data/repositories/UserRepositories";
import { USERNAME_SET_OP } from "@/core/use-cases/profile/publishProfile";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { serverSchemaSql } from "../helpers/serverSchema";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { blindEvaluateBatch, evaluate, voprfKeyFromScalar } from "../helpers/voprfServer";

jest.mock("@deployment/directoryKeys", () => {
  const { voprfKeyFromScalar: k } = require("../helpers/voprfServer");
  const pk = k(Uint8Array.from(Buffer.from("0b".repeat(31) + "05", "hex"))).pk;
  return { "devnet/test-ns": { public_key: Buffer.from(pk).toString("base64") } };
});
const KEY = voprfKeyFromScalar(Uint8Array.from(Buffer.from("0b".repeat(31) + "05", "hex")));

const ME = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const MY_DEVICE = "dev-a1";
const OTHER_DEVICE = "dev-b1";
const KEYS: Record<string, ReturnType<typeof core.ed25519KeyPairFromSeed>> = {
  [MY_DEVICE]: core.ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x41)),
  [OTHER_DEVICE]: core.ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x42)),
};
const TOKEN: IntroToken = {
  purpose: "lookup",
  keyEpoch: 202611,
  nonce: new Uint8Array(32).fill(1),
  output: new Uint8Array(64).fill(2),
  tokenHash: "aa".repeat(32),
};
const DOOR_1 = {
  door_id: "d0000000000000000000000000000001",
  token: "cap.v1.intro-1",
  expires_min: 29_400_000,
};
const DOOR_2 = {
  door_id: "d0000000000000000000000000000002",
  token: "cap.v1.intro-2",
  expires_min: 29_500_000,
};

/** The directory tag of a normalised value, as the server computes it. */
const tagOf = (form: DirectoryForm, normalized: string) =>
  directoryTag(evaluate(KEY, directoryInput(form, normalized)));

let db: TestDb;
beforeAll(() => core.rngHealthCheck());
beforeEach(() => {
  db = makeTestDb();
  db.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at)
       VALUES (?, 'Alice_1', 'Alice', 1, 'OFFLINE', 't', 't')`,
    )
    .run(ME);
  db.raw
    .prepare(
      // The code the server accepted at seq 3 of the settings topic.
      `INSERT INTO user_settings (user_id, invite_code, invite_code_seq, invite_only_enabled) VALUES (?, 'k7m2qa', 3, 0)`,
    )
    .run(ME);
});
afterEach(() => db.close());

/**
 * One device's publisher. `store` is the account records every own device reads (the intro door,
 * the directory secrets): pass one rig's store to another to put two devices on one account.
 */
function rig(
  over: {
    intro?: unknown;
    deviceId?: string;
    store?: Map<string, unknown>;
    pendingRename?: { value: string | null };
  } = {},
) {
  const store = over.store ?? new Map<string, unknown>();
  const deviceId = over.deviceId ?? MY_DEVICE;
  /** What the read connection still answers for the intro door (lagging a commit), when set. */
  const lagging: { intro?: unknown } = {};
  if (over.intro !== null && !store.has("intro:self"))
    store.set("intro:self", over.intro ?? DOOR_1);
  const puts: Array<{ key: DirectoryForm; body: DirectorySecretBody }> = [];
  const queued: OutboxOpInput[] = [];
  const evaluations: Array<{ blinded: string[]; withoutSession: unknown }> = [];
  let tokensTaken = 0;
  const invoke: AnonymousInvoke = async <Req extends Record<string, unknown>, Res>(
    op: string,
    payload: Req,
    options: { withoutSession: true; timeoutMs: number },
  ): Promise<Res> => {
    expect(op).toBe("directory.evaluate");
    evaluations.push({
      blinded: payload.blinded as string[],
      withoutSession: options.withoutSession,
    });
    const out = blindEvaluateBatch(KEY, (payload.blinded as string[]).map(fromBase64));
    return { evaluated: out.evaluated.map(toBase64), proof: toBase64(out.proof) } as Res;
  };
  const listeners = new Map<string, Array<(p?: unknown) => void>>();
  const publisher = new DirectoryPublisher({
    userId: ME,
    deviceId,
    directory: {
      namespace: "devnet/test-ns",
      invoke,
      tokens: {
        refused: () => undefined,
        take: async (purpose: string) => {
          // The publisher spends the background (verify) budget, never the searches'.
          // MUTATION: `privateEvaluate(stale, "lookup", …)` — a device that spent its day's
          // searches can no longer publish a code it rotated.
          expect(purpose).toBe("verify");
          tokensTaken += 1;
          return { ...TOKEN, purpose: "verify" } as IntroToken;
        },
      },
    },
    records: {
      put: async (kind, key, body) => {
        expect(kind).toBe("directory-secret");
        // The real put validates first (AccountRecordSync.put); so does the double.
        validateRecordBody(kind, body);
        puts.push({ key, body });
        store.set(`${kind}:${key}`, body);
      },
      read: async (kind, key, tx) =>
        !tx && kind === "intro" && lagging.intro !== undefined
          ? lagging.intro
          : (store.get(`${kind}:${key}`) ?? null),
    },
    signAsThisDevice: async m => core.ed25519SignDetached(m, KEYS[deviceId].secretKey),
    db,
    outbox: {
      enqueue: async (_tx, op) => {
        // The real enqueue keys the row first (OutboxRepository): a payload its
        // family cannot key throws there, so it throws here too.
        orderKeyOf(op.op, op.payload as Record<string, unknown>);
        queued.push(op);
        return { outbox_id: `o${queued.length}` };
      },
      newestUnsettledOfOp: async (op, userId) => {
        expect([op, userId]).toEqual([USERNAME_SET_OP, ME]);
        const id = over.pendingRename?.value ?? null;
        return id ? { outbox_id: id } : null;
      },
    },
    emitter: {
      on: (event, handler) => {
        listeners.set(event, [...(listeners.get(event) ?? []), handler]);
        return () =>
          listeners.set(
            event,
            (listeners.get(event) ?? []).filter(h => h !== handler),
          );
      },
    },
    now: () => Date.UTC(2026, 10, 8, 10, 0, 0),
  });
  return {
    publisher,
    store,
    lagging,
    puts,
    queued,
    evaluations,
    tokens: () => tokensTaken,
    fire: (event: string, payload?: unknown) => listeners.get(event)?.forEach(h => h(payload)),
  };
}

interface PublishedRecord {
  form: DirectoryForm;
  blob: string;
  tag: string;
  door_min: number;
}
const recordOf = (op: OutboxOpInput) => op.payload.record as PublishedRecord;
const formsOf = (ops: OutboxOpInput[]) => ops.map(op => recordOf(op).form);

/** Open a queued record as a finder who typed `normalized` would; null for another form's row. */
function openAsFinder(op: OutboxOpInput, form: DirectoryForm, normalized: string) {
  const record = recordOf(op);
  if (record.form !== form) return null;
  const y = evaluate(KEY, directoryInput(form, normalized));
  return openIntroRecord(fromBase64(record.blob), introRecordKey(y, form), form);
}
const queuedFor = (ops: OutboxOpInput[], form: DirectoryForm) =>
  ops.filter(op => recordOf(op).form === form);

/** The account's roster: both its devices are listed. */
const roster = {
  userId: ME,
  identityKeyOf: (d: string) => KEYS[d]?.publicKey ?? null,
};

const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise(res => setImmediate(res));
};

describe("DirectoryPublisher.republish", () => {
  it("first time: one token for both forms, one publish per form a finder opens and the roster vouches for", async () => {
    // MUTATION: a token per form doubles the cost; a record sealed under anything but the
    // name's own y opens for no finder.
    const r = rig();
    expect(await r.publisher.republish()).toEqual({
      kind: "queued",
      published: ["username", "code"],
    });
    expect(r.tokens()).toBe(1);
    expect(r.evaluations).toHaveLength(1);
    expect(r.evaluations[0].blinded).toHaveLength(2);
    expect(r.evaluations[0].withoutSession).toBe(true);
    expect(JSON.stringify(r.evaluations).toLowerCase()).not.toMatch(/alice|k7m2qa/);
    expect(r.queued.map(op => op.op)).toEqual([DIRECTORY_PUBLISH_OP, DIRECTORY_PUBLISH_OP]);
    expect(formsOf(r.queued)).toEqual(["username", "code"]);
    for (const [form, typed, normalized] of [
      ["username", "alice_1", "alice_1"],
      ["code", "K7M2QA", "K7M2QA"],
    ] as const) {
      const [op] = queuedFor(r.queued, form);
      // MUTATION: the tag or the door left out — the server cannot order the record.
      expect({ tag: recordOf(op).tag, door_min: recordOf(op).door_min }).toEqual({
        tag: tagOf(form, normalized),
        door_min: DOOR_1.expires_min,
      });
      const rec = openAsFinder(op, form, typed);
      expect(rec).toMatchObject({
        form,
        userId: ME,
        introDoorId: DOOR_1.door_id,
        introDoorToken: DOOR_1.token,
        doorExpiresMin: DOOR_1.expires_min,
        deviceId: MY_DEVICE,
        publishedMin: Math.floor(Date.UTC(2026, 10, 8, 10) / 60_000),
      });
      expect(() => verifyIntroRecord(rec!, roster)).not.toThrow();
    }
    expect(r.puts.map(p => [p.key, p.body.value, p.body.published])).toEqual([
      ["username", "alice_1", "anchat-intro-record-v2:" + DOOR_1.door_id],
      ["code", "K7M2QA", "anchat-intro-record-v2:" + DOOR_1.door_id],
    ]);
  });

  it("nothing changed: nothing queued, no token", async () => {
    // MUTATION: drop the `published` comparison and every own-row change republishes.
    const r = rig();
    await r.publisher.republish();
    expect(await r.publisher.republish()).toEqual({ kind: "unchanged" });
    expect(r.tokens()).toBe(1);
    expect(r.queued).toHaveLength(2);
  });

  it("a new intro door: both records again, with no new token (y is kept), at the new door", async () => {
    const r = rig();
    await r.publisher.republish();
    r.store.set("intro:self", DOOR_2);
    expect(await r.publisher.republish()).toMatchObject({ published: ["username", "code"] });
    expect(r.tokens()).toBe(1);
    const [op] = queuedFor(r.queued.slice(2), "username");
    expect(openAsFinder(op, "username", "alice_1")?.introDoorToken).toBe(DOOR_2.token);
    expect(recordOf(op).door_min).toBe(DOOR_2.expires_min);
  });

  it("a new intro door just committed is read through the write connection, never the lagging read one", async () => {
    const r = rig();
    await r.publisher.republish();
    const old = r.store.get("intro:self");
    r.store.set("intro:self", DOOR_2);
    r.lagging.intro = old;
    // MUTATION (read on the read connection): "unchanged" — the old door stays published.
    expect(await r.publisher.republish()).toMatchObject({ published: ["username", "code"] });
  });

  it("a record sealed in the old format (published = the bare door id) is sealed again, with no new token", async () => {
    // V1 records named the door by its token alone, and a
    // finder could not deposit through it. The format is in the mark, so the
    // first pass of a v2 build reseals what a v1 build published.
    // MUTATION: compare `published` with the bare door id again.
    const r = rig();
    await r.publisher.republish();
    for (const form of ["username", "code"] as const) {
      const key = `directory-secret:${form}`;
      const body = r.store.get(key) as DirectorySecretBody;
      r.store.set(key, { ...body, published: DOOR_1.door_id });
    }
    expect(await r.publisher.republish()).toMatchObject({ published: ["username", "code"] });
    expect(r.tokens()).toBe(1);
    expect(
      openAsFinder(queuedFor(r.queued.slice(2), "code")[0], "code", "K7M2QA")?.introDoorId,
    ).toBe(DOOR_1.door_id);
  });

  it("a rename evaluates the new name alone, and the old name opens nothing new", async () => {
    const r = rig();
    await r.publisher.republish();
    db.raw.prepare(`UPDATE users SET username = 'alice_2' WHERE user_id = ?`).run(ME);
    expect(await r.publisher.republish()).toMatchObject({ published: ["username"] });
    expect(r.tokens()).toBe(2);
    expect(r.evaluations[1].blinded).toHaveLength(1);
    const op = r.queued[2];
    expect(openAsFinder(op, "username", "alice_2")?.userId).toBe(ME);
    expect(recordOf(op).tag).toBe(tagOf("username", "alice_2"));
    expect(() => openAsFinder(op, "username", "alice_1")).toThrow(
      expect.objectContaining({ code: "INTRO_RECORD_ABSENT" }),
    );
  });

  it("Invite Only publishes and removes nothing: the server's find skips the username record while it is on", async () => {
    const r = rig();
    await r.publisher.republish();
    db.raw.prepare(`UPDATE user_settings SET invite_only_enabled = 1 WHERE user_id = ?`).run(ME);
    expect(await r.publisher.republish()).toEqual({ kind: "unchanged" });
    db.raw.prepare(`UPDATE user_settings SET invite_only_enabled = 0 WHERE user_id = ?`).run(ME);
    expect(await r.publisher.republish()).toEqual({ kind: "unchanged" });
    expect(r.queued).toHaveLength(2);
  });

  it("an account Invite Only from the start publishes its username record too (turned off, it is found at once)", async () => {
    // MUTATION (the username withheld while Invite Only, as before): turning it off on a device
    // that publishes nothing for it leaves the name unfindable.
    db.raw.prepare(`UPDATE user_settings SET invite_only_enabled = 1 WHERE user_id = ?`).run(ME);
    const r = rig();
    expect(await r.publisher.republish()).toMatchObject({ published: ["username", "code"] });
  });

  it("the code record follows the code the server holds, never a draw; nothing is removed", async () => {
    const r = rig();
    await r.publisher.republish();
    // A code drawn here, not yet accepted (no seq): the server still holds K7M2QA.
    // MUTATION (publish the local code as it stands): a record sealed under a code the server
    // may refuse or another device may outrun.
    db.raw
      .prepare(
        `UPDATE user_settings SET invite_code = 'N3WC0D', invite_code_seq = NULL WHERE user_id = ?`,
      )
      .run(ME);
    expect(await r.publisher.republish()).toEqual({ kind: "unchanged" });
    // Another device's rotation outran it: no code is held here. Nothing is removed (a record
    // for a code the server replaced is reached by no tag).
    db.raw
      .prepare(`UPDATE user_settings SET invite_code = NULL, invite_code_seq = 9 WHERE user_id = ?`)
      .run(ME);
    expect(await r.publisher.republish()).toEqual({ kind: "unchanged" });
    // The rotation's mail lands with its seq: its code is published, under its tag.
    db.raw
      .prepare(
        `UPDATE user_settings SET invite_code = 'P3Q4R5', invite_code_seq = 9 WHERE user_id = ?`,
      )
      .run(ME);
    expect(await r.publisher.republish()).toMatchObject({ published: ["code"] });
    const op = r.queued[r.queued.length - 1];
    expect(openAsFinder(op, "code", "P3Q4R5")?.userId).toBe(ME);
    expect(recordOf(op).tag).toBe(tagOf("code", "P3Q4R5"));
  });

  it("with no intro door yet, nothing can be sealed", async () => {
    const noIntro = rig({ intro: null });
    expect(await noIntro.publisher.republish()).toEqual({ kind: "awaiting-intro" });
    expect(noIntro.tokens()).toBe(0);
    expect(noIntro.queued).toEqual([]);
  });

  it("a device that is not the primary publishes the code it rotated, at the seq the server accepted it", async () => {
    // The primary is closed (or on another account): the device that made the change publishes.
    const a = rig();
    await a.publisher.republish();
    const b = rig({ deviceId: OTHER_DEVICE, store: a.store });
    const stop = b.publisher.start();
    await settle();
    // Nothing changed for B on its start: the shared secrets say both forms are published.
    expect(b.queued).toEqual([]);
    // B's rotation is answered: the code is the server's at seq 7 (pairCodeAck), and the
    // settings emit wakes B's own publisher.
    db.raw
      .prepare(
        `UPDATE user_settings SET invite_code = 'P3Q4R5', invite_code_seq = 7 WHERE user_id = ?`,
      )
      .run(ME);
    // MUTATION (the settings subscription dropped): a rotation reaches the directory only when
    // some other trigger runs a pass, and the new code finds nobody until then.
    b.fire(`user_settings_changed:${ME}`);
    await settle();
    expect(formsOf(b.queued)).toEqual(["code"]);
    const rec = openAsFinder(b.queued[0], "code", "P3Q4R5")!;
    expect(rec.deviceId).toBe(OTHER_DEVICE);
    expect(() => verifyIntroRecord(rec, roster)).not.toThrow();
    expect(recordOf(b.queued[0]).tag).toBe(tagOf("code", "P3Q4R5"));
    stop();
  });

  it("follows the own row and the own settings, not anyone else's", async () => {
    // MUTATION: drop the userId filter and every contact's profile change spends work here;
    // drop the settings subscription and a code rotation leaves the old code findable.
    const r = rig();
    const stop = r.publisher.start();
    await settle();
    await r.publisher.republish();
    const afterStart = r.queued.length;
    expect(afterStart).toBe(2);
    db.raw.prepare(`UPDATE users SET username = 'alice_3' WHERE user_id = ?`).run(ME);
    r.fire("users_changed", { userId: "someone-else" });
    await settle();
    expect(r.queued.length).toBe(afterStart);
    r.fire("users_changed", { userId: ME });
    await settle();
    expect(r.queued.length).toBe(afterStart + 1);
    expect(openAsFinder(r.queued[afterStart], "username", "alice_3")?.userId).toBe(ME);
    db.raw
      .prepare(
        `UPDATE user_settings SET invite_code = 'p3q4r5', invite_code_seq = 4 WHERE user_id = ?`,
      )
      .run(ME);
    r.fire(`user_settings_changed:${ME}`);
    await settle();
    expect(r.queued.length).toBe(afterStart + 2);
    expect(openAsFinder(r.queued[afterStart + 1], "code", "P3Q4R5")?.userId).toBe(ME);
    stop();
    r.fire(`user_settings_changed:${ME}`);
    await settle();
    expect(r.queued.length).toBe(afterStart + 2);
  });
});

/**
 * The server, executed: directory-publish's statements store a
 * record only under the account's current tag of its form and, for that tag, a later door; a
 * find reads directory-find's statement. Any device publishes; the server keeps the newer.
 */
describe("any device publishes, the server keeps the newer record", () => {
  const ROOT = join(__dirname, "..", "..");
  const sqlOf = (fn: string) =>
    Object.fromEntries(
      (
        JSON.parse(readFileSync(join(ROOT, "tests", "vectors", `${fn}-ops.json`), "utf8")) as {
          name: string;
          sql: string;
        }[]
      ).map(v => [v.name, v.sql]),
    );
  const FIND = sqlOf("directory-find");
  const PUBLISH = sqlOf("directory-publish");

  let server: DatabaseSync;
  beforeEach(() => {
    server = new DatabaseSync(":memory:");
    server.exec(serverSchemaSql());
    server
      .prepare(
        `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at) VALUES (?, ?, 1, 't', 't')`,
      )
      .run(ME, tagOf("username", "alice_1"));
    server
      .prepare(
        `INSERT INTO user_settings (user_id, invite_only_enabled, invite_code_tag) VALUES (?, 0, ?)`,
      )
      .run(ME, tagOf("code", "K7M2QA"));
  });
  afterEach(() => server.close());

  /** directory-publish: one queued record, written by its form's statement; 1 stored, 0 stale. */
  const deliver = (op: OutboxOpInput): number => {
    const r = recordOf(op);
    const sql = PUBLISH[r.form === "username" ? "store a username record" : "store a code record"];
    return Number(
      server.prepare(sql).run(ME, r.form, r.blob, 1, r.tag, r.door_min, r.tag, ME).changes,
    );
  };
  /** directory-find: the record a tag reaches, or nothing (random bytes). */
  const find = (tag: string) =>
    (
      server.prepare(FIND["the record a tag reaches"]).all("username", tag, "code", tag) as Array<{
        blob: string;
      }>
    ).map(r => r.blob);
  const opens = (blob: string, form: DirectoryForm, normalized: string) =>
    openIntroRecord(
      fromBase64(blob),
      introRecordKey(evaluate(KEY, directoryInput(form, normalized)), form),
      form,
    );

  /** Invite Only set on the server (user-settings-update), and by sync on this device. */
  let seq = 10;
  const setInviteOnly = async (on: boolean) => {
    server
      .prepare(`UPDATE user_settings SET invite_only_enabled = ? WHERE user_id = ?`)
      .run(on ? 1 : 0, ME);
    seq += 1;
    const row = db.raw
      .prepare(`SELECT * FROM user_settings WHERE user_id = ?`)
      .get(ME) as unknown as UserSettingsRow;
    const handler = applyUserSettingsUpdated({
      userRepo: new UserRepository(db as never),
      userSettingsRepo: new UserSettingsRepository(db as never),
      selfUserId: () => ME,
    });
    const before = db.emitted.length;
    await db.runInTransaction(tx =>
      handler(
        { ...row, invite_only_enabled: on ? 1 : 0, server_seq: seq } as never,
        tx as never,
        {} as never,
      ),
    );
    return db.emitted.slice(before);
  };

  it("Invite Only on and off from a device that is not the primary, the primary absent: the name is hidden, then found", async () => {
    const primary = rig();
    await primary.publisher.republish();
    for (const op of primary.queued) expect(deliver(op)).toBe(1);
    const published = find(tagOf("username", "alice_1"));
    expect(published).toHaveLength(1);
    // Another device toggles; the primary runs nothing meanwhile. That device's publisher hears
    // the synced settings and has nothing to publish: nothing is removed.
    const other = rig({ deviceId: OTHER_DEVICE, store: primary.store });
    const stop = other.publisher.start();
    await settle();
    for (const e of await setInviteOnly(true)) other.fire(e.topic, e.payload);
    await settle();
    // MUTATION (the Invite Only term dropped from directory-find): the name finds an account
    // that hides it.
    expect(find(tagOf("username", "alice_1"))).toEqual([]);
    expect(find(tagOf("code", "K7M2QA"))).toHaveLength(1);
    for (const e of await setInviteOnly(false)) other.fire(e.topic, e.payload);
    await settle();
    expect(other.queued).toEqual([]);
    // The record never left: found again at once, opened under the name.
    expect(find(tagOf("username", "alice_1"))).toEqual(published);
    expect(opens(find(tagOf("username", "alice_1"))[0], "username", "alice_1")?.userId).toBe(ME);
    stop();
  });

  it("a rename from a device that is not the primary: found under the new name, not the old", async () => {
    const primary = rig();
    await primary.publisher.republish();
    for (const op of primary.queued) deliver(op);
    // The other device renames: the local row first, `username.set` queued and unanswered.
    const pendingRename = { value: "o-rename" as string | null };
    const other = rig({ deviceId: OTHER_DEVICE, store: primary.store, pendingRename });
    db.raw.prepare(`UPDATE users SET username = 'alice_2' WHERE user_id = ?`).run(ME);
    expect(await other.publisher.republish()).toMatchObject({ published: ["username"] });
    const op = other.queued[0];
    // MUTATION (no parent link): the record goes before the rename it is sealed for, is refused
    // stale, and the new name finds nobody until something publishes it again.
    expect(op.parent_outbox_id).toBe("o-rename");
    // Sent ahead of its rename, the server refuses it by name: the tag is not the current one.
    expect(deliver(op)).toBe(0);
    // The rename lands (username-set writes the new tag), then its child, the record.
    server
      .prepare(`UPDATE users SET username_tag = ? WHERE user_id = ?`)
      .run(tagOf("username", "alice_2"), ME);
    expect(deliver(op)).toBe(1);
    expect(opens(find(tagOf("username", "alice_2"))[0], "username", "alice_2")?.userId).toBe(ME);
    expect(find(tagOf("username", "alice_1"))).toEqual([]);
  });

  it("two devices publish out of order: the server keeps the newer and refuses the older by name", async () => {
    const a = rig();
    await a.publisher.republish();
    const aCode = queuedFor(a.queued, "code")[0];
    // The primary mints a new door and republishes on another device's store view.
    const b = rig({ deviceId: OTHER_DEVICE, store: new Map([["intro:self", DOOR_2]]) });
    await b.publisher.republish();
    const bCode = queuedFor(b.queued, "code")[0];
    // B (the newer door) lands first, then A (the older) arrives late.
    expect(deliver(bCode)).toBe(1);
    // MUTATION (the door term dropped in directory-publish): the late, older record replaces
    // the newer, and finders are sent to an older door.
    expect(deliver(aCode)).toBe(0);
    // The same record again is not newer either.
    expect(deliver(bCode)).toBe(0);
    expect(opens(find(tagOf("code", "K7M2QA"))[0], "code", "K7M2QA")?.introDoorId).toBe(
      DOOR_2.door_id,
    );
    // A device whose view lags publishes for a code the server already replaced: refused.
    server
      .prepare(`UPDATE user_settings SET invite_code_tag = ? WHERE user_id = ?`)
      .run(tagOf("code", "P3Q4R5"), ME);
    const lagging = rig({ deviceId: OTHER_DEVICE, store: new Map([["intro:self", DOOR_2]]) });
    db.raw.prepare(`UPDATE users SET username = NULL WHERE user_id = ?`).run(ME);
    await lagging.publisher.republish();
    // MUTATION (the current-tag term dropped): a record for a dead code is stored over the
    // account's row of the form.
    expect(deliver(queuedFor(lagging.queued, "code")[0])).toBe(0);
  });
});
