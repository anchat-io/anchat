/**
 * What a refused sign-in means for the session (src/auth/signInFailure.ts),
 * held to the codes the Orama 0.3 gateway answers with
 * (pkg/gateway/handlers/auth/signin_errors.go and its neighbours).
 */
import { SDKError } from "@orama-network/orama";
import { isDefinitiveSignInFailure, isDeviceRevokedRefusal } from "@/auth/signInFailure";

const refusal = (status: number, code: string) =>
  SDKError.fromResponse(status, { error: "refused", code, hint: "x" });

describe("isDefinitiveSignInFailure", () => {
  it.each([
    [401, "AUTH_SIGNATURE_INVALID"],
    [401, "AUTH_MESSAGE_MALFORMED"],
    [401, "AUTH_DOMAIN_MISMATCH"],
    [403, "SIGN_IN_CLOSED"],
    [403, "NAMESPACE_NOT_OWNED"],
  ])("a %i %s refuses this wallet: the session cannot be renewed", (status, code) => {
    // MUTATION: the code unread — only a bare status decided, or nothing.
    expect(isDefinitiveSignInFailure(refusal(status, code))).toBe(true);
  });

  it.each(["AUTH_CHALLENGE_INVALID", "AUTH_MESSAGE_EXPIRED"])(
    "a 401 %s is answered by a new challenge, never a sign-out",
    code => {
      // MUTATION: every 401 definitive — a phone that slept through its
      // challenge's window signs the user out.
      expect(isDefinitiveSignInFailure(refusal(401, code))).toBe(false);
    },
  );

  it("another verdict on the identity is definitive; a gateway that could not answer is not", () => {
    expect(isDefinitiveSignInFailure(refusal(401, "AUTH_INVALID_KEY"))).toBe(true);
    expect(isDefinitiveSignInFailure(refusal(429, "TOO_MANY_CHALLENGES"))).toBe(false);
    expect(isDefinitiveSignInFailure(refusal(503, "AUTH_UNAVAILABLE"))).toBe(false);
    expect(isDefinitiveSignInFailure(new SDKError("timeout", 0, "TIMEOUT"))).toBe(false);
  });

  it("an error that lost its code and status is not a verdict", () => {
    // What a caller wrapping the SDK's error in a plain Error used to produce.
    expect(isDefinitiveSignInFailure(new Error("Failed to verify signature"))).toBe(false);
    expect(isDefinitiveSignInFailure(null)).toBe(false);
  });
});

describe("isDeviceRevokedRefusal", () => {
  it("is the gateway's 403 DEVICE_REVOKED, as the SDK raises it", () => {
    // Orama `ErrCodeDeviceRevoked`: http.StatusForbidden.
    // MUTATION: the code unread — any 403 erases the device.
    expect(isDeviceRevokedRefusal(refusal(403, "DEVICE_REVOKED"))).toBe(true);
  });

  it("is also a definitive sign-in refusal: it is the narrower fact, not another one", () => {
    expect(isDefinitiveSignInFailure(refusal(403, "DEVICE_REVOKED"))).toBe(true);
  });

  it.each([
    [403, "SIGN_IN_CLOSED"],
    [403, "NAMESPACE_NOT_OWNED"],
    [403, "DEVICE_PENDING"],
    [403, "DEVICE_KEY_TAKEN"],
    [401, "AUTH_SIGNATURE_INVALID"],
  ])("a %i %s is a plain refusal, not a removed device", (status, code) => {
    // MUTATION: every definitive refusal read as a removal — a closed sign-in
    // erases the seed of an account nobody removed anything from.
    expect(isDeviceRevokedRefusal(refusal(status, code))).toBe(false);
  });

  it("is not a DEVICE_REVOKED that came with another status, nor one that lost its shape", () => {
    expect(isDeviceRevokedRefusal(refusal(401, "DEVICE_REVOKED"))).toBe(false);
    expect(isDeviceRevokedRefusal(refusal(500, "DEVICE_REVOKED"))).toBe(false);
    expect(isDeviceRevokedRefusal(new Error("DEVICE_REVOKED"))).toBe(false);
    expect(isDeviceRevokedRefusal({ code: "DEVICE_REVOKED" })).toBe(false);
    expect(isDeviceRevokedRefusal(null)).toBe(false);
    expect(isDeviceRevokedRefusal("DEVICE_REVOKED")).toBe(false);
  });
});
