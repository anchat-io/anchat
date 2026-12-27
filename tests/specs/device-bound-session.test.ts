/**
 * Every session is bound to a device key that never leaves
 * the phone's hardware (Orama device-bound sessions).
 *
 * The device-key stub holds REAL P-256 keys, so these specs check what the
 * gateway checks: the device signature over the sign-in message verifies
 * against the key the gateway is handed, and the message names that key's
 * thumbprint.
 */
import { p256 } from "@noble/curves/p256";
import { sha256 } from "@noble/hashes/sha256";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { deviceIdOf } from "@orama-network/orama";

import {
  deviceKeyAlias,
  deviceSignerFor,
  existingDeviceSignerFor,
  forgetDeviceKey,
  refreshWithDeviceKey,
  sweepDeviceKeysOfUnknownAccounts,
  __forgetLiveDeviceKeysForTests,
} from "@/infrastructure/auth/deviceSessionKey";
import { AsyncStorageAdapter } from "@/infrastructure/sdk/AsyncStorageAdapter";
import { purgeWalletArtifacts } from "@/features/settings/services/walletArtifacts";
import { readAccountsOnDevice } from "@/features/settings/services/eraseAccountFiles";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { ENV } from "@/config/env";
import { humanizeDeviceKeyError } from "@/shared/errorMessages";
import { isTransientTier1Error } from "@/infrastructure/auth/refreshClassification";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as deviceKeyStub from "anchat-device-key";

const mockSdkAuth = {
  challenge: jest.fn(),
  verify: jest.fn(),
  setDeviceSigner: jest.fn(),
};
jest.mock("@/infrastructure/sdk/client", () => ({ getClient: () => ({ auth: mockSdkAuth }) }));
// Native; WalletAuthService uses it only for the internal password, not here.
jest.mock("expo-crypto", () => ({}));

// Imported after the mock is declared (babel-jest hoists jest.mock anyway).
import { requestSignInMessage, verifySignIn } from "@/features/auth/services/WalletAuthService";

const keys = (deviceKeyStub as unknown as { __keys: Map<string, Uint8Array> }).__keys;
const failReads = (AsyncStorage as unknown as { __failReads: (m: string | null) => void })
  .__failReads;
const source = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

/** The sign-in message the gateway issues for `address` and its device key (shape only). */
async function gatewayMessage(address: string): Promise<string> {
  const signer = await deviceSignerFor(address);
  return [
    `anchat.io wants you to sign in with your Solana account:`,
    address,
    "",
    "Resources:",
    "- urn:orama:namespace:example-ns",
    `- urn:orama:device:${await deviceIdOf(signer.publicJwk)}`,
  ].join("\n");
}
const failDeletes = (deviceKeyStub as unknown as { __failDeletes: (m: string | null) => void })
  .__failDeletes;

const ALICE = "AliceSoLAddress1111111111111111111111111111";
const BOB = "BobSoLAddress22222222222222222222222222222222";

/** Does `sig` (base64url DER) verify `message` under the JWK? */
function verifies(jwk: Record<string, string>, message: string, sig: string): boolean {
  const point = new Uint8Array([
    0x04,
    ...Buffer.from(jwk.x, "base64url"),
    ...Buffer.from(jwk.y, "base64url"),
  ]);
  return p256.verify(Buffer.from(sig, "base64url"), sha256(Buffer.from(message, "utf8")), point, {
    format: "der",
    lowS: false,
  } as never);
}

import { forgetDeviceRegistry } from "../helpers/deviceRegistry";

beforeEach(async () => {
  keys.clear();
  failDeletes(null);
  failReads(null);
  await AsyncStorage.clear();
  // The accounts are listed in the secure store, beside their keys: cleared with the phone store.
  forgetDeviceRegistry();
  mockSdkAuth.challenge.mockReset();
  mockSdkAuth.verify.mockReset();
  mockSdkAuth.setDeviceSigner.mockReset();
});

