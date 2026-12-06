/**
 * A recovery stopped from another device left the recovering
 * phone on "Recovery in progress" with "Couldn't check on the recovery. It will try again.
 * (ADM-009)" for ever. `recovery.cancel` denies the recovering session, so the phone can no
 * longer read the server's status: the refusal of its session (403 DEVICE_REVOKED, judged
 * `not_a_member` on the recovery path) is the one answer it gets, and it is recorded as the
 * recovery's own outcome — `stopped` — which its screen says by name, with the removal as the
 * way on. ADM-009 stays what it is: a check that could not reach the server.
 *
 * Real SQLite for the admission row; the screens are read as source (they are React Native).
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { recordRecoveryStopped } from "@/core/use-cases/deviceAdmission/recovery";
import { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { humanizeAdmissionError, recoveryStopped } from "@/shared/errorMessages";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-22T10:00:00.000Z";
const SRC = path.resolve(__dirname, "../../src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

let db: TestDb;
let admission: OwnDeviceAdmissionRepository;

const row = (p: OwnDeviceAdmissionRow["path"], status: OwnDeviceAdmissionRow["status"]) => ({
  user_id: USER,
  device_id: "android-RECOVERING",
  path: p,
  status,
  sealed_nonce_d: null,
  commit_value: null,
  request_payload: null,
  recovery_pub: null,
  expires_at_ms: null,
  execute_after_ms: 1_800_000_000_000,
  created_at: NOW,
  updated_at: NOW,
});

beforeEach(() => {
  db = makeTestDb();
  admission = new OwnDeviceAdmissionRepository(db);
});
afterEach(() => db.close());

function deps(discarded: string[]) {
  return {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    admission,
    escrowOpeningKey: { discardOpeningKey: async (why: string) => void discarded.push(why) },
  };
}

describe("a recovery stopped from another device", () => {
  it("is recorded as its own outcome, and the escrow's opening key goes with it", async () => {
    // MUTATION: recorded as "cancelled" — the screen offers "Start again" to a device the
    // gateway will never take again; not recorded — the poll's ADM-009 for ever.
    await admission.put(row("recovery", "waiting"), db.tx() as never);
    const discarded: string[] = [];
    await recordRecoveryStopped({ userId: USER, nowIso: NOW }, deps(discarded));
    expect((await admission.find(USER, "fresh"))?.status).toBe("stopped");
    expect(discarded).toEqual(["recovery-stopped"]);
  });

  it("touches no other way in: a join's row stays as it was", async () => {
    await admission.put(row("join", "requested"), db.tx() as never);
    await recordRecoveryStopped({ userId: USER, nowIso: NOW }, deps([]));
    expect((await admission.find(USER, "fresh"))?.status).toBe("requested");
  });

  it("is said by name and never as a retry; a check that could not connect stays ADM-009", () => {
    // MUTATION: the stop said through the poll's failure — "It will try again" for ever.
    expect(recoveryStopped).toEqual({
      message: "The recovery was stopped from another of your devices. This phone was not added.",
      code: "ADM-041",
      retryable: false,
    });
    const offline = humanizeAdmissionError(
      new Error("RPC 'recovery.status' not sent — no connection after 20000ms"),
      "ADM-009",
      "Couldn't check on the recovery. It will try again.",
    );
    expect(offline.code).toBe("ADM-009");
    expect(offline.code).not.toBe(recoveryStopped.code);
  });

  it("the cover draws the stop on its own screen, with the removal and no 'Start again'", () => {
    // MUTATION: `stopped` left to the gate's last branch — `unreachable` throws, or the
    // waiting screen's ADM-009 is drawn.
    const gate = read("providers/DeviceAdmissionGate.tsx");
    expect(gate).toMatch(
      /admission\.status === "stopped"\) \{[^}]*content = <RecoveryStopped exit=\{exit\} \/>;/,
    );
    const screens = read("features/deviceAdmission/components/RecoveryStatus.tsx");
    const stopped = screens.slice(
      screens.indexOf("export function RecoveryStopped"),
      screens.indexOf("export function RecoveryEnded"),
    );
    expect(stopped).toContain('title="Recovery stopped"');
    expect(stopped).toContain("formatUserError(recoveryStopped)");
    expect(stopped).toContain("REMOVE_ACCOUNT_LABEL");
    expect(stopped).toContain("onPress={exit.remove}");
    expect(stopped).not.toContain("Start again");
    expect(stopped).not.toContain("ADM-009");
  });

  it("the waiting screen's poll is not left saying it failed once the recovery stopped", () => {
    const hook = read("presentation/hooks/useDeviceAdmission.ts");
    // MUTATION: `stopped` mapped to "cancelled" in the progress the gate holds.
    expect(hook).toMatch(/admission\.status === "stopped"\s*\?\s*admission\.status/);
    expect(hook).toMatch(/admission\.status === "stopped"[\s\S]{0,400}setError\(null\)/);
  });
});
