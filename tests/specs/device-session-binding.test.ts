/**
 * The session bound to this device (serverless/device-bind): the device signs
 * the gateway's `did` with its own Ed25519 key, once it stands on its roster,
 * and again whenever the server says this session is not this device's.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/infrastructure/notify/wakeMark", () => ({ wakeMark: jest.fn() }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import nacl from "tweetnacl";
import {
  BIND_RETRY_BASE_MS,
  BIND_RETRY_CAP_MS,
  DeviceSessionBinder,
  deviceSessionMessage,
  type DeviceSessionBinderDeps,
} from "@/infrastructure/auth/DeviceSessionBinder";
import { RpcError } from "@/infrastructure/sync/types";
import { heldSessionKey } from "../helpers/sessionKey";

const keys = nacl.sign.keyPair();

/** The kept pair (local 0334), in memory: shared by the stacks a spec builds over one database. */
function keptStore(initial: { deviceId: string; did: string } | null = null) {
  let row = initial;
  return {
    row: () => row,
    find: async () => row,
    save: async (b: { deviceId: string; did: string }) => {
      row = b;
    },
    clear: async () => {
      row = null;
    },
  };
}

function binder(over: Partial<DeviceSessionBinderDeps> = {}) {
  const calls: {
    op: string;
    payload: { device_id: string; session_device_id: string; signature: string };
  }[] = [];
  let bound = 0;
  let did: string | null = "did-1";
  const answers: Array<RpcError | null> = [];
  const deps: DeviceSessionBinderDeps = {
    rpc: {
      invoke: (async (
        op: string,
        payload: { device_id: string; session_device_id: string; signature: string },
      ) => {
        calls.push({ op, payload });
        const next = answers.shift();
        if (next) throw next;
        return { device_id: payload.device_id, session_device_id: did };
      }) as never,
    },
    userId: () => "user-a",
    device: async () => ({ deviceId: "ios-a" }),
    sessionDid: async () => did,
    // The session runs on this device's own key: the did read now,
    // and the proof made over it — this device's signature, and the session
    // key's, here a stand-in the spec can see was sent.
    sessionKey: {
      proveBinding: async (input, signDevice) => {
        const session = did ?? "";
        const message = deviceSessionMessage(input.userId, input.deviceId, session);
        return {
          ok: true,
          did: session,
          proof: {
            binding_sig: Buffer.from(await signDevice(message)).toString("base64"),
            session_key_sig: `key-sig-over-${session}`,
            session_key_jwk: "the-session-jwk",
          },
        };
      },
    },
    sign: async message => nacl.sign.detached(message, keys.secretKey),
    stored: keptStore(),
    onBound: () => {
      bound++;
    },
    ...over,
  };
  return {
    b: new DeviceSessionBinder(deps),
    calls,
    bound: () => bound,
    answer: (err: RpcError | null) => answers.push(err),
    setDid: (next: string | null) => (did = next),
  };
}

it("signs, with this device's key, exactly what the server checks", () => {
  // MUTATION: another order, another separator or no domain — every bind is
  // refused DEVICE_SIGNATURE_INVALID (serverless/oramahost DeviceSessionMessage).
  expect(new TextDecoder().decode(deviceSessionMessage("user-a", "ios-a", "did-1"))).toBe(
    "anchat-device-session-v1\nuser-a\nios-a\ndid-1",
  );
});

it("binds this session to this device once, and what waited goes", async () => {
  const t = binder();
  await expect(t.b.ensureBound("live")).resolves.toEqual({
    outcome: "bound",
    deviceId: "ios-a",
    did: "did-1",
  });
  const [call] = t.calls;
  expect(call.op).toBe("device.bind");
  expect(call.payload.device_id).toBe("ios-a");
  // MUTATION: the session signed over not named — the server cannot tell a
  // token that moved on from a bad signature.
  expect((call.payload as { session_device_id?: string }).session_device_id).toBe("did-1");
  const signature = Buffer.from(call.payload.signature, "base64");
  // MUTATION: signed over another session — a signature lifted off one
  // session would bind any other.
  expect(
    nacl.sign.detached.verify(
      deviceSessionMessage("user-a", "ios-a", "did-1"),
      signature,
      keys.publicKey,
    ),
  ).toBe(true);
  // MUTATION: the session key's proof not sent — device-bind refuses every
  // binding without it (migration 0163).
  expect(call.payload).toMatchObject({
    session_key_sig: "key-sig-over-did-1",
    session_key_jwk: "the-session-jwk",
  });
  // MUTATION: nothing released — every write waits out its deferral.
  expect(t.bound()).toBe(1);
  // Asked again in this process: nothing sent.
  await expect(t.b.ensureBound("registered")).resolves.toMatchObject({ outcome: "already" });
  expect(t.calls).toHaveLength(1);
});

