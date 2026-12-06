/**
 * A public group's archive key rotates when membership is REMOVED, not when it
 * grows.
 *
 * Binding a key to the exact head minted a new key on every join — one more key
 * for every reader to ask for, protecting nothing, since a member who joins is
 * owed the whole past anyway. Rotation buys exactly one thing in a public group:
 * a member who leaves cannot read what is said after. So anything that is not a
 * pure addition closes an era — a removal, a same-members link (a device was
 * revoked), a changed account key.
 *
 * Run against the real key repository and the real archive crypto.
 */
import nacl from "tweetnacl";
import { sendArchiveMessage } from "@/core/use-cases/archive/sendArchiveMessage";
import { eraVouchedFor, writableArchiveEras } from "@/core/use-cases/archive/writableArchiveEras";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

runRngHealthCheck();
const identity = deriveAccountIdentity(new Uint8Array(32).fill(5));

const key = (n: number) => new Uint8Array(32).fill(n);
const member = (userId: string, n = 1) => ({ userId, accountPublicKey: key(n) });
const hash = (n: number) => new Uint8Array(32).fill(100 + n);
const RECEIVED = toBase64(new Uint8Array(32).fill(7));
const OLD = toBase64(new Uint8Array(32).fill(8));

const OWNER = member("owner");
const FRIEND = member("friend");
const NEWCOMER = member("newcomer");

/** A chain from its membership at each link, oldest first. */
const chain = (...membersAt: Array<Array<ReturnType<typeof member> & { role?: string }>>) => ({
  hashes: membersAt.map((_, at) => hash(at)),
  membersAt,
});

describe("the states whose keys may still write", () => {
  it("reach back across joins", () => {
    const eras = writableArchiveEras(chain([OWNER], [OWNER, FRIEND], [OWNER, FRIEND, NEWCOMER]));
    expect(eras).toEqual([toBase64(hash(2)), toBase64(hash(1)), toBase64(hash(0))]);
  });

  it("stop at a removal, even one beside a join", () => {
    const eras = writableArchiveEras(chain([OWNER, FRIEND], [OWNER, NEWCOMER, member("x")]));
    expect(eras).toEqual([toBase64(hash(1))]);
  });

  it("stop at a link with the same members — a revoked device re-keys the group", () => {
    const eras = writableArchiveEras(chain([OWNER, FRIEND], [OWNER, FRIEND]));
    expect(eras).toEqual([toBase64(hash(1))]);
    // The same members in the same roles is still a rekey.
    // MUTATION: a rekey read as a role change — a revoked device keeps reading the era.
    const withRoles = writableArchiveEras(
      chain(
        [
          { ...OWNER, role: "OWNER" },
          { ...FRIEND, role: "MEMBER" },
        ],
        [
          { ...OWNER, role: "OWNER" },
          { ...FRIEND, role: "MEMBER" },
        ],
      ),
    );
    expect(withRoles).toEqual([toBase64(hash(1))]);
  });

  it("reach back across a role change — a promotion rotates no key", () => {
    // MUTATION: a role-only link read as a rekey — every promotion mints a key and files a link row.
    const eras = writableArchiveEras(
      chain(
        [{ ...OWNER, role: "OWNER" }],
        [
          { ...OWNER, role: "OWNER" },
          { ...FRIEND, role: "MEMBER" },
        ],
        [
          { ...OWNER, role: "OWNER" },
          { ...FRIEND, role: "ADMIN" },
        ],
      ),
    );
    expect(eras).toEqual([toBase64(hash(2)), toBase64(hash(1)), toBase64(hash(0))]);
  });

  it("stop at a removal even when roles move beside it", () => {
    const eras = writableArchiveEras(
      chain(
        [
          { ...OWNER, role: "OWNER" },
          { ...FRIEND, role: "ADMIN" },
          { ...NEWCOMER, role: "MEMBER" },
        ],
        [
          { ...OWNER, role: "OWNER" },
          { ...FRIEND, role: "MEMBER" },
        ],
      ),
    );
    expect(eras).toEqual([toBase64(hash(1))]);
  });

  it("stop where a member's account key changed", () => {
    const eras = writableArchiveEras(
      chain([OWNER, FRIEND], [OWNER, member("friend", 2), NEWCOMER]),
    );
    expect(eras).toEqual([toBase64(hash(1))]);
  });
});

