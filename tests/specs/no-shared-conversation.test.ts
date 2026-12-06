/**
 * A key fetch the server refused because the two accounts share no
 * conversation is its own fact: never "nothing published",
 * never a failed connection, and said to the user as what it is.
 */
import { fetchRosterChain } from "@/core/use-cases/deviceIdentity/fetchRosterChain";
import { establishSession, rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import {
  isNoSharedConversationRefusal,
  NoSharedConversationError,
} from "@/core/use-cases/peerTrust/noSharedConversation";
import { humanizeError } from "@/shared/errorMessages";
import { RpcError } from "@/infrastructure/sync/types";

const refusal = () =>
  new RpcError({
    code: "AUTH_FORBIDDEN",
    message: "no_shared_conversation",
    retryable: false,
    details: { reason: "no_shared_conversation" },
  });
const rpcThrowing = (err: unknown) => ({
  invoke: async () => {
    throw err;
  },
});
const clock = { deviceNowMs: () => 0, observe: () => undefined };

it("tells the refusal apart from any other AUTH_FORBIDDEN", () => {
  expect(isNoSharedConversationRefusal(refusal())).toBe(true);
  expect(
    isNoSharedConversationRefusal(
      new RpcError({
        code: "AUTH_FORBIDDEN",
        message: "x",
        retryable: false,
        details: { reason: "other" },
      }),
    ),
  ).toBe(false);
  expect(isNoSharedConversationRefusal(new Error("no_shared_conversation"))).toBe(false);
});

it("roster.chain: names the refusal, never 'nothing published'", async () => {
  // MUTATION: mapping it to null reads a stranger as an account with no devices.
  await expect(
    fetchRosterChain("peer-1", 0, { rpc: rpcThrowing(refusal()) as never, clock: clock as never }),
  ).rejects.toBeInstanceOf(NoSharedConversationError);
  // Any other refusal is still itself.
  const other = new RpcError({ code: "AUTH_FORBIDDEN", message: "x", retryable: false });
  await expect(
    fetchRosterChain("peer-1", 0, { rpc: rpcThrowing(other) as never, clock: clock as never }),
  ).rejects.toBe(other);
});

it("prekeys.fetch: names the refusal", async () => {
  await expect(
    establishSession(
      { peerUserId: "peer-1", peerDeviceId: "ios-p", domain: "msg" } as never,
      { prekeyBundle: rpcPrekeyBundle(rpcThrowing(refusal())) } as never,
    ),
  ).rejects.toBeInstanceOf(NoSharedConversationError);
});

it("is said to the user as what it is", () => {
  const fe = humanizeError(new NoSharedConversationError("peer-1"), {
    message: "fallback",
    code: "X-000",
  });
  // MUTATION: without its rule it falls to the generic "Couldn't send".
  expect(fe.code).toBe("MSG-012");
  expect(fe.retryable).toBe(false);
});
