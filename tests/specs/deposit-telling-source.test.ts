/**
 * The iPhone notification extension: what it does for a `deposit` push, held at the source
 * (Swift cannot run under Node; the pure parts ARE run on a Mac by tests/harness/ios-nse-peek/run.sh).
 *
 *   - ONE flow, fail open: the share, told_through, the peek, the outer layer of each deposit,
 *     the decision, told_through, delivery; every failure before the page is read keeps the
 *     placeholder and logs a fixed reason (never an error's own text: its path holds the account id);
 *   - the extension reads and decides only: no ack, no ratchet, no message text;
 *   - the placeholder on expiry, an EMPTY content for a page with nothing to tell (one code path),
 *     the tap's conversation carried only for a composed DM notification;
 *   - the core's binding is touched in ONE file; the extension's files and the shared store are in the plugin;
 *   - the app side is wired where the directory is: iOS only, started when the account is live,
 *     stopped before the erase.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");
const NSE = (f: string) => read("native", "ios-nse", f);
const service = NSE("NotificationService.swift");
const telling = NSE("DepositTelling.swift");
const teller = NSE("DepositTeller.swift");
const peek = NSE("MailboxPeek.swift");
const share = NSE("PeekShare.swift");
const core = NSE("CoreDepositPeek.swift");
const store = read("modules", "anchat-notify", "ios", "PeekShareStore.swift");
const composition = read("src", "infrastructure", "CompositionRoot.ts");
const plugin = read("plugins", "withNotificationServiceExtension.js");
const format = read("modules", "anchat-notify", "FORMAT.md");

/** The code of a Swift file: its comment lines removed (what a rule forbids may be named in a comment). */
const code = (src: string) =>
  src
    .split("\n")
    .filter(line => !line.trim().startsWith("//"))
    .join("\n");

const body = (src: string, start: string, endMarker = "\n    }\n") => {
  const at = src.indexOf(start);
  if (at < 0) throw new Error(`no ${start}`);
  return src.slice(at, src.indexOf(endMarker, at));
};