describe("the device key", () => {
  it("is one per account per namespace, named by a hash that carries no address", () => {
    const a = deviceKeyAlias("example-ns", ALICE);
    expect(a).toMatch(/^[0-9a-f]{40}$/);
    expect(a).toBe(deviceKeyAlias("example-ns", ALICE));
    expect(a).not.toBe(deviceKeyAlias("example-ns", BOB));
    expect(a).not.toBe(deviceKeyAlias("example-ns2", ALICE));
    expect(a).not.toContain(ALICE.toLowerCase().slice(0, 8));
  });

  it("is created once and signs as the P-256 key it presents", async () => {
    const first = await deviceSignerFor(ALICE);
    const again = await deviceSignerFor(ALICE);
    expect(first.publicJwk).toEqual(again.publicJwk);
    expect(first.publicJwk).toMatchObject({ kty: "EC", crv: "P-256" });
    expect(verifies(first.publicJwk, "hello", await first.sign("hello"))).toBe(true);
    expect(keys.size).toBe(1);
  });

  it("is never created for a refresh: a new key would be another device", async () => {
    // MUTATION: ensureDeviceKey on refresh — a lost key silently becomes a new
    // device whose proof the session refuses, and the cause is hidden.
    expect(await existingDeviceSignerFor(ALICE)).toBeNull();
    expect(keys.size).toBe(0);
    const made = await deviceSignerFor(ALICE);
    expect((await existingDeviceSignerFor(ALICE))?.publicJwk).toEqual(made.publicJwk);
  });
});