it("binds again when the server says this session is not this device's, or the session changed", async () => {
  const t = binder();
  await t.b.ensureBound("live");
  // MUTATION: the binding remembered past the server's word — a binding the
  // server lost is never made again, and every write waits behind it.
  await expect(t.b.refused("DEVICE_UNBOUND")).resolves.toMatchObject({ outcome: "bound" });
  // MUTATION: not said — what the refusal stopped never starts again
  // (push, reconciles).
  expect(t.bound()).toBe(2);
  t.setDid("did-2");
  // A new hardware key, a new session: bound anew, over it.
  await expect(t.b.ensureBound("live")).resolves.toMatchObject({ outcome: "bound", did: "did-2" });
  expect(t.calls).toHaveLength(3);
});

it("defers until there is an account, a session device and a device on the roster", async () => {
  expect(await binder({ userId: () => null }).b.ensureBound("x")).toEqual({
    outcome: "deferred",
    reason: "no-account",
  });
  const noDid = binder();
  noDid.setDid(null);
  expect(await noDid.b.ensureBound("x")).toEqual({
    outcome: "deferred",
    reason: "no-session-device",
  });
  const pending = binder({ device: async () => ({ deferred: "pending" }) });
  // MUTATION: bound before the roster lists it — refused, and said as a fault.
  expect(await pending.b.ensureBound("x")).toEqual({ outcome: "deferred", reason: "pending" });
  expect(pending.calls).toHaveLength(0);
});

it("tells an answer it could not get from a refusal, and releases nothing on either", async () => {
  const t = binder();
  t.answer(new RpcError({ code: "TIMEOUT", message: "slow", retryable: true }));
  await expect(t.b.ensureBound("live")).resolves.toEqual({
    outcome: "unavailable",
    code: "TIMEOUT",
  });
  t.answer(new RpcError({ code: "DEVICE_REVOKED", message: "removed", retryable: false }));
  await expect(t.b.ensureBound("live")).resolves.toEqual({
    outcome: "refused",
    code: "DEVICE_REVOKED",
  });
  // MUTATION: released on a failure — the writes are sent into the refusal.
  expect(t.bound()).toBe(0);
  // Not remembered as bound: asked again next time.
  await expect(t.b.ensureBound("live")).resolves.toMatchObject({ outcome: "bound" });
});

it("anything but the server's answer is a bug, thrown", async () => {
  const t = binder({
    rpc: {
      invoke: (async () => {
        throw new TypeError("x is undefined");
      }) as never,
    },
  });
  await expect(t.b.ensureBound("live")).rejects.toThrow(TypeError);
});

it("two askers at once make one binding", async () => {
  const t = binder();
  const [a, b] = await Promise.all([t.b.ensureBound("live"), t.b.ensureBound("registered")]);
  expect(a).toEqual(b);
  // MUTATION: no single flight — two binds racing on the socket.
  expect(t.calls).toHaveLength(1);
});

it("asks again, on a backoff, an answer the server could not give — a held subscribe waits for nothing else", async () => {
  jest.useFakeTimers();
  try {
    const t = binder();
    t.answer(new RpcError({ code: "TIMEOUT", message: "slow", retryable: true }));
    t.answer(new RpcError({ code: "DEVICE_SESSION_CHANGED", message: "moved", retryable: true }));
    await expect(t.b.ensureBound("live")).resolves.toMatchObject({ outcome: "unavailable" });
    // MUTATION: no timer — with no write waiting, nothing ever asks again,
    // and the app stays deaf on every topic until it reconnects.
    await jest.advanceTimersByTimeAsync(BIND_RETRY_BASE_MS);
    expect(t.calls).toHaveLength(2);
    // Doubled after the second.
    await jest.advanceTimersByTimeAsync(BIND_RETRY_BASE_MS);
    expect(t.calls).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(BIND_RETRY_BASE_MS);
    expect(t.calls).toHaveLength(3);
    expect(t.bound()).toBe(1);
    // Bound: no more asks.
    await jest.advanceTimersByTimeAsync(BIND_RETRY_CAP_MS * 2);
    expect(t.calls).toHaveLength(3);
  } finally {
    jest.useRealTimers();
  }
});

