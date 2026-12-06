/**
 * Account records written by a LATER build ("Records written by later
 * builds", before the first release).
 *
 * A field this build does not know is no reason to refuse a record: it is kept, unjudged, has
 * no effect on the projection, and survives every merge and every rewrite by this build. A KNOWN
 * field that fails its check is still `record-malformed`, and the size bound still holds.
 */
import vectors from "../vectors/account-record.json";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, TEST_SEED, type RecordsHarness } from "../helpers/accountRecords";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import {
  AccountRecordError,
  MAX_RECORD_BLOB_BASE64,
  canonicalJson,
  carryUnknownFields,
  carryUnknownFieldsWithin,
  deriveRecordsRoot,
  isTombstone,
  mergeRecord,
  mergeRecordWithin,
  openRecord,
  sealRecord,
  sealedBase64Length,
  unknownFieldsOf,
  validateRecordBody,
  type ContactBody,
  type PlainRecord,
  type RecordBody,
  type RecordKind,
} from "@/data/crypto/v2/accountRecord";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";

const hex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
const ROOT = deriveRecordsRoot(hex(vectors.seed_hex));
const USER = vectors.user_id;
const NOW = 1_762_560_000_000;
const ctx = { nowMs: NOW, ownDeviceId: "dev-a" };
const FAR = 29_376_000 + 10_000_000; // a door's expiry (minutes) well past NOW

const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof AccountRecordError) return e.reason;
    return `other: ${(e as Error).message}`;
  }
  return "accepted";
};

const rec = (kind: RecordKind, key: string, setAt: number, body: unknown): PlainRecord => ({
  kind,
  key,
  setAt,
  body: body as RecordBody,
});

/** A contact as this build writes it. */
const known = (over: Partial<ContactBody> = {}): ContactBody => ({
  conversation_id: "dm-1",
  generation: 1,
  state: "active",
  state_at: 1000,
  doors_from_peer: [{ door_id: "d-1", token: "tok-1", expires_min: FAR, issuer_device: "dev-p" }],
  doors_to_peer: [
    {
      door_id: "d-9",
      token: "tok-9",
      expires_min: FAR,
      issued_by_device: "dev-a",
      handed_at: 1000,
    },
  ],
  exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
  peer_ring_key: { key: `${"A".repeat(43)}=`, generation: 2 },
  ...over,
});

/** The same contact as a later build writes it: new fields at the top and nested. */
const later = (over: Partial<ContactBody> = {}) => {
  const b = known(over) as unknown as Record<string, unknown> & ContactBody;
  return {
    ...b,
    later_field: { a: 1, b: [true, null, "s"] },
    exempt: { ...b.exempt, later_exempt: "x" },
    peer_ring_key: { ...b.peer_ring_key!, later_ring: { by: "dev-q" } },
    doors_to_peer: b.doors_to_peer.map(d => ({ ...d, later_door_flag: 7 })),
  };
};

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// -----------------------------------------------------------------------------
// 1. Read: known fields judged, unknown ones kept
// -----------------------------------------------------------------------------