describe("signing in binds the session to the device", () => {
  it("the message is asked for the device's thumbprint", async () => {
    mockSdkAuth.challenge.mockResolvedValue({ message: "the gateway's message" });
    await requestSignInMessage(ALICE, "SOL");
    const signer = await deviceSignerFor(ALICE);
    // MUTATION: no device_id — the message names no device, and the gateway
    // refuses the device signature that follows.
    expect(mockSdkAuth.challenge).toHaveBeenCalledWith(
      expect.objectContaining({ wallet: ALICE, device_id: await deviceIdOf(signer.publicJwk) }),
    );
  });

  it("the device key signs the same message the wallet signed, and the SDK refreshes with it", async () => {
    mockSdkAuth.verify.mockResolvedValue({ access_token: "t", device_id: "d" });
    const message = await gatewayMessage(ALICE);
    await verifySignIn({ message, signature: "wallet-sig", address: ALICE });

    const sent = mockSdkAuth.verify.mock.calls[0][0];
    const signer = await deviceSignerFor(ALICE);
    expect(sent.message).toBe(message);
    expect(sent.signature).toBe("wallet-sig");
    expect(sent.device_key).toEqual(signer.publicJwk);
    // MUTATION: a signature over other bytes, or by another key — the gateway
    // refuses DEVICE_SIGNATURE_INVALID.
    expect(verifies(sent.device_key, message, sent.device_signature)).toBe(true);
    expect(sent.device_label).toBe("AnChat iOS");
    // MUTATION: no signer set — every later refresh throws DEVICE_PROOF_REQUIRED.
    expect(mockSdkAuth.setDeviceSigner).toHaveBeenCalledTimes(1);
    expect(mockSdkAuth.setDeviceSigner.mock.calls[0][0].publicJwk).toEqual(signer.publicJwk);
  });

  it("a refresh proves the account's own existing key, and with none proves nothing", async () => {
    const auth = {
      setDeviceSigner: jest.fn(),
      setAppAttestAssertion: jest.fn(),
      refresh: jest.fn(async () => "renewed"),
    };
    const signer = await deviceSignerFor(ALICE);
    const aliceAssertion = jest.fn(async () => "assertion");
    expect(await refreshWithDeviceKey(auth, ALICE, aliceAssertion)).toBe("renewed");
    // MUTATION: no signer before the refresh — after a restart the SDK holds
    // none, and every device-bound refresh fails DEVICE_PROOF_REQUIRED.
    expect(auth.setDeviceSigner.mock.calls[0][0].publicJwk).toEqual(signer.publicJwk);
    expect(auth.setDeviceSigner.mock.invocationCallOrder[0]).toBeLessThan(
      auth.refresh.mock.invocationCallOrder[0],
    );
    // MUTATION: no assertion before the refresh — an iOS token comes back
    // without `att`, and an enforcing namespace refuses it.
    expect(auth.setAppAttestAssertion).toHaveBeenNthCalledWith(1, aliceAssertion);
    expect(auth.setAppAttestAssertion.mock.invocationCallOrder[0]).toBeLessThan(
      auth.refresh.mock.invocationCallOrder[0],
    );
    await refreshWithDeviceKey(auth, BOB, undefined);
    // Another account's key is never offered for this one's session, nor the
    // assertion made for the other one's.
    expect(auth.setDeviceSigner.mock.calls[1][0]).toBeUndefined();
    expect(auth.setAppAttestAssertion).toHaveBeenNthCalledWith(2, undefined);
    expect(keys.size).toBe(1);
  });

  it("a device held pending is said, never taken for a session", async () => {
    mockSdkAuth.verify.mockResolvedValue({
      status: "pending_approval",
      user_code: "X",
      device_code: "Y",
    });
    await expect(
      verifySignIn({ message: await gatewayMessage(ALICE), signature: "s", address: ALICE }),
    ).rejects.toMatchObject({ code: "DEVICE_PENDING" });
    expect(mockSdkAuth.setDeviceSigner).not.toHaveBeenCalled();
  });

  it("the key signs only a message naming this account and this device", async () => {
    await deviceSignerFor(ALICE);
    // MUTATION: no check — the device key signs any text it is handed, a
    // device proof statement included.
    for (const message of [
      "orama-device-proof-v1\nrefresh\nexample-ns\ntoken\n1\nid",
      (await gatewayMessage(ALICE)).replace(ALICE, BOB),
      // Named somewhere, but not as the account the message signs in.
      (await gatewayMessage(ALICE)).replace(ALICE, BOB) + `\n- note:${ALICE}`,
      (await gatewayMessage(ALICE)).replace(/urn:orama:device:\S+/, "urn:orama:device:other"),
    ]) {
      await expect(verifySignIn({ message, signature: "s", address: ALICE })).rejects.toMatchObject(
        {
          code: "DEVICE_MESSAGE_MISMATCH",
        },
      );
    }
    expect(mockSdkAuth.verify).not.toHaveBeenCalled();
  });

  it("signs with the key the message was asked for, never a new one", async () => {
    const message = await gatewayMessage(ALICE);
    keys.clear(); // the key went between the challenge and the verify
    // MUTATION: ensureDeviceKey here — a new key signs a message naming the
    // old one, and the gateway refuses it as DEVICE_KEY_INVALID.
    await expect(verifySignIn({ message, signature: "s", address: ALICE })).rejects.toMatchObject({
      code: "DEVICE_KEY_MISSING",
    });
    expect(keys.size).toBe(0);
    expect(mockSdkAuth.verify).not.toHaveBeenCalled();
  });
});