describe("the flow of a deposit push, in order, failing open", () => {
  const run = body(telling, "static func run(", "\n    /// Why a step failed");

  it("share, told_through, peek, outer layer, directory (only when something is told), told_through, outcome", () => {
    const order = [
      "steps.loadShare(account)",
      "steps.toldThrough(account, share.mailboxId)",
      "steps.fetch(share, after, steps.now())",
      "steps.peekDeposit(deposit.blob, share.mailboxId, share.ring)",
      "DepositTeller.needsDirectory(peeked)",
      "steps.loadDirectory(account)",
      "DepositTeller.decide(peeked, directory: directory, now: steps.now())",
      "steps.advanceToldThrough(account, share.mailboxId, last)",
    ];
    let at = -1;
    for (const step of order) {
      const next = run.indexOf(step);
      // MUTATION: told_through written before the page is judged, or the peek before the share is read.
      expect(next).toBeGreaterThan(at);
      at = next;
    }
  });

  it("every failure before the page is read keeps the placeholder; nothing is hidden", () => {
    for (const failing of ["loadShare", "toldThrough", "fetch"]) {
      const at = run.indexOf(`steps.${failing}`);
      expect(run.slice(at, run.indexOf("}", at + 80) + 80)).toMatch(/keepPlaceholder\(reason:/);
    }
    // A share that does not exist is a reason, not "nothing to tell".
    expect(run).toContain('"no peek share written for this account"');
    // The wake names no account; a tag that maps to none is a reason too.
    expect(run).toContain('"the wake\'s tag names no account on this phone"');
    // The directory failing while something is to be told: the placeholder and NOT marked told.
    const directoryFailure = run.slice(
      run.indexOf("steps.loadDirectory"),
      run.indexOf("decision = DepositTeller.decide"),
    );
    expect(directoryFailure).toMatch(
      /return \.keepPlaceholder\(reason: "the directory cannot be read/,
    );
  });

  it("a refused deposit is skipped and counted, never fatal; a failed told_through write is said and the push goes on", () => {
    expect(run).toMatch(/catch \{\s*counts\.refused \+= 1\s*\}/);
    expect(run).toMatch(/onNote\("told_through was not written: \\\(why\(error\)\)"\)/);
  });

  it("logs a fixed reason per case, never an error's own description (its path holds the account id)", () => {
    // MUTATION: `\(error)` in a reason — an unreadable file's description names the account.
    expect(telling).not.toMatch(/reason: "[^"\n]*\\\(error\)/);
    expect(telling).not.toMatch(/onNote\("[^"\n]*\\\(error\)/);
    const why = body(telling, "static func why(", "\n    }\n}");
    expect(why).not.toMatch(/localizedDescription|\\\(error\)/);
  });

  it("only reads: no acknowledgement, no ratchet, no write of a message, no text of a message", () => {
    for (const src of [telling, teller, peek, share, core].map(code)) {
      expect(src).not.toMatch(/mailbox\.ack|mailbox-ack|ackThrough|ratchet|ratchet_state/i);
    }
    // The decision's words are its own; it never reads a deposit's body.
    expect(code(teller)).not.toMatch(/\.body\b|plaintext|decrypt/i);
    expect(core).toContain("senderUserId");
    // The group the peek read is mapped, and nothing else of the body.
    expect(core).toContain("groupId: outer.groupId");
    expect(core).not.toMatch(/outer\.(body|plaintext)/);
  });
});

describe("the extension's service", () => {
  it("a deposit wake goes to the peek; every other type goes the old way", () => {
    const didReceive = body(service, "override func didReceive(");
    const depositAt = didReceive.indexOf("Self.wakeType(content.userInfo) == Self.depositType");
    // Every other type is composed by `composeServerWake` (after its position is read).
    const otherAt = didReceive.indexOf("composeServerWake(content)");
    expect(depositAt).toBeGreaterThan(-1);
    expect(depositAt).toBeLessThan(otherAt);
    expect(service).toContain('static let depositType = "deposit"');
    // The handler is called once, when the peek ends: `deliver()` after the Task's work.
    expect(didReceive).toMatch(
      /Task \{ \[self\] in\s*await tellDeposit\(for: content\)\s*deliver\(\)\s*\}\s*return/,
    );
  });

  it("the system running out of time delivers the push as it arrived", () => {
    expect(service).toMatch(/self\.bestAttempt = request\.content/);
    expect(service).toMatch(/override func serviceExtensionTimeWillExpire\(\) \{[^}]*deliver\(\)/);
  });

  it("a page with nothing to tell is an EMPTY content: one code path, no entitlement check", () => {
    const tell = body(service, "private func tellDeposit(");
    expect(tell).toMatch(
      /case \.nothing\(let counts\):\s*setBestAttempt\(UNMutableNotificationContent\(\)\)/,
    );
    // MUTATION: a branch on whether the filtering entitlement is held (a "phase" in the code).
    expect(code(service)).not.toMatch(/filtering|entitlement/i);
  });

  it("a page that tells nothing says why, by a fixed reason from the counts", () => {
    const tell = body(service, "private func tellDeposit(");
    const nothing = tell.slice(tell.indexOf("case .nothing"), tell.indexOf("case .compose"));
    // MUTATION: the reason dropped from the line — a locked iPhone with no alert logs only counts.
    expect(nothing).toMatch(/let reason = DepositTelling\.nothingReason\(counts\)/);
    expect(nothing).toMatch(
      /log\.notice\("deposit: nothing to tell \(\\\(reason, privacy: \.public\)\)/,
    );
    const why = body(telling, "static func nothingReason(");
    for (const text of [
      "empty page",
      "every deposit refused by the core's peek",
      "no deposit had anything to tell",
      "the directory quieted what was told",
    ]) {
      expect(why).toContain(text);
    }
  });

  it("the tap's conversation is carried only for a composed notification that is about one", () => {
    const tell = body(service, "private func tellDeposit(");
    const compose = tell.slice(tell.indexOf("case .compose"));
    expect(compose).toMatch(
      /if let conversationId \{[\s\S]*carried\["conversationId"\] = conversationId[\s\S]*content\.userInfo = userInfo/,
    );
    // Nothing else assigns userInfo in the extension but the position read, which
    // merges the ids it read at a server wake's position, and only when it found them, and the
    // catch-up's own requests (new contents, each carrying the wake it would have been).
    expect(service.match(/\.userInfo\s*=[^=]/g)).toHaveLength(3);
    const merge = body(service, "private func merge(");
    expect(merge).toMatch(/case \.found\(let keys\):[\s\S]*content\.userInfo = userInfo/);
    const post = body(service, "private func post(");
    expect(post).toContain("content.userInfo = [Self.wakeKey: shown.wake]");
    expect(post).toContain("let content = UNMutableNotificationContent()");
    // It rides the same key the app reads the wake from.
    expect(compose).toContain("userInfo[Self.wakeKey] = carried");
  });

  it("a notification of requests or invitations carries its kind for the tap", () => {
    const tell = body(service, "private func tellDeposit(");
    const compose = tell.slice(tell.indexOf("case .compose"));
    // MUTATION: the kind written only beside a conversation — an invitation names none, and its
    // tap lands on the chats list.
    expect(compose).toMatch(/if conversationId != nil \|\| told != nil \{/);
    expect(compose).toContain('if let told { carried["told"] = told.rawValue }');
    // The values the app reads (`depositTapHintRoute`).
    expect(teller).toMatch(/enum Told: String, Equatable \{\s*case request\s*case invitation\s*\}/);
    expect(read("src", "infrastructure", "delivery", "depositTap.ts")).toMatch(
      /toldHint === "request"[\s\S]*toldHint === "invitation"/,
    );
  });

  it("logs only reasons and counts", () => {
    const logs = [...service.matchAll(/log\.\w+\("([^"\n]*)"/g)].map(m => m[1]);
    const deposit = logs.filter(l => l.startsWith("deposit:"));
    expect(deposit.length).toBeGreaterThanOrEqual(3);
    for (const line of deposit) {
      for (const i of line.matchAll(/\\\(([^)]*)\)/g)) {
        expect(i[1]).toMatch(/^(reason, privacy: \.public|Self\.said\(counts)$/);
      }
    }
    const said = body(service, "private static func said(");
    expect(said).toContain("deposits=");
    expect(said).not.toMatch(/userId|sender|name/i);
  });
});

describe("the decision's words", () => {
  it("are the extension's own; a request and an invitation use the table the Android composer follows", () => {
    expect(teller).toContain('WakeComposer.table.rules["message_request"]');
    expect(teller).toContain('WakeComposer.table.rules["group_invitation"]');
    expect(teller).toContain('static let bodyNewMessage = "New message"');
    expect(teller).toContain('static let acceptedSuffix = " accepted your request"');
    expect(teller).toContain('static let pinnedSuffix = " pinned a message"');
    expect(teller).toContain('static let mentionedSuffix = " mentioned you"');
  });

  it("the tell values are DEPOSIT_TELL's", () => {
    const ts = read("src", "data", "crypto", "v2", "deposit.ts");
    for (const [name, value] of [
      ["NOTHING", 0],
      ["MESSAGE", 1],
      ["REQUEST", 2],
      ["ACCEPT", 3],
      ["PIN", 4],
      ["MENTION", 5],
      ["INVITATION", 6],
    ] as const) {
      expect(ts).toMatch(new RegExp(`${name}: 0x0${value}`));
      expect(teller).toMatch(new RegExp(`case ${name.toLowerCase()} = 0x0${value}`));
    }
  });

  it("a group the directory knows is judged as its own conversation, before the sender's DM", () => {
    // The judgement lives in `toldItems` (shared by `decide` and the badge count).
    const decide = body(teller, "private static func toldItems(");
    const groupAt = decide.indexOf("groupOf(deposit.groupId, directory: directory)");
    const contactAt = decide.indexOf("directory.contact(deposit.senderUserId)");
    // MUTATION: the contact looked up first — a group message takes its sender's DM mute and chat.
    expect(groupAt).toBeGreaterThan(-1);
    expect(groupAt).toBeLessThan(contactAt);
    const groupBranch = decide.slice(groupAt, decide.indexOf("if !deposit.groupId.isEmpty"));
    // Its own mute, message and pin only; a mention is never silenced; a tap opens the group.
    expect(groupBranch).toMatch(
      /case \.message, \.pin:\s*(\/\/[^\n]*\s*)*if known\.group\.isMuted\(at: now\) \{ continue \}/,
    );
    expect(groupBranch).not.toMatch(/case \.mention/);
    expect(groupBranch).toContain("conversationId: known.id");
    expect(code(groupBranch)).not.toContain("contact");
  });

  it("a group the directory does NOT know is told without a conversation, never as the sender's DM", () => {
    const decide = body(teller, "private static func toldItems(");
    const unknownAt = decide.indexOf("if !deposit.groupId.isEmpty {");
    const contactAt = decide.indexOf("let contact = directory.contact(deposit.senderUserId)");
    // MUTATION: the unknown group falls through to the contact — its tap opens the sender's DM and
    // the DM's mute silences it (the behavioural cases are in tests/fixtures/deposit-tell-cases.json).
    expect(unknownAt).toBeGreaterThan(-1);
    expect(unknownAt).toBeLessThan(contactAt);
    const unknown = decide.slice(unknownAt, contactAt);
    expect(unknown).toMatch(
      /conversationId: nil, groupName: nil,\s*unknownGroup: true\)\)\s*continue/,
    );
    expect(code(unknown)).not.toMatch(/contact|isMuted/);
    // Not titled by its sender, alone or several.
    expect(teller).toContain(
      "if item.unknownGroup { return .compose(title: titleApp, body: bodyNewMessage, conversationId: nil) }",
    );
    expect(teller).toContain("items.contains(where: { $0.groupName != nil || $0.unknownGroup })");
  });

  it("a group's words: its name as the title, the sender before the usual text, the count for one group", () => {
    expect(teller).toContain('static let messageFromSuffix = ": New message"');
    expect(teller).toMatch(
      /title: group, body: who\.map \{ \$0 \+ messageFromSuffix \} \?\? bodyNewMessage/,
    );
    const several = body(teller, "private static func several(");
    expect(several).toMatch(/conversations\.count == 1, let group = items\[0\]\.groupName/);
    // Two groups, or a group beside anything else, is the app's.
    expect(several).toMatch(
      /items\.contains\(where: \{ \$0\.groupName != nil \|\| \$0\.unknownGroup \}\)/,
    );
  });

  it("the premise is stated as it is: a group is named in the clear and read with no key", () => {
    // MUTATION: the old header back — "its group is not named there".
    expect(teller).not.toMatch(/its group is not named there/);
    expect(teller).toMatch(/group_id/);
    expect(teller).toMatch(/no group key, no ratchet/);
  });

  it("a mute is judged against the extension's clock; a mention is never silenced", () => {
    expect(teller).toContain("contact?.isMuted(at: now) == true");
    expect(teller).toMatch(/case \.message, \.pin:/);
    expect(teller).not.toMatch(/case \.mention[^:]*:\s*\n\s*if contact/);
  });
});

describe("the peek request", () => {
  it("signs the server's bytes, within a deadline, over HTTPS, with no cookie and no cache", () => {
    expect(peek).toContain('static let label = "anchat-mailbox-peek-v1"');
    expect(peek).toContain("static let defaultDeadline: TimeInterval = 8");
    expect(peek).toMatch(/\[label, mailboxId, String\(afterSeq\), String\(atMin\)\]/);
    expect(peek).toContain("Curve25519.Signing.PrivateKey(rawRepresentation: seed)");
    expect(peek).toContain("URLSessionConfiguration.ephemeral");
    expect(peek).toContain("httpCookieStorage = nil");
    expect(share).toContain('url.scheme == "https"');
    // The label is the server's and the app's.
    expect(read("serverless", "oramahost", "mailboxpeek.go")).toContain(
      'LabelMailboxPeek = "anchat-mailbox-peek-v1"',
    );
    expect(read("src", "data", "crypto", "v2", "mailboxPeek.ts")).toContain(
      '"anchat-mailbox-peek-v1"',
    );
  });
});

describe("the Rust core's binding is touched in ONE file", () => {
  it("only CoreDepositPeek.swift names depositPeek, DeliveryRingKey and the core's fields", () => {
    for (const [name, src] of Object.entries({ service, telling, teller, peek, share })) {
      expect({ name, hit: /depositPeek\(|DeliveryRingKey/.test(code(src)) }).toEqual({
        name,
        hit: false,
      });
    }
    expect(core).toContain("depositPeek(deposit: deposit, mailboxId: mailboxId, ring: keys)");
    expect(core).toContain(
      "DeliveryRingKey(keyId: $0.keyId, x25519Secret: $0.x25519Secret, mlkemSeed: $0.mlkemSeed)",
    );
  });
});

describe("the plugin names the extension's files and the core's artifacts in one place", () => {
  it("copies every extension file and compiles the shared store in place", () => {
    for (const f of [
      "DepositTeller",
      "DepositTelling",
      "MailboxPeek",
      "PeekShare",
      "CoreDepositPeek",
    ]) {
      expect(plugin).toContain(`"${f}.swift"`);
    }
    expect(plugin).toContain('"PeekShareStore.swift"');
  });

  it("CRYPTO_CORE_LINK holds the three paths; a prebuild refuses while one is missing", () => {
    expect(plugin).toMatch(
      /const CRYPTO_CORE_LINK = \{\s*xcframework:[^}]*swiftBinding:[^}]*headers:[^}]*\};/,
    );
    expect(plugin).toContain("coreLink: CRYPTO_CORE_LINK");
    expect(plugin).toMatch(/CRYPTO_CORE_LINK\.\$\{key\} does not exist/);
  });
});

describe("the format file documents what the Swift and the TS agree on", () => {
  it("the keychain service, the folder and the keys of the share", () => {
    expect(store).toContain('keychainService = "io.anchat.notify.peek.v1"');
    expect(store).toContain('directoryName = "notify-peek"');
    for (const token of [
      "io.anchat.notify.peek.v1",
      // One share and one directory, named for no account (the account inside the seal).
      "account.told",
      "account.badge",
      "account.feed",
      "anchat-notify-peek-v2",
      "notify-directory/account.bin",
      "anchat-notify-directory-v2",
      "anchat_notify_directory_v1_.account",
      "feed-told",
      "peekSeed",
      "mlkemSeed",
      "mailboxId",
      "peekUrl",
      "contacts",
      "groups",
      "mutedUntil",
      "AfterFirstUnlockThisDeviceOnly",
    ]) {
      expect(format).toContain(token);
    }
  });
});

describe("the app side is wired as the directory is", () => {
  it("built for an iOS account only, with the one ring reader and the peek key", () => {
    expect(composition).toMatch(
      /const peekShare =\s*opts\.currentUserId && Platform\.OS === "ios"\s*\? new PeekShareWriter\(/,
    );
    expect(composition).toContain("readRing: readDeliveryKeys");
    expect(composition).toContain("deliveryKeys: readDeliveryKeys");
    expect(composition).toContain(
      "peekPublicKey: async () => (await peekKeeper.ensure()).publicKeyB64",
    );
    expect(composition).toContain("peekSeed: async () => (await peekKeeper.ensure()).seed");
  });

  it("started when the account goes live, stopped with it, and before the erase when the device is removed", () => {
    const live = composition.slice(composition.indexOf("const goLive = "));
    expect(live).toContain("peekShare?.start()");
    const undo = composition.slice(
      composition.indexOf("const undoLive = "),
      composition.indexOf("const goLive = "),
    );
    expect(undo).toContain("peekShare?.stop()");
    const stop = composition.slice(composition.indexOf('"notification directory": async () => {'));
    const bodyText = stop.slice(0, stop.indexOf("},\n      },"));
    expect(bodyText.indexOf("await peekShare?.stop()")).toBeGreaterThan(-1);
    expect(bodyText.indexOf("eraseNotificationDirectory(opts.currentUserId)")).toBeGreaterThan(
      bodyText.indexOf("await peekShare?.stop()"),
    );
  });

  it("the native erase of an account takes the share with the directory", () => {
    const mod = read("modules", "anchat-notify", "ios", "AnchatNotifyModule.swift");
    expect(mod).toMatch(
      /AsyncFunction\("erase"\)[\s\S]*PeekShareStore\.erase\(accountId: accountId\)/,
    );
    expect(mod).toMatch(/AsyncFunction\("eraseAll"\)[\s\S]*PeekShareStore\.eraseAll\(\)/);
  });
});
