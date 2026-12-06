/**
 * What a request to the gateway carries on Orama 0.3:
 * the session's JWT — renewed before it is handed out when it has expired; the
 * app holds no key — and a 401 renewed once through the SDK's
 * one renewal, then sent again. And a refusal is read from either shape the gateway answers one in.
 */
import { makeGatewayFetch } from "@/infrastructure/sdk/gatewayFetch";
import { presentedCredential } from "@/infrastructure/sync/connection/ConnectionLayer";
import { refusalOf } from "@/auth/authRpc";

const jwtExpiringIn = (ms: number) =>
  [
    Buffer.from(JSON.stringify({ alg: "EdDSA" })).toString("base64url"),
    Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + ms) / 1000) })).toString(
      "base64url",
    ),
    "sig",
  ].join(".");

describe("presentedCredential", () => {
  it("renews an expired session before handing it out", async () => {
    const calls: string[] = [];
    const token = await presentedCredential({
      jwt: () => jwtExpiringIn(-1_000),
      renew: async () => (calls.push("renew"), true),
      ensure: async () => (calls.push("ensure"), "renewed"),
    });
    expect(calls).toEqual(["renew", "ensure"]);
    expect(token).toBe("renewed");
  });

  it("hands out a live session as it is", async () => {
    const calls: string[] = [];
    const live = jwtExpiringIn(10 * 60_000);
    const token = await presentedCredential({
      jwt: () => live,
      renew: async () => (calls.push("renew"), true),
      ensure: async () => live,
    });
    expect(calls).toEqual([]);
    expect(token).toBe(live);
  });

  it("before sign-in has nothing to present, and says so rather than sending nothing", async () => {
    const calls: string[] = [];
    await expect(
      presentedCredential({
        jwt: () => null,
        renew: async () => (calls.push("renew"), true),
        ensure: async () => undefined,
      }),
    ).rejects.toThrow("no credential: not signed in");
    expect(calls).toEqual([]);
  });
});

describe("gatewayFetch", () => {
  function setup(statuses: number[], renewed = true) {
    const sent: Array<{ url: string; headers: Headers; body: unknown }> = [];
    let credential = "first";
    let renewals = 0;
    const fetch = makeGatewayFetch({
      credential: async () => credential,
      renew: async () => {
        renewals++;
        if (renewed) credential = "second";
        return renewed;
      },
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, headers: new Headers(init.headers), body: init.body });
        return { status: statuses[sent.length - 1] } as Response;
      }) as never,
    });
    return { fetch, sent, renewals: () => renewals };
  }

  it("carries the credential as a bearer, keeping the caller's headers and body", async () => {
    const t = setup([200]);
    await t.fetch("https://gw/x", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].headers.get("Authorization")).toBe("Bearer first");
    expect(t.sent[0].headers.get("Content-Type")).toBe("application/json");
    expect(t.sent[0].body).toBe("{}");
    expect(t.renewals()).toBe(0);
  });

  it("renews once on a 401 and sends again with the new credential", async () => {
    const t = setup([401, 200]);
    const res = await t.fetch("https://gw/x", { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(t.renewals()).toBe(1);
    expect(t.sent.map(s => s.headers.get("Authorization"))).toEqual([
      "Bearer first",
      "Bearer second",
    ]);
  });

  it("answers the 401 itself when nothing could be renewed, and sends once", async () => {
    const t = setup([401], false);
    const res = await t.fetch("https://gw/x");
    expect(res.status).toBe(401);
    expect(t.sent).toHaveLength(1);
  });

  it("does not renew twice: a second 401 is the answer", async () => {
    const t = setup([401, 401]);
    const res = await t.fetch("https://gw/x");
    expect(res.status).toBe(401);
    expect(t.renewals()).toBe(1);
    expect(t.sent).toHaveLength(2);
  });

  it("does not renew on a refusal that is not about the credential", async () => {
    const t = setup([403]);
    await t.fetch("https://gw/x");
    expect(t.renewals()).toBe(0);
    expect(t.sent).toHaveLength(1);
  });
});

describe("refusalOf", () => {
  it("reads the RPC envelope, and the gateway's own retryable verdict", () => {
    expect(
      refusalOf(
        { ok: false, error: { code: "RATE_LIMITED", message: "slow down", retryable: false } },
        429,
      ),
    ).toMatchObject({ code: "RATE_LIMITED", message: "slow down", retryable: false });
  });

  it("reads the auth middleware's flat refusal — its code was lost before", () => {
    expect(
      refusalOf({ error: "token expired", code: "AUTH_EXPIRED", hint: "refresh" }, 401),
    ).toMatchObject({
      code: "AUTH_EXPIRED",
      message: "token expired",
      retryable: false,
      details: { hint: "refresh" },
    });
  });

  it("classifies a refusal the gateway gave no verdict on by its code", () => {
    expect(refusalOf({ ok: false, error: { code: "FUNCTION_UNAVAILABLE" } }, 503).retryable).toBe(
      true,
    );
    expect(refusalOf({ error: "down", code: "AUTH_UNAVAILABLE" }, 503).retryable).toBe(true);
    expect(refusalOf({ ok: false, error: { code: "FORBIDDEN" } }, 403).retryable).toBe(false);
  });

  it("names a body with no code a server error, with its status", () => {
    expect(refusalOf({}, 502)).toMatchObject({ code: "SERVER_ERROR", message: "HTTP 502" });
  });
});
