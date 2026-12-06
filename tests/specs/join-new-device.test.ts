/**
 * The new device's half of a join (steps 1–2 and 5–6).
 *
 * Durability is the admission row: it holds the sealed `nonce_d` and the
 * signed request, recorded BEFORE the request leaves. A request the server
 * holds but whose nonce this device lost could never be revealed, and would
 * block every new one until it expired; a request re-built after a restart
 * would carry a different commit than the one the server holds.
 *
 * Real SQLite for the admission row; real credentials, commits and signatures.
 * The approver's `judgeJoinRequest` is used as the other phone would use it, so
 * "the code both phones show" is checked on both phones.
 */
import { advanceJoin, requestJoin } from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import {
  judgeJoinRequest,
  verifyJoinRequest,
  type JoinRequestWire,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { credentialHash } from "@/data/crypto/v2/roster";
import { joinCode, joinCommitOpens } from "@/data/crypto/v2/joinProtocol";
import { openJoinNonce } from "@/data/crypto/v2/secretStore";
import { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { RpcError } from "@/infrastructure/sync/types";
import { GatewayAdmissionPendingError } from "@/infrastructure/auth/gatewayAdmissionState";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { cosignerOf, testAccount, testDevice } from "../helpers/rosterChain";
import { heldSessionKey, refusingSessionKey } from "../helpers/sessionKey";
import nacl from "tweetnacl";
import { deviceSessionMessage } from "@/infrastructure/auth/DeviceSessionBinder";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x41);
const newPhone = testDevice(alice, "android-NEW", 0x91);
const USER = alice.userId;
const NOW = "2026-09-25T10:00:00.000Z";
const LATER = "2026-09-25T10:03:00.000Z";
const WRAP = new Uint8Array(32).fill(0x2b);
const EXPIRES_MS = Date.parse(NOW) + 10 * 60 * 1000;
const NONCE_A = new Uint8Array(32).fill(0xa7);

let db: TestDb;
let admission: OwnDeviceAdmissionRepository;
beforeEach(() => {
  db = makeTestDb();
  admission = new OwnDeviceAdmissionRepository(db);
});
afterEach(() => db.close());

type Handler = (op: string, payload: Record<string, unknown>) => unknown;

function harness(handle: Handler, becomeActive: () => Promise<void> = async () => {}) {
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
  /** What the session's admission at the gateway was asked, in order. */
  const gateway: string[] = [];
  /** The admission row as it stood when each op was sent. */
  const rowAtSend: Array<Awaited<ReturnType<OwnDeviceAdmissionRepository["find"]>>> = [];
  const deps = {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        rowAtSend.push(await admission.find(USER, "fresh"));
        sent.push({ op, payload });
        return handle(op, payload);
      },
    } as never,
    admission,
    wrapKey: WRAP,
    sessionKey: heldSessionKey(),
    gateway: {
      becomeActive: async () => {
        gateway.push("becomeActive");
        await becomeActive();
      },
    },
  };
  return { sent, rowAtSend, gateway, deps };
}

const input = {
  userId: USER,
  cosigner: cosignerOf(alice, newPhone),
  nowIso: NOW,
  deliveryKeys: newPhone.delivery,
};
const ask = (h: ReturnType<typeof harness>) =>
  requestJoin({ ...input, displayName: "Pixel 9", platform: "android" }, h.deps);

