/**
 * What the person reads when their own friend code could not be made. A mint that never left the
 * phone for want of a connection says there is no connection (the cross-cutting NET-001), not that
 * the code failed; every other failure keeps the code's own message.
 */
import { humanizeFriendQrMintError } from "@/shared/errorMessages";
import { CircuitOpenError, RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";

describe("a friend code that could not be made", () => {
  it("says there is no connection when the mint never left the phone for want of one", () => {
    // MUTATION: classed by its text — "no connection" matches no shape, and it reads FRD-010.
    const err = new RequestNeverSentError(
      "RPC 'door.mint' not sent — no connection after 20000ms",
      true,
      "offline",
    );
    const said = humanizeFriendQrMintError(err);
    expect(said.code).toBe("NET-001");
    expect(said.message).toBe(
      "Couldn't reach AnChat right now. Check your connection or try again in a moment.",
    );
    expect(said.retryable).toBe(true);
  });

  it("keeps the code's own message for a request held back for another reason", () => {
    // MUTATION: any never-sent request read as offline — a full queue or a stopped client blames
    //   the person's connection.
    for (const why of ["queue_full", "stopped"] as const) {
      const said = humanizeFriendQrMintError(
        new RequestNeverSentError("RPC 'door.mint' not sent", true, why),
      );
      expect(said.code).toBe("FRD-010");
    }
    expect(humanizeFriendQrMintError(new CircuitOpenError("RPC 'door.mint' not sent")).code).toBe(
      "FRD-010",
    );
  });

  it("keeps the code's own message for the server's refusal", () => {
    const said = humanizeFriendQrMintError(
      new RpcError({ code: "RATE_LIMITED", message: "too many requests", retryable: true }),
    );
    expect(said.code).toBe("FRD-010");
    expect(said.message).toBe("Couldn't make a code right now. Try again.");
  });

  it("still reads a network failure the server path reports as NET-001", () => {
    const said = humanizeFriendQrMintError(new Error("Network request failed"));
    expect(said.code).toBe("NET-001");
  });
});