describe("a refresh that has no device key goes to a sign-in", () => {
  it("DEVICE_PROOF_REQUIRED is never taken for a network failure, though both say status 0", () => {
    const sdk = (code: string, httpStatus: number) =>
      Object.assign(new Error(code), { code, httpStatus });
    // MUTATION: classifying by status alone — a session whose key is gone
    // retries the refresh forever and never signs in again.
    expect(isTransientTier1Error(sdk("DEVICE_PROOF_REQUIRED", 0))).toBe(false);
    expect(isTransientTier1Error(sdk("DEVICE_PROOF_INVALID", 401))).toBe(false);
    expect(isTransientTier1Error(sdk("NETWORK_ERROR", 0))).toBe(true);
    expect(isTransientTier1Error(sdk("SERVICE_UNAVAILABLE", 503))).toBe(true);
    expect(isTransientTier1Error(sdk("UNAUTHORIZED", 401))).toBe(false);
  });

  it("the session manager refreshes through the device key, and classifies with the same rule", () => {
    const manager = source("src/infrastructure/auth/JwtSessionManager.ts");
    // MUTATION: back to `auth.refresh()` — after a restart the SDK holds no
    // signer, and every device-bound refresh fails.
    expect(manager).toMatch(
      /await refreshWithDeviceKey\(\s*getConnectionLayer\(\)\.getClient\(\)\.auth,\s*auth\.walletAddress,\s*refreshAssertionFor\(auth\.walletAddress\),\s*\);/,
    );
    expect(manager).not.toMatch(/await [^\n]*\.auth\.refresh\(\)/);
    // The manager decides through planTier1Failure (the retry plan lives
    // outside the manager), which classifies with the same rule.
    expect(manager).toMatch(
      /import \{[^}]*\bplanTier1Failure\b[^}]*\} from "@\/infrastructure\/auth\/refreshClassification";/,
    );
    expect(source("src/infrastructure/auth/refreshClassification.ts")).toMatch(
      /export function planTier1Failure[\s\S]*?isTransientTier1Error\(err\)/,
    );
    expect(manager).not.toMatch(/function isTransientTier1Error/);
  });

  it("the SDK lets go of the device key at logout and at an account switch", () => {
    const layer = source("src/infrastructure/sync/connection/ConnectionLayer.ts");
    const switchBody = layer.match(
      /setSessionAccount\(rootId: string \| null\): void \{[\s\S]*?\n {2}\}/,
    )?.[0];
    const logoutBody = layer.match(/async logout\([^)]*\): Promise<void> \{[\s\S]*?\n {2}\}/)?.[0];
    // MUTATION: the outgoing account's key, or its App Attest assertion, left
    // with the SDK.
    expect(switchBody).toContain("auth.setDeviceSigner(undefined)");
    expect(logoutBody).toContain("auth.setDeviceSigner(undefined)");
    expect(switchBody).toContain("auth.setAppAttestAssertion(undefined)");
    expect(logoutBody).toContain("auth.setAppAttestAssertion(undefined)");
    // MUTATION: every logout failure treated alike — a session key that could
    // not be read stops the SDK before it clears its own session, and the
    // token stays live in memory after the account is gone.
    expect(logoutBody).toMatch(/if \(!\(err instanceof LogoutError\)\)[\s\S]*?setJwt\(""\)/);
  });
});