describe("requestJoin", () => {
  it("is sent only through a session on the gateway key this device took", async () => {
    const h = harness(() => ({ expires_at_ms: EXPIRES_MS }));
    const gate = refusingSessionKey({ kind: "sign-in", reason: "session-on-another-key" });
    // MUTATION: no claim before the send — the server records another
    // device's `did` for this request, and the approval admits that session.
    await expect(ask({ ...h, deps: { ...h.deps, sessionKey: gate } })).rejects.toThrow(
      /join request held: session key sign-in:session-on-another-key/,
    );
    expect(h.sent).toEqual([]);
    expect(gate.asked).toEqual([{ kind: "proveBinding", deviceId: newPhone.deviceId }]);
    // Held as a transport failure is: the waiting screen sends the same request again.
    expect(await admission.find(USER, "fresh")).toMatchObject({
      path: "join",
      status: "requested",
    });
  });

  it("carries the delivery keys its credential commits to, in the stored payload too", async () => {
    const h = harness(() => ({ expires_at_ms: EXPIRES_MS }));
    await ask(h);

    // MUTATION: the keys left out — device-join-request refuses the request
    // `delivery_keys_missing`, and the approval would have nothing to register.
    expect({
      x: h.sent[0].payload.delivery_x25519_pub,
      m: h.sent[0].payload.delivery_mlkem_pub,
    }).toEqual({
      x: toBase64(newPhone.delivery.x25519Pub),
      m: toBase64(newPhone.delivery.mlkemPub),
    });
    // A restart re-sends the stored payload byte for byte: the keys are in it.
    const stored = JSON.parse((await admission.find(USER, "fresh"))!.request_payload!) as Record<
      string,
      unknown
    >;
    expect(stored.delivery_x25519_pub).toBe(toBase64(newPhone.delivery.x25519Pub));
    expect(stored.delivery_mlkem_pub).toBe(toBase64(newPhone.delivery.mlkemPub));
  });

  it("asks nothing with delivery keys its credential does not commit to", async () => {
    const h = harness(() => ({ expires_at_ms: EXPIRES_MS }));
    const other = testDevice(alice, "android-other", 0x5c);

    // MUTATION: the check removed — a request the server refuses by name, a
    // slot of the day's three spent on it.
    await expect(
      requestJoin(
        { ...input, deliveryKeys: other.delivery, displayName: "Pixel 9", platform: "android" },
        h.deps,
      ),
    ).rejects.toThrow(/delivery_keys_mismatch/);
    expect(h.sent).toEqual([]);
    expect(await admission.find(USER, "fresh")).toBeNull();
  });

  it("records the sealed nonce and the signed request BEFORE the request leaves", async () => {
    // MUTATION: moving `admission.put` after the send leaves no row at send
    // time — a request whose nonce could be lost with the app.
    const h = harness(() => ({ expires_at_ms: EXPIRES_MS }));
    await ask(h);

    expect(h.sent.map(s => s.op)).toEqual(["device.join-request"]);
    const atSend = h.rowAtSend[0];
    expect(atSend).toMatchObject({ path: "join", status: "requested" });
    expect(atSend?.sealed_nonce_d).toBeTruthy();
    // The row holds exactly the signed bytes that were sent; the proof that the
    // session is this device's rides beside them, made at the send over the
    // session claimed then — never stored with the signed payload.
    // MUTATION: the proof not sent — device-join-request refuses the request.
    const { binding_sig, session_key_sig, session_key_jwk, ...signedPart } = h.sent[0].payload;
    expect(JSON.parse(atSend!.request_payload!)).toEqual(signedPart);
    expect({ session_key_sig, session_key_jwk }).toEqual({
      session_key_sig: "session-key-sig-of-did-of-this-install",
      session_key_jwk: "session-key-of-did-of-this-install",
    });
    expect(
      nacl.sign.detached.verify(
        deviceSessionMessage(USER, newPhone.deviceId, "did-of-this-install"),
        fromBase64(binding_sig as string),
        newPhone.credential.ed25519Pub,
      ),
    ).toBe(true);
    expect(atSend!.commit_value).toBe(h.sent[0].payload.commit);

    // The sealed nonce opens the commit the request carries.
    const nonceD = openJoinNonce(atSend!.sealed_nonce_d!, WRAP);
    expect(
      joinCommitOpens(
        fromBase64(h.sent[0].payload.commit as string),
        USER,
        credentialHash(newPhone.credential),
        nonceD,
      ),
    ).toBe(true);
    // And the server's deadline is recorded once it answers.
    expect((await admission.find(USER, "fresh"))?.expires_at_ms).toBe(EXPIRES_MS);
  });

  it("sends a request the approver verifies: this account's credential, signed by its key", async () => {
    const h = harness(() => ({ expires_at_ms: EXPIRES_MS }));
    await ask(h);
    const p = h.sent[0].payload;
    expect(
      verifyJoinRequest(
        { ...(p as unknown as JoinRequestWire), nonce_a: null, nonce_d: null },
        USER,
        alice.identity.publicKey,
      ).kind,
    ).toBe("verified");
  });

  it("goes idle on a refusal: nothing is pending on the server, so nothing waits here", async () => {
    // MUTATION: dropping the `setStatus(..., "idle")` leaves the waiting
    // screen waiting on a request the server never took.
    const h = harness(() => {
      throw new RpcError({ code: "CONFLICT", message: "join_open", retryable: false });
    });
    await expect(ask(h)).rejects.toThrow(/join_open/);
    expect((await admission.find(USER, "fresh"))?.status).toBe("idle");
  });

  // The account's only device was Forgotten; the head lists none, and
  // the server stores no request and says so. That is an answer of its own —
  // never "idle" or "expired", which tell the user to ask again and wait.
  const noApprover = () =>
    new RpcError({
      code: "NOT_FOUND",
      message: "no_approver",
      retryable: false,
      details: { reason: "no_approver" },
    });

  it("records 'no-approver' when the head lists no device, and says so to the caller", async () => {
    const h = harness(() => {
      throw noApprover();
    });
    // MUTATION: the answer left to the refusal branch — the row goes idle and
    // the screen offers "Ask again" to an account nobody can approve.
    await expect(ask(h)).resolves.toBe("no-approver");
    expect((await admission.find(USER, "fresh"))?.status).toBe("no-approver");
  });

  // One phone, one way in. The server refuses a request while this
  // device's recovery is open; the phone records it as its own outcome — not an
  // error, not "idle" (Ask again), not "withdrawn" (a request that existed).
  const recoveryPending = () =>
    new RpcError({
      code: "CONFLICT",
      message: "recovery_pending",
      retryable: false,
      details: { reason: "recovery_pending" },
    });

  it("records 'recovery-pending' when this device's recovery is open, and says so to the caller", async () => {
    const h = harness(() => {
      throw recoveryPending();
    });
    // MUTATION: the refusal left to the generic branch — the row goes idle and
    // the screen offers "Ask again" (or an error) to a phone already recovering.
    await expect(ask(h)).resolves.toBe("recovery-pending");
    expect((await admission.find(USER, "fresh"))?.status).toBe("recovery-pending");
  });

  it("tells 'recovery-pending' apart from another CONFLICT", async () => {
    const h = harness(() => {
      throw new RpcError({
        code: "CONFLICT",
        message: "join_pending",
        retryable: false,
        details: { reason: "join_pending" },
      });
    });
    await expect(ask(h)).rejects.toThrow(/join_pending/);
    expect((await admission.find(USER, "fresh"))?.status).toBe("idle");
  });

  it("tells 'no-approver' apart from another NOT_FOUND", async () => {
    const h = harness(() => {
      throw new RpcError({
        code: "NOT_FOUND",
        message: "no_roster",
        retryable: false,
        details: { reason: "no_roster" },
      });
    });
    await expect(ask(h)).rejects.toThrow(/no_roster/);
    expect((await admission.find(USER, "fresh"))?.status).toBe("idle");
  });

  it("answers 'requested' when the request is with the account's devices", async () => {
    const h = harness(() => ({ expires_at_ms: EXPIRES_MS }));
    await expect(ask(h)).resolves.toBe("requested");
  });

  it("keeps the request on a transport failure, to be re-sent as it was", async () => {
    const h = harness(() => {
      throw new RpcError({ code: "TIMEOUT", message: "timeout" });
    });
    await expect(ask(h)).rejects.toThrow(/timeout/);
    expect((await admission.find(USER, "fresh"))?.status).toBe("requested");
  });
});

