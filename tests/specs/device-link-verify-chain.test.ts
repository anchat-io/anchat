/**
 * The new phone's chain check names an outage apart from a chain: a request that failed — whatever failed it — is `unreachable`, never
 * "behind" (which ends as the hostile-chain alarm at the window's end) and never
 * "mismatch"; an answer the server gave that does not parse as a chain is the
 * server's word judged, `mismatch`; nothing published yet is `behind`.
 */
import { verifyLinkedChain } from "@/core/use-cases/deviceLink/verifyLinkedChain";
import { RpcError, type RpcClient } from "@/infrastructure/sync/types";

const grant = {
  userId: "11111111-1111-4111-8111-111111111111",
  accountPublicKey: new Uint8Array(32).fill(0x31),
  genesisHash: new Uint8Array(32).fill(0x21),
  headVersion: 3,
  headHash: new Uint8Array(32).fill(0x22),
};
const clock = { observe: () => undefined, deviceNowMs: () => 1_000, nowMs: () => 1_000 };
const rpcThat = (invoke: () => Promise<unknown>): Pick<RpcClient, "invoke"> =>
  ({ invoke }) as unknown as Pick<RpcClient, "invoke">;

describe("verifyLinkedChain: an outage is not a chain", () => {
  it("a request never sent (the connection) is unreachable", async () => {
    // MUTATION: a failed request read as a judged answer — "mismatch", and the
    // import erased under the alarm.
    const rpc = rpcThat(() => Promise.reject(new Error("RPC queue full while disconnected")));
    expect(await verifyLinkedChain(grant, { rpc, clock })).toBe("unreachable");
  });

  it("a gateway failure is unreachable", async () => {
    const rpc = rpcThat(() =>
      Promise.reject(new RpcError({ code: "INVOKE_FAILED", message: "gateway is starting" })),
    );
    expect(await verifyLinkedChain(grant, { rpc, clock })).toBe("unreachable");
  });

  it("nothing published yet is behind (asked again)", async () => {
    const rpc = rpcThat(() =>
      Promise.reject(
        new RpcError({ code: "NOT_FOUND", message: "no chain", details: { server_now_ms: 1_000 } }),
      ),
    );
    expect(await verifyLinkedChain(grant, { rpc, clock })).toBe("behind");
  });

  it("an answer that does not parse as a chain is the server's word judged: mismatch", async () => {
    const rpc = rpcThat(() => Promise.resolve({ server_now_ms: 1_000 }));
    expect(await verifyLinkedChain(grant, { rpc, clock })).toBe("mismatch");
  });
});