describe("a record a later build wrote", () => {
  it("opens with its unknown fields kept, top-level and nested (the vector)", () => {
    const v = vectors.sealed[vectors.sealed.length - 1];
    const opened = openRecord({
      root: ROOT,
      userId: USER,
      recordId: v.record_id,
      blob: fromBase64(v.blob),
    });
    expect(opened.body).toEqual(v.body);
    // MUTATION (exact refuses an unknown field again): record-malformed.
    expect(unknownFieldsOf("contact", opened.body).sort()).toEqual([
      "contact.doors_to_peer[].later_door_flag",
      "contact.exempt.later_exempt",
      "contact.later_field",
      "contact.peer_ring_key.later_ring",
    ]);
  });

  it("is accepted for every kind, and a nested object of named fields too", () => {
    for (const [kind, body] of [
      ["mute", { muted_until: null, x: 1 }],
      ["conv-pin", { pinned: true, order: 0, x: [1] }],
      ["folder", { name: "W", order: 0, x: "y" }],
      ["notices-seen", { seen: [{ key: "system:a", until: 1, x: 1 }], x: 2 }],
      ["notices-closed", { deleted: [{ key: "a", until: 1, x: 1 }], dismissed: [], x: { y: 1 } }],
      ["requests-closed", { closed: ["direct:a"], x: null }],
      [
        "own-doors",
        {
          doors: [{ door_id: "o", token: "t", kind: "intro", expires_min: FAR, x: 1 }],
          x: true,
        },
      ],
      ["mute", { deleted: true, x: 1 }],
    ] as const) {
      expect([kind, reasonOf(() => validateRecordBody(kind, body))]).toEqual([kind, "accepted"]);
    }
    // A tombstone with a field beside `deleted` is still a tombstone.
    expect(isTombstone({ deleted: true, x: 1 })).toBe(true);
  });

  it("is still refused by name when a KNOWN field fails its check", () => {
    const bad: Loose[] = [
      { ...later(), state_at: "1000" },
      { ...later(), exempt: { ...later().exempt, ghost_trail: "no" } },
      { ...later(), peer_ring_key: { ...later().peer_ring_key, generation: "2" } },
      {
        ...later(),
        doors_to_peer: [{ ...later().doors_to_peer[0], handed_at: -1 }],
      },
      { ...later(), doors_from_peer: undefined },
    ];
    for (const b of bad) {
      // MUTATION (an unknown field skips the known checks): accepted.
      expect(reasonOf(() => validateRecordBody("contact", b))).toBe("record-malformed");
    }
    // A float anywhere, an unknown field included, is no canonical body.
    expect(
      reasonOf(() =>
        sealRecord({
          root: ROOT,
          userId: USER,
          kind: "mute",
          key: "c",
          setAt: 1,
          body: {
            muted_until: null,
            x: 1.5,
          } as never,
        }),
      ),
    ).toBe("record-malformed");
  });
});

// -----------------------------------------------------------------------------
// 2. Merge and rewrite carry them
// -----------------------------------------------------------------------------

describe("merge and rewrite by this build", () => {
  it("a contact merge carries both copies' unknown fields; on a clash the state winner's", () => {
    // This build's copy holds the later state (closed); the later build's copy, a field each.
    const mine: Loose = { ...known({ state: "closed", state_at: 2000 }), later_field: "mine" };
    const theirs: Loose = later();
    const a = mergeRecord(rec("contact", "p", 10, mine), rec("contact", "p", 9, theirs), ctx);
    const b = mergeRecord(rec("contact", "p", 9, theirs), rec("contact", "p", 10, mine), ctx);
    const body = a.body as Loose;
    expect(body.state).toBe("closed");
    // MUTATION (the merged body alone): every later field gone.
    // exempt: mine's taken whole (one set_at, mine the larger); theirs is the same value (no
    // identity), so the field mine lacks is added, never lost to the pick.
    expect(body.exempt.later_exempt).toBe("x");
    expect(body.peer_ring_key.later_ring).toEqual({ by: "dev-q" });
    expect(body.doors_to_peer[0].later_door_flag).toBe(7);
    // MUTATION (the loser's value on a clash): { a: 1, … }.
    expect(body.later_field).toBe("mine");
    // Symmetric: both sides converge on one body.
    expect(canonicalJson(b.body)).toBe(canonicalJson(a.body));
    // The other way round, the later build's state wins, and its value with it.
    const won = mergeRecord(
      rec("contact", "p", 10, { ...mine, state: "active", state_at: 1 }),
      rec("contact", "p", 9, later({ state: "closed", state_at: 3000 })),
      ctx,
    ).body as Loose;
    expect(won.later_field).toEqual({ a: 1, b: [true, null, "s"] });
  });

  it("a union merge of notice marks carries them at the top and on each mark", () => {
    const l = { seen: [{ key: "system:a", until: NOW }], x: "local" };
    const r = {
      seen: [
        { key: "system:a", until: NOW, m: 1 },
        { key: "system:b", until: NOW },
      ],
    };
    const merged = mergeRecord(
      rec("notices-seen", "self", 5, l),
      rec("notices-seen", "self", 4, r),
      ctx,
    ).body as Loose;
    expect(merged).toEqual({
      seen: [
        { key: "system:a", until: NOW, m: 1 },
        { key: "system:b", until: NOW },
      ],
      x: "local",
    });
  });

  it("a last-writer-wins kind keeps the winner whole", () => {
    const merged = mergeRecord(
      rec("mute", "c", 5, { muted_until: null }),
      rec("mute", "c", 4, { muted_until: null, x: 1 }),
      ctx,
    );
    expect(merged.body).toEqual({ muted_until: null });
  });

  it("a rewrite keeps what it does not know, and only that", () => {
    const held = { ...later(), handover_refused: { at: 1, wait_ms: 2 } } as unknown as RecordBody;
    // The writer builds from the known fields: it clears a known one and changes another.
    const next = known({ state_at: 5000 });
    const out = carryUnknownFields("contact", next, held) as Loose;
    expect(out.state_at).toBe(5000);
    expect(out.handover_refused).toBeUndefined(); // known, cleared: not brought back
    expect(out.later_field).toEqual({ a: 1, b: [true, null, "s"] });
    expect(out.exempt.later_exempt).toBe("x");
    expect(out.doors_to_peer[0].later_door_flag).toBe(7);
    expect(next).not.toHaveProperty("later_field"); // never mutated
    // A door the writer removed takes its fields with it; a tombstone carries nothing.
    expect(
      (carryUnknownFields("contact", known({ doors_to_peer: [] }), held) as Loose).doors_to_peer,
    ).toEqual([]);
    expect(
      carryUnknownFields("mute", { deleted: true }, { muted_until: null, x: 1 } as never),
    ).toEqual({ deleted: true });
  });
});