it("a stack that closed asks nothing more", async () => {
  jest.useFakeTimers();
  try {
    const t = binder();
    t.answer(new RpcError({ code: "TIMEOUT", message: "slow", retryable: true }));
    await t.b.ensureBound("live");
    t.b.stop();
    await jest.advanceTimersByTimeAsync(BIND_RETRY_CAP_MS);
    expect(t.calls).toHaveLength(1);
    await expect(t.b.ensureBound("live")).resolves.toEqual({
      outcome: "deferred",
      reason: "stopped",
    });
  } finally {
    jest.useRealTimers();
  }
});

it("a refusal heard while a bind is in flight binds once more after it", async () => {
  const t = binder();
  const first = t.b.ensureBound("live");
  // The server's word that this session is not bound, while the first bind
  // is in flight (its answer may predate it).
  const second = t.b.refused("DEVICE_UNBOUND");
  await Promise.all([first, second]);
  // Let the asked-again run settle.
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  // MUTATION: the refusal dropped — joined to the bind it may have answered,
  // and a binding the server lost after it is never made again.
  expect(t.calls).toHaveLength(2);
  expect(t.bound()).toBe(2);
});

describe("every member device binds — none stays unbound in a normal state", () => {
  // Push registration waits for the binding (useOramaPushRegistration): that is sound only if
  // every device the account lists binds. Three facts make it so.
  const root = join(__dirname, "..", "..");
  const read = (p: string): string => readFileSync(join(root, p), "utf8");

  it("the binder asks nothing of the roster: an inactive primary binds like any listed device", async () => {
    // Its deps are the identity, the session and the keys — no standing, no credential validity.
    // MUTATION: a standing check in `device()` (e.g. `member` only) — an inactive primary, whose
    // revive goes through its session, never binds and never registers push.
    const t = binder({ device: async () => ({ deviceId: "inactive-primary" }) });
    await expect(t.b.ensureBound("live")).resolves.toMatchObject({ outcome: "bound" });
    expect(t.calls.map(c => c.payload.device_id)).toEqual(["inactive-primary"]);
    const src = read("src/infrastructure/auth/DeviceSessionBinder.ts");
    expect(src).not.toMatch(/standing|entryValidAt|credExpires/);
  });

  it("the server binds a listed device whether its credential is current or lapsed", () => {
    // DeviceStanding answers `registered` or `expired` for every device with a credential and no
    // revocation (oramahost/devicestanding.go); device-bind takes both.
    const fn = read("serverless/device-bind/function.go");
    expect(fn).toContain('if standing != "registered" && standing != "expired" {');
  });

  it("the stack asks for the binding when it goes live and on every connection after", () => {
    const stack = read("src/infrastructure/CompositionRoot.ts");
    expect(stack).toContain('bindSession("live");');
    expect(stack).toContain(
      'if (state === "connected" && liveStart.current() !== null) bindSession("connected");',
    );
    expect(stack).toContain('emitter.on("own_device_registered", () => bindSession("registered"))');
  });
});

