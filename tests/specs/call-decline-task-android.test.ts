/**
 * The notification's Decline on Android, natively (anchat-ntfy): written to a ledger, then sent
 * from a headless task of its own. Kotlin is not compiled here: what the native files say is
 * pinned by their text.
 *
 *  - the receiver does the local part, then records the decline BEFORE it starts the task, and no
 *    longer hands it to JS on the event bus (one path, JS alive or not);
 *  - before the first unlock nothing is written (credential storage is locked);
 *  - the ledger is bounded (age and count), its own preferences file, written with commit;
 *  - the task service is declared, not exported, kept in the Play build, allowed in the
 *    foreground, 30 s, and marks its entry as run before JS can start;
 *  - the task's name is the same on both sides; the module reads and settles the ledger.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const NTFY = ["modules", "anchat-ntfy", "android", "src", "main"];
const kotlin = (file: string) => read(...NTFY, "java", "expo", "modules", "anchatntfy", file);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PLAY_REMOVES } = require(join(ROOT, "plugins", "withPushChannel.js")) as {
  PLAY_REMOVES: [string, string][];
};

const SERVICE = "expo.modules.anchatntfy.AnchatCallDeclineTaskService";

describe("the Decline receiver", () => {
  const receiver = kotlin("CallActionReceiver.kt");
  const body = receiver.slice(receiver.indexOf("override fun onReceive"));

  it("records the decline in the ledger BEFORE it starts the task", () => {
    const record = body.indexOf("CallDeclineLedger.record(context, callId, payload)");
    const start = body.indexOf("AnchatCallDeclineTaskService.start(context, callId)");
    expect(record).toBeGreaterThan(-1);
    // MUTATION: started first — a process that dies between them leaves a task with no entry,
    //   and nothing records the decline.
    expect(start).toBeGreaterThan(record);
    // A record that could not be written starts nothing.
    expect(body).toMatch(/if \(!CallDeclineLedger\.record\(context, callId, payload\)\) return/);
  });

  it("does the local part first, whatever runs", () => {
    const local = [
      "CallNotifications.markCancelled(callId)",
      "CallNotifications.cancel(context, callId)",
    ];
    for (const step of local) {
      expect(body.indexOf(step)).toBeGreaterThan(-1);
      expect(body.indexOf(step)).toBeLessThan(body.indexOf("CallDeclineLedger.record"));
    }
    expect(body).toMatch(/KeyguardCallGrant\.clear\(callId, "declined"\)/);
  });

  it("no longer hands the decline to JS on the event bus", () => {
    // MUTATION: the bus kept — a JS behind, with its timers stopped, takes the decline and holds
    //   it until something else wakes the app.
    expect(receiver).not.toMatch(/dispatchToJs|CallEventBus/);
  });

  it("writes nothing before the phone's first unlock", () => {
    const unlocked = body.indexOf("if (!um.isUserUnlocked)");
    expect(unlocked).toBeGreaterThan(-1);
    // MUTATION: written before the check — credential storage throws, and the decline is lost.
    expect(unlocked).toBeLessThan(body.indexOf("CallDeclineLedger.record"));
  });

  it("spends a persisted Open or Accept of this ring", () => {
    expect(body).toMatch(/CallNotifications\.clearPendingIfMatches\(context, callId\)/);
  });
});

describe("the ledger", () => {
  const ledger = kotlin("CallDeclineLedger.kt");
  const notify = (file: string) =>
    read(
      "modules",
      "anchat-notify",
      "android",
      "src",
      "main",
      "java",
      "expo",
      "modules",
      "anchatnotify",
      file,
    );

  it("is sealed at rest: nothing of a call names a file or a key, and nothing is written in the clear", () => {
    // MUTATION: SharedPreferences (or any key named by the call) — the call id, the deposit id and
    //   the account sit in plain prefs for a day.
    expect(ledger).not.toMatch(/getSharedPreferences|putString|MODE_PRIVATE/);
    expect(ledger).toMatch(/private const val FILE_NAME = "call-declines\.bin"/);
    expect(ledger).toMatch(/File\(ctx\.noBackupFilesDir, FILE_NAME\)/);
    // The one write: the sealed bytes, made inside the try the seal opens.
    const store = ledger.slice(ledger.indexOf("private fun store("), ledger.indexOf("fun record("));
    expect(store.match(/\.write\(/g)).toHaveLength(1);
    expect(store).toMatch(
      /val sealed = NotificationDirectoryStore\.sealRecord\(SEAL_NAME, [^\n]+\n[\s\S]*it\.write\(sealed\)/,
    );
    // MUTATION: a failed seal falls back to the clear — the catch writes nothing, and says so.
    const failed = store.slice(store.indexOf("} catch (e: Exception) {"));
    expect(failed).not.toMatch(/write|putString/);
    expect(failed).toMatch(/decline\.ledger_seal_failed/);
    expect(failed).toMatch(/false/);
    // Read only through the seal; a record that does not open is dropped, never read.
    expect(ledger).toMatch(/NotificationDirectoryStore\.openRecord\(SEAL_NAME, f\.readBytes\(\)\)/);
  });

  it("is sealed with the directory store's own seal, erased with every directory", () => {
    const dir = notify("NotificationDirectoryStore.kt");
    const seal = dir.slice(dir.indexOf("fun sealRecord("), dir.indexOf("fun openRecord("));
    // The same AES-GCM under a non-exportable Keystore key of the store's prefix (eraseAll
    // deletes every alias of it), the name bound in as AAD.
    expect(seal).toMatch(/keyFor\(aliasFor\(name\), create = true\)/);
    expect(seal).toMatch(/cipher\.updateAAD\(name\.toByteArray\(Charsets\.UTF_8\)\)/);
    expect(dir).toMatch(/if \(alias\.startsWith\(KEY_ALIAS_PREFIX\)\) store\.deleteEntry\(alias\)/);
  });

  it("is bounded by age and by count inside the seal, pruned on record and on read", () => {
    expect(ledger).toMatch(/const val KEEP_MS = 24 \* 60 \* 60_000L/);
    expect(ledger).toMatch(/const val MAX_ENTRIES = 16/);
    // MUTATION: unbounded — a phone that declines often grows the record without end.
    expect(ledger).toMatch(/\.sortedByDescending \{ it\.at \}\.take\(MAX_ENTRIES\)/);
    expect(ledger).toMatch(/now - at > KEEP_MS\) continue/);
    const list = ledger.slice(ledger.indexOf("fun list("), ledger.indexOf("fun settle("));
    // MUTATION: pruned on record only — an expired decline lingers until the next one.
    expect(list).toMatch(/if \(loaded\.pruned\) store\(ctx, loaded\.entries\)/);
  });

  it("keeps only what declining the ring needs: never the caller, a name, a conversation", () => {
    const fields = /KEPT_FIELDS = listOf\(([^)]*)\)/.exec(ledger)?.[1] ?? "";
    const kept = fields.match(/"([^"]+)"/g)?.map(f => f.slice(1, -1)) ?? [];
    // MUTATION: the caller kept — who called this phone is kept for a day, sealed or not.
    for (const never of [
      "callerUserId",
      "callerId",
      "callerDeviceId",
      "callerName",
      "conversationId",
      "hasVideo",
      "partyUserIds",
      "r",
      "t",
    ]) {
      expect(kept).not.toContain(never);
    }
    expect(kept).toEqual(expect.arrayContaining(["callId", "recipientUserId", "ringDepositId"]));
    // The sealed ring and its tag only for a ring posted before the first unlock (to open it).
    expect(ledger).toMatch(/KEPT_FIELDS_LOCKED = listOf\("r", "t"\)/);
    expect(ledger).toMatch(
      /if \(all\.optString\("ringState"\) == CallNotifications\.RING_STATE_LOCKED\)/,
    );
    const record = ledger.slice(ledger.indexOf("fun record("), ledger.indexOf("fun taskStarted("));
    expect(record).toMatch(/val stored = minimal\(payload\)/);
    expect(record).toMatch(/Entry\(callId, stored, now, false\)/);
  });

  it("does every step as one", () => {
    expect(ledger.match(/@Synchronized/g)).toHaveLength(5);
  });
});

describe("the task service", () => {
  const service = kotlin("AnchatCallDeclineTaskService.kt");
  const manifest = read(...NTFY, "AndroidManifest.xml");

  it("is declared and not exported", () => {
    const decl = new RegExp(
      `<service\\s+android:name="${SERVICE.replace(/\./g, "\\.")}"\\s+android:exported="false"\\s*/>`,
    );
    // MUTATION: exported — any app could start a decline task of this app.
    expect(manifest).toMatch(decl);
  });

  it("is kept in the Play build", () => {
    // MUTATION: removed with the ntfy transport — the Play build's Decline sends nothing.
    expect(PLAY_REMOVES.map(([, name]) => name)).not.toContain(SERVICE);
  });

  it("runs the task allowed in the foreground for 30 s, and marks its entry run before JS", () => {
    expect(service).toMatch(/const val TASK_TIMEOUT_MS = 30_000L/);
    expect(service).toMatch(/HeadlessJsTaskConfig\(TASK_NAME, data, TASK_TIMEOUT_MS, true\)/);
    const config = service.slice(service.indexOf("override fun getTaskConfig"));
    // MUTATION: not marked — the app's start replays the decline beside its running task.
    expect(config.indexOf("CallDeclineLedger.taskStarted(this, callId)")).toBeGreaterThan(-1);
    expect(config.indexOf("CallDeclineLedger.taskStarted(this, callId)")).toBeLessThan(
      config.indexOf("return HeadlessJsTaskConfig"),
    );
  });

  it("holds the CPU from the receiver once the start was taken, and only then", () => {
    const start = service.slice(service.indexOf("fun start("));
    const started = start.indexOf("ctx.startService(intent)");
    const lock = start.indexOf("HeadlessJsTaskService.acquireWakeLockNow(ctx)");
    // MUTATION: no lock — the screen goes off after the tap and the task never starts.
    // MUTATION: taken before the start — a refused start leaves a lock nobody releases.
    expect(started).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(started);
    expect(lock).toBeLessThan(start.indexOf("catch (e: Exception)"));
  });

  it("has the same task name on both sides", () => {
    const name = /const val TASK_NAME = "([^"]+)"/.exec(service)?.[1];
    const js = /export const CALL_DECLINE_TASK = "([^"]+)"/.exec(
      read("src", "headless", "registerHeadlessTasks.ts"),
    )?.[1];
    // MUTATION: the names drift — the service starts a task nobody registered.
    expect(name).toBeDefined();
    expect(js).toBe(name);
  });
});

describe("the module", () => {
  it("reads and settles the ledger, and the JS facade calls exactly that", () => {
    const module = kotlin("AnchatNtfyModule.kt");
    expect(module).toMatch(
      /AsyncFunction\("callDeclines"\) \{\s*CallDeclineLedger\.list\(context\)/,
    );
    expect(module).toMatch(
      /AsyncFunction\("settleCallDecline"\) \{ callId: String ->\s*CallDeclineLedger\.settle\(context, callId\)/,
    );
    const facade = read("modules", "anchat-ntfy", "src", "index.ts");
    expect(facade).toMatch(/return nativeModule\.callDeclines\(\)/);
    expect(facade).toMatch(/await nativeModule\.settleCallDecline\(callId\)/);
  });
});

describe("a group ring's decline", () => {
  it("settles its ledger entry when the group call's decline went or was refused", () => {
    const mesh = read("src", "calling", "managers", "meshCalls.ts");
    const held = mesh.slice(
      mesh.indexOf("private async declineHeldRing("),
      mesh.indexOf(
        'await this.inHistory(ring.callId, () => this.recordRing(ring, "gone", "DECLINED"))',
      ),
    );
    // MUTATION: not settled — the group ring's decline is replayed at every start for a day.
    expect(held).toMatch(
      /settleMeshDecline\(ring\.callId, ring\.seat\.seatId, "sent"\);[\s\S]*void settleCallDecline\(ring\.callId\);/,
    );
    expect(held).toMatch(
      /settleMeshDecline\(ring\.callId, ring\.seat\.seatId, "refused"\);\s*void settleCallDecline\(ring\.callId\);/,
    );
  });
});

describe("an account that leaves takes its declines", () => {
  const ledger = kotlin("CallDeclineLedger.kt");
  const erase = ledger.slice(ledger.indexOf("fun erase("));

  it("an account erase drops its entries and those that name none; the sweep only unknown accounts'", () => {
    expect(erase).toMatch(
      /if \(accountId != null\) owner != null && owner != accountId\s*else owner == null \|\| owner in keepAccountIds!!/,
    );
    // The sweep never erases what it cannot read, nor runs with nobody to keep.
    expect(erase).toMatch(/if \(accountId == null && keepAccountIds == null\) return/);
    expect(erase).toMatch(/if \(accountId == null && loaded\.held\) return/);
    // With nothing left: the record, then its key.
    // MUTATION: the file deleted, its key kept — a stray key outlives every decline.
    const drop = ledger.slice(
      ledger.indexOf("private fun dropRecord("),
      ledger.indexOf("fun erase("),
    );
    expect(drop).toMatch(
      /f\.delete\(\)[\s\S]*NotificationDirectoryStore\.eraseRecordKey\(SEAL_NAME\)/,
    );
    expect(erase).toMatch(/dropRecord\(ctx\)/);
    expect(kotlin("AnchatNtfyModule.kt")).toMatch(
      /AsyncFunction\("eraseCallDeclines"\) \{ accountId: String\?, keepAccountIds: List<String>\? ->\s*CallDeclineLedger\.erase\(context, accountId, keepAccountIds\)/,
    );
  });

  it("deletes the record only when it never opens again, or once it is older than any entry", () => {
    const readFn = ledger.slice(
      ledger.indexOf("private fun read("),
      ledger.indexOf("private fun store("),
    );
    // MUTATION: deleted on any failure — a busy Keystore loses every pending decline.
    expect(readFn).toMatch(/if \(!e\.permanent\) \{/);
    expect(readFn).toMatch(/return Loaded\(mutableListOf\(\), false, held = true\)/);
    // MUTATION: kept while unreadable for ever — sealed entries outlive their day, and every new
    //   decline is refused.
    expect(readFn).toMatch(/if \(now - f\.lastModified\(\) > KEEP_MS\) \{\s*dropRecord\(ctx\)/);
    // A held ledger is never written over: a decline recorded then is local only.
    const record = ledger.slice(ledger.indexOf("fun record("), ledger.indexOf("fun taskStarted("));
    expect(record).toMatch(/if \(loaded\.held\) return false/);
    const dir = read(
      "modules",
      "anchat-notify",
      "android",
      "src",
      "main",
      "java",
      "expo",
      "modules",
      "anchatnotify",
      "NotificationDirectoryStore.kt",
    );
    const open = dir.slice(dir.indexOf("fun openRecord("), dir.indexOf("fun eraseRecordKey("));
    expect(open.match(/permanent = true/g)).toHaveLength(3);
    expect(open).toMatch(/catch \(e: javax\.crypto\.AEADBadTagException\)/);
  });

  it("is erased beside the notification directory, and swept by the device's registry", () => {
    const files = read("src", "features", "settings", "services", "eraseAccountFiles.ts");
    expect(files).toMatch(
      /eraseNotificationDirectory\(accountId\)\);[\s\S]{0,300}eraseCallDeclinesOf\(accountId\)/,
    );
    const sweep = files.slice(files.indexOf("export async function sweepFilesOfUnknownAccounts("));
    expect(sweep).toMatch(
      /if \(!known\) return;[\s\S]*eraseCallDeclinesOfUnknownAccounts\(onDevice\)/,
    );
    const teardown = read("src", "features", "settings", "services", "accountTeardown.ts");
    expect(teardown).toMatch(
      /await eraseNotificationDirectory\(userId\);[\s\S]{0,600}await eraseCallDeclinesOf\(userId\);/,
    );
    const root = read("src", "infrastructure", "CompositionRoot.ts");
    // Its own guard: a directory erase that throws does not skip it.
    // MUTATION: in sequence with no guard — a refused directory erase leaves the declines.
    expect(root).toMatch(/eraseCallDeclinesOf\(opts\.currentUserId\)\.catch\(/);
    expect(root).toMatch(
      /try \{\s*if \(opts\.currentUserId\) await eraseNotificationDirectory\(opts\.currentUserId\);\s*\} finally \{\s*await declines\(\);/,
    );
  });
});