describe("advanceJoin", () => {
  /** A request already made; returns what was sent. */
  async function requested() {
    const first = harness(() => ({ expires_at_ms: EXPIRES_MS }));
    await ask(first);
    return first.sent[0].payload;
  }

  const status = (over: Record<string, unknown>) => ({
    status: "pending",
    nonce_a: null,
    expires_at_ms: EXPIRES_MS,
    revealed: false,
    ...over,
  });

  it("re-sends the IDENTICAL request when the server never got it", async () => {
    // Same commit, same signature: a rebuilt request would commit to a new
    // nonce, and the sealed one would open nothing.
    // MUTATION: calling `requestJoin` again (new nonce) instead of re-sending
    // `row.request_payload` fails the equality.
    const original = await requested();
    const h = harness(op => {
      if (op === "device.join-status") {
        throw new RpcError({ code: "NOT_FOUND", message: "no_request" });
      }
      return { expires_at_ms: EXPIRES_MS };
    });
    const progress = await advanceJoin({ ...input, nowIso: LATER }, h.deps);

    expect(progress).toEqual({ kind: "waiting", expiresAtMs: EXPIRES_MS });
    expect(h.sent.map(s => s.op)).toEqual(["device.join-status", "device.join-request"]);
    expect(h.sent[1].payload).toEqual(original);
  });

  it("a re-send that finds no device to ask reports 'no-approver', never 'waiting'", async () => {
    await requested();
    const h = harness(op => {
      if (op === "device.join-status") {
        throw new RpcError({ code: "NOT_FOUND", message: "no_request" });
      }
      throw new RpcError({
        code: "NOT_FOUND",
        message: "no_approver",
        retryable: false,
        details: { reason: "no_approver" },
      });
    });
    expect(await advanceJoin({ ...input, nowIso: LATER }, h.deps)).toEqual({ kind: "no-approver" });
    expect((await admission.find(USER, "fresh"))?.status).toBe("no-approver");
  });

  it("a re-send refused while this device's recovery is open reports 'recovery-pending', never 'waiting'", async () => {
    await requested();
    const h = harness(op => {
      if (op === "device.join-status") {
        throw new RpcError({ code: "NOT_FOUND", message: "no_request" });
      }
      throw new RpcError({
        code: "CONFLICT",
        message: "recovery_pending",
        retryable: false,
        details: { reason: "recovery_pending" },
      });
    });
    expect(await advanceJoin({ ...input, nowIso: LATER }, h.deps)).toEqual({
      kind: "recovery-pending",
    });
    expect((await admission.find(USER, "fresh"))?.status).toBe("recovery-pending");
  });

  it("answers 'recovery-pending' from the row without asking, and never as 'expired'", async () => {
    await requested();
    await db.execute(`UPDATE own_device_admission SET status = 'recovery-pending'`);
    const h = harness(() => status({}));
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: "recovery-pending" });
    expect(h.sent).toEqual([]);
  });

  it("answers 'choosing' from the row without asking: nothing was sent, so nothing is polled", async () => {
    await admission.put(
      {
        user_id: USER,
        device_id: newPhone.deviceId,
        path: "join",
        status: "choosing",
        sealed_nonce_d: null,
        commit_value: null,
        request_payload: null,
        recovery_pub: null,
        expires_at_ms: null,
        execute_after_ms: null,
        created_at: NOW,
        updated_at: NOW,
      },
      db.tx() as never,
    );
    const h = harness(() => status({}));
    // MUTATION: falling through to the nonce check throws (no signed request
    // on a choice); falling through to the status ask polls a request that
    // does not exist and turns a choice into "expired".
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: "choosing" });
    expect(h.sent).toEqual([]);
    expect((await admission.find(USER, "fresh"))?.status).toBe("choosing");
  });

  it("answers 'no-approver' from the row without asking, and never as 'expired'", async () => {
    await requested();
    await db.execute(`UPDATE own_device_admission SET status = 'no-approver'`);
    const h = harness(() => status({}));
    // MUTATION: the row read as expired — "Your request expired, ask again".
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: "no-approver" });
    expect(h.sent).toEqual([]);
  });

  it("waits, without revealing, until an approver has answered", async () => {
    await requested();
    const h = harness(() => status({}));
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: "waiting", expiresAtMs: EXPIRES_MS });
    expect(h.sent.map(s => s.op)).toEqual(["device.join-status"]);
  });

  it("reveals once answered, and shows the code the approving phone derives", async () => {
    const original = await requested();
    const h = harness(op =>
      op === "device.join-status" ? status({ nonce_a: toBase64(NONCE_A) }) : {},
    );
    const progress = await advanceJoin(input, h.deps);

    expect(h.sent.map(s => s.op)).toEqual(["device.join-status", "device.join-reveal"]);
    const nonceD = fromBase64(h.sent[1].payload.nonce_d as string);
    const expected = joinCode(USER, credentialHash(newPhone.credential), nonceD, NONCE_A);
    expect(progress).toEqual({ kind: "code", code: expected, expiresAtMs: EXPIRES_MS });

    // The other phone: it pinned this request and sent NONCE_A; given the
    // reveal, it derives the same code.
    const wire: JoinRequestWire = {
      ...(original as unknown as JoinRequestWire),
      nonce_a: toBase64(NONCE_A),
      nonce_d: toBase64(nonceD),
      status: "pending",
      expires_at_ms: EXPIRES_MS,
    };
    const verdict = judgeJoinRequest(
      wire,
      {
        nonce_a: toBase64(NONCE_A),
        pinned_cred_hash: toBase64(credentialHash(newPhone.credential)),
        pinned_commit: original.commit as string,
      },
      USER,
      alice.identity.publicKey,
      { nowMs: Date.parse(newPhone.credential.createdAt), quantumMs: 24 * 60 * 60 * 1000 },
    );
    expect(verdict).toMatchObject({ kind: "ready", code: expected });
  });

  it("does not reveal twice, and still shows the code", async () => {
    await requested();
    const h = harness(() => status({ nonce_a: toBase64(NONCE_A), revealed: true }));
    const progress = await advanceJoin(input, h.deps);
    expect(h.sent.map(s => s.op)).toEqual(["device.join-status"]);
    expect(progress.kind).toBe("code");
  });

  it.each(["denied", "expired"] as const)("records and reports a request %s", async answered => {
    await requested();
    const h = harness(() => status({ status: answered }));
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: answered });
    expect((await admission.find(USER, "fresh"))?.status).toBe(answered);
  });

  // The phone started a recovery after asking to join; the server
  // closed its request. Its own state — never "expired" (ask again, reopening
  // the way in the recovery closed), never "denied" (final for the id).
  it("records and reports a request the server withdrew, as its own state", async () => {
    await requested();
    const h = harness(() => status({ status: "withdrawn" }));
    // MUTATION: 'withdrawn' folded into 'expired' or left unrecorded.
    expect(await advanceJoin({ ...input, nowIso: LATER }, h.deps)).toEqual({ kind: "withdrawn" });
    expect(h.sent.map(s => s.op)).toEqual(["device.join-status"]);
    expect(h.gateway).toEqual([]);
    expect(await admission.find(USER, "fresh")).toMatchObject({
      path: "join",
      status: "withdrawn",
      updated_at: LATER,
    });
  });

  it("answers 'withdrawn' from the row without asking, and never as 'expired'", async () => {
    await requested();
    await db.execute(`UPDATE own_device_admission SET status = 'withdrawn'`);
    const h = harness(() => status({}));
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: "withdrawn" });
    expect(h.sent).toEqual([]);
  });

  it("reports approval — the bootstrap then finds this device listed", async () => {
    await requested();
    const h = harness(() => status({ status: "approved" }));
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: "approved" });
  });

  // An approval is two admissions. The access token held is the
  // restricted one until a refresh after the gateway's admission, so "approved"
  // is not reported until the session has become a full one.
  it("reports approval only once the session has become a full one at the gateway", async () => {
    await requested();
    const h = harness(
      () => status({ status: "approved" }),
      async () => {
        throw new GatewayAdmissionPendingError();
      },
    );
    // MUTATION: returning approved without asking the gateway — the bootstrap
    // then runs on a restricted session and every call after it is refused.
    await expect(advanceJoin(input, h.deps)).rejects.toBeInstanceOf(GatewayAdmissionPendingError);
    expect(h.gateway).toEqual(["becomeActive"]);
  });

  it("does not ask the gateway about a request that is not approved", async () => {
    await requested();
    for (const answered of ["pending", "denied", "expired"] as const) {
      const h = harness(() => status({ status: answered }));
      await advanceJoin(input, h.deps);
      expect(h.gateway).toEqual([]);
    }
  });

  it("answers from the row without asking once the request is denied or idle", async () => {
    await requested();
    await db.execute(`UPDATE own_device_admission SET status = 'denied'`);
    const h = harness(() => status({}));
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: "denied" });
    await db.execute(`UPDATE own_device_admission SET status = 'idle'`);
    expect(await advanceJoin(input, h.deps)).toEqual({ kind: "expired" });
    expect(h.sent).toEqual([]);
  });
});
