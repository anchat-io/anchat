/**
 * The client of the namespace's device policy `function`: a pending device's restricted session, by name.
 *
 * The gateway refuses a restricted session everything but the functions open to
 * it with 403 `DEVICE_PENDING_APPROVAL`. That is NOT `DEVICE_PENDING` (AnChat's
 * own router saying no roster lists the device) and the app keeps them apart:
 *   - an HTTP call (`authRpcInvoke`) renews the session once and asks again,
 *     because for a device AnChat admitted it is a token that predates the
 *     approval; the second answer is the answer;
 *   - a push registration it refused is a failure to try again after a refresh,
 *     never the permanent rejection that is remembered for good;
 *   - the account's chats and backfill are not asked for until the device serves
 *     the account.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { authRpcInvoke, AuthRpcError } from "@/auth/authRpc";
import {
  DEVICE_PENDING_APPROVAL,
  bodyIsDevicePendingApproval,
  isDevicePendingApprovalRefusal,
} from "@/auth/devicePendingApproval";
import { RpcError, isTransientRpcCode } from "@/infrastructure/sync/types";

const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

const mockRefresh = jest.fn<Promise<void>, []>();
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => "jwt-token" }));
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: () => mockRefresh() }),
}));

const pendingBody = {
  ok: false,
  error: {
    code: "DEVICE_PENDING_APPROVAL",
    message: "this session's device is pending approval",
    retryable: false,
    details: { device_id: "did-1" },
  },
};

function answers(...responses: Array<{ status: number; body: unknown }>) {
  const calls: string[] = [];
  let i = 0;
  (global as unknown as { fetch: unknown }).fetch = async (url: string) => {
    calls.push(url);
    const r = responses[Math.min(i++, responses.length - 1)];
    return { status: r.status, json: async () => r.body } as unknown as Response;
  };
  return calls;
}

beforeEach(() => {
  mockRefresh.mockReset();
  mockRefresh.mockResolvedValue(undefined);
});

describe("the gateway's restricted session, by name", () => {
  it("is 403 + the code, and nothing else", () => {
    expect(DEVICE_PENDING_APPROVAL).toBe("DEVICE_PENDING_APPROVAL");
    expect(isDevicePendingApprovalRefusal("DEVICE_PENDING_APPROVAL", 403)).toBe(true);
    // MUTATION: matched on the code alone, or on the AnChat router's word.
    expect(isDevicePendingApprovalRefusal("DEVICE_PENDING_APPROVAL", 401)).toBe(false);
    expect(isDevicePendingApprovalRefusal("DEVICE_PENDING", 403)).toBe(false);
    expect(isDevicePendingApprovalRefusal(undefined, 403)).toBe(false);
  });

  it("is read from a response body that is JSON and nothing else", () => {
    expect(
      bodyIsDevicePendingApproval(JSON.stringify({ code: "DEVICE_PENDING_APPROVAL" }), 403),
    ).toBe(true);
    expect(
      bodyIsDevicePendingApproval(JSON.stringify({ code: "DEVICE_PENDING_APPROVAL" }), 400),
    ).toBe(false);
    expect(bodyIsDevicePendingApproval("<html>", 403)).toBe(false);
    expect(bodyIsDevicePendingApproval(JSON.stringify({ code: "DEVICE_REVOKED" }), 403)).toBe(
      false,
    );
  });

  it("is a transient code for the outbox: it ends at the next refresh", () => {
    expect(isTransientRpcCode("DEVICE_PENDING_APPROVAL")).toBe(true);
    // The router's own word is not: the outbox holds those writes instead.
    expect(isTransientRpcCode("DEVICE_PENDING")).toBe(false);
    expect(new RpcError({ code: "DEVICE_PENDING_APPROVAL", message: "m" }).retryable).toBe(true);
  });
});

describe("an HTTP call refused as a restricted session", () => {
  it("renews the session once and asks again — the second answer is the answer", async () => {
    const calls = answers(
      { status: 403, body: pendingBody },
      { status: 200, body: { ok: true, result: { user: null } } },
    );

    await expect(authRpcInvoke("user.find-by-wallet", {})).resolves.toEqual({ user: null });

    // MUTATION: no renewal — a device AnChat admitted a moment ago is refused
    // until the scheduled refresh.
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
  });

  it("says a session that is still restricted by name, and does not ask a third time", async () => {
    const calls = answers({ status: 403, body: pendingBody });

    const err: AuthRpcError = await authRpcInvoke("user.snapshot", {}).catch(e => e);

    // MUTATION: a loop — every refusal renews and asks again.
    expect(err).toBeInstanceOf(AuthRpcError);
    expect(err.code).toBe("DEVICE_PENDING_APPROVAL");
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
  });

  it("does not renew for the refusals that are not this one", async () => {
    answers({
      status: 403,
      body: { ok: false, error: { code: "FUNCTION_NOT_DIRECTLY_INVOCABLE", message: "m" } },
    });
    const err: AuthRpcError = await authRpcInvoke("message.create", {}).catch(e => e);
    expect(err.code).toBe("FUNCTION_NOT_DIRECTLY_INVOCABLE");
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});

describe("what the client does not ask for until the device serves the account", () => {
  const provider = read("src/providers/AuthProvider.tsx");

  it("starts the network sync from one place, gated on serving and on the seed", () => {
    // MUTATION: the inline starts back in the two init paths — a pending device
    // is handed the account's conversations and ciphertext rows.
    const starts = provider.match(/\n\s*syncEncryptionToNetwork\(\n/g) ?? [];
    expect(starts).toHaveLength(1);
    const at = provider.indexOf("syncEncryptionToNetwork(\n      capturedUserId");
    const effect = provider.slice(provider.lastIndexOf("useEffect(", at), at);
    expect(effect).toContain("!deviceServing");
    expect(effect).toContain("seedProvenFor !== userId");
  });

  it("does not start it from the init paths", () => {
    const restore = provider.slice(provider.indexOf("const tryInitializeEncryption = async"));
    expect(restore.slice(0, restore.indexOf("const restore = async"))).not.toContain(
      "syncEncryptionToNetwork",
    );
  });
});

describe("the push of a restricted session (no device registration)", () => {
  it("a device waiting for approval listens to nothing: it has no mailbox, so no wake reaches it", () => {
    const standing = read("src/infrastructure/notify/pushStanding.ts");
    // MUTATION: any standing but member / inactive primary taken as `receives` — a pending
    // phone starts the APK's subscriber for an account it is not a device of.
    expect(standing).toContain('if (standing.kind === "member") return "receives";');
    expect(standing).toContain(
      'if (standing.kind === "inactive") return standing.role === "primary" ? "receives" : "leaves";',
    );
    expect(standing).toContain('return "waits";');
    const hook = read("src/shared/hooks/useOramaPushRegistration.ts");
    expect(hook).toContain('if (standing === "waits") return;');
  });

  it("registers the iPhone's VoIP token on its VoIP topic, and re-registers on a new token", () => {
    // MUTATION: the keeper's `apns_voip` registration dropped — an iPhone is rung by nobody.
    const keeper = read("src/infrastructure/notify/PushTopicKeeper.ts");
    expect(keeper).toMatch(
      /if \(tokens\.provider === "apns" && pair\.voip && tokens\.voipToken\) \{\s*await this\.registerOne\(state, pair\.voip, "voip", "apns_voip", tokens\.voipToken\);/,
    );
    // MUTATION: the PushKit token not read into the keeper's tokens, or its arrival not heard.
    expect(read("src/infrastructure/notify/pushTopicRuntime.ts")).toMatch(
      /voipToken = CallKeepService\.getInstance\(\)\.getVoIPToken/,
    );
    expect(read("src/shared/hooks/useOramaPushRegistration.ts")).toMatch(
      /callKeep\.on\("voipToken", onVoipToken\)/,
    );
  });
});

describe("the wiring", () => {
  const root = read("src/infrastructure/CompositionRoot.ts");

  it("refreshes the session when any call hears the gateway's refusal", () => {
    expect(root).toContain("session.restricted_refresh_failed");
  });

  it("builds the account's signed statement that device-session-ended attaches to the revoke", () => {
    // MUTATION: the statement signed with anything but the account's key, or
    // not naming the session's did, or not the evidence the ender sends. The
    // gateway revoke itself is the server's (revoke_device in
    // device-session-ended); revoked-session-ender.test.ts holds that the
    // evidence rides the `device.session-ended` invoke.
    expect(root).toContain("removalEvidence: async (sessionDeviceId, removedDeviceId, removal)");
    // The identity opens only unlocked: the evidence is signed inside
    // `withAccountIdentity`, which throws AccountIdentityLockedError while locked.
    expect(root).toMatch(/return withAccountIdentity\(rootId, accountIdentity =>\s*encodeRemovalEvidence\(/);
    expect(root).toContain("gatewayDeviceId: sessionDeviceId,");
    // Never from the seed: the identity secret is kept sealed under the history key.
    expect(root).not.toContain("deriveAccountIdentity(seed),");
  });
});