// -----------------------------------------------------------------------------
// 3. The size bound still holds
// -----------------------------------------------------------------------------

describe("the size bound", () => {
  it("an unknown field counts toward it: at the seal, after a merge, and at the open", () => {
    const big = "x".repeat(MAX_RECORD_BLOB_BASE64);
    expect(
      reasonOf(() =>
        sealRecord({
          root: ROOT,
          userId: USER,
          kind: "mute",
          key: "c",
          setAt: 1,
          body: {
            muted_until: null,
            later: big,
          } as never,
        }),
      ),
    ).toBe("record-too-large");
    // Two copies that each seal, merged into one that does not.
    const half = "y".repeat(14_000);
    const l = { seen: [], la: half };
    const r = { seen: [], lb: half };
    for (const body of [l, r]) {
      expect(
        reasonOf(() =>
          sealRecord({
            root: ROOT,
            userId: USER,
            kind: "notices-seen",
            key: "self",
            setAt: 1,
            body: body as never,
          }),
        ),
      ).toBe("accepted");
    }
    const merged = mergeRecord(
      rec("notices-seen", "self", 2, l),
      rec("notices-seen", "self", 1, r),
      ctx,
    );
    expect(reasonOf(() => sealRecord({ root: ROOT, userId: USER, ...merged }))).toBe(
      "record-too-large",
    );
    // A blob past the bound is refused before it is opened.
    expect(
      reasonOf(() =>
        openRecord({
          root: ROOT,
          userId: USER,
          recordId: "0".repeat(32),
          blob: new Uint8Array((MAX_RECORD_BLOB_BASE64 / 4) * 3 + 3),
        }),
      ),
      // Its own name: never settled as this device's own put refused for its size.
      // MUTATION (record-too-large): the flusher closes this device's put for good.
    ).toBe("record-received-too-large");
  });

  it("measures a record exactly as the seal does", () => {
    for (const body of [{ muted_until: null }, { muted_until: null, x: "z".repeat(5000) }]) {
      const r = rec("mute", "c", 1_804_861_447_168_001, body);
      const sealed = sealRecord({ root: ROOT, userId: USER, ...r });
      expect(sealedBase64Length(r, USER)).toBe(Math.ceil(sealed.blob.length / 3) * 4);
    }
  });

  it("a merge past the bound leaves out carried fields by name, the loser's first, never known ones", () => {
    const half = "y".repeat(14_000);
    const l = rec("notices-seen", "self", 2, { seen: [{ key: "system:a", until: NOW }], la: half });
    const r = rec("notices-seen", "self", 1, { seen: [{ key: "system:b", until: NOW }], lb: half });
    const both = mergeRecordWithin(l, r, { ...ctx, userId: USER });
    // MUTATION (the full merge kept): a record every seal refuses, stored for good.
    expect(both.unknownDropped).toBe("loser");
    expect(both.record.body).toEqual({
      seen: [
        { key: "system:a", until: NOW },
        { key: "system:b", until: NOW },
      ],
      la: half,
    });
    expect(reasonOf(() => sealRecord({ root: ROOT, userId: USER, ...both.record }))).toBe(
      "accepted",
    );
    // The winner's alone past it too: every carried field goes; the known merge stands.
    const big = "w".repeat(24_000);
    const none = mergeRecordWithin(
      rec("notices-seen", "self", 2, { seen: [], la: big }),
      rec("notices-seen", "self", 1, { seen: [], lb: big }),
      { ...ctx, userId: USER },
    );
    expect(none).toEqual({
      record: rec("notices-seen", "self", 2, { seen: [] }),
      unknownDropped: "all",
    });
    // What fits is merged whole.
    expect(
      mergeRecordWithin(l, rec("notices-seen", "self", 1, { seen: [], lb: "b" }), {
        ...ctx,
        userId: USER,
      }).unknownDropped,
    ).toBeNull();
  });

  it("a rewrite whose carried fields would not fit is the writer's body alone, by name", () => {
    const big = "w".repeat(20_000);
    const held = { seen: [], later: big } as unknown as RecordBody;
    const seen = Array.from({ length: 60 }, (_, i) => ({
      key: `system:${String(i).padStart(3, "0")}${"k".repeat(180)}`,
      until: NOW,
    }));
    const r = rec("notices-seen", "self", 9, { seen });
    expect(carryUnknownFieldsWithin(r, held, USER)).toEqual({ body: { seen }, dropped: true });
    expect(
      carryUnknownFieldsWithin(rec("notices-seen", "self", 9, { seen: [] }), held, USER),
    ).toEqual({ body: { seen: [], later: big }, dropped: false });
  });
});

