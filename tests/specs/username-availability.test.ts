/**
 * A username's availability is the server's answer, asked while typing, the
 * same way at signup and in Settings.
 *
 * The settings editor judged a new username against the `users` rows THIS
 * device held, so a name taken by an account it never met passed; the editor
 * closed, and the refusal came back later through the outbox. Usernames are
 * kept by the server as tags: only `username.check` can tell.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const mockInvoke = jest.fn();
jest.mock("@/auth/authRpc", () => ({
  authRpcInvoke: (...args: unknown[]) => mockInvoke(...args),
}));

import {
  isUsernameAvailableOnServer,
  usernameAvailabilityOnServer,
} from "@/presentation/hooks/useUsernameAvailability";

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "../../src", rel), "utf8");

beforeEach(() => mockInvoke.mockReset());

describe("isUsernameAvailableOnServer", () => {
  it("asks username.check and says what it answered", async () => {
    mockInvoke.mockResolvedValueOnce({ status: "taken", available: false });
    expect(await isUsernameAvailableOnServer("pix")).toBe(false);
    expect(mockInvoke).toHaveBeenCalledWith("username.check", { username: "pix" });
    mockInvoke.mockResolvedValueOnce({ status: "available", available: true });
    expect(await isUsernameAvailableOnServer("someone_new")).toBe(true);
  });

  // No reserved name is written in the app; the server says which
  // names its operator holds, and which it granted this account.
  it("a held name is the server's to call reserved, asked like any other", async () => {
    mockInvoke.mockResolvedValueOnce({ status: "reserved", available: false });
    expect(await usernameAvailabilityOnServer("reservedname")).toBe("reserved");
    // MUTATION: a local list refusing first — a granted name could never be taken.
    expect(mockInvoke).toHaveBeenCalledWith("username.check", { username: "reservedname" });
    mockInvoke.mockResolvedValueOnce({ status: "reserved", available: false });
    expect(await isUsernameAvailableOnServer("reservedname")).toBe(false);
  });

  it("a name granted to this account may be taken", async () => {
    mockInvoke.mockResolvedValueOnce({ status: "granted", available: true });
    expect(await usernameAvailabilityOnServer("reservedname")).toBe("granted");
    mockInvoke.mockResolvedValueOnce({ status: "granted", available: true });
    expect(await isUsernameAvailableOnServer("reservedname")).toBe(true);
  });

  it("an answer with no status is an error, never a guess", async () => {
    mockInvoke.mockResolvedValueOnce({ available: true });
    await expect(usernameAvailabilityOnServer("pix")).rejects.toThrow(/no availability status/);
  });

  it("a failure to ask is thrown, never read as free or taken", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("offline"));
    await expect(isUsernameAvailableOnServer("pix")).rejects.toThrow("offline");
  });
});

describe("one check, everywhere a username is chosen", () => {
  it("the settings editor saves only a name the server called free", () => {
    const screen = read("features/settings/screens/SettingsScreen.tsx");
    // MUTATION: `hasUsernameChanges` from the text alone lets a taken name be saved again.
    expect(screen).toMatch(/useUsernameAvailability\(/);
    expect(screen).toMatch(
      /hasUsernameChanges =\s*usernameAvailability\.status === "available" \|\| usernameAvailability\.status === "granted"/,
    );
  });

  it("the settings save asks the server, not the device's own users rows", () => {
    const flow = read("features/settings/hooks/useSettingsFlow.ts");
    expect(flow).toMatch(/isUsernameAvailableOnServer\(newUsername\)/);
    expect(flow).not.toMatch(/LOWER\(username\) = LOWER\(\?\)/);
  });

  it("signup and the users hook go through the same function", () => {
    expect(read("features/auth/components/UsernameForm.tsx")).toMatch(
      /useUsernameAvailability\(username\)/,
    );
    const users = read("presentation/hooks/useUsers.ts");
    expect(users).toMatch(/isUsernameAvailableOnServer\(username\)/);
    expect(users).not.toMatch(/"username\.check"/);
  });
});
