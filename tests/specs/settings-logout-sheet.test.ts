/**
 * Log out is a sheet with today's words. It reads what
 * forgetting costs when it opens, and a choice acts only once the sheet is fully
 * closed: the logout's overlay or the second question never opens over it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  createLogoutSheet,
  FORGET_CONFIRM_TEXT,
  LOGOUT_SHEET_TEXT,
  type ConsequenceRead,
  type LogoutSheetDeps,
} from "@/features/settings/services/logoutSheet";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function harness(readConsequence: () => Promise<string> = async () => "COST") {
  const calls: string[] = [];
  let visible = false;
  const asked: Array<Promise<ConsequenceRead>> = [];
  const deps: LogoutSheetDeps = {
    setVisible: v => {
      visible = v;
      calls.push(`visible:${v}`);
    },
    readConsequence: () => {
      calls.push("read");
      return readConsequence();
    },
    performLogout: async forget => {
      calls.push(`logout:${forget}`);
    },
    confirmForget: consequence => {
      calls.push("confirmForget");
      asked.push(consequence);
    },
  };
  const sheet = createLogoutSheet(() => deps);
  return { sheet, calls, asked, isVisible: () => visible };
}

describe("the logout sheet's flow", () => {
  it("reads what forgetting costs when it opens", () => {
    const { sheet, calls, isVisible } = harness();
    sheet.open();
    expect(calls).toEqual(["read", "visible:true"]);
    expect(isVisible()).toBe(true);
  });

  it("Logout closes the sheet first, and logs out only once it is closed", () => {
    const { sheet, calls } = harness();
    sheet.open();
    sheet.choose("logout");
    // MUTATION: performLogout called from the choice, while the sheet is still up.
    expect(calls).toEqual(["read", "visible:true", "visible:false"]);
    sheet.closed();
    expect(calls).toEqual(["read", "visible:true", "visible:false", "logout:false"]);
  });

  it("Logout & Forget asks the second question once closed, with the read it started", async () => {
    const { sheet, calls, asked } = harness(async () => "ONLY DEVICE");
    sheet.open();
    sheet.choose("forget");
    expect(calls).not.toContain("confirmForget");
    sheet.closed();
    expect(calls).toEqual(["read", "visible:true", "visible:false", "confirmForget"]);
    // The read is the one started at open, not a second one.
    expect(calls.filter(c => c === "read")).toHaveLength(1);
    await expect(asked[0]).resolves.toEqual({ ok: true, text: "ONLY DEVICE" });
    expect(calls).not.toContain("logout:true");
  });

  it("a read that fails is handed on by name, never as a cost", async () => {
    const boom = new Error("roster unreadable");
    const { sheet, asked } = harness(() => Promise.reject(boom));
    sheet.open();
    sheet.choose("forget");
    sheet.closed();
    await expect(asked[0]).resolves.toEqual({ ok: false, error: boom });
  });

  it("a dismissal (back, scrim, drag, Cancel) does nothing when the sheet closes", () => {
    const { sheet, calls } = harness();
    sheet.open();
    sheet.dismiss();
    sheet.closed();
    expect(calls).toEqual(["read", "visible:true", "visible:false"]);
  });

  it("Cancel then a stray tap on Logout: the Cancel wins, nobody is logged out", () => {
    const { sheet, calls } = harness();
    sheet.open();
    sheet.dismiss();
    // MUTATION: the later call overwrites the first - the stray tap logs out.
    sheet.choose("logout");
    sheet.closed();
    expect(calls).toEqual(["read", "visible:true", "visible:false"]);
  });

  it("Logout then back or the scrim: the Logout wins", () => {
    const { sheet, calls } = harness();
    sheet.open();
    sheet.choose("logout");
    // MUTATION: the dismissal clears the choice - the logout the person chose never runs.
    sheet.dismiss();
    sheet.closed();
    expect(calls).toEqual(["read", "visible:true", "visible:false", "logout:false"]);
  });

  it("Logout & Forget then Logout: the first choice wins", () => {
    const { sheet, calls } = harness();
    sheet.open();
    sheet.choose("forget");
    sheet.choose("logout");
    sheet.closed();
    expect(calls).toEqual(["read", "visible:true", "visible:false", "confirmForget"]);
  });

  it("after a close the sheet takes a new decision", () => {
    const { sheet, calls } = harness();
    sheet.open();
    sheet.dismiss();
    sheet.closed();
    sheet.open();
    sheet.choose("logout");
    sheet.closed();
    expect(calls.filter(c => c.startsWith("logout:"))).toEqual(["logout:false"]);
  });

  it("a choice is acted on once: a second close does nothing", () => {
    const { sheet, calls } = harness();
    sheet.open();
    sheet.choose("logout");
    sheet.closed();
    sheet.closed();
    expect(calls.filter(c => c.startsWith("logout:"))).toEqual(["logout:false"]);
  });
});

describe("the words are today's", () => {
  it("the sheet and the second question", () => {
    expect(LOGOUT_SHEET_TEXT.title).toBe("Log out");
    expect(LOGOUT_SHEET_TEXT.body).toBe(
      "Logging out keeps this account on the device so you can sign back in. " +
        "Log out & Forget also removes its recovery data from here.",
    );
    expect(LOGOUT_SHEET_TEXT.logout).toBe("Logout");
    expect(LOGOUT_SHEET_TEXT.forget).toBe("Logout & Forget");
    expect(FORGET_CONFIRM_TEXT.title).toBe("Forget this account?");
    expect(FORGET_CONFIRM_TEXT.confirm).toBe("Forget Account");
  });
});

describe("the wiring", () => {
  const flow = read("src/features/settings/hooks/useSettingsFlow.ts");
  const sheet = read("src/features/settings/components/LogoutSheet.tsx");
  const screen = read("src/features/settings/screens/SettingsScreen.tsx");

  it("the sheet is a SheetModal whose close is the flow's, and its back press dismisses", () => {
    expect(sheet).toContain("<SheetModal");
    // SheetModal's onRequestClose (Android back) asks through onClose.
    expect(sheet).toContain("onClose={sheet.dismiss}");
    expect(sheet).toContain("onClosed={sheet.closed}");
  });

  it("the flow reads the cost from the roster, and performLogout runs only through it", () => {
    expect(flow).toContain("readConsequence: () => forgetConsequence(userId)");
    expect(flow).toContain("createLogoutSheet(");
    // MUTATION: the old alert back, logging out from its button.
    expect(flow).not.toMatch(/showAlert\(\s*"Log out"/);
    const calls = flow.match(/performLogout\((true|false)\)/g) ?? [];
    // Only the second question's confirm calls it directly; Logout goes through the flow.
    expect(calls).toEqual(["performLogout(true)"]);
  });

  it("Settings opens it from Logout and mounts it", () => {
    expect(screen).toContain("onPress={handleLogout}");
    expect(screen).toContain("<LogoutSheet sheet={logoutSheet} />");
  });
});