describe("a field rides with the value it was written beside", () => {
  const K1 = `${"A".repeat(43)}=`;
  const K2 = `${"B".repeat(43)}=`;

  it("a merged ring key keeps the unknown fields of the copy it was taken from", () => {
    // Local wins the relation (closed); remote holds the newer ring key.
    const local: Loose = {
      ...known({ state: "closed", state_at: 2000 }),
      peer_ring_key: { key: K1, generation: 1, later_ring: "for-K1" },
    };
    const remote: Loose = {
      ...known(),
      peer_ring_key: { key: K2, generation: 2, later_ring: "for-K2" },
    };
    for (const [a, b] of [
      [local, remote],
      [remote, local],
    ]) {
      const body = mergeRecord(rec("contact", "p", 1, a), rec("contact", "p", 1, b), ctx)
        .body as Loose;
      expect(body.state).toBe("closed");
      // MUTATION (the state winner's unknown fields on every merged object): "for-K1", a value
      //   no build wrote.
      expect(body.peer_ring_key).toEqual({ key: K2, generation: 2, later_ring: "for-K2" });
    }
    // exempt taken whole from the copy with the later set_at keeps that copy's fields.
    const ex = (set_at: number, later: string) => ({
      ghost_trail: false,
      wallet_cloak: false,
      voice_mask: false,
      set_at,
      later,
    });
    const merged = mergeRecord(
      rec("contact", "p", 1, { ...local, exempt: ex(1, "old") }),
      rec("contact", "p", 1, { ...remote, exempt: ex(5, "new") }),
      ctx,
    ).body as Loose;
    expect(merged.exempt).toEqual(ex(5, "new"));
  });

  it("a rewrite that replaces a value with another identity does not inherit its fields", () => {
    const held = {
      ...known(),
      peer_ring_key: { key: K1, generation: 1, later_ring: "for-K1" },
      exempt: { ...known().exempt, later_exempt: "x" },
    } as unknown as RecordBody;
    const newKey = carryUnknownFields(
      "contact",
      known({
        peer_ring_key: { key: K2, generation: 2 },
        exempt: { ...known().exempt, set_at: 9 },
      }),
      held,
    ) as Loose;
    expect(newKey.peer_ring_key).toEqual({ key: K2, generation: 2 });
    // exempt has no identity: a change of a setting keeps the later build's field.
    expect(newKey.exempt.later_exempt).toBe("x");
    // The same key rewritten (a fresh object) keeps them.
    const sameKey = carryUnknownFields(
      "contact",
      known({ peer_ring_key: { key: K1, generation: 1 } }),
      held,
    ) as Loose;
    expect(sameKey.peer_ring_key.later_ring).toBe("for-K1");
  });
});