// ---------------------------------------------------------------------------

let db: TestDb;
let keys: ArchiveKeyRepository;
beforeEach(() => {
  db = makeTestDb();
  keys = new ArchiveKeyRepository(db);
});
afterEach(() => db.close());

async function send(c: ReturnType<typeof chain>) {
  const sent = await sendArchiveMessage(
    {
      conversationId: "g1",
      plaintext: new TextEncoder().encode("hello"),
      groupStateHash: c.hashes[c.hashes.length - 1],
      writableEras: writableArchiveEras(c),
      nowIso: new Date().toISOString(),
    },
    {
      keys,
      // These cases are about eras, not about waiting: nothing is expected to exist elsewhere.
      keyExists: async () => false,
      selfUserId: "owner",
      selfDeviceId: "phone",
      signingSecretKey: identity.secretKey,
      openSealedKey: sealed => fromBase64(sealed),
      sealKey: k => toBase64(k),
      freshBytes: n => nacl.randomBytes(n),
    },
  );
  await sent.commit(db.tx() as never);
  return { reason: sent.mintReason, keyId: toBase64(sent.key.keyId) };
}

describe("a send", () => {
  it("keeps writing with its key after someone joins", async () => {
    const first = await send(chain([OWNER, FRIEND]));
    const after = await send(chain([OWNER, FRIEND], [OWNER, FRIEND, NEWCOMER]));
    expect(first.reason).toBe("no-existing-key");
    expect(after).toEqual({ reason: null, keyId: first.keyId });
  });

  it("mints a new key after someone is removed", async () => {
    const first = await send(chain([OWNER, FRIEND]));
    const after = await send(chain([OWNER, FRIEND], [OWNER]));
    expect(after.reason).toBe("group-state-changed");
    expect(after.keyId).not.toBe(first.keyId);
  });

  it("mints a new key after a device was revoked (a same-members link)", async () => {
    const first = await send(chain([OWNER, FRIEND]));
    const after = await send(chain([OWNER, FRIEND], [OWNER, FRIEND]));
    expect(after.reason).toBe("group-state-changed");
    expect(after.keyId).not.toBe(first.keyId);
  });

  it("adopts a key it was handed from before a join, rather than minting", async () => {
    // A member who received the group's key, then saw someone else join.
    await keys.save({
      conversation_id: "g1",
      key_id: RECEIVED,
      sealed_key: toBase64(key(9)),
      created_at: "2026-10-03T10:00:00.000Z",
      group_state_hash: toBase64(hash(0)),
    });
    const after = await send(chain([OWNER, FRIEND], [OWNER, FRIEND, NEWCOMER]));
    expect(after).toEqual({ reason: "adopted", keyId: RECEIVED });
  });

  it("does not adopt a key from before a removal", async () => {
    await keys.save({
      conversation_id: "g1",
      key_id: OLD,
      sealed_key: toBase64(key(9)),
      created_at: "2026-10-03T10:00:00.000Z",
      group_state_hash: toBase64(hash(0)),
    });
    const after = await send(chain([OWNER, FRIEND], [OWNER]));
    expect(after.reason).toBe("no-existing-key");
    expect(after.keyId).not.toBe(OLD);
  });
});

describe("the era a received key claims", () => {
  const c = chain([OWNER, FRIEND], [OWNER, FRIEND, NEWCOMER], [OWNER, NEWCOMER]);

  it("is believed from a member of that state", () => {
    expect(eraVouchedFor(c, toBase64(hash(1)), "friend")).toBe(true);
  });

  it("is believed from a member who joined after it — they hold its key legitimately", () => {
    // The newcomer of state 1 admits someone with the key of state 0.
    expect(eraVouchedFor(c, toBase64(hash(0)), "newcomer")).toBe(true);
  });

  it("is not believed from someone who was not in it — a leaver labelling the state after their departure", () => {
    expect(eraVouchedFor(c, toBase64(hash(2)), "friend")).toBe(false);
  });

  it("is not believed for a state this chain does not contain", () => {
    expect(eraVouchedFor(c, toBase64(hash(9)), "owner")).toBe(false);
  });
});