describe("the pair kept across processes (local 0334)", () => {
  it("a new stack on the same device and session is bound from the kept pair: no proof, nothing sent", async () => {
    const kept = keptStore();
    const first = binder({ stored: kept });
    await first.b.ensureBound("live");
    // MUTATION: not saved — the next process proves and asks again.
    expect(kept.row()).toEqual({ deviceId: "ios-a", did: "did-1" });
    let proved = 0;
    const next = binder({
      stored: kept,
      sessionKey: {
        proveBinding: async () => {
          proved++;
          throw new Error("a kept pair needs no proof");
        },
      },
    });
    // MUTATION: the kept pair not read — every wake proves and asks again (~1-1.4 s).
    await expect(next.b.ensureBound("live")).resolves.toEqual({
      outcome: "kept",
      deviceId: "ios-a",
      did: "did-1",
    });
    expect(next.calls).toHaveLength(0);
    expect(proved).toBe(0);
    // MUTATION: `onBound` not called for a kept pair — nothing that acts for the account starts.
    expect(next.bound()).toBe(1);
    await expect(next.b.ensureBound("connected")).resolves.toMatchObject({ outcome: "already" });
    expect(next.bound()).toBe(1);
  });

  it("another session or another device is bound anew, and kept in its place", async () => {
    const kept = keptStore({ deviceId: "ios-a", did: "did-old" });
    const t = binder({ stored: kept });
    // MUTATION: matched on the device alone — a session made over a new key is never bound.
    await expect(t.b.ensureBound("live")).resolves.toMatchObject({ outcome: "bound" });
    expect(t.calls).toHaveLength(1);
    expect(kept.row()).toEqual({ deviceId: "ios-a", did: "did-1" });
    const other = binder({
      stored: keptStore({ deviceId: "ios-b", did: "did-1" }),
    });
    await expect(other.b.ensureBound("live")).resolves.toMatchObject({ outcome: "bound" });
    expect(other.calls).toHaveLength(1);
  });

  it("the server's refusal deletes the kept pair, and the bind proves and asks again", async () => {
    const kept = keptStore({ deviceId: "ios-a", did: "did-1" });
    const t = binder({ stored: kept });
    await expect(t.b.ensureBound("live")).resolves.toMatchObject({ outcome: "kept" });
    // The server lost the binding (DEVICE_UNBOUND on a call): the kept pair is not believed.
    // MUTATION: the kept pair still believed — "bound" from the database on every ask, and the
    //   router refuses everything for good.
    await expect(t.b.refused("DEVICE_UNBOUND")).resolves.toMatchObject({ outcome: "bound" });
    expect(t.calls).toHaveLength(1);
    expect(t.bound()).toBe(2);
    expect(kept.row()).toEqual({ deviceId: "ios-a", did: "did-1" });
  });

  it("a refused bind leaves no pair kept, so nothing reads it as bound", async () => {
    const kept = keptStore({ deviceId: "ios-a", did: "did-1" });
    const t = binder({ stored: kept });
    await t.b.ensureBound("live");
    t.answer(new RpcError({ code: "DEVICE_REVOKED", message: "removed", retryable: false }));
    await expect(t.b.refused("DEVICE_UNBOUND")).resolves.toEqual({
      outcome: "refused",
      code: "DEVICE_REVOKED",
    });
    // MUTATION: the pair left kept — the next process reads a removed device as bound.
    expect(kept.row()).toBeNull();
  });

  it("a save that fails fails the bind and records nothing: the next ask binds again", async () => {
    let failSave = true;
    const kept = keptStore();
    const t = binder({
      stored: {
        ...kept,
        save: async b => {
          if (failSave) throw new Error("disk full");
          await kept.save(b);
        },
      },
    });
    await expect(t.b.ensureBound("live")).rejects.toThrow("disk full");
    expect(t.bound()).toBe(0);
    failSave = false;
    // MUTATION: bound in memory before the save — "already" with no `onBound`, for good.
    await expect(t.b.ensureBound("live")).resolves.toMatchObject({ outcome: "bound" });
    expect(t.bound()).toBe(1);
  });
});

it("a refusal during a wake's pull deletes the kept pair at once: the next process binds with proof", async () => {
  const kept = keptStore({ deviceId: "ios-a", did: "did-1" });
  const wake = binder({ stored: kept });
  await expect(wake.b.ensureBound("live")).resolves.toMatchObject({ outcome: "kept" });
  // DEVICE_UNBOUND on the wake's `mailbox.pull`; the rebind defers (the token is renewing).
  wake.setDid(null);
  await expect(wake.b.refused("DEVICE_UNBOUND")).resolves.toMatchObject({ outcome: "deferred" });
  // MUTATION: deleted only at the next bind's start — the pair is still kept here.
  expect(kept.row()).toBeNull();
  // The next process (the app opened, or the next wake) proves and asks.
  const next = binder({ stored: kept });
  await expect(next.b.ensureBound("live")).resolves.toMatchObject({ outcome: "bound" });
  expect(next.calls).toHaveLength(1);
});