describe("the session's device id belongs to the account's session", () => {
  it("a new or imported account's session is written to its own slot from the first sign-in", () => {
    const flow = source("src/features/auth/hooks/useAuthFlow.ts");
    // MUTATION: no setSessionAccount before the sign-in — the refresh token goes
    // to the device-wide Keychain slot, the boot migration does not move it, and
    // the first refresh after a restart needs a wallet sign-in.
    // The phrase import's body is `restoreFromPhrase` (the typed
    // restore and a QR link's grant both call it); its order is also held by
    // behaviour, on both paths, in device-bound-session-restore.test.ts.
    for (const [step, signIn] of [
      ["handleCreateWallet", "await handleAuthenticate(rootId, account);"],
      ["restoreFromPhrase", "await handleAuthenticate(\n          rootId,\n          account,"],
    ]) {
      const body = flow.slice(flow.indexOf(`const ${step} = useCallback`));
      const named = body.indexOf("getConnectionLayer().setSessionAccount(rootId);");
      const signedIn = body.indexOf(signIn);
      expect(named).toBeGreaterThan(-1);
      expect(signedIn).toBeGreaterThan(-1);
      expect(named).toBeLessThan(signedIn);
    }
    // The typed restore is that body with no link inputs.
    const typed = flow.slice(flow.indexOf("const handleRestoreMnemonic = useCallback"));
    expect(typed.slice(0, typed.indexOf("\n  );\n"))).toContain(
      "await restoreFromPhrase(mnemonic);",
    );
    // A resumed account asks for a token at once: its slot first.
    // MUTATION: the slot left as it was — the refresh finds no token, and
    // every resume costs a wallet sign-in.
    const resume = flow.slice(flow.indexOf("const resumeKnownAccount = useCallback"));
    const slot = resume.indexOf("getConnectionLayer().setSessionAccount(known.rootId)");
    const refresh = resume.indexOf("getJwtSessionManager().requestRefresh()");
    expect(slot).toBeGreaterThan(-1);
    expect(slot).toBeLessThan(refresh);
  });

  it("is kept per account, and cleared with the account's tokens", async () => {
    const storage = new AsyncStorageAdapter();
    storage.setSessionRootId("root-a");
    await storage.set("deviceId", "device-of-a");
    storage.setSessionRootId("root-b");
    // MUTATION: deviceId device-wide — account B's refresh is told it is
    // device-bound and signs with a key that is not its session's.
    expect(await storage.get("deviceId")).toBeNull();
    storage.setSessionRootId("root-a");
    expect(await storage.get("deviceId")).toBe("device-of-a");
    await storage.clearSessionKeysForRootId("root-a");
    expect(await storage.get("deviceId")).toBeNull();
  });

  it("moves from the device-wide slot into the account's at boot, as the tokens do", async () => {
    const storage = new AsyncStorageAdapter();
    await storage.set("deviceId", "bound-before-the-account-was-known"); // no rootId yet
    storage.setSessionRootId("root-a");
    await storage.migrateLegacyGlobalSession();
    expect(await storage.get("deviceId")).toBe("bound-before-the-account-was-known");
  });

  it("a failed read of it is thrown, never answered as 'not bound'", async () => {
    const storage = new AsyncStorageAdapter();
    storage.setSessionRootId("root-a");
    failReads("disk I/O error");
    // MUTATION: null on a failed read — logout() then ends EVERY device's
    // session ({all:true}) and a refresh goes without the device's proof.
    await expect(storage.get("deviceId")).rejects.toThrow("disk I/O error");
    // The access token is not such a key: absent is what a failed read of it means.
    await expect(storage.get("jwt")).resolves.toBeNull();
  });
});

