/**
 * What covers the app for this device's standing (`admissionCover`, the
 * decision behind `DeviceAdmissionGate`).
 *
 * A new account's recovery words come before the app, never a
 * moment after it. The app showed for ~2 s between `authenticated` and the
 * identity bootstrap's answer, because a device whose standing was not yet
 * decided (`unknown`) was not covered.
 *
 * Seen on a new phone linked by QR: the Chats screen with its
 * banners first, then "Setting up your account…", then "Restoring your
 * account…". From `authenticated` until a member with no restore open, the
 * app is never shown: a standing not read yet is a blank cover, and a listed
 * device whose join or recovery is not settled, and a restore in progress, are
 * the standing's to say — not a read that answers later.
 *
 * A device coming into an existing account is one
 * screen, the arrival, from its way in to the end of its restore: a QR link's
 * join while the other phone approves, a listed device settling, a restore.
 */
import { admissionCover, leaveEndedRestore } from "@/infrastructure/crypto/admissionCover";
import type { ThisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import type { AuthStatus } from "@/domain/auth/models";
import {
  accountRestoreView,
  restoreCoverView,
  RESTORE_READ_FAILED_VIEW,
} from "@/shared/accountRestoreState";
import type { AccountRestoreFacts } from "@/data/repositories/AccountRestoreRepository";

const unknown: ThisDeviceStanding = { kind: "unknown" };
const member: ThisDeviceStanding = { kind: "member", restore: { phase: "none" } };
const beginning: ThisDeviceStanding = {
  kind: "member",
  restore: { phase: "beginning", path: "recovery" },
};
const restoring: ThisDeviceStanding = {
  kind: "member",
  restore: { phase: "open", path: "join" },
};
const removed: ThisDeviceStanding = { kind: "removed", at: "2026-11-21T10:00:00.000Z" };
const admission = {
  kind: "admission",
  admission: { path: "genesis", status: "needs-words" },
} as unknown as ThisDeviceStanding;
const joinRow = (status: string, deviceId = "linked-device") =>
  ({
    kind: "admission",
    admission: { path: "join", status, device_id: deviceId },
  }) as unknown as ThisDeviceStanding;
const link = { deviceId: "linked-device" };

const NOT_SIGNED_IN: AuthStatus[] = ["pending_encryption", "unauthenticated", "loading"];

describe("admissionCover", () => {
  it("covers a finished signup whose device nothing has placed yet", () => {
    // MUTATION: covering only an admission — the app shows before the words.
    expect(admissionCover("authenticated", unknown, null)).toEqual({ kind: "setting-up" });
  });

  it("never covers the onboarding screens, which are the signup itself", () => {
    // MUTATION: covering `unknown` whatever the status — the username, name
    // and words steps would be hidden behind "Setting up your account…".
    for (const status of NOT_SIGNED_IN) {
      expect(admissionCover(status, unknown, null)).toBeNull();
      expect(admissionCover(status, null, null)).toBeNull();
      expect(admissionCover(status, member, null)).toBeNull();
      expect(admissionCover(status, restoring, null)).toBeNull();
    }
  });

  it("covers a device on its way in by that way in", () => {
    expect(admissionCover("authenticated", admission, null)).toEqual({
      kind: "admission",
      admission: { path: "genesis", status: "needs-words" },
    });
  });

  it("leaves a member with nothing to restore, and the other gates' standings, to the app", () => {
    expect(admissionCover("authenticated", member, null)).toBeNull();
    expect(admissionCover("authenticated", removed, null)).toBeNull();
  });

  it("covers a finished signup whose standing is not read yet with a blank screen", () => {
    // MUTATION: null left to the app — the Chats screen showed before anything was known.
    expect(admissionCover("authenticated", null, null)).toEqual({ kind: "blank" });
  });

  it("keeps a listed device whose join or recovery is not settled on the arrival", () => {
    // MUTATION: a listed device left to the app — the app shows between the listing and the
    // restore (the review records the listing in a commit of its own).
    expect(admissionCover("authenticated", beginning, null)).toEqual({
      kind: "arriving",
      path: "recovery",
    });
  });

  it("covers a member with a restore open by the restore, from the standing alone", () => {
    // MUTATION: the restore left to the facts' read — the app shows until it answers.
    expect(admissionCover("authenticated", restoring, null)).toEqual({
      kind: "arriving",
      path: "join",
    });
  });
});

describe("a QR link arriving", () => {
  it("keeps the arrival over a standing not read yet, nothing decided yet, and its own join", () => {
    // MUTATION: the link not read — a blank cover, then "Setting up your account…", then the
    // join's own screens, between the link step and the restore.
    expect(admissionCover("authenticated", null, link)).toEqual({ kind: "arriving", path: "join" });
    expect(admissionCover("authenticated", unknown, link)).toEqual({
      kind: "arriving",
      path: "join",
    });
    for (const status of ["choosing", "requested"]) {
      expect(admissionCover("authenticated", joinRow(status), link)).toEqual({
        kind: "arriving",
        path: "join",
      });
    }
  });

  it("leaves a join of another device, and a join that ended, to the admission's screens", () => {
    expect(admissionCover("authenticated", joinRow("requested", "other"), link)?.kind).toBe(
      "admission",
    );
    for (const status of ["denied", "expired", "device-limit", "withdrawn", "no-approver"]) {
      expect(admissionCover("authenticated", joinRow(status), link)?.kind).toBe("admission");
    }
  });

  it("never covers anything new without a link, and never a genesis", () => {
    expect(admissionCover("authenticated", unknown, null)).toEqual({ kind: "setting-up" });
    expect(admissionCover("authenticated", null, null)).toEqual({ kind: "blank" });
    expect(admissionCover("authenticated", admission, link)?.kind).toBe("admission");
    expect(admissionCover("authenticated", member, link)).toBeNull();
  });

  it("covers nothing before the sign-in but the admission itself", () => {
    for (const status of NOT_SIGNED_IN) {
      expect(admissionCover(status, null, link)).toBeNull();
      expect(admissionCover(status, unknown, link)).toBeNull();
    }
  });
});

describe("the restoring cover's content (`restoreCoverView`)", () => {
  const ctx = { nowMs: 1_000, online: true, updating: false };
  const facts: AccountRestoreFacts = {
    path: "recovery",
    startedMs: 0,
    listed: true,
    profileMs: null,
    profileState: null,
    ownRootHeld: false,
    ownPublishUnsettled: false,
    rootAsk: null,
    ownRootAskSentMs: null,
    servingMs: null,
    askTakenMs: null,
    snapshotMs: null,
    snapshotError: null,
    index: null,
    logs: [],
    history: null,
  };

  it("draws every step of its path waiting while the facts are not read yet", () => {
    // MUTATION: nothing drawn until the read — an empty cover, or the app.
    const recovery = restoreCoverView("recovery", { status: "unread" }, ctx);
    expect(recovery?.kind).toBe("restoring");
    expect(recovery?.steps.map(s => [s.key, s.state])).toEqual([
      ["listed", "waiting"],
      ["profile", "waiting"],
      ["snapshot", "waiting"],
      ["groups", "waiting"],
    ]);
    expect(restoreCoverView("join", { status: "unread" }, ctx)?.steps.map(s => s.key)).toEqual([
      "listed",
      "profile",
      "snapshot",
      "history",
    ]);
  });

  it("names a failed read, with the way on — never 'no restore'", () => {
    // MUTATION: a failed read taken for no restore — the view is null and the app shows.
    const view = restoreCoverView("recovery", { status: "failed" }, ctx);
    expect(view).toEqual(RESTORE_READ_FAILED_VIEW);
    expect(view?.kind === "failed" && view.error.code).toBe("RST-006");
  });

  it("draws the facts once read", () => {
    expect(restoreCoverView("recovery", { status: "read", facts }, ctx)).toEqual(
      accountRestoreView(facts, ctx),
    );
  });

  it("draws nothing of a restore the read found ended: the standing takes the cover away", () => {
    expect(restoreCoverView("recovery", { status: "read", facts: null }, ctx)).toBeNull();
  });
});

describe("the restoring cover after the restore ended (`leaveEndedRestore`)", () => {
  // The cover leaves only when the standing is read again; a read that failed
  // there left a blank cover with no text and no button.
  it("leaves when the standing read again no longer says restoring", async () => {
    expect(await leaveEndedRestore(async () => member)).toBe("left");
    expect(await leaveEndedRestore(async () => null)).toBe("left");
  });

  // MUTATION: "left" whatever the reading — the blank cover stays for good.
  it("is stuck, to be said with Try again, when the reading still says restoring or fails", async () => {
    expect(await leaveEndedRestore(async () => restoring)).toBe("stuck");
    expect(
      await leaveEndedRestore(async () => {
        throw new Error("db.lane_stalled");
      }),
    ).toBe("stuck");
  });
});
