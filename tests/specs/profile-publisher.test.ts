/**
 * The read-modify-write the outbox flusher
 * performs when it sends a `profile.publish` — the real `ProfilePublisher` over
 * REAL SQLite and the real key repository, against a server that models the one
 * rule that matters (a compare-and-set on `expected_version`, and a request
 * answered once per nonce).
 *
 * RULE FOR THIS FILE: every assertion traces to a stated rule of the publish or to the
 * invariants of the module header (seal at send, a new root only after the
 * server's answer, a lost race is not a failure).
 */
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { openProfileBlob } from "@/data/crypto/v2/profileBlob";
import { PROFILE_TIER_FULL, deriveProfileKey } from "@/data/crypto/v2/profileKeys";
import { AVATAR_OWN_UPLOAD } from "@/data/crypto/v2/profileWire";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import {
  MAX_CAS_ATTEMPTS,
  ProfileEscrowKeyUnverifiedError,
  ProfileEscrowKeyWaitingError,
  ProfileOwnerKeyLostError,
  ProfileOwnerKeyStaleError,
  ProfileRotationSupersededError,
  ProfileServerRollbackError,
  ProfilePublisher,
  classifyPublishFailure,
  type ProfilePublisherDeps,
} from "@/infrastructure/profile/ProfilePublisher";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { fakeSealer, makeOwner } from "../helpers/profileFixture";

const owner = makeOwner("marta");

interface Stored {
  epoch: number;
  version: number;
  full_blob: string;
  card_blob: string;
}

/** The server: a profile row with a compare-and-set, and one answer per nonce. */
function makeServer() {
  const s = {
    stored: null as Stored | null,
    publishes: [] as Array<Record<string, unknown>>,
    answers: new Map<string, unknown>(),
    /** Run once, just before the next publish is judged: another device got there first. */
    beforeJudging: null as null | (() => void | Promise<void>),
    loseNextAnswer: false,
    alwaysConflict: false,
    invoke: async (op: string, payload: Record<string, unknown>) => {
      if (op === "profile.fetch") {
        return {
          profiles: [
            s.stored
              ? { user_id: owner.userId, status: "ok", ...s.stored }
              : { user_id: owner.userId, status: "not_published" },
          ],
        };
      }
      if (op !== "profile.publish") throw new Error(`unscripted ${op}`);
      s.publishes.push(payload);
      const nonce = String(payload.nonce);
      if (s.answers.has(nonce)) return s.answers.get(nonce);
      const hook = s.beforeJudging;
      s.beforeJudging = null;
      await hook?.();
      const current = s.stored?.version ?? 0;
      if (s.alwaysConflict || payload.expected_version !== current) {
        throw new RpcError({
          code: "CONFLICT",
          message: "profile_version",
          retryable: false,
          details: { reason: "profile_version", current_version: current },
        });
      }
      s.stored = {
        epoch: payload.epoch as number,
        version: current + 1,
        full_blob: payload.full_blob as string,
        card_blob: payload.card_blob as string,
      };
      const answer = { version: current + 1 };
      s.answers.set(nonce, answer);
      if (s.loseNextAnswer) {
        s.loseNextAnswer = false;
        throw new RpcError({ code: "NOT_CONNECTED", message: "answer lost", retryable: true });
      }
      return answer;
    },
  };
  return s;
}

interface Device {
  f: LocalDbFixture;
  keys: ProfileKeyRepository;
  payloads: Map<string, string>;
  published: Array<{ userId: string; epoch: number; version: number; rotated: boolean }>;
  /** Each change-notice queueing the landing asked for, with the own version its tx saw. */
  notices: Array<{ epoch: number; version: number; versionInTx: number | null }>;
  publisher: ProfilePublisher;
  row: (payload: Record<string, unknown>, id?: string) => OutboxRow;
  user: () => Record<string, unknown>;
  setLocal: (cols: Record<string, unknown>) => void;
  /** Each epoch the publisher asked the escrow to seal for. */
  escrowCalls: number[];
  /** How many times an account-record pull was asked for. */
  pulls: () => number;
  /** The account's OTHER publishes still to be sent (pending, in flight or parked). */
  queued: Array<{ outbox_id: string; payload: string }>;
}

