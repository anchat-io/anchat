import { assertVariantNetwork, parseRuntimeEnv, type RuntimeEnvInput } from "@/config/env";

const VALID: RuntimeEnvInput = {
  EXPO_PUBLIC_GATEWAY_BASE_URL: "https://ns-example-ns.devnet.orama.test/",
  EXPO_PUBLIC_NAMESPACE: "example-ns",
  EXPO_PUBLIC_NTFY_BASE_URL: "https://push.devnet.orama.test",
};

describe("parseRuntimeEnv", () => {
  it("reads a complete configuration", () => {
    expect(parseRuntimeEnv(VALID)).toEqual({
      GATEWAY_URL: "https://ns-example-ns.devnet.orama.test",
      GATEWAY_URLS: ["https://ns-example-ns.devnet.orama.test"],
      NAMESPACE: "example-ns",
      NETWORK: "devnet",
      NAMESPACE_ID: "devnet/example-ns",
      NTFY_BASE_URL: "https://push.devnet.orama.test",
      DEV_CREDENTIAL_LIFETIME_MS: null,
      DEV_SPK_ROTATION_PERIOD_MS: null,
      DEV_SPK_GRACE_MS: null,
      DEV_SENDER_KEY_MAX_MESSAGES: null,
    });
  });

  // A development build may lower the daily rotation
  // and the 24-hour grace so a tester can force a rotation on a device.
  it("reads a test build's signed-prekey period and grace, and refuses what is out of range", () => {
    const period = (v: string | undefined) =>
      parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS: v })
        .DEV_SPK_ROTATION_PERIOD_MS;
    const grace = (v: string | undefined) =>
      parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_DEV_SPK_GRACE_MS: v }).DEV_SPK_GRACE_MS;
    expect(period(undefined)).toBeNull();
    expect(period("")).toBeNull();
    expect(period("600000")).toBe(600_000);
    expect(grace("300000")).toBe(300_000);
    expect(() => period("1000")).toThrow(/EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS/);
    expect(() => grace("1000")).toThrow(/EXPO_PUBLIC_DEV_SPK_GRACE_MS/);
    // Never longer than production's own day.
    expect(() => period(String(25 * 60 * 60 * 1000))).toThrow(/24 hours/);
    expect(() => grace("soon")).toThrow(/whole milliseconds/);
  });

  it("reads a test build's credential lifetime, and refuses one outside 1 hour..90 days", () => {
    const lifetime = (v: string | undefined) =>
      parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS: v })
        .DEV_CREDENTIAL_LIFETIME_MS;
    expect(lifetime(undefined)).toBeNull();
    expect(lifetime("")).toBeNull();
    expect(lifetime("7200000")).toBe(7_200_000);
    expect(() => lifetime("60000")).toThrow(/EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS/);
    expect(() => lifetime(String(91 * 24 * 60 * 60 * 1000))).toThrow(/90 days/);
    expect(() => lifetime("two hours")).toThrow(/whole milliseconds/);
    // Off the rounding grid (a 90th of it in whole seconds): refused, so no
    // window ends between two steps.
    // MUTATION: dropping the check accepts 100 minutes.
    expect(() => lifetime(String(100 * 60 * 1000 + 1000))).toThrow(/multiple of 90000/);
  });

  it("keeps a comma-separated gateway list in order, primary first", () => {
    const env = parseRuntimeEnv({
      ...VALID,
      EXPO_PUBLIC_GATEWAY_BASE_URL:
        "https://ns-example-ns.devnet.orama.test/, http://ns-example-ns.devnet.orama.test:8080",
    });
    expect(env.GATEWAY_URLS).toEqual([
      "https://ns-example-ns.devnet.orama.test",
      "http://ns-example-ns.devnet.orama.test:8080",
    ]);
    expect(env.GATEWAY_URL).toBe("https://ns-example-ns.devnet.orama.test");
  });

  // The same namespace name is on devnet and testnet: every pin is read by
  // `<network>/<namespace>`, the network from the gateways' hosts.
  it("reads the network from the gateways, and keys the namespace by it", () => {
    const testnet = parseRuntimeEnv({
      ...VALID,
      EXPO_PUBLIC_GATEWAY_BASE_URL: "https://ns-example-ns.testnet.orama.test",
      EXPO_PUBLIC_NTFY_BASE_URL: "https://push.testnet.orama.test",
    });
    expect(testnet.NETWORK).toBe("testnet");
    expect(testnet.NAMESPACE_ID).toBe("testnet/example-ns");
  });

  it("holds every gateway to the namespace's own, and the push host to the gateways' network", () => {
    // MUTATION: the ns- label not compared — invokes routed to example-ns sent to another namespace's gateway.
    for (const url of [
      "https://ns-anchat-v2.devnet.orama.test",
      "https://devnet.orama.test",
      "https://x.ns-example-ns.devnet.orama.test",
    ]) {
      expect(() => parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_GATEWAY_BASE_URL: url })).toThrow(
        /EXPO_PUBLIC_GATEWAY_BASE_URL names .*not the gateway of example-ns/,
      );
    }
    // MUTATION: the push host's network not compared — a devnet build woken through testnet's ntfy.
    expect(() =>
      parseRuntimeEnv({
        ...VALID,
        EXPO_PUBLIC_NTFY_BASE_URL: "https://push.testnet.orama.test",
      }),
    ).toThrow(/EXPO_PUBLIC_NTFY_BASE_URL is on testnet, and the gateways on devnet/);
    expect(() =>
      parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_NTFY_BASE_URL: "https://push.example" }),
    ).toThrow(/EXPO_PUBLIC_NTFY_BASE_URL .*no known Orama network/);
  });

  it("binds the app variant to its network: development to devnet, production to testnet", () => {
    expect(() => assertVariantNetwork("development", "devnet")).not.toThrow();
    expect(() => assertVariantNetwork("production", "testnet")).not.toThrow();
    // MUTATION: no binding — the production app on devnet's example-ns shares its
    // device key alias, App Attest key id and trial mark (keyed by the bare name).
    expect(() => assertVariantNetwork("production", "devnet")).toThrow(
      /EXPO_PUBLIC_GATEWAY_BASE_URL is wrong for this build: the production app talks to testnet only/,
    );
    expect(() => assertVariantNetwork("development", "testnet")).toThrow(
      /the development app talks to devnet only/,
    );
  });

  it("refuses by name a gateway on no known network, and a list that mixes two", () => {
    // MUTATION: an unknown host read as devnet — a build would read devnet's pins
    // and talk to another network.
    for (const url of ["https://a.test", "https://orama.test", "https://devnet.orama.test.evil"]) {
      expect(() => parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_GATEWAY_BASE_URL: url })).toThrow(
        /EXPO_PUBLIC_GATEWAY_BASE_URL .*no known Orama network/,
      );
    }
    expect(() =>
      parseRuntimeEnv({
        ...VALID,
        EXPO_PUBLIC_GATEWAY_BASE_URL:
          "https://ns-example-ns.devnet.orama.test, https://ns-example-ns.testnet.orama.test",
      }),
    ).toThrow(/EXPO_PUBLIC_GATEWAY_BASE_URL lists gateways of more than one network/);
  });

  it.each([
    "EXPO_PUBLIC_GATEWAY_BASE_URL",
    "EXPO_PUBLIC_NAMESPACE",
    "EXPO_PUBLIC_NTFY_BASE_URL",
  ] as const)("refuses to start without %s instead of defaulting", name => {
    expect(() => parseRuntimeEnv({ ...VALID, [name]: undefined })).toThrow(name);
    expect(() => parseRuntimeEnv({ ...VALID, [name]: "  " })).toThrow(name);
  });

  it("takes the namespace as configured, and refuses one that is not a name", () => {
    expect(parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_NAMESPACE: "example-ns" }).NAMESPACE).toBe(
      "example-ns",
    );
    expect(() => parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_NAMESPACE: "Anchat v1" })).toThrow(
      "EXPO_PUBLIC_NAMESPACE",
    );
  });

  it("refuses a gateway that is not an http(s) URL", () => {
    expect(() =>
      parseRuntimeEnv({
        ...VALID,
        EXPO_PUBLIC_GATEWAY_BASE_URL: "ns-example-ns.devnet.orama.test",
      }),
    ).toThrow("EXPO_PUBLIC_GATEWAY_BASE_URL");
  });

  // A development build may make a group sender key
  // rotate after a few messages. Whole messages, 1 to production's 1000.
  it("reads the development sender-key message count, and refuses one out of range by name", () => {
    const count = (v: string) =>
      parseRuntimeEnv({ ...VALID, EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES: v })
        .DEV_SENDER_KEY_MAX_MESSAGES;
    expect(count("3")).toBe(3);
    expect(count("1000")).toBe(1000);
    expect(count("")).toBeNull();
    for (const bad of ["0", "1001", "2.5", "three"]) {
      expect(() => count(bad)).toThrow(/EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES/);
    }
  });
});
