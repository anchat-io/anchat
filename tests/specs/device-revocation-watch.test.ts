/**
 * A refusal of THIS DEVICE is heard from every call.
 *
 * The router refuses every call from a device its account removed, so the
 * refusal can come back from anything — a search, a wallet read, a queued
 * write. It used to be noticed only by the two callers that looked for it.
 */
import { DeviceRevocationWatch } from "@/infrastructure/sync/DeviceRevocationWatch";
import { RpcError, type RpcClient } from "@/infrastructure/sync/types";

function inner(fail: RpcError | null): RpcClient {
  return {
    invoke: async () => {
      if (fail) throw fail;
      return { ok: true } as never;
    },
    subscribe: () => () => undefined,
    getConnectionState: () => "connected" as never,
    onStateChange: () => () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    proveAlive: async () => true,
    markDeviceRemoved: () => undefined,
  };
}

const refusal = new RpcError({
  code: "DEVICE_REVOKED",
  message: "this device was removed from your account",
  retryable: false,
});

it("announces a refusal of this device from any call, and still fails the call", async () => {
  const heard: string[] = [];
  const rpc = new DeviceRevocationWatch(
    inner(refusal),
    op => void heard.push(op),
    () => undefined,
    () => undefined,
    () => undefined,
    () => undefined,
    () => undefined,
  );
  await expect(rpc.invoke("wallet.balance", {})).rejects.toBe(refusal);
  expect(heard).toEqual(["wallet.balance"]);
});

it("says nothing about any other failure, or a success", async () => {
  const heard: string[] = [];
  const other = new RpcError({ code: "TIMEOUT", message: "slow", retryable: true });
  await expect(
    new DeviceRevocationWatch(
      inner(other),
      op => void heard.push(op),
      op => void heard.push(`account:${op}`),
      op => void heard.push(`unfinished:${op}`),
      (op, code) => void heard.push(`app:${op}:${code}`),
      () => undefined,
      () => undefined,
    ).invoke("x", {}),
  ).rejects.toBe(other);
  await new DeviceRevocationWatch(
    inner(null),
    op => void heard.push(op),
    op => void heard.push(`account:${op}`),
    op => void heard.push(`unfinished:${op}`),
    (op, code) => void heard.push(`app:${op}:${code}`),
    () => undefined,
    () => undefined,
  ).invoke("y", {});
  expect(heard).toEqual([]);
});

it("announces a wallet with no account separately from a removed device", async () => {
  const removed: string[] = [];
  const missing: string[] = [];
  const noAccount = new RpcError({
    code: "ACCOUNT_NOT_FOUND",
    message: "no account exists for this wallet",
    retryable: false,
  });
  const rpc = new DeviceRevocationWatch(
    inner(noAccount),
    op => void removed.push(op),
    op => void missing.push(op),
    () => undefined,
    () => undefined,
    () => undefined,
    () => undefined,
  );
  await expect(rpc.invoke("presence.update", {})).rejects.toBe(noAccount);
  expect(missing).toEqual(["presence.update"]);
  expect(removed).toEqual([]);
});

it("announces an account whose signup never finished, from any call", async () => {
  const unfinished: string[] = [];
  const refused = new RpcError({
    code: "ACCOUNT_UNFINISHED",
    message: "account_unfinished",
    retryable: false,
  });
  const rpc = new DeviceRevocationWatch(
    inner(refused),
    () => undefined,
    () => undefined,
    op => void unfinished.push(op),
    () => undefined,
    () => undefined,
    () => undefined,
  );
  // A direct call, not only a queued write: finalize runs for either.
  await expect(rpc.invoke("prekeys.fetch", {})).rejects.toBe(refused);
  // MUTATION: not heard — a refused direct call starts nothing, and the
  // account stays unable to write.
  expect(unfinished).toEqual(["prekeys.fetch"]);
});

it("announces a refusal of this build, and that a call went through again", async () => {
  const heard: string[] = [];
  const watch = (fail: RpcError | null) =>
    new DeviceRevocationWatch(
      inner(fail),
      op => void heard.push(`device:${op}`),
      () => undefined,
      () => undefined,
      (op, code) => void heard.push(`${op}:${code}`),
      () => void heard.push("admitted"),
      () => undefined,
    );
  const old = new RpcError({ code: "APP_UPDATE_REQUIRED", message: "old", retryable: false });
  await expect(watch(old).invoke("message.create", {})).rejects.toBe(old);
  // A way out taken on any build says nothing about this one.
  // MUTATION: cleared by it — the banner gone, and every held write sent
  // into the refusal.
  await watch(null).invoke("device.revoke", {});
  await watch(null).invoke("roster.chain", {});
  // MUTATION: never cleared — a minimum lowered while the app is open, and
  // the banner still says nothing is sent.
  await watch(null).invoke("presence.update", {});
  // MUTATION: the refusal unheard — an old build sends into it forever and
  // the user is told nothing.
  expect(heard).toEqual(["message.create:APP_UPDATE_REQUIRED", "admitted"]);
});

it("hears a session not bound to this device, from any call, so the device binds again", async () => {
  for (const code of ["DEVICE_UNBOUND", "DEVICE_SESSION_MISMATCH"]) {
    const heard: string[] = [];
    const removed: string[] = [];
    const unbound = new RpcError({ code: code as never, message: code, retryable: true });
    const rpc = new DeviceRevocationWatch(
      inner(unbound),
      op => void removed.push(op),
      () => undefined,
      () => undefined,
      () => undefined,
      () => undefined,
      (op, c) => void heard.push(`${op}:${c}`),
    );
    await expect(rpc.invoke("message.create", {})).rejects.toBe(unbound);
    // MUTATION: not heard — a binding the server lost is never made again,
    // and every write waits behind it for good.
    expect(heard).toEqual([`message.create:${code}`]);
    // MUTATION: heard as a removal — the device wiped for a binding it can make.
    expect(removed).toEqual([]);
  }
});

// The GATEWAY holds this session restricted (DEVICE_PENDING_APPROVAL) — not DEVICE_PENDING, the router's word that no roster lists
// the device. For a device AnChat admitted it is a token that predates the
// approval, and a refresh ends it, whichever call heard it.
describe("a session the gateway holds restricted", () => {
  const restricted = new RpcError({
    code: "DEVICE_PENDING_APPROVAL",
    message: "this session belongs to a device the server has not opened your account to yet",
    retryable: true,
  });
  const watch = (fail: RpcError, heard: string[]) =>
    new DeviceRevocationWatch(
      inner(fail),
      () => undefined,
      () => undefined,
      () => undefined,
      () => undefined,
      () => undefined,
      () => undefined,
      op => void heard.push(op),
    );

  it("is announced from any call, and still fails the call", async () => {
    const heard: string[] = [];
    // MUTATION: not announced — a member whose token predates its approval is
    // refused until the next scheduled refresh.
    await expect(watch(restricted, heard).invoke("sync.deltas", {})).rejects.toBe(restricted);
    expect(heard).toEqual(["sync.deltas"]);
  });

  it("is not the refusal of a device no roster lists, nor of a removed one", async () => {
    for (const code of ["DEVICE_PENDING", "DEVICE_DENIED", "DEVICE_REVOKED"] as const) {
      const heard: string[] = [];
      const refusal = new RpcError({ code, message: code, retryable: false });
      await expect(watch(refusal, heard).invoke("sync.deltas", {})).rejects.toBe(refusal);
      expect(heard).toEqual([]);
    }
  });
});
