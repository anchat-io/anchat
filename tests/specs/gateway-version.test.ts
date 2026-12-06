/**
 * The About row says the app's NATIVE version and build and the
 * namespace gateway's own version, both read, neither typed in.
 *
 * The gateway's version is read by a small reader (`GatewayVersion.ts`) from the
 * open `GET /v1/version`, once per connection, never from a render. Until it is
 * known the row says it is not read yet; a failure is logged by name and the row
 * says unknown.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  makeGatewayVersionReader,
  type GatewayVersionState,
} from "@/infrastructure/gateway/GatewayVersion";
import {
  VERSION_NOT_READ_YET,
  VERSION_UNKNOWN,
  appVersionText,
  gatewayVersionText,
} from "@/shared/aboutVersions";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function harness(
  over: { url?: string; fetchImpl?: (url: string, init: RequestInit) => Promise<Response> } = {},
) {
  const states: GatewayVersionState[] = [];
  const warns: Array<{ msg: string; fields: Record<string, unknown> }> = [];
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl =
    over.fetchImpl ??
    (async () =>
      new Response(JSON.stringify({ version: "0.3.13", commit: "abc" }), { status: 200 }));
  const reader = makeGatewayVersionReader({
    gatewayUrl: over.url ?? "https://ns-example-ns.devnet.orama.test",
    fetch: ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return fetchImpl(url, init);
    }) as unknown as typeof fetch,
    deadlineMs: 50,
    logWarn: (msg, fields) => warns.push({ msg, fields }),
    store: { set: s => states.push(s) },
  });
  return { reader, states, warns, calls };
}
const settle = () => new Promise(r => setTimeout(r, 5));

describe("the gateway's version reader", () => {
  it("asks /v1/version once per connection, with no credential, and holds the answer", async () => {
    const { reader, states, calls } = harness();
    expect(calls).toHaveLength(0); // nothing is asked until a connection says so
    reader.onConnected();
    await settle();
    // MUTATION: a read on construction (or in a render) puts a request before any connection.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://ns-example-ns.devnet.orama.test/v1/version");
    const headers = new Headers(calls[0].init.headers);
    // MUTATION: an Authorization header on an open route is a credential sent for nothing.
    expect(headers.has("authorization")).toBe(false);
    expect(calls[0].init.redirect).toBe("error");
    expect(calls[0].init.credentials).toBe("omit");
    expect(states).toEqual([{ kind: "known", version: "0.3.13" }]);
    // The next connection asks again, and only then.
    reader.onConnected();
    await settle();
    expect(calls).toHaveLength(2);
  });

  it("is refused for a gateway that is not https: logged by name, never asked", async () => {
    const { reader, states, warns, calls } = harness({ url: "http://gateway.example" });
    reader.onConnected();
    await settle();
    expect(calls).toHaveLength(0);
    expect(states).toEqual([{ kind: "failed", reason: "not_https" }]);
    expect(warns[0]).toEqual({
      msg: "gateway_version.read_failed",
      fields: { reason: "not_https" },
    });
  });

  it.each([
    ["an HTTP error", async () => new Response("no", { status: 503 }), "http_status"],
    [
      "a body with no version",
      async () => new Response(JSON.stringify({ commit: "x" }), { status: 200 }),
      "malformed",
    ],
    [
      "an empty version",
      async () => new Response(JSON.stringify({ version: "" }), { status: 200 }),
      "malformed",
    ],
    ["a body that is not JSON", async () => new Response("<html>", { status: 200 }), "malformed"],
    [
      "a network error",
      async () => {
        throw new TypeError("Network request failed");
      },
      "network",
    ],
  ])("%s is a named failure, never a version", async (_name, fetchImpl, reason) => {
    const { reader, states, warns } = harness({ fetchImpl });
    reader.onConnected();
    await settle();
    // MUTATION: a default version ("0", "unknown") on failure would put a guess in the store.
    expect(states).toEqual([{ kind: "failed", reason }]);
    expect(warns).toHaveLength(1);
    expect(warns[0].msg).toBe("gateway_version.read_failed");
    expect(warns[0].fields.reason).toBe(reason);
  });

  it("gives up at its deadline and names it", async () => {
    const { reader, states } = harness({
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    reader.onConnected();
    await new Promise(r => setTimeout(r, 120));
    expect(states).toEqual([{ kind: "failed", reason: "deadline" }]);
  });

  it("lets only the latest connection's answer land", async () => {
    let release: (r: Response) => void = () => undefined;
    let n = 0;
    const { reader, states } = harness({
      fetchImpl: (_url, init) => {
        n += 1;
        if (n === 1) {
          return new Promise((resolve, reject) => {
            release = resolve;
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ version: "0.3.14" }), { status: 200 }),
        );
      },
    });
    reader.onConnected();
    reader.onConnected();
    await settle();
    release(new Response(JSON.stringify({ version: "0.3.13" }), { status: 200 }));
    await settle();
    // MUTATION: no generation check lets the older connection's answer overwrite the newer one.
    expect(states).toEqual([{ kind: "known", version: "0.3.14" }]);
  });

  it("stop() abandons a read in flight without a failure", async () => {
    const { reader, states, warns } = harness({
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    reader.onConnected();
    reader.stop();
    await settle();
    expect(states).toEqual([]);
    expect(warns).toEqual([]);
  });
});

describe("what the About row says", () => {
  it("says a version that is not known yet as that, and a failure as unknown, never a number", () => {
    expect(gatewayVersionText({ kind: "pending" })).toBe(VERSION_NOT_READ_YET);
    expect(gatewayVersionText({ kind: "failed", reason: "network" })).toBe(VERSION_UNKNOWN);
    expect(VERSION_NOT_READ_YET).not.toBe(VERSION_UNKNOWN);
    expect(gatewayVersionText({ kind: "known", version: "0.3.13" })).toBe("v0.3.13");
    expect(gatewayVersionText({ kind: "known", version: "dev" })).toBe("dev");
  });

  it("says the native version and build, and what is missing of them", () => {
    expect(appVersionText("1.4.2", "87")).toBe("v1.4.2 (build 87)");
    expect(appVersionText("1.4.2", null)).toBe("v1.4.2");
    expect(appVersionText(null, "87")).toBe("build 87");
    expect(appVersionText(null, null)).toBe(VERSION_UNKNOWN);
  });

  it("the row reads the native module and the store, hard-codes nothing, and never fetches", () => {
    const screen = read("src/features/settings/screens/SettingsScreen.tsx");
    expect(screen).toContain("Application.nativeApplicationVersion");
    expect(screen).toContain("Application.nativeBuildVersion");
    expect(screen).toContain("useGatewayVersion()");
    // MUTATION: the typed-in version back in the row.
    expect(screen).not.toMatch(/v0\.122/);
    expect(screen).not.toContain("getAppVersion");
    // Not from a render: no fetch in the screen or the hook.
    expect(screen).not.toMatch(/\bfetch\(|noStoreFetch|gatewayFetch/);
    expect(read("src/presentation/hooks/useGatewayVersion.ts")).not.toMatch(/\bfetch\(/);
  });

  it("the reader is wired to the RPC connection turning connected, and torn down with the stack", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    expect(root).toMatch(
      /rpc\.onStateChange\(\(state: string\) => \{\s*if \(state === "connected"\) gatewayVersionReader\.onConnected\(\);/,
    );
    expect(root).toContain("gatewayVersion: unwireGatewayVersion,");
    expect(root).toContain("gatewayVersionReader.stop()");
    // It asks the gateway the app is configured for, with the app's one fetch.
    expect(root).toContain("gatewayUrl: SDK_CONFIG.gatewayURLs[0]");
    expect(root).toMatch(/makeGatewayVersionReader\(\{[\s\S]*?fetch: noStoreFetch/);
  });
});
