/**
 * Where a sign-in refused as a REVOKED DEVICE meets the erase:
 * the wiring in `useAuthFlow`, held as source because the hook
 * needs a rendered React Native tree. What the erase does, and which refusals
 * it takes, is held by removed-device-erase.test.ts and sign-in-failure.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

describe("useAuthFlow's sign-in", () => {
  const hook = read("src/features/auth/hooks/useAuthFlow.ts");
  const authenticate = hook.slice(
    hook.indexOf("const handleAuthenticate = useCallback("),
    hook.indexOf("// Sign Up: Create wallet"),
  );

  it("offers the refusal to the erase before it is turned into error text", () => {
    const erase = authenticate.indexOf("eraseAccountRefusedAsRemoved(err, rootId,");
    const text = authenticate.indexOf("humanizeDeviceKeyError(err)");
    // MUTATION: the erase removed from the catch, or moved after the text.
    expect(erase).toBeGreaterThan(-1);
    expect(text).toBeGreaterThan(erase);
    expect(authenticate).toContain('if (removal === "erased") return;');
  });

  it("says a revocation that did not hold as that, never as a removal", () => {
    // MUTATION: either outcome falling through to the AUTH-042 text, which tells
    // the person the phone WAS removed and could not be erased — or the two
    // sharing one message, so a false proof and no proof read alike.
    expect(authenticate).toContain('removal === "gateway_misbehaving"');
    expect(authenticate).toContain("? misbehavingGatewayRemovalMessage()");
    expect(authenticate).toContain('removal === "unproven"');
    expect(authenticate).toContain("? unprovenRemovalMessage()");
  });

  it("names the account's address, so the check can name its device key", () => {
    expect(authenticate).toContain("address: acct.addresses.solana");
  });

  it("is told which account it signs in to, by every caller", () => {
    // MUTATION: a caller that omits the root — the erase would not know whose seed to take.
    expect(hook).toContain("await handleAuthenticate(rootId, account);");
    expect(hook).toContain("await handleAuthenticate(targetRootId, account);");
    expect(hook.match(/handleAuthenticate\(/g)?.length).toBeGreaterThanOrEqual(4);
    expect(hook).not.toMatch(/handleAuthenticate\(account\)/);
  });
});
