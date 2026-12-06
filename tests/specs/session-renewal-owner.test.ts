/**
 * One owner renews a signed-in user's session (ConnectionLayer
 * routedSessionRefresher): the SDK's 401 renewal joins the session manager's
 * single-flight, because the gateway rotates the refresh token on every use and
 * grants a lost response one grace, not two renewals racing.
 */
import { routedSessionRefresher } from "@/infrastructure/sync/connection/ConnectionLayer";

function setup(opts: { refreshToken: boolean; renewer: boolean }) {
  const calls: string[] = [];
  let jwt: string | null = "old";
  const refresher = routedSessionRefresher({
    hasRefreshToken: async () => opts.refreshToken,
    sdkOwn: async () => {
      calls.push("sdk");
      return "exchanged";
    },
    renewer: () =>
      opts.renewer
        ? async () => {
            calls.push("manager");
            jwt = "renewed";
          }
        : null,
    currentJwt: () => jwt,
  });
  return { refresher, calls };
}

describe("routedSessionRefresher", () => {
  it("a user session is renewed by the session manager, and the SDK replays with what it holds then", async () => {
    const { refresher, calls } = setup({ refreshToken: true, renewer: true });
    // MUTATION: the SDK's own renewal kept for a user session — two owners
    // spend one rotating refresh token.
    expect(await refresher()).toBe("renewed");
    expect(calls).toEqual(["manager"]);
  });

  it("without a user session the SDK's own renewal — exchanging the key again — is kept", async () => {
    const { refresher, calls } = setup({ refreshToken: false, renewer: true });
    // MUTATION: everything routed to the manager — a pre-sign-in key token
    // that expired is never exchanged again.
    expect(await refresher()).toBe("exchanged");
    expect(calls).toEqual(["sdk"]);
  });

  it("before a session manager exists, the SDK's renewal stands", async () => {
    const { refresher, calls } = setup({ refreshToken: true, renewer: false });
    expect(await refresher()).toBe("exchanged");
    expect(calls).toEqual(["sdk"]);
  });
});
