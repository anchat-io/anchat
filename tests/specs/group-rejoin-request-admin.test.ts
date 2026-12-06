/**
 * An admin's judgement of a rejoin request.
 *
 * - A failure proving the requester's door that says nothing about it (the network, a timeout)
 *   is thrown — the job fails by name and the requester's next ask is judged afresh — never the
 *   named refusal `GROUP_REJOIN_DOOR_UNPROVED`, which used to refuse a member for a timeout.
 * - The device that deposited the request must be one the proved roster lists, as a leave
 *   request's is: a revoked device, which still holds `I_acct`, cannot ask in its stead.
 * - A rejoin whose queueing failed is not "coalesced" afterwards: its key is released.
 *
 * The request's own decoding and signatures are the glog-member spec's: replaced here so the
 * admin's later steps can be reached.
 */
jest.mock("@/data/crypto/v2/glogMember", () => ({
  ...jest.requireActual("@/data/crypto/v2/glogMember"),
  decodeRejoinRequest: () => ({
    claim: { record: { accountId: "acct-b" } },
    tail: { rev: 5 },
  }),
  verifyRejoinRequestSignature: () => true,
}));
jest.mock("@/data/crypto/v2/glogState", () => ({
  ...jest.requireActual("@/data/crypto/v2/glogState"),
  verifyKeysClaimSignature: () => true,
}));

import { GroupLogRuntime } from "@/infrastructure/grouplog/GroupLogRuntime";
import { RpcError } from "@/infrastructure/sync/types";

const KEY = new Uint8Array(32).fill(3);
const member = { userId: "acct-b", status: "ACCEPTED", role: "MEMBER", accountPublicKey: KEY };
const door = { doorId: "d", token: "t", expiresMin: 1, issuerDevice: "x" };

function admin(opts: { proveDoor: () => Promise<unknown>; enqueueFails?: { left: number } }) {
  const queued: string[] = [];
  const runtime = new GroupLogRuntime({
    db: { runInTransaction: async (fn: (tx: never) => Promise<unknown>) => fn({} as never) },
    store: {
      load: async () => ({ state: "live", setGen: 1, head: { link: { members: [member] } } }),
      genKeys: async () => new Map([[1, { adminSecret: new Uint8Array(32) }]]),
      memberKeys: async () => new Map(),
      putOverlay: async () => undefined,
      overlaysOf: async () => [],
    },
    peers: { proveDoor: opts.proveDoor, hasLiveDoorFrom: async () => true },
    claims: { verify: () => ({ ok: true }) },
    outbox: {
      enqueue: async () => {
        if (opts.enqueueFails && opts.enqueueFails.left-- > 0) throw new Error("disk full");
        queued.push("rejoin");
        return { outbox_id: `o${queued.length}` };
      },
    },
  } as never);
  return { runtime, queued };
}

const ask = (r: GroupLogRuntime, deviceId = "d-b") =>
  r.onRejoinRequest("conv-1", { userId: "acct-b", deviceId }, new Uint8Array(1), door);

const proved = async () => ({ accountPublicKey: KEY, devices: new Map([["d-b", KEY]]) });

describe("an admin's judgement of a rejoin request", () => {
  it("a network failure proving the door is thrown, never a named refusal", async () => {
    const a = admin({
      proveDoor: async () => {
        throw new RpcError({ code: "TIMEOUT", message: "timed out", retryable: true } as never);
      },
    });
    // MUTATION: every failure named DOOR_UNPROVED — a timeout refuses a member for good.
    await expect(ask(a.runtime)).rejects.toThrow("timed out");
    // A failure the answer proves is a verdict, by name.
    const b = admin({
      proveDoor: async () => {
        throw new Error("DOOR_KEYS_ACCOUNT_MISMATCH");
      },
    });
    await expect(ask(b.runtime)).resolves.toBe("GROUP_REJOIN_DOOR_UNPROVED");
  });

  it("the depositing device must be one the proved roster lists", async () => {
    const a = admin({ proveDoor: proved });
    // MUTATION: unchecked — a revoked phone rejoins the account it was removed from.
    await expect(ask(a.runtime, "d-revoked")).resolves.toBe("GROUP_REJOIN_DEVICE_NOT_LISTED");
    expect(a.queued).toEqual([]);
  });

  it("a rejoin whose queueing failed is not coalesced afterwards", async () => {
    const a = admin({ proveDoor: proved, enqueueFails: { left: 1 } });
    await expect(ask(a.runtime)).rejects.toThrow();
    // MUTATION: the key kept — every later request is "coalesced" into a rejoin that never was.
    await expect(ask(a.runtime)).resolves.toBe("queued");
    expect(a.queued).toEqual(["rejoin"]);
  });
});
