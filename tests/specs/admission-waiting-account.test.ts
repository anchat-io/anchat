/**
 * An account waiting to be admitted on this phone (a join request
 * with its devices, a recovery counting down) can be left without erasing it.
 *
 * A phone waiting out a 24-hour recovery could not go back
 * to its other accounts; the cover's only way out was the erase, which took
 * the recovery's keys with it. Now "Use another account" is a plain logout
 * that keeps the account waiting, and the account picker says what it waits
 * for. Held here:
 *
 *   - the registry field (`SeedStorage.setDeviceAccountWaiting`): written from
 *     the admission row, cleared when the device becomes a member, gone with
 *     the account on a Forget (`purgeWalletArtifacts`);
 *   - the picker's words for both kinds, and never a time that is not known;
 *   - "Use another account" records the wait BEFORE the plain logout, and does
 *     not sign out when it could not;
 *   - a sign-in from the row lands on the admission screen: the plain logout
 *     keeps the database, and the standing read from it is the admission row.
 *
 * Real SeedStorage over the AsyncStorage and Keychain stubs, the real picker
 * rows, the real purge, the real standing and cover decisions on real SQLite.
 * The teardown itself is a recording fake here; its skips on a held-back device
 * are held by account-teardown-call-order.test.ts.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug
 * or to an invariant stated in a code comment.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());

import AsyncStorage from "@react-native-async-storage/async-storage";

import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { pickerAccountsOf, waitingLabel } from "@/features/auth/services/pickerAccounts";
import { purgeWalletArtifacts } from "@/features/settings/services/walletArtifacts";
import {
  OwnDeviceAdmissionRepository,
  type OwnDeviceAdmissionRow,
} from "@/data/repositories/OwnDeviceAdmissionRepository";
import { thisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import { admissionCover } from "@/infrastructure/crypto/admissionCover";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

beforeAll(() => runRngHealthCheck());

const ROOT = "rootwaiting";
const USER = "userwaiting";
const READY_AT = Date.parse("2026-11-02T14:05:00.000Z");

function row(over: Partial<OwnDeviceAdmissionRow>): OwnDeviceAdmissionRow {
  return {
    user_id: USER,
    device_id: "ios-waiting",
    path: "recovery",
    status: "waiting",
    sealed_nonce_d: null,
    commit_value: null,
    request_payload: null,
    recovery_pub: null,
    expires_at_ms: null,
    execute_after_ms: READY_AT,
    created_at: "2026-11-01T14:05:00.000Z",
    updated_at: "2026-11-01T14:05:00.000Z",
    ...over,
  };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  await SeedStorage.registerDeviceAccount({ rootId: ROOT, userId: USER, username: "ann" });
});

afterEach(() => {
  jest.resetModules();
  jest.dontMock("@/features/settings/services/accountTeardown");
  jest.dontMock("@/state/stores/authStore");
});

const entry = async () =>
  (await SeedStorage.readDeviceAccountsStrict()).find(a => a.rootId === ROOT);

describe("the registry's record of what an account waits for", () => {
  it("is written and cleared, and leaves the rest of the entry alone", async () => {
    await SeedStorage.setDeviceAccountWaiting(ROOT, { kind: "recovery", executeAfterMs: READY_AT });
    expect(await entry()).toEqual({
      rootId: ROOT,
      userId: USER,
      username: "ann",
      waiting: { kind: "recovery", executeAfterMs: READY_AT },
    });

    // A later sign-in's merge keeps it: only a member's pass clears it.
    await SeedStorage.updateDeviceAccount({ rootId: ROOT, displayName: "Ann" });
    expect((await entry())?.waiting).toEqual({ kind: "recovery", executeAfterMs: READY_AT });

    // MUTATION: clearing through the merge (`addDeviceAccount` skips undefined)
    // leaves the label on a member for good.
    await SeedStorage.setDeviceAccountWaiting(ROOT, null);
    expect(await entry()).toEqual({
      rootId: ROOT,
      userId: USER,
      username: "ann",
      displayName: "Ann",
    });
  });

  it("refuses a wait for an account the registry does not list, and clears nothing that is not there", async () => {
    await expect(
      SeedStorage.setDeviceAccountWaiting("rootother", { kind: "join" }),
    ).rejects.toThrow(/no entry/);
    const before = await AsyncStorage.getItem("anchat-device-accounts-v5");
    await SeedStorage.setDeviceAccountWaiting("rootother", null);
    await SeedStorage.setDeviceAccountWaiting(ROOT, null);
    expect(await AsyncStorage.getItem("anchat-device-accounts-v5")).toBe(before);
  });

  it("goes with the account on a Forget", async () => {
    await SeedStorage.setDeviceAccountWaiting(ROOT, { kind: "join" });
    await purgeWalletArtifacts(ROOT);
    expect(await entry()).toBeUndefined();
  });
});

describe("the picker row of a waiting account", () => {
  const at = (ms: number) => `T${ms}`;

  it("says what it waits for, in both kinds", async () => {
    expect(waitingLabel({ kind: "join" }, at)).toBe("Waiting for approval");
    expect(waitingLabel({ kind: "recovery", executeAfterMs: READY_AT }, at)).toBe(
      `Recovery in progress, ready at T${READY_AT}`,
    );
  });

  it("never shows a time it does not know: no 0, no 1970", () => {
    // MUTATION: formatting whatever is there — "ready at Thu 1 Jan, 01:00".
    for (const executeAfterMs of [null, 0, -1, Number.NaN]) {
      expect(waitingLabel({ kind: "recovery", executeAfterMs }, at)).toBe("Recovery in progress");
    }
  });

  it("is carried from the registry, and a member's row carries none", async () => {
    await SeedStorage.setDeviceAccountWaiting(ROOT, { kind: "join" });
    await SeedStorage.registerDeviceAccount({ rootId: "rootmember", userId: "u2", username: "bob" });
    const rows = await pickerAccountsOf(await SeedStorage.readDeviceAccountsStrict());
    expect(rows.find(r => r.rootId === ROOT)?.waitingLabel).toBe("Waiting for approval");
    expect(rows.find(r => r.rootId === "rootmember")?.waitingLabel).toBeUndefined();
    // The waiting account has no avatar file on this phone: nothing to draw but initials.
    expect(rows.find(r => r.rootId === ROOT)?.avatarLocalUri).toBeUndefined();
  });
});

describe("Use another account", () => {
  // The isolated registry has its own storage: the account is put there.
  async function leave(opts: { signedIn?: { userId: string; rootId: string } }) {
    const calls: Array<{ forgetSeed: boolean; userId: string | null }> = [];
    const state = opts.signedIn ?? { userId: USER, rootId: ROOT };
    jest.doMock("@/state/stores/authStore", () => ({ authStore: { getState: () => state } }));
    jest.doMock("@/features/settings/services/accountTeardown", () => ({
      logoutAndForget: async (o: { forgetSeed: boolean; userId: string | null }) => {
        calls.push({ forgetSeed: o.forgetSeed, userId: o.userId });
        return "ran";
      },
    }));
    let mod!: typeof import("@/features/deviceAdmission/leaveAdmission");
    let storage!: typeof SeedStorage;
    let raw!: typeof AsyncStorage;
    jest.isolateModules(() => {
      mod = require("@/features/deviceAdmission/leaveAdmission");
      storage = require("@/data/crypto/mnemonic/SeedStorage").SeedStorage;
      raw = require("@react-native-async-storage/async-storage").default;
    });
    await storage.registerDeviceAccount({ rootId: ROOT, userId: USER, username: "ann" });
    const deps = { lockWallet: () => undefined, navigate: () => undefined };
    return { mod, calls, deps, storage, raw };
  }

  it("records the wait, then signs out keeping the account", async () => {
    const t = await leave({});
    await t.mod.switchToAnotherAccount(row({}), t.deps);
    // MUTATION: forgetSeed true — the account and its recovery erased, as once happened.
    expect(t.calls).toEqual([{ forgetSeed: false, userId: USER }]);
    expect((await t.storage.readDeviceAccountsStrict())[0].waiting).toEqual({
      kind: "recovery",
      executeAfterMs: READY_AT,
    });
  });

  it("records a join request as waiting for approval", async () => {
    const t = await leave({});
    await t.mod.switchToAnotherAccount(row({ path: "join", status: "requested" }), t.deps);
    expect((await t.storage.readDeviceAccountsStrict())[0].waiting).toEqual({ kind: "join" });
  });

  it("is not offered, and refuses, when the account waits for nothing now", async () => {
    const t = await leave({});
    for (const r of [
      row({ path: "join", status: "expired" }),
      row({ path: "join", status: "no-approver" }),
      row({ path: "join", status: "denied" }),
      row({ status: "cancelled" }),
      row({ status: "stale" }),
      row({ path: "genesis", status: "needs-words" }),
    ]) {
      // The picker would have no true word for these.
      expect(t.mod.waitOf(r)).toBeNull();
      await expect(t.mod.switchToAnotherAccount(r, t.deps)).rejects.toThrow(/not waiting/);
    }
    expect(t.calls).toEqual([]);
  });

  it("is offered at the choice, records NO label, and keeps the account", async () => {
    const t = await leave({});
    const choosing = row({ path: "join", status: "choosing", execute_after_ms: null });
    // The phone has sent nothing and waits for no one: the picker has no word
    // for it, but the way off the screen is still the plain logout.
    expect(t.mod.waitOf(choosing)).toBeNull();
    expect(t.mod.canSwitchAway(choosing)).toBe(true);
    // A stale label from an earlier wait is not left standing.
    await t.storage.setDeviceAccountWaiting(ROOT, { kind: "join" });
    await t.mod.switchToAnotherAccount(choosing, t.deps);
    // MUTATION: forgetSeed true — the choice's account erased, as once happened.
    expect(t.calls).toEqual([{ forgetSeed: false, userId: USER }]);
    expect((await t.storage.readDeviceAccountsStrict())[0].waiting).toBeUndefined();
    const rows = await pickerAccountsOf(await t.storage.readDeviceAccountsStrict());
    expect(rows[0].waitingLabel).toBeUndefined();
  });

  it("is offered exactly where the account waits or has yet to choose", async () => {
    const t = await leave({});
    const offered = (r: OwnDeviceAdmissionRow) => t.mod.canSwitchAway(r);
    expect(offered(row({ path: "join", status: "requested" }))).toBe(true);
    expect(offered(row({}))).toBe(true);
    for (const status of ["expired", "idle", "no-approver", "denied"] as const) {
      expect(offered(row({ path: "join", status }))).toBe(false);
    }
  });

  it("does not sign out when the wait could not be recorded", async () => {
    const t = await leave({});
    await t.raw.setItem("anchat-device-accounts-v5", "{not a list");
    // MUTATION: the record after the logout, or its failure ignored — a
    // waiting account on the picker that looks like any other.
    await expect(t.mod.switchToAnotherAccount(row({}), t.deps)).rejects.toThrow();
    expect(t.calls).toEqual([]);
  });

  it("acts only for the signed-in account that is waiting", async () => {
    const t = await leave({ signedIn: { userId: "someone-else", rootId: "rootother" } });
    await expect(t.mod.switchToAnotherAccount(row({}), t.deps)).rejects.toThrow(/not the one/);
    expect(t.calls).toEqual([]);
  });

  it("Remove is the erase", async () => {
    const t = await leave({});
    await t.mod.removeAccountHere(t.deps);
    expect(t.calls).toEqual([{ forgetSeed: true, userId: USER }]);
  });
});

describe("a sign-in from the waiting row lands on the admission screen", () => {
  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => db.close());

  it.each([
    ["recovery", row({})],
    ["join", row({ path: "join", status: "requested", execute_after_ms: null })],
    // Signing in again from the picker row of a choice returns to the choice.
    ["join choice", row({ path: "join", status: "choosing", execute_after_ms: null })],
  ] as const)("the %s the logout kept is the standing, and the cover shows it", async (_k, r) => {
    // The plain logout keeps the account's database (account-teardown-call-order:
    // no wipe), so the row it held is what the next sign-in reads.
    const admission = new OwnDeviceAdmissionRepository(db);
    await admission.put(r, db.tx() as never);
    const standing = await thisDeviceStanding(
      { ownRoster: { find: async () => null }, admission, openRestorePath: async () => null },
      USER,
      "ios-waiting",
      Date.now(),
    );
    // MUTATION: a cover that sends a waiting device to the app — or a standing
    // that reads the gateway's word instead of the account's own records.
    expect(admissionCover("authenticated", standing, null)).toEqual({
      kind: "admission",
      admission: expect.objectContaining({ path: r.path, status: r.status }),
    });
  });
});