describe("names a record never holds", () => {
  it("refuses __proto__, constructor and prototype at any depth, and an unknown top-level deleted", () => {
    const parsed = [
      '{"muted_until":null,"__proto__":{"polluted":true}}',
      '{"muted_until":null,"constructor":1}',
      '{"muted_until":null,"prototype":1}',
      '{"deleted":true,"__proto__":{"x":1}}',
    ].map(j => JSON.parse(j) as unknown);
    for (const body of parsed) {
      // MUTATION (kept as unknown fields): accepted, and a carry sets the body's prototype.
      expect(reasonOf(() => validateRecordBody("mute", body))).toBe("record-malformed");
    }
    const nested = JSON.parse(
      JSON.stringify(later()).replace('"later_exempt"', '"__proto__"'),
    ) as unknown;
    expect(reasonOf(() => validateRecordBody("contact", nested))).toBe("record-malformed");
    // `deleted` is reserved at the top level: only `true`, and only as a tombstone.
    expect(reasonOf(() => validateRecordBody("mute", { muted_until: null, deleted: false }))).toBe(
      "record-malformed",
    );
    expect(
      reasonOf(() => validateRecordBody("notices-closed", { deleted: [], dismissed: [] })),
    ).toBe("accepted");
  });
});

// -----------------------------------------------------------------------------
// 4. Over the wire: laid, projected, rewritten, put back intact
// -----------------------------------------------------------------------------

function recordServer() {
  const rows = new Map<string, { version: number; blob: string }>();
  return {
    rows,
    invoke: (async (op: string, p: Record<string, unknown>) => {
      if (op === "account-record.put") {
        const id = p.record_id as string;
        const cur = rows.get(id);
        if ((cur?.version ?? 0) !== p.expected_version) {
          throw new RpcError({
            code: "RECORD_VERSION_CONFLICT" as never,
            message: "version",
            retryable: false,
            details: cur ? { version: cur.version, blob: cur.blob } : { version: 0 },
          });
        }
        const version = (cur?.version ?? 0) + 1;
        rows.set(id, { version, blob: p.blob as string });
        return { version };
      }
      if (op === "account-records.list") {
        const after = (p.after_record_id as string | undefined) ?? "";
        const ids = [...rows.keys()].filter(id => id > after).sort();
        return { records: ids.map(id => ({ record_id: id, ...rows.get(id)! })), more: false };
      }
      throw new Error(`unexpected ${op}`);
    }) as unknown as RpcClient["invoke"],
  };
}

