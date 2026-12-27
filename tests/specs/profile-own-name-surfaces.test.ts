/**
 * Where this account's own name, and a caller's, is drawn from — held where a
 * read of the source can hold it.
 *
 *   B2  a sign-in to an existing account registered it on this phone only when
 *       `user.find-by-wallet` named a username, which it no longer does (the profile is
 *       encrypted): the registry is written by ids, and its name comes from the account's own
 *       decrypted profile once it applies (useDeviceAccountAvatarSync), on every change of the
 *       row — the Settings screen no longer writes it, only while open.
 *   A7  an incoming call drew the push's "Someone" over the name the device holds: the local
 *       profile wins, and CallKit's display is updated to it (iOS; Android's notification is
 *       posted once by the native side and has no update).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..", "..", "src");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
/** The body of one function, from its declaration to the next top-level close. */
function body(text: string, signature: string): string {
  const start = text.indexOf(signature);
  if (start < 0) throw new Error(`${signature} not found`);
  return text.slice(start, text.indexOf("\n}\n", start));
}

describe("the device-account registry is written by ids; the picker's name from the own profile", () => {
  const auth = read("features/auth/services/registerSignedInAccount.ts");
  const save = body(auth, "export async function registerSignedInAccount(");

  it("a sign-in with no username in the answer still registers the account and makes it active", () => {
    // MUTATION: `if (!userId || !user.username) return;` back — a returning sign-in never
    // reaches the registry and the active wallet is never set.
    expect(save).not.toMatch(/!user\.username/);
    // A missing user id refuses the sign-in by name (never a quiet return).
    expect(save).toMatch(/if \(!userId\) throw new Error\(/);
    expect(save).toMatch(/SeedStorage\.registerDeviceAccount\(/);
    expect(save).toMatch(/SeedStorage\.setActiveWallet\(rootId\)/);
  });

  it("the own-profile sync writes the registry's name from the row once a profile was applied", () => {
    const sync = read("providers/useDeviceAccountAvatarSync.ts");
    // MUTATION: the registry write removed — the picker keeps no name for a returning account.
    expect(sync).toMatch(
      /if \(user\.profile_version !== null\) \{\s*await SeedStorage\.updateDeviceAccount\(\{[\s\S]*?username: user\.username \|\| undefined,\s*displayName: user\.display_name \|\| undefined,/,
    );
    // ... on every change of the account's own row.
    expect(sync).toMatch(/infra\.emitter\.on\("users_changed"/);
  });

  it("the Settings screen is not a second writer of the registry", () => {
    expect(read("features/settings/hooks/useSettingsFlow.ts")).not.toMatch(/addDeviceAccount/);
  });
});

describe("an incoming call is drawn with the name this device holds for the caller", () => {
  const manager = read("calling/managers/CallManager.ts");

  it("the local profile wins over the invite's or the push's text", () => {
    // MUTATION: `payload.callerName ?? callerProfile.displayName` back — the push's "Someone"
    // is drawn though the device knows the caller.
    expect(manager).toMatch(
      /const callerName = callerProfile\.displayName \?\? payload\.callerName;/,
    );
    expect(manager).toMatch(/displayName: callerName,/);
    expect(manager).not.toMatch(/payload\.callerName \?\? callerProfile\.displayName/);
  });

  it("a ringing CallKit is given the name once it is known", () => {
    // MUTATION: the updateDisplay call removed — CallKit keeps saying "Someone".
    expect(manager).toMatch(
      /getCallKeepService\(\)\.updateDisplay\(payload\.callId, callerProfile\.displayName\)/,
    );
    const ios = read("calling/native/CallKeepService.ios.ts");
    expect(body(ios, "  updateDisplay(callId: string")).toMatch(/RNCallKeep\.updateDisplay\(/);
  });
});
