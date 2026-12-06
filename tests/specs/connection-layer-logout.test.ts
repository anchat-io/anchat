/**
 * `ConnectionLayer.logout({ server: false })` ends the session on this device
 * and tells the gateway nothing: a removed device's session is
 * already revoked there, so the call could only be refused, and the teardown
 * must not wait on it. The local clear — the SDK's stored tokens, the device
 * signer, the attestation assertion — is the same either way.
 */
import { LogoutError, SDKError } from "@orama-network/orama";
import { ConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";

function layerWithFakeClient() {
  const calls: Array<{ server?: boolean }> = [];
  const cleared: string[] = [];
  const layer = new ConnectionLayer("https://gateway.test");
  (layer as unknown as { client: unknown }).client = {
    auth: {
      logout: async (opts: { server?: boolean }) => void calls.push(opts),
      setDeviceSigner: () => void cleared.push("deviceSigner"),
      setAppAttestAssertion: () => void cleared.push("assertion"),
    },
  };
  return { layer, calls, cleared };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

it("tells the gateway by default", async () => {
  const t = layerWithFakeClient();

  await t.layer.logout();

  expect(t.calls).toEqual([{ server: true }]);
});

it("tells it nothing with server:false, and still clears the device's session material", async () => {
  const t = layerWithFakeClient();

  await t.layer.logout({ server: false });

  // MUTATION: the option dropped — a removed device's logout is sent and refused.
  expect(t.calls).toEqual([{ server: false }]);
  expect(t.cleared).toEqual(["deviceSigner", "assertion"]);
});

describe("a logout the gateway answers as a revoked device", () => {
  function layerRefusing(serverError: SDKError | null) {
    const t = layerWithFakeClient();
    (t.layer as unknown as { client: { auth: { logout: unknown } } }).client.auth.logout =
      async () => {
        if (serverError) throw new LogoutError(serverError);
      };
    return t;
  }

  beforeAll(() => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("hands the fact to the caller, and still clears the session on this device", async () => {
    const t = layerRefusing(SDKError.fromResponse(403, { code: "DEVICE_REVOKED" }));
    const told: string[] = [];

    await t.layer.logout({ onDeviceRevoked: () => told.push("revoked") });

    // MUTATION: the callback not raised — a plain logout never learns it met the refusal.
    expect(told).toEqual(["revoked"]);
    expect(t.cleared).toEqual(["deviceSigner", "assertion"]);
  });

  it.each([
    ["another 403", SDKError.fromResponse(403, { code: "SIGN_IN_CLOSED" })],
    ["DEVICE_REVOKED of another status", SDKError.fromResponse(401, { code: "DEVICE_REVOKED" })],
    ["a gateway failure", SDKError.fromResponse(503, { code: "AUTH_UNAVAILABLE" })],
  ])("does not for %s", async (_name, serverError) => {
    const t = layerRefusing(serverError);
    const told: string[] = [];

    await t.layer.logout({ onDeviceRevoked: () => told.push("revoked") });

    expect(told).toEqual([]);
  });

  it("does not when the gateway took the logout", async () => {
    const t = layerRefusing(null);
    const told: string[] = [];

    await t.layer.logout({ onDeviceRevoked: () => told.push("revoked") });

    expect(told).toEqual([]);
  });
});
