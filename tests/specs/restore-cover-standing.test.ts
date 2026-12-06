/**
 * The restore in progress is read with the listing.
 *
 * Seen on a device (a QR link on a new phone): the Chats screen showed with its banners,
 * then "Setting up your account…", then "Restoring your account…". Two gaps, both in the
 * standing: the review records the roster that lists this device in a commit of its own, and
 * the identity bootstrap clears the admission row and begins the restore in a later one —
 * between them the standing read "member" and nothing covered; and once the restore began, the
 * cover waited for a read of its facts that answered later still.
 *
 * Now the standing says where a listed device's restore stands (`MemberRestore`): `beginning`
 * while the join or recovery that listed it is not settled (its admission row held), `open` from
 * the commit that clears that row and begins the restore, `none` once it ended. At no reading
 * between `authenticated` and "a member with no restore open" does the cover let the app show.
 * A genesis begins no restore and is unchanged.
 *
 * Real repositories on real SQLite (`makeTestDb`), the real standing and the real cover.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant stated in a code comment.
 */
import {
  AccountRestoreRepository,
  beginAccountRestore,
  openRestorePath,
} from "@/data/repositories/AccountRestoreRepository";
import {
  OwnDeviceAdmissionRepository,
  type AdmissionPath,
  type OwnDeviceAdmissionRow,
} from "@/data/repositories/OwnDeviceAdmissionRepository";
import { OwnDeviceListedRepository } from "@/data/repositories/OwnDeviceListedRepository";
import { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { thisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import { admissionCover } from "@/infrastructure/crypto/admissionCover";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const USER = "user-restore";
const THIS = "ios-new-phone";
const NOW_ISO = "2026-11-21T10:00:00.000Z";

let db: TestDb;
let roster: OwnRosterRepository;
let admission: OwnDeviceAdmissionRepository;

beforeEach(() => {
  db = makeTestDb();
  roster = new OwnRosterRepository(db);
  admission = new OwnDeviceAdmissionRepository(db);
});
afterEach(() => db.close());

function admissionRow(path: AdmissionPath): OwnDeviceAdmissionRow {
  return {
    user_id: USER,
    device_id: THIS,
    path,
    status: path === "genesis" ? "publishing" : path === "join" ? "requested" : "waiting",
    sealed_nonce_d: null,
    commit_value: null,
    request_payload: null,
    recovery_pub: null,
    expires_at_ms: null,
    execute_after_ms: null,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
  };
}

/** The device on its way in, not listed yet. */
async function onItsWayIn(path: AdmissionPath): Promise<void> {
  await db.runInTransaction(tx => admission.put(admissionRow(path), tx as never));
}

/** The review's commit: the recorded roster lists this device (`reviewOwnRoster`). */
async function reviewLists(): Promise<void> {
  await db.runInTransaction(tx =>
    roster.record(
      {
        user_id: USER,
        roster_version: 2,
        device_ids: `android-other,${THIS}`,
        seen_at: NOW_ISO,
        pending_device_ids: "",
        self_revoked_at: null,
        roster_blob: null,
        account_sig: null,
        cosig: null,
        root_hash: null,
        self_displaced_at: null,
        contested_device_ids: "",
        account_vanished_at: null,
      },
      tx as never,
    ),
  );
}

/** The bootstrap's listed commit (`ensureDeviceIdentity`): one transaction. */
async function bootstrapSettles(): Promise<void> {
  await db.runInTransaction(async tx => {
    const joined = await admission.find(USER, tx as never);
    await new OwnDeviceListedRepository().markListed(USER, THIS, NOW_ISO, tx as never);
    await admission.clear(USER, tx as never);
    if (joined?.path === "recovery" || joined?.path === "join") {
      await beginAccountRestore(tx as never, USER, joined.path, Date.parse(NOW_ISO));
    }
  });
}

/** One reading of the stack (`readStanding`), and the cover it draws. */
async function reading() {
  const standing = await thisDeviceStanding(
    { ownRoster: roster, admission, openRestorePath: id => openRestorePath(db, id) },
    USER,
    THIS,
    Date.parse(NOW_ISO),
  );
  return { standing, cover: admissionCover("authenticated", standing, null) };
}

describe("a recovery or a join that lists this device", () => {
  it.each(["recovery", "join"] as const)(
    "%s: the arrival from the listing to the restore's end, then the app — never the app in between",
    async path => {
      await onItsWayIn(path);
      expect((await reading()).cover?.kind).toBe("admission");

      // MUTATION: the member's restore read without the admission row — this reading is
      // "member" with nothing to restore, and the app shows (the Chats screen once seen).
      await reviewLists();
      const between = await reading();
      expect(between.standing).toEqual({ kind: "member", restore: { phase: "beginning", path } });
      expect(between.cover).toEqual({ kind: "arriving", path });

      // MUTATION: the restore not read by the standing — this reading is "member" with nothing
      // to restore while the facts' read is still on its way.
      await bootstrapSettles();
      const restoring = await reading();
      expect(restoring.standing).toEqual({ kind: "member", restore: { phase: "open", path } });
      expect(restoring.cover).toEqual({ kind: "arriving", path });

      // Ended (every fact held, or the person continued): the app.
      expect(await new AccountRestoreRepository(db).end(USER, "continued", 1)).toBe(true);
      const after = await reading();
      expect(after.standing).toEqual({ kind: "member", restore: { phase: "none" } });
      expect(after.cover).toBeNull();
    },
  );

  it("announces the restore's every move on the topic the standing is read again on", async () => {
    // The stack reads the standing again on `account_restore_changed` (CompositionRoot): the
    // listed commit and the end each emit it after their commit.
    await onItsWayIn("recovery");
    await reviewLists();
    db.emitted.length = 0;
    await bootstrapSettles();
    expect(db.emitted.map(e => e.topic)).toContain("account_restore_changed");
    db.emitted.length = 0;
    await new AccountRestoreRepository(db).end(USER, "continued", 1);
    expect(db.emitted.map(e => e.topic)).toEqual(["account_restore_changed"]);
  });
});

describe("a QR link's join", () => {
  it("is the arrival from its join row to the restore's end, on the device's own records", async () => {
    const withLink = async () =>
      admissionCover("authenticated", (await reading()).standing, { deviceId: THIS });
    await onItsWayIn("join");
    // MUTATION: the link not read — "Approved / Opening your account…" between the steps.
    expect(await withLink()).toEqual({ kind: "arriving", path: "join" });
    await reviewLists();
    expect(await withLink()).toEqual({ kind: "arriving", path: "join" });
    await bootstrapSettles();
    expect(await withLink()).toEqual({ kind: "arriving", path: "join" });
    await new AccountRestoreRepository(db).end(USER, "restored", 1);
    expect(await withLink()).toBeNull();
  });
});

describe("a genesis, and an ordinary launch", () => {
  it("a genesis begins no restore: once listed it is the app, as before", async () => {
    await onItsWayIn("genesis");
    await reviewLists();
    // MUTATION: a genesis row read as a join or a recovery — a new account sits on setting up.
    expect((await reading()).standing).toEqual({ kind: "member", restore: { phase: "none" } });
    await bootstrapSettles();
    expect(await openRestorePath(db, USER)).toBeNull();
    expect((await reading()).cover).toBeNull();
  });

  it("a member with nothing left of a restore launches straight into the app", async () => {
    await reviewLists();
    expect(await reading()).toEqual({
      standing: { kind: "member", restore: { phase: "none" } },
      cover: null,
    });
  });
});