describe("a forgotten account's device key goes with it", () => {
  async function register(rootId: string, solAddress: string | undefined): Promise<void> {
    await SeedStorage.registerDeviceAccount({
      rootId,
      userId: `u-${rootId}`,
      username: rootId,
      solAddress,
    } as never);
  }

  /** The purge's failures by artifact: the device key must never be among them. */
  async function purge(rootId: string): Promise<string> {
    return purgeWalletArtifacts(rootId).then(
      () => "",
      (err: Error) => err.message,
    );
  }

  it("the purge removes it, read from the account's entry before that entry is removed", async () => {
    await register("root-a", ALICE);
    await register("root-b", BOB);
    await deviceSignerFor(ALICE);
    await deviceSignerFor(BOB);
    expect(await purge("root-a")).not.toContain("device-key");
    // MUTATION: the step after the registry removal — the address is gone and
    // the key stays until the next launch.
    expect(await existingDeviceSignerFor(ALICE)).toBeNull();
    expect(await existingDeviceSignerFor(BOB)).not.toBeNull();
  });

  it("the purge reads the address from the address cache, and with none leaves the key to the sweep", async () => {
    await AsyncStorage.setItem(
      "@anchat:wallet-addresses:v1:root-c",
      JSON.stringify({ sol: ALICE }),
    );
    await deviceSignerFor(ALICE);
    expect(await purge("root-c")).not.toContain("device-key");
    expect(await existingDeviceSignerFor(ALICE)).toBeNull();

    // A key an earlier run left for an account whose address no record holds (made by
    // no sign-in of this process).
    const orphan = deviceKeyAlias(ENV.NAMESPACE, "orphan-address");
    await deviceKeyStub.ensureDeviceKey(orphan);
    expect(await purge("root-d")).not.toContain("device-key");
    expect(await deviceKeyStub.findDeviceKey(orphan)).not.toBeNull();
    await sweepDeviceKeysOfUnknownAccounts(async () => (await readAccountsOnDevice()).solAddresses);
    expect(await deviceKeyStub.findDeviceKey(orphan)).toBeNull();
  });

  it("the launch sweep never deletes a key a sign-in of this process holds, registered or not", async () => {
    // A sign-up under way: its key made, its account in no registry until it ends,
    // while the launch sweep runs behind it (a phone with another account kept).
    const signUp = "sign-up-address";
    await deviceSignerFor(signUp);
    // MUTATION: the live check dropped — the new account's key is deleted, the
    // re-mint makes a second device and the sign-up is refused at its last step.
    await sweepDeviceKeysOfUnknownAccounts(async () => (await readAccountsOnDevice()).solAddresses);
    expect(await deviceKeyStub.findDeviceKey(deviceKeyAlias(ENV.NAMESPACE, signUp))).not.toBeNull();
  });

  it("the sign-up's re-mint asks for the key held; the launch sweeps start once per process", () => {
    // MUTATION: the flag dropped from the re-mint — it makes a second key.
    expect(source("src/features/auth/hooks/useAuthFlow.ts")).toMatch(
      /siweReauth\(\{[^}]*existingKeyOnly: true,/s,
    );
    // MUTATION: run per mount — a second chain deletes what a sign-up just made.
    expect(source("src/providers/AuthProvider.tsx")).toContain("startLaunchSweepsAtOpen(() => {");
    expect(source("src/providers/launchSweeps.ts")).toMatch(
      /if \(launchSweepsStarted\) return;\s*launchSweepsStarted = true;/,
    );
  });

  it("the re-mint after a sign-up signs with the key held, and never makes one", async () => {
    mockSdkAuth.challenge.mockResolvedValue({ message: "m" });
    const none = "no-key-address";
    // MUTATION: existingKeyOnly ignored — a second key, a second device of the account.
    await expect(requestSignInMessage(none, "SOL", { existingKeyOnly: true })).rejects.toThrow(
      /no device key/,
    );
    expect(await deviceKeyStub.findDeviceKey(deviceKeyAlias(ENV.NAMESPACE, none))).toBeNull();
    await deviceSignerFor(none);
    await expect(requestSignInMessage(none, "SOL", { existingKeyOnly: true })).resolves.toBe("m");
  });

  it("12.1 the erase (a duress Vanish's included) deletes the unlock probe key; the next probe makes it again", async () => {
    const probe = deviceKeyStub as unknown as {
      __probeKey: () => { made: boolean; deleted: number };
      historyKeyProbe: (id: string) => Promise<boolean | null>;
    };
    // A root with no history key is answered by the probe key: it exists from here on.
    expect(await probe.historyKeyProbe("root-z")).toBe(true);
    expect(probe.__probeKey().made).toBe(true);
    await register("root-a", ALICE);
    const deletedBefore = probe.__probeKey().deleted;
    const failed = await purge("root-a");
    // MUTATION: the step left out — the Keystore keeps a key of the app after the erase.
    expect(failed).not.toContain("unlock-probe-key");
    expect(probe.__probeKey().made).toBe(false);
    expect(probe.__probeKey().deleted).toBe(deletedBefore + 1);
    // Made again lazily, by the next probe that needs it.
    expect(await probe.historyKeyProbe("root-z")).toBe(true);
    expect(probe.__probeKey().made).toBe(true);
  });

  it("the purge clears the last-account record that names it, so the sweep can tell the accounts", async () => {
    await register("root-b", BOB);
    await AsyncStorage.setItem(
      "@anchat:last_account",
      JSON.stringify({ userId: "u-root-a", rootId: "root-a" }),
    );
    // A last account the registry does not hold: its address is untold.
    expect((await readAccountsOnDevice()).solAddresses).toBeNull();
    await purge("root-a");
    // MUTATION: the record kept — the sweep stays off until another sign-in.
    expect((await readAccountsOnDevice()).solAddresses).toEqual(new Set([BOB]));

    await AsyncStorage.setItem(
      "@anchat:last_account",
      JSON.stringify({ userId: "u-root-b", rootId: "root-b" }),
    );
    await purge("root-z");
    expect(await AsyncStorage.getItem("@anchat:last_account")).not.toBeNull();
  });

  it("the launch sweep removes the key of every account no longer on the device", async () => {
    await register("root-b", BOB);
    await deviceSignerFor(ALICE); // its account was forgotten, the delete refused
    await deviceSignerFor(BOB);
    // The next launch: keys an earlier run made, no sign-in of this process holding one.
    __forgetLiveDeviceKeysForTests();
    await sweepDeviceKeysOfUnknownAccounts(async () => (await readAccountsOnDevice()).solAddresses);
    expect(await existingDeviceSignerFor(ALICE)).toBeNull();
    expect(await existingDeviceSignerFor(BOB)).not.toBeNull();
  });

  it("removes nothing when the device cannot tell which accounts it holds", async () => {
    await register("root-b", undefined); // a record with no address
    await deviceSignerFor(ALICE);
    // MUTATION: an untellable account set read as "none known" — every
    // account's key is removed, and every session with it.
    expect((await readAccountsOnDevice()).solAddresses).toBeNull();
    await sweepDeviceKeysOfUnknownAccounts(async () => (await readAccountsOnDevice()).solAddresses);
    expect(keys.size).toBe(1);
    await expect(
      sweepDeviceKeysOfUnknownAccounts(async () => {
        throw new Error("registry unreadable");
      }),
    ).rejects.toThrow("registry unreadable");
    expect(keys.size).toBe(1);
  });

  it("never removes a key made after the sweep listed them (a sign-in right now)", async () => {
    await register("root-b", BOB);
    await deviceSignerFor(BOB); // a key held, so the sweep reads the accounts
    await sweepDeviceKeysOfUnknownAccounts(async () => {
      await deviceSignerFor(ALICE); // signed in while the accounts were being read
      return (await readAccountsOnDevice()).solAddresses;
    });
    // MUTATION: listing after the read — Alice's key, made meanwhile and not
    // yet in the registry, is taken for a forgotten account's and removed.
    expect(await existingDeviceSignerFor(ALICE)).not.toBeNull();
  });

  it("forgetting an account removes only its own key", async () => {
    await deviceSignerFor(ALICE);
    await deviceSignerFor(BOB);
    await forgetDeviceKey(ALICE);
    expect([...keys.keys()]).toEqual([deviceKeyAlias(ENV.NAMESPACE, BOB)]);
  });
});

describe("a sign-in refused over the device key says why", () => {
  const coded = (code: string) => Object.assign(new Error("anything at all"), { code });

  it("by the code, never the text", () => {
    // MUTATION: a phone with nowhere to keep the key told to "try again" — it
    // never can.
    expect(humanizeDeviceKeyError(coded("DEVICE_KEY_UNAVAILABLE"))).toMatchObject({
      code: "AUTH-040",
      retryable: false,
    });
    expect(humanizeDeviceKeyError(coded("DEVICE_KEY_SIGN_FAILED"))).toMatchObject({
      code: "AUTH-041",
      retryable: true,
    });
    expect(humanizeDeviceKeyError(coded("DEVICE_REVOKED"))).toMatchObject({
      code: "AUTH-042",
      retryable: false,
    });
    // MUTATION: matching the gateway's DEVICE_KEY_* as the phone's own — a
    // refusal shown as "try again".
    for (const code of [
      "DEVICE_KEY_TAKEN",
      "DEVICE_KEY_INVALID",
      "DEVICE_PENDING",
      "DEVICE_MESSAGE_MISMATCH",
    ]) {
      expect(humanizeDeviceKeyError(coded(code))).toMatchObject({
        code: "AUTH-043",
        retryable: false,
      });
    }
    expect(humanizeDeviceKeyError(new Error("DEVICE_KEY_UNAVAILABLE"))).toBeNull();
    expect(humanizeDeviceKeyError(coded("AUTH_REQUIRED"))).toBeNull();
  });
});