async function flush(f: LocalDbFixture, h: RecordsHarness) {
  const rows = f.raw
    .prepare(`SELECT * FROM outbox WHERE op LIKE 'account-record.%' AND status = 'PENDING'`)
    .all() as unknown as OutboxRow[];
  for (const row of rows) {
    f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(row.outbox_id);
    await h.sync.send(row);
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

describe("between a later build's device and this build's", () => {
  const myRoot = deriveRecordsRoot(TEST_SEED);
  const fs: LocalDbFixture[] = [];
  afterEach(async () => {
    for (const f of fs.splice(0)) await f.close();
  });
  const device = async (server: ReturnType<typeof recordServer>, deviceId: string) => {
    const f = await makeLocalDb();
    fs.push(f);
    return { f, h: makeRecords(f, { userId: USER, rpc: server, deviceId }) };
  };

  it("lays and projects it as usual, rewrites it, and puts it back with every later field", async () => {
    const server = recordServer();
    const newer = await device(server, "dev-new");
    const mine = await device(server, "dev-mine");
    await newer.f.db.runInTransaction(tx => newer.h.sync.put("contact", "peer-1", later(), tx));
    await flush(newer.f, newer.h);

    await mine.h.sync.ensureListed();
    // Laid whole; projected exactly as the known fields alone would be.
    expect(await mine.h.sync.read("contact", "peer-1")).toEqual(later());
    expect(mine.f.raw.prepare(`SELECT * FROM contacts`).get()).toEqual({
      peer_user_id: "peer-1",
      conversation_id: "dm-1",
      generation: 1,
      state: "active",
      updated_ms: 1000,
      via_groups: "[]",
    });

    // A writer of this build rewrites it from the fields it knows.
    await mine.f.db.runInTransaction(tx =>
      mine.h.sync.put("contact", "peer-1", known({ state: "closed", state_at: 2000 }), tx),
    );
    // MUTATION (put stores the writer's body as is): the later fields are gone here and for all.
    expect(await mine.h.sync.read("contact", "peer-1")).toEqual(
      later({ state: "closed", state_at: 2000 }),
    );
    await flush(mine.f, mine.h);
    const [id] = [...server.rows.keys()];
    const back = openRecord({
      root: myRoot,
      userId: USER,
      recordId: id,
      blob: fromBase64(server.rows.get(id)!.blob),
    });
    expect(back.body).toEqual(later({ state: "closed", state_at: 2000 }));
  });

  it("merges a later build's copy over this device's unsent change, every later field kept", async () => {
    const server = recordServer();
    const newer = await device(server, "dev-new");
    const mine = await device(server, "dev-mine");
    await mine.h.sync.ensureListed();
    await mine.f.db.runInTransaction(tx =>
      mine.h.sync.put("contact", "peer-1", known({ via_groups: ["g-1"] }), tx),
    );
    await newer.f.db.runInTransaction(tx => newer.h.sync.put("contact", "peer-1", later(), tx));
    await flush(newer.f, newer.h);
    // This device's put loses the compare-and-set, merges what it lost to, and puts the merge.
    await flush(mine.f, mine.h);
    await flush(mine.f, mine.h);
    const held = (await mine.h.sync.read("contact", "peer-1")) as Loose;
    expect(held.via_groups).toEqual(["g-1"]);
    expect(held.later_field).toEqual({ a: 1, b: [true, null, "s"] });
    expect(held.doors_to_peer[0].later_door_flag).toBe(7);
    const [id] = [...server.rows.keys()];
    const back = openRecord({
      root: myRoot,
      userId: USER,
      recordId: id,
      blob: fromBase64(server.rows.get(id)!.blob),
    }).body as Loose;
    expect(back).toEqual(held);
  });

  it("a merge past the bound is put, its loser's carried fields left out by name", async () => {
    const server = recordServer();
    let clock = NOW;
    const at = async (deviceId: string) => {
      const f = await makeLocalDb();
      fs.push(f);
      return { f, h: makeRecords(f, { userId: USER, rpc: server, deviceId, now: () => clock }) };
    };
    const newer = await at("dev-new");
    const mine = await at("dev-mine");
    await mine.h.sync.ensureListed();
    const half = "y".repeat(14_000);
    await newer.f.db.runInTransaction(tx =>
      newer.h.sync.put("notices-seen", "self", { seen: [], lb: half } as never, tx),
    );
    clock += 1000;
    await mine.f.db.runInTransaction(tx =>
      mine.h.sync.put("notices-seen", "self", { seen: [], la: half } as never, tx),
    );
    await flush(newer.f, newer.h);
    await flush(mine.f, mine.h); // loses the compare-and-set, merges within the bound
    await flush(mine.f, mine.h); // puts the merge
    const [id] = [...server.rows.keys()];
    expect(server.rows.get(id)!.version).toBe(2);
    expect(
      openRecord({
        root: myRoot,
        userId: USER,
        recordId: id,
        blob: fromBase64(server.rows.get(id)!.blob),
      }).body,
    ).toEqual({ seen: [], la: half });
  });
});