async function makeDevice(
  server: ReturnType<typeof makeServer>,
  over: Partial<ProfilePublisherDeps> = {},
  opts: { root?: boolean } = {},
): Promise<Device> {
  const f = await makeLocalDb();
  const keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  f.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, bio, is_active, status, created_at, updated_at)
       VALUES (?, 'Marta', 'Marta K', 'local bio', 1, 'OFFLINE', 't', 't')`,
    )
    .run(owner.userId);
  if (opts.root !== false) {
    await f.db.runInTransaction(tx =>
      keys.saveOwn(
        { userId: owner.userId, epoch: 1, root: owner.root, version: 0, dirty: false },
        tx,
      ),
    );
  }
  const payloads = new Map<string, string>();
  const published: Device["published"] = [];
  const notices: Device["notices"] = [];
  const escrowCalls: number[] = [];
  let pulls = 0;
  const queued: Device["queued"] = [];
  const publisher = new ProfilePublisher({
    rpc: server as never,
    db: f.db,
    outbox: {
      updatePayload: async (id, payload) => {
        payloads.set(id, JSON.stringify(payload));
        return 1;
      },
      unsettledOrParkedPayloads: async () => queued,
    },
    keys,
    // A rotation carries the keyring; what it seals is profile-keyring.test.ts's.
    keyring: {
      sealForRotation: async () => ({ expected_version: 0, suite: 1, ciphertext: "AAAA" }),
    },
    // Every new epoch carries the escrow; what it seals is profile-escrow-crypto's.
    escrow: {
      sealFor: async i => {
        escrowCalls.push(i.epoch);
        return { kind: "sealed", suite: 1, sealed: `escrow-e${i.epoch}` };
      },
    },
    requestRecordsPull: () => {
      pulls += 1;
    },
    // The roster head a publish names: version 1 unless a test moves it.
    rosterVersion: async () => 1,
    refreshOwnRoster: async () => undefined,
    signerKey: async (_u, deviceId) =>
      deviceId === owner.deviceId ? owner.device.publicKey : null,
    deviceId: async () => owner.deviceId,
    // Nothing is asked of the other devices here: no root means 'waiting'.
    ownerKeyMissing: async () => "waiting",
    signer: async () => ({ deviceId: owner.deviceId, secretKey: owner.device.secretKey }),
    onProfilePublished: e => {
      published.push(e);
    },
    queueChangeNotices: async (tx, e) => {
      const own = await keys.getOwn(e.userId, tx);
      notices.push({ epoch: e.epoch, version: e.version, versionInTx: own?.version ?? null });
    },
    changeNoticeTargets: async () => [],
    regrantNewEpoch: async () => undefined,
    ...over,
  });
  let n = 0;
  return {
    f,
    keys,
    payloads,
    published,
    notices,
    publisher,
    escrowCalls,
    pulls: () => pulls,
    queued,
    row: (payload, id = `ob-${++n}`) => {
      const r = {
        outbox_id: id,
        op: "profile.publish",
        idempotency_key: `${owner.userId}:profile:${id}`,
        payload: JSON.stringify(payload),
      } as unknown as OutboxRow;
      return r;
    },
    user: () =>
      f.raw.prepare(`SELECT * FROM users WHERE user_id = ?`).get(owner.userId) as Record<
        string,
        unknown
      >,
    setLocal: cols => {
      for (const [k, v] of Object.entries(cols)) {
        f.raw.prepare(`UPDATE users SET ${k} = ? WHERE user_id = ?`).run(v as never, owner.userId);
      }
    },
  };
}

/** A rotation names the epoch it leaves: here, the epoch-1 root every device starts on. */
const publish = (fields: string[], rotate = false, rotateFrom = 1) => ({
  user_id: owner.userId,
  fields,
  rotate,
  rotate_from: rotate ? rotateFrom : null,
});

/** What a reader holding the owner's keys makes of what the server stores. */
function readStored(server: ReturnType<typeof makeServer>, root = owner.root) {
  const st = server.stored!;
  const key = deriveProfileKey(root, PROFILE_TIER_FULL, owner.userId, st.epoch);
  const out = openProfileBlob({
    userId: owner.userId,
    blob: fromBase64(st.full_blob),
    signerKeyOf: id => (id === owner.deviceId ? owner.device.publicKey : null),
    applied: null,
    held: () => ({ epoch: st.epoch, key }),
  });
  if (out.status !== "opened") throw new Error(`stored profile did not open: ${out.status}`);
  return out.plaintext;
}

const devices: Device[] = [];
afterEach(async () => {
  for (const d of devices.splice(0)) await d.f.close();
});
const device = async (...a: Parameters<typeof makeDevice>) => {
  const d = await makeDevice(...a);
  devices.push(d);
  return d;
};

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

describe("the first publish and the edits after it", () => {
  it("the first publish (nothing on the server) is the whole local row, version 1, epoch 1", async () => {
    const server = makeServer();
    const d = await device(server);
    const ack = await d.publisher.publish(d.row(publish(["username"])));

    expect(ack).toEqual({ version: 1, epoch: 1, rotated: false });
    expect(server.publishes[0].expected_version).toBe(0);
    expect(readStored(server)).toMatchObject({
      username: "Marta",
      displayName: "Marta K",
      bio: "local bio",
      version: 1,
    });
    // The result is this device's too: the version, the tier and the digest on the row.
    expect(d.user()).toMatchObject({ profile_version: 1, profile_epoch: 1, profile_tier: 1 });
    expect((await d.keys.getOwnFresh(owner.userId))?.version).toBe(1);
    expect(d.published).toEqual([{ userId: owner.userId, epoch: 1, version: 1, rotated: false }]);
  });

  it("an edit replaces only the NAMED fields with the local row's values; the rest stays what the server holds", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));

    // The local row drifted on a field this row does not name (it is stale; a sibling owns it).
    d.setLocal({ display_name: "Marta Renamed", bio: "stale local bio" });
    await d.publisher.publish(d.row(publish(["display_name"])));

    expect(readStored(server)).toMatchObject({
      displayName: "Marta Renamed",
      bio: "local bio",
      version: 2,
    });
    expect(server.publishes[1].expected_version).toBe(1);
  });

  it("sends the avatar claim: the new file and the one it replaces", async () => {
    const server = makeServer();
    const d = await device(server);
    d.setLocal({ profile_picture_url: "ipfs://bafyone", avatar_encryption_key: "01".repeat(32) });
    await d.publisher.publish(d.row(publish(["avatar"])));
    expect(server.publishes[0].avatar_claim).toEqual({ cid: "bafyone", prev_cid: null });
    expect(readStored(server).avatar.kind).toBe(AVATAR_OWN_UPLOAD);

    d.setLocal({ profile_picture_url: "ipfs://bafytwo", avatar_encryption_key: "02".repeat(32) });
    await d.publisher.publish(d.row(publish(["avatar"])));
    expect(server.publishes[1].avatar_claim).toEqual({ cid: "bafytwo", prev_cid: "bafyone" });

    // No avatar change: no claim at all.
    await d.publisher.publish(d.row(publish(["bio"])));
    expect(server.publishes[2].avatar_claim).toBeUndefined();
  });

  it("the wire carries the signing device and no plaintext", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));
    const wire = server.publishes[0];
    expect(wire.sender_device_id).toBe(owner.deviceId);
    expect(Object.keys(wire).sort()).toEqual(
      [
        "card_blob",
        // The first publish creates epoch 1: it carries the escrow.
        "escrow",
        "epoch",
        "expected_version",
        "full_blob",
        "nonce",
        "sender_device_id",
        "user_id",
      ].sort(),
    );
    expect(JSON.stringify(wire)).not.toMatch(/Marta|local bio/);
  });
});

describe("two devices editing different fields converge", () => {
  it("a lost compare-and-set is not a failure: the loser re-reads, re-applies its own field, and BOTH edits stand", async () => {
    const server = makeServer();
    const a = await device(server);
    const b = await device(server);
    await a.publisher.publish(a.row(publish(["username"]))); // v1, from A

    // A renames; B edits the bio. A's publish reaches the server while B's is
    // being judged, and wins the position.
    a.setLocal({ display_name: "A's name" });
    b.setLocal({ bio: "B's bio" });
    server.beforeJudging = async () => {
      await a.publisher.publish(a.row(publish(["display_name"])));
    };
    const ack = await b.publisher.publish(b.row(publish(["bio"])));

    // B's first try (expected 1) lost to A's (expected 1, landed v2); B rebuilt on v2.
    expect(server.publishes.map(p => p.expected_version)).toEqual([0, 1, 1, 2]);
    expect(ack.version).toBe(3);
    // MUTATION: a loser that re-sent its first request, or rebuilt from its own
    // local row alone, would drop A's name or B's bio.
    expect(readStored(server)).toMatchObject({
      displayName: "A's name",
      bio: "B's bio",
      version: 3,
    });
  });

  it("the loser's retry carries a NEW nonce and the new expected_version; the winner's requests are untouched", async () => {
    const server = makeServer();
    const a = await device(server);
    const b = await device(server);
    await b.publisher.publish(b.row(publish(["username"]))); // v1
    b.setLocal({ bio: "B's bio" });
    // Two of A's publishes reach the server while B's is being judged.
    server.beforeJudging = async () => {
      await a.publisher.publish(a.row(publish(["display_name"])));
      await a.publisher.publish(a.row(publish(["display_name"])));
    };
    const ack = await b.publisher.publish(b.row(publish(["bio"])));

    expect(server.publishes.map(p => p.expected_version)).toEqual([0, 1, 1, 2, 3]);
    const [first, second] = [server.publishes[1], server.publishes[4]];
    expect(first.nonce).not.toBe(second.nonce);
    expect(ack.version).toBe(4);
  });

  it("gives up after MAX_CAS_ATTEMPTS lost races with a RETRYABLE conflict, never a final refusal", async () => {
    const server = makeServer();
    const d = await device(server);
    server.alwaysConflict = true;
    const err = await d.publisher.publish(d.row(publish(["username"]))).catch(e => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe("CONFLICT");
    expect((err as RpcError).retryable).toBe(true);
    expect(server.publishes.length).toBe(MAX_CAS_ATTEMPTS);
    // MUTATION: a loop that stops at the first conflict surfaces a final-looking failure at once.
    expect(classifyPublishFailure(err)).toBe("lost-race");
  });
});

describe("seal at send — a retry resends the same bytes", () => {
  it("a lost answer: the sealed request is in the row, and the retry sends the SAME nonce and blobs; the server writes once", async () => {
    const server = makeServer();
    const d = await device(server);
    server.loseNextAnswer = true;
    const first = d.row(publish(["username"]), "ob-1");

    await expect(d.publisher.publish(first)).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    // The flusher keeps the row with whatever the publisher stored in it.
    const persisted = JSON.parse(d.payloads.get("ob-1")!) as Record<string, unknown>;
    expect(persisted.sealed).toBeDefined();
    expect(server.stored?.version).toBe(1);

    const retry = { ...first, payload: JSON.stringify(persisted) } as OutboxRow;
    const ack = await d.publisher.publish(retry);
    expect(ack.version).toBe(1);
    expect(server.publishes.length).toBe(2);
    expect(server.publishes[1].nonce).toBe(server.publishes[0].nonce);
    expect(server.publishes[1].full_blob).toBe(server.publishes[0].full_blob);
    expect(server.stored?.version).toBe(1); // not 2
    expect(d.user().profile_version).toBe(1);
  });

  it("an answer that names another version than the one signed is an error, not a state to paper over", async () => {
    const server = makeServer();
    const d = await device(server, {
      rpc: {
        invoke: async (op: string, p: Record<string, unknown>) =>
          op === "profile.fetch" ? server.invoke(op, p) : { version: 99 },
      } as never,
    });
    await expect(d.publisher.publish(d.row(publish(["username"])))).rejects.toThrow(
      /answered version 99/,
    );
    expect(d.user().profile_version).toBeNull();
  });
});

describe("a new epoch", () => {
  it("rotates: a new root and epoch+1, held in the row sealed until the server answers, then this device's", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"]))); // v1 at epoch 1

    const row = d.row(publish(["display_name"], true), "ob-rot");
    d.setLocal({ display_name: "After the block" });
    const ack = await d.publisher.publish(row);

    expect(ack).toEqual({ version: 2, epoch: 2, rotated: true });
    const own = await d.keys.getOwnFresh(owner.userId);
    expect(own).toMatchObject({ epoch: 2, version: 2, dirty: false });
    expect(Buffer.from(own!.root).equals(Buffer.from(owner.root))).toBe(false);
    // The new epoch is readable with the NEW root and not with the old one.
    expect(readStored(server, own!.root).displayName).toBe("After the block");
    expect(() => readStored(server, owner.root)).toThrow();
    // While it waited, the new root was in the row only through the sealer (the
    // wrap key's), never as a field of its own.
    const waiting = JSON.parse(d.payloads.get("ob-rot")!) as { sealed: Record<string, unknown> };
    expect(String(waiting.sealed.new_root_sealed).startsWith("sealed:")).toBe(true);
    expect(Object.keys(waiting.sealed)).not.toContain("root");
    expect(d.published.at(-1)).toEqual({
      userId: owner.userId,
      epoch: 2,
      version: 2,
      rotated: true,
    });
  });

  it("a rotation that lost its race leaves this device's root and epoch exactly as they were", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));
    server.alwaysConflict = true;
    await d.publisher.publish(d.row(publish(["bio"], true))).catch(() => undefined);
    const own = await d.keys.getOwnFresh(owner.userId);
    expect(own?.epoch).toBe(1);
    expect(Buffer.from(own!.root).equals(Buffer.from(owner.root))).toBe(true);
  });

  it("a dirty audience (a holder left) starts a new epoch on the next publish, whatever the publish is for", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));
    await d.f.db.runInTransaction(tx => d.keys.markOwnDirty(owner.userId, tx));
    const ack = await d.publisher.publish(d.row(publish(["bio"])));
    expect(ack).toMatchObject({ epoch: 2, rotated: true });
    expect((await d.keys.getOwnFresh(owner.userId))?.dirty).toBe(false);
  });

  it("a first publish never rotates: there is nothing yet to protect", async () => {
    const server = makeServer();
    const d = await device(server);
    const ack = await d.publisher.publish(d.row(publish(["username"], true)));
    expect(ack).toMatchObject({ epoch: 1, rotated: false });
  });
});

/**
 * A contact's rename never showed on the other phone, because
 * nothing told it. An ordinary publish owes every holder of the epoch a change
 * notice, queued in the transaction that makes the version this device's.
 */
describe("The change notices of a publish land with its version", () => {
  it("an ordinary publish asks for the notices once, inside the commit that raises the version", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));
    await d.publisher.publish(d.row(publish(["display_name"])));
    // MUTATION: the call after the transaction (or outside it) — `versionInTx` is the version
    // before the raise, and a crash between the two leaves a version that owes nothing.
    expect(d.notices).toEqual([
      { epoch: 1, version: 1, versionInTx: 1 },
      { epoch: 1, version: 2, versionInTx: 2 },
    ]);
  });

  it("a rotation asks for none: its new grants make every holder fetch", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));
    await d.publisher.publish(d.row(publish(["display_name"], true)));
    // MUTATION: `if (!rotated)` dropped — notices at the new epoch, which the old holders' grants do not open.
    expect(d.notices.map(n => n.version)).toEqual([1]);
  });

  it("a queueing that fails takes the version down with it: nothing is this device's without its notices", async () => {
    const server = makeServer();
    const d = await device(server, {
      queueChangeNotices: async () => {
        throw new Error("the notices could not be queued");
      },
    });
    await expect(d.publisher.publish(d.row(publish(["username"])))).rejects.toThrow(
      "the notices could not be queued",
    );
    // The server took it; this device has not recorded it, so the row is sent again (same nonce).
    expect((await d.keys.getOwnFresh(owner.userId))?.version).toBe(0);
    expect(d.user()).toMatchObject({ profile_version: null });
  });
});

describe("the states this device cannot publish from", () => {
  it("profile-owner-key-lost: no root on this device is a named error carrying WHAT became of it, nothing is sent", async () => {
    const server = makeServer();
    for (const outcome of ["waiting", "lost"] as const) {
      const d = await device(server, { ownerKeyMissing: async () => outcome }, { root: false });
      const err = await d.publisher.publish(d.row(publish(["username"]))).catch(e => e);
      expect(err).toBeInstanceOf(ProfileOwnerKeyLostError);
      expect((err as ProfileOwnerKeyLostError).outcome).toBe(outcome);
    }
    expect(server.publishes).toEqual([]);
  });

  it("a root that landed meanwhile (a sibling's bundle) is used: the publish goes on", async () => {
    const server = makeServer();
    const d = await device(server, {}, { root: false });
    const publisher = new ProfilePublisher({
      ...(d.publisher as unknown as { deps: ProfilePublisherDeps }).deps,
      ownerKeyMissing: async () => {
        await d.f.db.runInTransaction(tx =>
          d.keys.saveOwn(
            { userId: owner.userId, epoch: 1, root: owner.root, version: 0, dirty: false },
            tx,
          ),
        );
        return "present";
      },
    });
    expect(await publisher.publish(d.row(publish(["username"])))).toMatchObject({ epoch: 1 });
  });

  it("a server epoch above this device's root (a sibling rotated; its key has not arrived) is a named error, nothing is sent", async () => {
    const server = makeServer();
    const a = await device(server);
    await a.publisher.publish(a.row(publish(["username"])));
    await a.publisher.publish(a.row(publish(["bio"], true))); // epoch 2 on the server
    const b = await device(server); // still holds the epoch-1 root
    await expect(b.publisher.publish(b.row(publish(["bio"])))).rejects.toBeInstanceOf(
      ProfileOwnerKeyStaleError,
    );
    expect(server.publishes.length).toBe(2);
  });
});

describe("a root lost with the last device, a new one minted above the server's", () => {
  it("publishes over the epoch no key opens: the person's local row, at the new epoch, on top of the server's version", async () => {
    const server = makeServer();
    const a = await device(server);
    await a.publisher.publish(a.row(publish(["username"]))); // v1 at epoch 1
    await a.publisher.publish(a.row(publish(["bio"]))); // v2 at epoch 1
    // A phone restored from the seed alone: the old root is nowhere, ProfileDistribution
    // minted epoch 2 above the server's 1, at the server's version.
    const b = await device(server, {}, { root: false });
    await b.f.db.runInTransaction(tx =>
      b.keys.saveOwn(
        {
          userId: owner.userId,
          epoch: 2,
          root: new Uint8Array(32).fill(0x33),
          version: 2,
          dirty: false,
        },
        tx,
      ),
    );
    b.setLocal({ display_name: "Entered again", bio: "and again" });
    const ack = await b.publisher.publish(
      b.row(publish(["username", "display_name", "bio", "avatar"])),
    );
    expect(ack).toEqual({ version: 3, epoch: 2, rotated: false });
    // Readable with the NEW root, which is the only one that exists.
    const stored = readStored(server, new Uint8Array(32).fill(0x33));
    expect([stored.displayName, stored.bio]).toEqual(["Entered again", "and again"]);
    // And the old epoch's content was not merged into it: nothing could open it.
    expect(stored.epoch).toBe(2);
  });
});

describe("Over a lost epoch only the person's own edit publishes", () => {
  it("a request that names no field (a rotation) over the epoch no key opens ends as lost: nothing blank is signed", async () => {
    const server = makeServer();
    const a = await device(server);
    await a.publisher.publish(a.row(publish(["username", "display_name"]))); // v1 at epoch 1
    // A recovered phone: the row is empty and a root was minted above the server's epoch.
    const b = await device(server, {}, { root: false });
    b.setLocal({ username: null, display_name: null, bio: null });
    await b.f.db.runInTransaction(tx =>
      b.keys.saveOwn(
        {
          userId: owner.userId,
          epoch: 2,
          root: new Uint8Array(32).fill(0x44),
          version: 1,
          dirty: true,
        },
        tx,
      ),
    );
    const err = await b.publisher.publish(b.row(publish([], true, 1))).catch(e => e);
    expect(err).toBeInstanceOf(ProfileOwnerKeyLostError);
    expect((err as ProfileOwnerKeyLostError).outcome).toBe("lost");
    expect(server.publishes.length).toBe(1);
    expect(readStored(server).displayName).toBe("Marta K");
  });
});

describe("The server's older blob of the own profile is a rollback", () => {
  it("a genuine blob below the version this device recorded is refused by name: nothing laid on the row, nothing sent", async () => {
    const server = makeServer();
    const a = await device(server);
    a.setLocal({ screenshot_block_enabled: 0 });
    await a.publisher.publish(a.row(publish(["display_name", "screenshot_block_enabled"]))); // v1
    const old = { ...server.stored! };
    a.setLocal({ screenshot_block_enabled: 1, display_name: "Marta New" });
    await a.publisher.publish(a.row(publish(["display_name", "screenshot_block_enabled"]))); // v2
    // The server serves v1 again (a restored backup, a lagging follower kept as truth).
    server.stored = old;
    const sent = server.publishes.length;
    const err = await a.publisher.publish(a.row(publish(["bio"]))).catch(e => e);
    expect(err).toBeInstanceOf(ProfileServerRollbackError);
    expect(err).toMatchObject({ serverVersion: 1, recordedVersion: 2 });
    expect(server.publishes.length).toBe(sent);
    expect(a.user()).toMatchObject({ screenshot_block_enabled: 1, display_name: "Marta New" });
    expect(classifyPublishFailure(err)).toBe("retry");
  });

  it("'not published' after this device published is a rollback too", async () => {
    const server = makeServer();
    const a = await device(server);
    await a.publisher.publish(a.row(publish(["username"])));
    server.stored = null;
    const err = await a.publisher.publish(a.row(publish(["bio"]))).catch(e => e);
    expect(err).toBeInstanceOf(ProfileServerRollbackError);
    expect(server.publishes.length).toBe(1);
  });
});

describe("which failure is which — one function", () => {
  const rpc = (code: string, retryable: boolean, details?: Record<string, unknown>) =>
    new RpcError({ code: code as never, message: "m", retryable, details });

  const CASES: Array<{ name: string; err: unknown; verdict: string }> = [
    {
      name: "a lost compare-and-set",
      err: rpc("CONFLICT", false, { reason: "profile_version" }),
      verdict: "lost-race",
    },
    {
      name: "a request the server calls invalid",
      err: rpc("VALIDATION_FAILED", false),
      verdict: "final",
    },
    { name: "a tier gate", err: rpc("TIER_GATE", false), verdict: "final" },
    {
      name: "another conflict (a name taken)",
      err: rpc("CONFLICT", false, { reason: "username_taken" }),
      verdict: "final",
    },
    { name: "a gateway failure", err: rpc("INVOKE_FAILED", true), verdict: "retry" },
    { name: "storage trouble", err: rpc("STORAGE_ERROR", true), verdict: "retry" },
    { name: "a local fault", err: new Error("boom"), verdict: "retry" },
  ];
  it.each(CASES)("$name -> $verdict", ({ err, verdict }) => {
    expect(classifyPublishFailure(err)).toBe(verdict);
  });
});

// Every device of the account that sees a device leave queues
// "rotate away from e"; the epoch must advance ONCE.
describe("two devices observe one removal: the epoch advances once", () => {
  it("the second device's rotation is moot by name: the server's epoch already left the one it meant to leave", async () => {
    const server = makeServer();
    const a = await device(server);
    const b = await device(server);
    await a.publisher.publish(a.row(publish(["username"])));
    await a.publisher.publish(a.row(publish([], true, 1)));
    expect(server.stored?.epoch).toBe(2);
    const sent = server.publishes.length;
    // b still holds the epoch-1 root: the sibling's root has not reached it.
    const err = await b.publisher.publish(b.row(publish([], true, 1))).catch(e => e);
    // MUTATION: the supersession check removed — b waits for the root (stale) and, once it holds
    // epoch 2, rotates again to 3: one epoch per device.
    expect(err).toBeInstanceOf(ProfileRotationSupersededError);
    expect(server.publishes.length).toBe(sent);
    expect(server.stored?.epoch).toBe(2);
  });

  it("a rotation that loses the compare-and-set to the other device's rotation is never rebuilt into a second one", async () => {
    const server = makeServer();
    const a = await device(server);
    const b = await device(server);
    await a.publisher.publish(a.row(publish(["username"])));
    // b's request is judged after a's rotation landed: b's CAS loses and b rebuilds.
    server.beforeJudging = async () => {
      await a.publisher.publish(a.row(publish([], true, 1)));
    };
    const err = await b.publisher.publish(b.row(publish([], true, 1))).catch(e => e);
    // MUTATION: the check made only before the first build — the rebuild rotates to epoch 3.
    expect(err).toBeInstanceOf(ProfileRotationSupersededError);
    expect(server.stored?.epoch).toBe(2);
  });

  it("a superseded rotation that also names fields publishes them, without rotating", async () => {
    const server = makeServer();
    const a = await device(server);
    await a.publisher.publish(a.row(publish(["username"])));
    await a.publisher.publish(a.row(publish([], true, 1)));
    // The same device, root at 2 now, still holding an old request to leave 1 with a name in it.
    const ack = await a.publisher.publish(a.row(publish(["display_name"], true, 1)));
    expect(ack).toMatchObject({ epoch: 2, rotated: false });
  });
});

/**
 * Every request that CREATES an epoch carries the escrow
 * of that epoch's root, sealed per build; an ordinary edit carries none. `escrow-key-unverified`
 * parks and never publishes without; `escrow-key-absent` refused by the server waits by name.
 */
describe("every epoch-creating publish carries the escrow", () => {
  it("the first publish (no epoch on the server) carries the escrow of epoch 1", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));
    expect(d.escrowCalls).toEqual([1]);
    expect(server.publishes[0].escrow).toEqual({ suite: 1, sealed: "escrow-e1" });
  });

  it("an ordinary edit carries none and asks for none", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));
    await d.publisher.publish(d.row(publish(["bio"])));
    expect(d.escrowCalls).toEqual([1]);
    expect(server.publishes[1].escrow).toBeUndefined();
  });

  it("a rotation, and a dirty epoch, carry the escrow of the NEW epoch", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username"])));
    await d.publisher.publish(d.row(publish([], true)));
    expect(server.publishes.at(-1)!.escrow).toEqual({ suite: 1, sealed: "escrow-e2" });
    await d.f.db.runInTransaction(tx => d.keys.markOwnDirty(owner.userId, tx));
    await d.publisher.publish(d.row(publish(["bio"])));
    expect(server.publishes.at(-1)!.escrow).toEqual({ suite: 1, sealed: "escrow-e3" });
    expect(d.escrowCalls).toEqual([1, 2, 3]);
  });

  it("the lost-epoch publish (an own epoch above the server's) carries the escrow", async () => {
    const server = makeServer();
    const a = await device(server);
    await a.publisher.publish(a.row(publish(["username"])));
    const b = await device(server, {}, { root: false });
    await b.f.db.runInTransaction(tx =>
      b.keys.saveOwn(
        {
          userId: owner.userId,
          epoch: 2,
          root: new Uint8Array(32).fill(0x33),
          version: 1,
          dirty: false,
        },
        tx,
      ),
    );
    await b.publisher.publish(b.row(publish(["username", "display_name", "bio", "avatar"])));
    // MUTATION: none on the lost-epoch publish — a second full loss restores nothing.
    expect(server.publishes.at(-1)!.escrow).toEqual({ suite: 1, sealed: "escrow-e2" });
  });

  it("a lost compare-and-set rebuilds the escrow for the epoch the rebuild creates", async () => {
    const server = makeServer();
    const a = await device(server);
    const b = await device(server);
    await a.publisher.publish(a.row(publish(["username"]))); // v1, epoch 1
    // B rotates while A's ordinary edit lands first: B loses the compare-and-set on the version
    // and rebuilds its rotation on top of A's version.
    server.beforeJudging = async () => {
      await a.publisher.publish(a.row(publish(["display_name"])));
    };
    await b.publisher.publish(b.row(publish(["bio"], true)));
    // B sealed twice (first build, then the rebuild after the lost race), each for epoch 2.
    // MUTATION: the first build's sealed escrow reused after a rebuild that changed the epoch.
    expect(b.escrowCalls).toEqual([2, 2]);
    expect(server.publishes.at(-1)!.escrow).toEqual({ suite: 1, sealed: "escrow-e2" });
  });

  it("escrow-key-unverified: nothing is sent, by name — never 'publish without'", async () => {
    const server = makeServer();
    const d = await device(server, {
      escrow: { sealFor: async () => ({ kind: "escrow-key-unverified", reason: "signature" }) },
    });
    const err = await d.publisher.publish(d.row(publish(["username"]))).catch(e => e);
    // MUTATION: publish without the escrow when the record fails.
    expect(err).toBeInstanceOf(ProfileEscrowKeyUnverifiedError);
    expect(server.publishes).toEqual([]);
  });

  it("no-recovery-key publishes without an escrow; escrow-key-absent refused by the server is a named wait with a records pull", async () => {
    const none = makeServer();
    const n = await device(none, {
      escrow: { sealFor: async () => ({ kind: "no-recovery-key" }) },
    });
    await n.publisher.publish(n.row(publish(["username"])));
    expect(none.publishes[0].escrow).toBeUndefined();

    const server = makeServer();
    const invoke = server.invoke;
    server.invoke = async (op, payload) => {
      if (op === "profile.publish" && !payload.escrow) {
        server.publishes.push(payload);
        throw new RpcError({
          code: "VALIDATION_FAILED",
          message: "escrow_required_for_new_epoch",
          retryable: false,
          details: { reason: "escrow_required_for_new_epoch" },
        });
      }
      return invoke(op, payload);
    };
    const d = await device(server, {
      escrow: { sealFor: async () => ({ kind: "escrow-key-absent" }) },
    });
    const row = d.row(publish(["username"]), "ob-absent");
    const err = await d.publisher.publish(row).catch(e => e);
    expect(err).toBeInstanceOf(ProfileEscrowKeyWaitingError);
    expect(d.pulls()).toBe(1);
    // The sealed request is dropped: the next send builds again, and seals to the record then.
    expect(JSON.parse(d.payloads.get("ob-absent")!).sealed).toBeUndefined();
  });
});

/**
 * The blobs name the roster version they are published under, and the server requires
 * the head. A device whose recorded roster is behind is told so, reads its roster again and
 * rebuilds — never a failure, never a blob under an old roster.
 */
describe("what the publish takes from the server, the own row draws", () => {
  /** The account's profile as an old device left it: name, bio and photo, version 1 at epoch 1. */
  async function publishedByOldDevice(server: ReturnType<typeof makeServer>) {
    const old = await device(server);
    old.setLocal({ profile_picture_url: "ipfs://bafyold", avatar_encryption_key: "0a".repeat(32) });
    await old.publisher.publish(old.row(publish(["username", "display_name", "bio", "avatar"])));
  }

  /** A recovered device: the root restored from the escrow, the row empty. */
  async function recoveredDevice(server: ReturnType<typeof makeServer>) {
    const d = await device(server);
    d.setLocal({ username: null, display_name: null, bio: null });
    const changed: string[] = [];
    d.f.emitter.on("users_changed", p => {
      changed.push(String((p as { userId?: string } | undefined)?.userId));
    });
    return { d, changed };
  }

  it("after a recovery, the rotation lands and the own row shows the server's name, bio and photo", async () => {
    const server = makeServer();
    await publishedByOldDevice(server);
    const { d, changed } = await recoveredDevice(server);

    const ack = await d.publisher.publish(d.row(publish([], true)));

    expect(ack).toEqual({ version: 2, epoch: 2, rotated: true });
    // The rotation was built on the server's content, never on the empty row.
    const own = await d.keys.getOwnFresh(owner.userId);
    expect(readStored(server, own!.root)).toMatchObject({
      username: "Marta",
      displayName: "Marta K",
      bio: "local bio",
    });
    expect(d.user()).toMatchObject({
      username: "Marta",
      display_name: "Marta K",
      bio: "local bio",
      profile_picture_url: "ipfs://bafyold",
      avatar_encryption_key: "0a".repeat(32),
      profile_version: 2,
      profile_epoch: 2,
    });
    expect(changed).toContain(owner.userId);
  });

  it("a person's own edit queued after it is never overwritten: only the free fields are laid", async () => {
    const server = makeServer();
    await publishedByOldDevice(server);
    const { d } = await recoveredDevice(server);
    // Typed on the recovered phone while the rotation waited: its publish is queued (or parked).
    d.setLocal({ display_name: "Marta New" });
    d.queued.push({ outbox_id: "ob-edit", payload: JSON.stringify(publish(["display_name"])) });

    await d.publisher.publish(d.row(publish([], true)));

    expect(d.user()).toMatchObject({
      username: "Marta",
      display_name: "Marta New",
      bio: "local bio",
      profile_picture_url: "ipfs://bafyold",
    });
    // The edit is its own publish's to send: the rotation carried the server's name.
    const own = await d.keys.getOwnFresh(owner.userId);
    expect(readStored(server, own!.root).displayName).toBe("Marta K");
  });

  it("an ordinary edit-publish over a row that already draws the server writes nothing else", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username", "display_name", "bio"])));
    const changed: unknown[] = [];
    d.f.emitter.on("users_changed", p => {
      changed.push(p);
    });
    const before = d.f.executed.length;

    d.setLocal({ display_name: "Marta Edited" });
    await d.publisher.publish(d.row(publish(["display_name"])));

    expect(readStored(server)).toMatchObject({ displayName: "Marta Edited", version: 2 });
    expect(d.user()).toMatchObject({ display_name: "Marta Edited", bio: "local bio" });
    expect(changed).toEqual([]);
    expect(
      d.f.executed
        .slice(before)
        .some(sql => /UPDATE users SET (username|display_name|bio)/.test(sql)),
    ).toBe(false);
  });

  it("a field a sibling changed while this device published is laid on the row (the deferred apply's gap)", async () => {
    const server = makeServer();
    const d = await device(server);
    await d.publisher.publish(d.row(publish(["username", "display_name", "bio"])));
    // A sibling's bio, published while this device's own sync deferred it.
    const sibling = await device(server);
    sibling.setLocal({ bio: "sibling bio" });
    await sibling.publisher.publish(sibling.row(publish(["bio"])));

    d.setLocal({ display_name: "Marta Edited" });
    await d.publisher.publish(d.row(publish(["display_name"])));

    expect(d.user()).toMatchObject({ display_name: "Marta Edited", bio: "sibling bio" });
  });
});

describe("a publish names the roster head", () => {
  it("names the recorded head in both blobs, signed", async () => {
    const server = makeServer();
    const d = await device(server, { rosterVersion: async () => 4 });
    await d.publisher.publish(d.row(publish(["username"])));
    const { decodeProfileBlob } = await import("@/data/crypto/v2/profileWire");
    expect(
      decodeProfileBlob(fromBase64(server.publishes[0].full_blob as string)).rosterVersion,
    ).toBe(4);
    expect(
      decodeProfileBlob(fromBase64(server.publishes[0].card_blob as string)).rosterVersion,
    ).toBe(4);
  });

  it("a roster behind the server's head is read again and the request rebuilt on the head", async () => {
    const server = makeServer();
    const { decodeProfileBlob } = await import("@/data/crypto/v2/profileWire");
    const invoke = server.invoke;
    server.invoke = async (op, payload) => {
      if (op === "profile.publish") {
        const rv = decodeProfileBlob(fromBase64(payload.full_blob as string)).rosterVersion;
        if (rv !== 2) {
          server.publishes.push(payload);
          throw new RpcError({
            code: "CONFLICT",
            message: "profile_roster_version_not_head",
            retryable: false,
            details: { reason: "profile_roster_version_not_head", current_roster_version: 2 },
          });
        }
      }
      return invoke(op, payload);
    };
    let recorded = 1;
    let refreshed = 0;
    const d = await device(server, {
      rosterVersion: async () => recorded,
      refreshOwnRoster: async () => {
        refreshed += 1;
        recorded = 2;
      },
    });
    const ack = await d.publisher.publish(d.row(publish(["username"])));
    // MUTATION: the refusal treated as final — a device one roster behind can never publish.
    expect(ack.version).toBe(1);
    expect(refreshed).toBe(1);
    expect(server.publishes).toHaveLength(2);
  });
});

describe("the first publish queued for the person publishes only over nothing", () => {
  const ALL = [
    "username",
    "display_name",
    "bio",
    "avatar",
    "ghost_trail_enabled",
    "screenshot_block_enabled",
  ];
  const first = () => ({ ...publish(ALL), set_at: 0, if_unpublished: true });

  it("nothing on the server: the local row is published, version 1", async () => {
    const server = makeServer();
    let moot = 0;
    const d = await device(server, { onAlreadyPublished: () => (moot += 1) });
    const ack = await d.publisher.publish(d.row(first()));
    expect(ack).toEqual({ version: 1, epoch: 1, rotated: false });
    expect(readStored(server)).toMatchObject({ username: "Marta", displayName: "Marta K" });
    expect(moot).toBe(0);
  });

  it("a profile on the server (another device's): nothing is sent, the row settles, the own profile is read again", async () => {
    const server = makeServer();
    const sibling = await device(server);
    sibling.setLocal({ display_name: "Sibling name" });
    await sibling.publisher.publish(sibling.row(publish(["display_name"])));
    let moot = 0;
    const d = await device(server, { onAlreadyPublished: () => (moot += 1) });
    d.setLocal({ display_name: "Stale local name" });
    const ack = await d.publisher.publish(d.row(first()));
    // MUTATION: the flag not asked — the stale row's every field goes over the other device's.
    expect(server.publishes).toHaveLength(1);
    expect(readStored(server)).toMatchObject({ displayName: "Sibling name", version: 1 });
    expect(ack).toEqual({ version: 1, epoch: 1, rotated: false });
    expect(moot).toBe(1);
  });

  it("another device that publishes first while it is judged: the rebuild finds it and sends nothing more", async () => {
    const server = makeServer();
    const sibling = await device(server);
    const d = await device(server);
    sibling.setLocal({ display_name: "Sibling name" });
    server.beforeJudging = async () => {
      await sibling.publisher.publish(sibling.row(publish(["display_name"])));
    };
    const ack = await d.publisher.publish(d.row(first()));
    // The first request lost its compare-and-set; the rebuild is moot.
    expect(server.publishes.map(p => p.expected_version)).toEqual([0, 0]);
    expect(readStored(server)).toMatchObject({ displayName: "Sibling name", version: 1 });
    expect(ack.version).toBe(1);
  });

  it("queued beside an edit, it holds back none of the server's fields from the row", async () => {
    const server = makeServer();
    const sibling = await device(server);
    sibling.setLocal({ display_name: "Sibling name" });
    await sibling.publisher.publish(sibling.row(publish(["display_name"])));
    const d = await device(server);
    d.setLocal({ display_name: "Stale local name", bio: "new bio" });
    d.queued.push({ outbox_id: "ob-first", payload: JSON.stringify(first()) });
    await d.publisher.publish(d.row(publish(["bio"])));
    // MUTATION: counted as carried — the row keeps a name nobody typed and the server never had.
    expect(d.user()).toMatchObject({ display_name: "Sibling name", bio: "new bio" });
  });
});
