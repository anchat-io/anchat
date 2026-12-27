/**
 * Where the notification directory is started, stopped and erased.
 * Source-level, because these are wiring facts of two files too heavy to build
 * under Node (the composition root and the account teardown).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("the writer is a lifetime job of the account's infra", () => {
  const src = read("src/infrastructure/CompositionRoot.ts");

  it("is built only for an account, from the real repository, on the stack's own lifetime", () => {
    expect(src).toMatch(
      /const notificationDirectory = opts\.currentUserId\s*\? new NotificationDirectoryWriter\(/,
    );
    expect(src).toContain("new NotificationDirectoryRepository(dbHandle).readSnapshot(userId)");
    expect(src).toContain("schedule: (ms, fn) => lifetime.after(ms, fn)");
    expect(src).toContain("run: (label, work, onFailure) => lifetime.run(label, work, onFailure)");
  });

  it("starts when the account goes live and stops with what going live wired", () => {
    const live = src.slice(src.indexOf("const goLive = "));
    expect(live).toContain("notificationDirectory?.start()");
    const undo = src.slice(src.indexOf("const undoLive = "), src.indexOf("const goLive = "));
    expect(undo).toContain("notificationDirectory?.stop()");
  });

  it("is stopped, waited for, then erased when this device is removed", () => {
    const stop = src.slice(src.indexOf('"notification directory": async () => {'));
    const body = stop.slice(0, stop.indexOf("},\n      },"));
    expect(body.indexOf("await notificationDirectory?.stop()")).toBeGreaterThan(-1);
    expect(body.indexOf("eraseNotificationDirectory(opts.currentUserId)")).toBeGreaterThan(
      body.indexOf("await notificationDirectory?.stop()"),
    );
  });
});

describe("every sign-out and every erase path takes the directory", () => {
  const teardown = read("src/features/settings/services/accountTeardown.ts");
  const files = read("src/features/settings/services/eraseAccountFiles.ts");

  it("a plain sign-out erases it, not only a Forget", () => {
    // Unconditional on the seed: the guard is the account's id alone.
    const erase =
      /\n {4}if \(userId\) \{\n {6}try \{\n {8}await eraseNotificationDirectory\(userId\);/;
    const at = teardown.search(erase);
    expect(at).toBeGreaterThan(-1);
    // Before the Forget-only branch.
    expect(at).toBeLessThan(teardown.indexOf("if (forgetSeed && userId) await armAccountErase"));
  });

  it("Forget, Vanish, duress and the owed erase reach it through eraseAccountFiles", () => {
    expect(files).toContain("eraseNotificationDirectory(accountId)");
    for (const p of ["vanishUserService", "owedAccountErase", "accountTeardown"]) {
      expect(read(`src/features/settings/services/${p}.ts`)).toContain("eraseAccountFiles");
    }
  });
});

describe("every room write says so on the global rooms topic", () => {
  const repo = read("src/data/repositories/ParticipantRoomRepositories.ts");

  it("no room writer emits only the per-group topic", () => {
    const direct = repo.match(/tx\.emit\(`rooms_changed:/g) ?? [];
    // The one helper that emits both is the only place the per-group topic is named.
    expect(direct).toHaveLength(1);
    expect(repo).toContain("tx.emit(ROOMS_CHANGED, { parentGroupId });");
    expect((repo.match(/emitRoomsChanged\(tx, /g) ?? []).length).toBeGreaterThanOrEqual(6);
  });

  it("the snapshot's room writer says it too", () => {
    expect(read("src/infrastructure/sync/backfillSnapshot.ts")).toContain("tx.emit(ROOMS_CHANGED");
  });
});

describe("the badge base the iPhone extension adds to", () => {
  const src = read("src/infrastructure/CompositionRoot.ts");
  const hook = read("src/shared/hooks/useNotificationSetup.ts");

  it("the writer shares the badge on iOS only, from the same count the app sets on the icon", () => {
    expect(src).toMatch(
      /badge:\s*Platform\.OS === "ios"\s*\? \{\s*unreadCount: userId => messageRepo\.getTotalUnreadCount\(userId\)/,
    );
    expect(src).toContain(
      "directoryBadgeSet: (count: number) => notificationDirectory?.badgeSet(count)",
    );
  });

  it("every badge set goes through setBadge, which tells the directory after the icon", () => {
    // MUTATION: a direct `Notifications.setBadgeCountAsync` beside the helper — the extension's
    // base would not match the icon.
    expect(hook.match(/setBadgeCountAsync\(/g)).toHaveLength(1);
    const helper = hook.slice(
      hook.indexOf("async function setBadge"),
      hook.indexOf("export function"),
    );
    // The helper hands both to `setAppBadge` (which sets nothing on Android),
    // and that sets the icon first, the directory after.
    expect(helper).toContain("setBadgeCountAsync: n => Notifications.setBadgeCountAsync(n),");
    expect(helper).toContain(
      "directoryBadgeSet: infra ? n => infra.directoryBadgeSet(n) : undefined,",
    );
    const badge = read("src/services/appBadge.ts");
    expect(badge.indexOf("deps.directoryBadgeSet?.(count)")).toBeGreaterThan(
      badge.indexOf("await deps.setBadgeCountAsync(count)"),
    );
    expect(hook.match(/await setBadge\(/g)!.length).toBeGreaterThanOrEqual(8);
  });

  it("the counter records are erased with the account's share", () => {
    const store = read("modules/anchat-notify/ios/PeekShareStore.swift");
    const current = store.slice(
      store.indexOf("private static func eraseCurrent("),
      store.indexOf("/// Whose a sealed record is"),
    );
    // The told position, the badge count and the told feed position go with the share, when
    // they are the leaving account's or open for nobody.
    expect(current).toContain("for kind in [Kind.told, .badge, .feed]");
    expect(current).toMatch(/recordOwner\(sealed, kind: kind\)\.map\(goes\) \?\? true/);
    // What an earlier build left, by its four names, goes too.
    expect(store).toContain(
      "for suffix in [retiredToldSuffix, retiredBadgeSuffix, retiredPublicSuffix, retiredFeedSuffix]",
    );
  });

  it("the extension sets the badge only on a composed notification", () => {
    const service = read("native/ios-nse/NotificationService.swift");
    expect(service).toContain(
      "addToldSinceBase: { try PeekShareStore.addToldSinceBase(accountId: $0, baseAt: $1, adding: $2) }",
    );
    const compose = service.slice(
      service.indexOf(
        "case .compose(let title, let body, let conversationId, let counts, let badge, let roomConversationId, let told)",
      ),
    );
    expect(compose.indexOf("content.badge = NSNumber(value: badge)")).toBeGreaterThan(-1);
    const nothing = service.slice(
      service.indexOf("case .nothing(let counts):"),
      service.indexOf("case .compose(let title"),
    );
    expect(nothing).not.toContain("badge");
  });

  it("a server wake's badge is the device's: the arriving count dropped, base + told, or unset", () => {
    const service = read("native/ios-nse/NotificationService.swift");
    const didReceive = service.slice(
      service.indexOf("override func didReceive("),
      service.indexOf("override func serviceExtensionTimeWillExpire"),
    );
    const server = didReceive.slice(didReceive.indexOf("// A server wake's badge"));
    // MUTATION: the arriving badge kept — the server's count (public groups only) is
    // shown, and a timeout delivers it too.
    const dropped = server.indexOf("content.badge = nil");
    expect(dropped).toBeGreaterThan(-1);
    expect(server.indexOf("setBestAttempt(content)")).toBeGreaterThan(dropped);
    expect(server.indexOf("Self.serverWake(")).toBeGreaterThan(dropped);
    // Composed and generic set it from the base; quiet and kept set none.
    expect(server.match(/content\.badge = Self\.badge\(of: read/g)).toHaveLength(2);
    // (composed in `composeServerWake`, after a wake's position was read.)
    const quiet = server.slice(
      server.indexOf("case .quiet("),
      server.indexOf("case .keepPlaceholder("),
    );
    expect(quiet).toContain("setBestAttempt(UNMutableNotificationContent())");
    expect(quiet).not.toContain("badge");
    // The deposit way: the base plus what the extension told since, this wake's items included;
    // no base or a counter that cannot be written is nil, never a number.
    const badge = service.slice(service.indexOf("static func badge(of read: ServerWake"));
    expect(badge).toMatch(
      /guard let recipient = read\.recipient, let base = read\.badgeBase else \{ return nil \}/,
    );
    expect(badge).toContain(
      "PeekShareStore.addToldSinceBase(accountId: recipient, baseAt: base.at, adding: read.badgeItems)",
    );
    expect(badge).toContain("NSNumber(value: base.count + told)");
    expect(service).toContain("badgeItems: WakeComposer.badgeItems(wake: wake, outcome: outcome)");
    // Nothing reads the count the push arrived with.
    expect(service).not.toMatch(/request\.content\.badge|content\.badge\?\.|\.badge\?\.intValue/);
  });
});
