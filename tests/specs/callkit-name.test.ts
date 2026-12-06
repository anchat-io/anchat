/**
 * "Show in notifications: Nothing" holds for CallKit once JavaScript runs:
 * every name or handle CallKeepService.ios.ts hands react-native-callkeep goes through
 * `callKitIdentity` (src/calling/native/callKitName.ts), and the provider keeps no call in Recents
 * under Nothing (`callKitRecents`), re-stored when the setting changes.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("the one function CallKit's names go through", () => {
  const setting: { value: "name" | "nothing" | Error } = { value: "name" };
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
  let kit: typeof import("@/calling/native/callKitName");

  beforeEach(() => {
    jest.resetModules();
    logger.error.mockClear();
    jest.doMock("@/infrastructure/logger", () => ({ logger }));
    jest.doMock("@/infrastructure/notify/notificationShown", () => ({
      namesShownSetting: () => {
        if (setting.value instanceof Error) throw setting.value;
        return setting.value === "name";
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    kit = require("@/calling/native/callKitName");
  });

  it("Name: the name and the handle the caller gave", () => {
    setting.value = "name";
    expect(kit.callKitIdentity("t", "call-1", "Alice", "user-a")).toEqual({
      name: "Alice",
      handle: "user-a",
    });
    expect(kit.callKitRecents(true)).toBe(true);
    expect(kit.callKitRecents(false)).toBe(false);
  });

  it("Nothing: AnChat, the call's own id as the handle, no Recents", () => {
    setting.value = "nothing";
    // MUTATION: the setting not read — the caller's name on a locked phone set to Nothing.
    expect(kit.callKitIdentity("t", "call-1", "Alice", "user-a")).toEqual({
      name: "AnChat",
      handle: "call-1",
    });
    // MUTATION: Recents kept — the Phone app lists the call by name.
    expect(kit.callKitRecents(true)).toBe(false);
  });

  it("an unreadable setting is Nothing, said by name", () => {
    setting.value = new Error("defaults");
    expect(kit.callKitIdentity("callkit_update", "call-1", "Alice", "user-a").name).toBe("AnChat");
    expect(logger.error).toHaveBeenCalledWith(
      "notify.shown_setting_unreadable",
      expect.any(Error),
      { at: "callkit_update" },
    );
  });
});

describe("CallKeepService.ios.ts hands CallKit nothing the setting did not see", () => {
  const ios = read("src/calling/native/CallKeepService.ios.ts");

  it("every display, start and update takes callKitIdentity's name and handle", () => {
    const calls = [
      ...ios.matchAll(/RNCallKeep\.(displayIncomingCall|startCall|updateDisplay)\(([\s\S]*?)\);/g),
    ];
    expect(calls.map(c => c[1]).sort()).toEqual([
      "displayIncomingCall",
      "displayIncomingCall",
      "startCall",
      "updateDisplay",
      "updateDisplay",
    ]);
    for (const [, , args] of calls) {
      // MUTATION: a raw name or handle handed on — "Nothing" shows it on the call screen.
      expect(args).toMatch(/shown\.handle/);
      expect(args).toMatch(/shown\.name|callerName/);
    }
    // `callerName` handed to displayIncomingCall is shown.name, in both places.
    expect(ios.match(/const callerName = shown\.name;/g)).toHaveLength(2);
    expect(ios.match(/callKitIdentity\(/g)?.length).toBe(5);
  });

  it("Recents follows the setting, and a change re-stores the provider's settings", () => {
    expect(ios).toContain(
      "includesCallsInRecents: callKitRecents(config.includesCallsInRecents ?? false)",
    );
    // MUTATION: set once at setup — Nothing chosen later keeps every call in Recents.
    expect(ios).toMatch(
      /onShownSettingChanged\(\(\) => \{\s*RNCallKeep\.setSettings\(this\.callKeepOptions\(config\)/,
    );
  });

  it("CallManager reaches CallKit only through the service", () => {
    const manager = read("src/calling/managers/CallManager.ts");
    expect(manager).not.toContain("react-native-callkeep");
    expect(manager).toContain("getCallKeepService().updateDisplay(");
  });
});
