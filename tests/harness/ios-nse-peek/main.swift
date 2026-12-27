import CryptoKit
import Foundation

// Runs the extension's pure parts against the shared vectors and fixtures (see run.sh).
// Every check prints on failure and the process exits non-zero at the end.

var failures = 0
var checks = 0
func check(_ condition: Bool, _ what: @autoclosure () -> String) {
    checks += 1
    if !condition {
        failures += 1
        print("FAIL: \(what())")
    }
}
func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
func unhex(_ text: String) -> Data {
    var data = Data()
    var index = text.startIndex
    while index < text.endIndex {
        let next = text.index(index, offsetBy: 2)
        data.append(UInt8(text[index..<next], radix: 16)!)
        index = next
    }
    return data
}
func json(_ path: String) -> [String: Any] {
    try! JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as! [String: Any]
}

let root = CommandLine.arguments[1]

// The small records are sealed with the directory's key: here a key of the harness's own, so the
// lock, the seal and the carry-over of an old file run without a keychain.
let recordKey = SymmetricKey(size: .bits256)
let keyOf: PeekShareStore.KeySource = { _ in recordKey }
let acct = "acct"

// MARK: - A. The peek signature against the shared vector

let vectors = json("\(root)/tests/vectors/mailbox-peek.json")["cases"] as! [[String: Any]]
for vector in vectors {
    let name = vector["name"] as! String
    let seed = unhex(vector["seed_hex"] as! String)
    let mailbox = vector["mailbox_id"] as! String
    let after = (vector["after_seq"] as! NSNumber).int64Value
    let atMin = (vector["at_min"] as! NSNumber).int64Value
    let bytes = MailboxPeek.canonicalBytes(mailboxId: mailbox, afterSeq: after, atMin: atMin)
    check(hex(bytes) == (vector["signed_bytes_hex"] as! String), "\(name): the signed bytes")
    let key = try! Curve25519.Signing.PrivateKey(rawRepresentation: seed)
    let pub = Data(base64Encoded: vector["peek_pub_b64"] as! String)!
    check(key.publicKey.rawRepresentation == pub, "\(name): the seed's public key")
    let verifier = try! Curve25519.Signing.PublicKey(rawRepresentation: pub)
    let goSignature = Data(base64Encoded: vector["sig_b64"] as! String)!
    check(verifier.isValidSignature(goSignature, for: bytes), "\(name): the Go reference signature verifies here")
    // CryptoKit's signature is not deterministic: ours is judged by verifying it.
    let ours = try! MailboxPeek.signature(seed: seed, mailboxId: mailbox, afterSeq: after, atMin: atMin)
    check(verifier.isValidSignature(ours, for: bytes), "\(name): our signature verifies")
    check(!verifier.isValidSignature(ours, for: MailboxPeek.canonicalBytes(mailboxId: mailbox, afterSeq: after + 1, atMin: atMin)),
        "\(name): a signature serves one position only")
    let body = try! MailboxPeek.body(seed: seed, mailboxId: mailbox, afterSeq: after, atMin: atMin)
    let parsed = try! JSONSerialization.jsonObject(with: body) as! [String: Any]
    check(Set(parsed.keys) == ["mailbox_id", "after_seq", "at_min", "sig"], "\(name): the request's fields")
    check((parsed["after_seq"] as! NSNumber).int64Value == after && (parsed["at_min"] as! NSNumber).int64Value == atMin, "\(name): the numbers")
    check(Data(base64Encoded: parsed["sig"] as! String)?.count == 64, "\(name): the signature is 64 bytes of base64")
}
check(MailboxPeek.minute(of: Date(timeIntervalSince1970: 29_400_000 * 60 + 59)) == 29_400_000, "the minute rounds down")

// MARK: - B. The decision over a page

let fixture = json("\(root)/tests/fixtures/deposit-tell-cases.json")
let formatter = ISO8601DateFormatter()
let now = formatter.date(from: fixture["now"] as! String)!
let directoryText = String(
    data: try! JSONSerialization.data(withJSONObject: fixture["directory"] as! [String: Any]), encoding: .utf8)!
let directory = try! NotificationDirectory.parse(directoryText)
for testCase in fixture["cases"] as! [[String: Any]] {
    let name = testCase["name"] as! String
    let peeked = (testCase["deposits"] as! [[Any]]).map {
        DepositTeller.Peeked(
            tell: UInt8(truncating: $0[1] as! NSNumber), senderUserId: $0[0] as! String,
            groupId: $0.count > 2 ? $0[2] as! String : "")
    }
    let decision = DepositTeller.decide(peeked, directory: directory, now: now)
    let expect = testCase["expect"] as! [String: Any]
    if expect["nothing"] as? Bool == true {
        check(decision == .nothing, "\(name): nothing, got \(decision)")
    } else {
        let want = DepositTeller.Decision.compose(
            title: expect["title"] as! String, body: expect["body"] as! String,
            conversationId: expect["conversationId"] as? String,
            roomConversationId: expect["roomConversationId"] as? String,
            told: (expect["told"] as? String).map { DepositTeller.Told(rawValue: $0)! })
        check(decision == want, "\(name): \(want), got \(decision)")
    }
}
// The directory's `groups`: optional, and one that is present and malformed is an error.
do {
    func parses(_ groups: String?) -> NotificationDirectory? {
        let tail = groups.map { ",\"groups\":\($0)" } ?? ""
        return try? NotificationDirectory.parse("{\"v\":1\(tail)}")
    }
    check(parses(nil)?.group("g") == nil, "a file with no groups knows none")
    check(parses("{\"g\":{\"name\":\"Club\",\"muted\":false}}")?.group("g")?.name == "Club", "a group parses")
    check(parses("{\"\":{\"name\":\"Club\",\"muted\":false}}")?.group("") == nil, "an empty id is no group, whatever the file holds")
    check(parses("[]") == nil, "groups that is not an object is refused")
    check(parses("{\"g\":{\"muted\":false}}") == nil, "a group with no name is refused")
    check(parses("{\"g\":{\"name\":\"\",\"muted\":false}}") == nil, "a group with an empty name is refused")
    check(parses("{\"g\":{\"name\":\"Club\"}}") == nil, "a group with no muted is refused")
    check(parses("{\"g\":{\"name\":\"Club\",\"muted\":true,\"mutedUntil\":\"soon\"}}") == nil, "a group's mutedUntil that is no time is refused")
}
check(!DepositTeller.needsDirectory([.init(tell: 0, senderUserId: "a")]), "controls alone need no directory")
check(DepositTeller.needsDirectory([.init(tell: 1, senderUserId: "a")]), "a message needs the directory")
check(DepositTeller.decide([.init(tell: 0x77, senderUserId: "ann")], directory: directory, now: now) == .nothing,
    "a tell this build does not know tells nothing")

// MARK: - C. The orchestration, step by step

let mailbox = String(repeating: "b", count: 32)
let share = PeekShare(
    mailboxId: mailbox, peekUrl: URL(string: "https://gateway.example/v1/invoke/ns/mailbox-peek")!,
    peekSeed: Data(repeating: 7, count: 32),
    ring: [PeekShare.RingKey(keyId: Data(repeating: 1, count: 4), x25519Secret: Data(repeating: 2, count: 32), mlkemSeed: Data(repeating: 3, count: 64))])

struct Sandbox {
    var told: Int64 = 0
    var advanced: [Int64] = []
    var page = MailboxPeek.Page(deposits: [], more: false)
    var tellBySeq: [Int64: (UInt8, String)] = [:]
    var fetched: [Int64] = []
    var shareResult: Result<PeekShare?, Error> = .success(share)
    var fetchError: Error?
    var directoryError: Error?
    var advanceError: Error?
    var counterError: Error?
    var notes: [String] = []
}
/// The directory the sandbox's steps hand out, and the real counter file the badge steps write.
var activeDirectory = directory
let counterFile = FileManager.default.temporaryDirectory.appendingPathComponent("badge-\(UUID().uuidString).json")
defer { try? FileManager.default.removeItem(at: counterFile) }
struct Boom: Error {}

func run(_ box: inout Sandbox, recipient: String? = "acct") -> DepositTelling.Outcome {
    // The steps close over a copy: a class-free way to collect what they saw.
    final class Collected { var fetched: [Int64] = []; var advanced: [Int64] = [] }
    let seen = Collected()
    let snapshot = box
    let steps = DepositTelling.Steps(
        loadShare: { _ in try snapshot.shareResult.get() },
        toldThrough: { _, _ in snapshot.told },
        fetch: { _, after, _ in
            seen.fetched.append(after)
            if let error = snapshot.fetchError { throw error }
            return snapshot.page
        },
        peekDeposit: { blob, _, _ in
            let seq = Int64(blob[0])
            guard let (tell, sender) = snapshot.tellBySeq[seq] else { throw Boom() }
            return DepositTeller.Peeked(tell: tell, senderUserId: sender)
        },
        loadDirectory: { _ in
            if let error = snapshot.directoryError { throw error }
            return activeDirectory
        },
        advanceToldThrough: { _, _, seq in
            if let error = snapshot.advanceError { throw error }
            seen.advanced.append(seq)
        },
        addToldSinceBase: { _, baseAt, adding in
            if let error = snapshot.counterError { throw error }
            return try PeekShareStore.addToldSinceBase(
                at: counterFile, key: keyOf, account: acct, retired: nil, baseAt: baseAt, adding: adding)
        },
        now: { now })
    var notes: [String] = []
    let semaphore = DispatchSemaphore(value: 0)
    var outcome: DepositTelling.Outcome = .keepPlaceholder(reason: "unset")
    Task {
        outcome = await DepositTelling.run(accountId: recipient, steps: steps, onNote: { notes.append($0) })
        semaphore.signal()
    }
    semaphore.wait()
    box.fetched = seen.fetched
    box.advanced = seen.advanced
    box.notes = notes
    return outcome
}
func deposit(_ seq: Int64) -> MailboxPeek.Deposit { MailboxPeek.Deposit(seq: seq, blob: Data([UInt8(seq)])) }
func isKeep(_ outcome: DepositTelling.Outcome) -> Bool {
    if case .keepPlaceholder = outcome { return true }
    return false
}

do {
    var box = Sandbox()
    check(isKeep(run(&box, recipient: nil)), "a wake with no recipient keeps the placeholder")
    check(isKeep(run(&box, recipient: "")), "a wake with an empty recipient keeps the placeholder")

    box = Sandbox(); box.shareResult = .success(nil)
    check(isKeep(run(&box)) && box.fetched.isEmpty, "no share written: the placeholder, nothing fetched")

    box = Sandbox(); box.shareResult = .failure(Boom())
    check(isKeep(run(&box)) && box.fetched.isEmpty, "a locked phone (share unreadable): the placeholder, nothing fetched")

    box = Sandbox(); box.fetchError = MailboxPeek.PeekError.refused(code: "AUTH_FORBIDDEN")
    check(isKeep(run(&box)) && box.advanced.isEmpty, "the server refused the peek: the placeholder, told_through untouched")

    box = Sandbox(); box.fetchError = MailboxPeek.PeekError.transport("URLError -1001")
    check(isKeep(run(&box)), "a timeout: the placeholder")

    // The peek reads after told_through.
    box = Sandbox(); box.told = 41
    _ = run(&box)
    check(box.fetched == [41], "the peek asks after told_through")

    // A page of controls and a muted sender: nothing, and told_through moves to the page's end.
    box = Sandbox(); box.told = 4
    box.page = .init(deposits: [deposit(5), deposit(6), deposit(7)], more: false)
    box.tellBySeq = [5: (0, "ann"), 6: (1, "bob"), 7: (0, "zed")]
    var outcome = run(&box)
    check(outcome == .nothing(.init(deposits: 3, refused: 0, told: 1, more: false)), "controls and a muted sender: nothing, \(outcome)")
    check(box.advanced == [7], "told_through moves to the last position of the page")

    // An empty page (the app already pulled and acknowledged): nothing, and no write.
    box = Sandbox()
    outcome = run(&box)
    check(outcome == .nothing(.init()), "an empty page: nothing")
    check(box.advanced.isEmpty, "an empty page writes no told_through")

    // A refusal is skipped and counted; the rest is told.
    box = Sandbox()
    box.page = .init(deposits: [deposit(1), deposit(2)], more: true)
    box.tellBySeq = [2: (1, "ann")]
    outcome = run(&box)
    check(outcome == .compose(title: "Ann", body: "New message", conversationId: "dm-ann",
        counts: .init(deposits: 2, refused: 1, told: 1, more: true)), "a refused deposit is skipped and counted: \(outcome)")
    check(box.advanced == [2], "told_through includes a refused position")

    // Every deposit refused: nothing to tell, said as counts.
    box = Sandbox()
    box.page = .init(deposits: [deposit(1)], more: false)
    outcome = run(&box)
    check(outcome == .nothing(.init(deposits: 1, refused: 1, told: 0, more: false)), "every deposit refused: \(outcome)")

    // The directory unreadable while something is to be told: the placeholder, and nothing is marked told.
    box = Sandbox(); box.directoryError = Boom()
    box.page = .init(deposits: [deposit(1)], more: false)
    box.tellBySeq = [1: (1, "ann")]
    outcome = run(&box)
    check(isKeep(outcome) && box.advanced.isEmpty, "directory unreadable: the placeholder, not marked told")

    // The directory is not read for a page of controls: nothing is told without it.
    box = Sandbox(); box.directoryError = Boom()
    box.page = .init(deposits: [deposit(1)], more: false)
    box.tellBySeq = [1: (0, "ann")]
    outcome = run(&box)
    check(outcome == .nothing(.init(deposits: 1, refused: 0, told: 0, more: false)), "controls need no directory: \(outcome)")

    // A told_through that cannot be written is said and does not stop the push.
    box = Sandbox(); box.advanceError = Boom()
    box.page = .init(deposits: [deposit(1)], more: false)
    box.tellBySeq = [1: (1, "ann")]
    outcome = run(&box)
    if case .compose = outcome { check(true, "") } else { check(false, "a failed told_through write still tells: \(outcome)") }
    check(box.notes.count == 1, "the failed write is said")

    // The decision's tap kind reaches the outcome the service writes into the tap data.
    box = Sandbox()
    box.page = .init(deposits: [deposit(1)], more: false)
    box.tellBySeq = [1: (6, "gus")]
    outcome = run(&box)
    if case .compose(_, _, let conversationId, _, _, _, let told) = outcome {
        // MUTATION: `told` not carried through `DepositTelling` — an invitation's tap lands on the chats list.
        check(conversationId == nil && told == .invitation, "an invitation's outcome says so: \(outcome)")
    } else { check(false, "an invitation is told: \(outcome)") }
}

// MARK: - C2. The badge (the push carries none: the extension composes base + what it told since)

func directoryWithBadge(count: Int, at: Int64) -> NotificationDirectory {
    var object = fixture["directory"] as! [String: Any]
    object["badgeBase"] = ["count": count, "at": at]
    return try! NotificationDirectory.parse(
        String(data: try! JSONSerialization.data(withJSONObject: object), encoding: .utf8)!)
}
func badgeOf(_ outcome: DepositTelling.Outcome) -> Int?? {
    if case .compose(_, _, _, _, let badge, _, _) = outcome { return .some(badge) }
    return nil
}
func page(_ box: inout Sandbox, _ tells: [(UInt8, String)]) {
    box.page = .init(deposits: tells.indices.map { deposit(Int64($0 + 1)) }, more: false)
    box.tellBySeq = Dictionary(uniqueKeysWithValues: tells.enumerated().map { (Int64($0.offset + 1), $0.element) })
}
do {
    try? FileManager.default.removeItem(at: counterFile)

    // No base in the directory (a file from before, or a build that never sets one): the badge stays
    // as the push arrived, and no counter is written.
    var box = Sandbox(); page(&box, [(1, "ann")])
    activeDirectory = directory
    check(badgeOf(run(&box)) == .some(nil), "no base: no badge is composed")
    check(!FileManager.default.fileExists(atPath: counterFile.path), "no base: no counter is written")

    // One told message adds one to the base.
    activeDirectory = directoryWithBadge(count: 5, at: 1000)
    box = Sandbox(); page(&box, [(1, "ann")])
    check(badgeOf(run(&box)) == .some(6), "a told message: base 5 + 1")
    // The next push adds to what was told since the same base.
    box = Sandbox(); page(&box, [(1, "ann")])
    check(badgeOf(run(&box)) == .some(7), "a second push on the same base accumulates: 7")

    // Several items in one push add their count: three messages, a request, an invitation.
    box = Sandbox(); page(&box, [(1, "ann"), (1, "ann"), (1, "ann")])
    check(badgeOf(run(&box)) == .some(10), "three messages in one push add three: 10")
    box = Sandbox(); page(&box, [(2, "mia2"), (6, "ann"), (5, "ann")])
    check(badgeOf(run(&box)) == .some(13), "a request, an invitation and a mention add three: 13")

    // A quiet deposit tells nothing and touches neither the badge nor the counter.
    box = Sandbox(); page(&box, [(1, "bob"), (0, "ann")])
    let quiet = run(&box)
    check(quiet == .nothing(.init(deposits: 2, refused: 0, told: 1, more: false)), "a muted sender and a control: nothing, \(quiet)")
    box = Sandbox(); page(&box, [(1, "ann")])
    check(badgeOf(run(&box)) == .some(14), "the quiet push added nothing: the next is 14")

    // A quiet deposit beside a told one adds nothing to the count: Bob's DM is muted.
    box = Sandbox(); page(&box, [(1, "ann"), (1, "bob"), (0, "ann")])
    check(badgeOf(run(&box)) == .some(15), "a muted sender and a control beside a message: only the message, 15")
    box = Sandbox(); page(&box, [(1, "ann")])
    check(badgeOf(run(&box)) == .some(16), "and nothing leaked into the count: 16")

    // A pin and an accepted request are told but add nothing: the badge is the current value.
    box = Sandbox(); page(&box, [(4, "ann")])
    check(badgeOf(run(&box)) == .some(16), "a pin adds nothing: 16")
    box = Sandbox(); page(&box, [(3, "ann")])
    check(badgeOf(run(&box)) == .some(16), "an accepted request adds nothing: 16")
    // A pin beside a message counts the message only.
    box = Sandbox(); page(&box, [(4, "ann"), (1, "ann")])
    check(badgeOf(run(&box)) == .some(17), "a pin beside a message: the message only, 17")

    // A newer base (the app set the badge since) starts the count over.
    activeDirectory = directoryWithBadge(count: 2, at: 2000)
    box = Sandbox(); page(&box, [(1, "ann")])
    check(badgeOf(run(&box)) == .some(3), "a new base resets: 2 + 1")
    box = Sandbox(); page(&box, [(1, "ann")])
    check(badgeOf(run(&box)) == .some(4), "and accumulates on the new base: 4")
    // The app setting the SAME number again is still a new base (its time differs).
    activeDirectory = directoryWithBadge(count: 2, at: 2500)
    box = Sandbox(); page(&box, [(1, "ann")])
    check(badgeOf(run(&box)) == .some(3), "the same count written later is a new base too: 3")

    // A counter that cannot be written is said, leaves the badge as it arrived, and still tells.
    box = Sandbox(); page(&box, [(1, "ann")]); box.counterError = Boom()
    let failed = run(&box)
    check(badgeOf(failed) == .some(nil), "a failed counter write composes no badge")
    check(box.notes.count == 1, "and says so")
    if case .compose = failed { check(true, "") } else { check(false, "a failed counter write still tells: \(failed)") }
    activeDirectory = directory
    try? FileManager.default.removeItem(at: counterFile)
}
// The directory's `badgeBase`: optional; present and malformed is an error, never "no base".
do {
    func base(_ raw: String?) -> NotificationDirectory? {
        let tail = raw.map { ",\"badgeBase\":\($0)" } ?? ""
        return try? NotificationDirectory.parse("{\"v\":1\(tail)}")
    }
    check(base(nil)?.badgeBase == nil, "a file with no badgeBase has none")
    check(base("{\"count\":4,\"at\":1763035200000}")?.badgeBase == .init(count: 4, at: 1_763_035_200_000), "a badgeBase parses")
    check(base("{\"count\":0,\"at\":1}")?.badgeBase == .init(count: 0, at: 1), "a zero count is a base")
    check(base("[]") == nil, "a badgeBase that is no object is refused")
    check(base("{\"count\":4}") == nil, "a badgeBase with no time is refused")
    check(base("{\"at\":4}") == nil, "a badgeBase with no count is refused")
    check(base("{\"count\":-1,\"at\":4}") == nil, "a negative count is refused")
}
// The counter file itself: a new base starts over, the same base accumulates, writers do not lose counts.
do {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("badge-file-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: file) }
    check((try? PeekShareStore.addToldSinceBase(at: file, key: keyOf, account: acct, retired: nil, baseAt: 10, adding: 2)) == 2, "the first add")
    check((try? PeekShareStore.addToldSinceBase(at: file, key: keyOf, account: acct, retired: nil, baseAt: 10, adding: 0)) == 2, "adding none reads the count")
    check((try? PeekShareStore.addToldSinceBase(at: file, key: keyOf, account: acct, retired: nil, baseAt: 10, adding: 3)) == 5, "the same base accumulates")
    check((try? PeekShareStore.addToldSinceBase(at: file, key: keyOf, account: acct, retired: nil, baseAt: 11, adding: 1)) == 1, "another base starts over")
    check((try? PeekShareStore.addToldSinceBase(at: file, key: keyOf, account: acct, retired: nil, baseAt: 10, adding: 1)) == 1, "a count of an older base is not carried into another")
    check((try? PeekShareStore.addToldSinceBase(at: file, key: keyOf, account: acct, retired: nil, baseAt: 10, adding: -1)) == nil, "a negative add is refused")
    // A record that opens and is not a count is an error, never a fresh count.
    try! PeekShareStore.seal(PeekShareStore.FeedRecord(seq: 3), key: recordKey, account: acct).write(to: file)
    let malformed = file.deletingLastPathComponent().appendingPathComponent("badge-malformed-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: malformed) }
    var fields = PeekShareStore.FeedRecord(seq: 3).fields
    fields["account"] = acct
    let wrongShape = try! AES.GCM.seal(
        try! JSONSerialization.data(withJSONObject: fields), using: recordKey,
        authenticating: PeekShareStore.additionalData(.badge))
    try! (Data([2]) + wrongShape.combined!).write(to: malformed)
    check((try? PeekShareStore.addToldSinceBase(at: malformed, key: keyOf, account: acct, retired: nil, baseAt: 10, adding: 1)) == nil, "a malformed record is an error, never a fresh count")
    try? FileManager.default.removeItem(at: file)
    DispatchQueue.concurrentPerform(iterations: 40) { _ in
        _ = try? PeekShareStore.addToldSinceBase(at: file, key: keyOf, account: acct, retired: nil, baseAt: 7, adding: 1)
    }
    check((try? PeekShareStore.addToldSinceBase(at: file, key: keyOf, account: acct, retired: nil, baseAt: 7, adding: 0)) == 40, "concurrent pushes lose no count")
}

// A reason never carries an error's own text: a file error's names the account.
do {
    let leaky: [Error] = [
        PeekShareStore.StoreError.io("The file acct-secret-id.told.json could not be opened"),
        PeekShareStore.StoreError.unreadable("/containers/acct-secret-id/x"),
        PeekShare.ParseError.malformed("acct-secret-id"),
        NotificationDirectory.LoadError.unreadable("/path/acct-secret-id.bin"),
        NSError(domain: "x", code: 1, userInfo: [NSLocalizedDescriptionKey: "acct-secret-id"]),
    ]
    for error in leaky {
        check(!DepositTelling.why(error).contains("acct-secret-id"), "a reason leaks the account: \(DepositTelling.why(error))")
    }
}

// MARK: - D. The share's parser

func b64(_ n: Int, _ byte: UInt8) -> String { Data(repeating: byte, count: n).base64EncodedString() }
let goodPublic = "{\"v\":1,\"mailboxId\":\"\(mailbox)\",\"peekUrl\":\"https://g.example/v1/invoke/ns/mailbox-peek\"}"
let goodSecrets = "{\"v\":1,\"peekSeed\":\"\(b64(32, 9))\",\"ring\":[{\"keyId\":\"\(b64(4, 1))\",\"x25519Secret\":\"\(b64(32, 2))\",\"mlkemSeed\":\"\(b64(64, 3))\"},{\"keyId\":\"\(b64(4, 4))\",\"x25519Secret\":\"\(b64(32, 5))\",\"mlkemSeed\":\"\(b64(64, 6))\"}]}"
do {
    let parsed = try PeekShare.parse(publicJson: goodPublic, secretsJson: goodSecrets)
    check(parsed.ring.count == 2 && parsed.ring[0].keyId == Data(repeating: 1, count: 4), "the ring keeps its order: current first")
    check(parsed.peekSeed == Data(repeating: 9, count: 32) && parsed.mailboxId == mailbox, "the share's fields")
} catch { check(false, "a good share parses: \(error)") }
func refused(_ publicJson: String, _ secretsJson: String) -> Bool {
    (try? PeekShare.parse(publicJson: publicJson, secretsJson: secretsJson)) == nil
}
check(refused(goodPublic.replacingOccurrences(of: "\"v\":1", with: "\"v\":2"), goodSecrets), "another version of the public file is refused")
check(refused(goodPublic, goodSecrets.replacingOccurrences(of: "\"v\":1", with: "\"v\":2")), "another version of the secrets is refused")
check(refused(goodPublic.replacingOccurrences(of: "https", with: "http"), goodSecrets), "a peek URL that is not https is refused")
check(refused(goodPublic.replacingOccurrences(of: mailbox, with: "ZZ"), goodSecrets), "a mailbox id that is not hex is refused")
check(refused(goodPublic, goodSecrets.replacingOccurrences(of: b64(32, 9), with: b64(31, 9))), "a short peek seed is refused")
check(refused(goodPublic, goodSecrets.replacingOccurrences(of: b64(64, 3), with: b64(32, 3))), "a short ML-KEM seed is refused")
check(refused(goodPublic, "{\"v\":1,\"peekSeed\":\"\(b64(32, 9))\",\"ring\":[]}"), "an empty ring is refused")

// MARK: - E. told_through: one fact, written by the app and by the extension

let dir = FileManager.default.temporaryDirectory.appendingPathComponent("told-\(UUID().uuidString)")
try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
let toldFile = dir.appendingPathComponent("acct.told.json")
check((try? PeekShareStore.toldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: mailbox)) == 0, "nothing told yet: 0")
try! PeekShareStore.advanceToldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: mailbox, seq: 10)
check((try? PeekShareStore.toldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: mailbox)) == 10, "the first write")
try! PeekShareStore.advanceToldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: mailbox, seq: 7)
check((try? PeekShareStore.toldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: mailbox)) == 10, "it never moves back (the app's older cursor cannot undo the extension's)")
try! PeekShareStore.advanceToldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: mailbox, seq: 12)
check((try? PeekShareStore.toldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: mailbox)) == 12, "it moves forward")
let other = String(repeating: "c", count: 32)
check((try? PeekShareStore.toldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: other)) == 0, "another mailbox's positions say nothing of this one's")
try! PeekShareStore.advanceToldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: other, seq: 3)
check((try? PeekShareStore.toldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: other)) == 3, "a new mailbox replaces the record")
check((try? PeekShareStore.toldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: mailbox)) == 0, "and the old mailbox's position is gone")
// Two writers at once never lose the larger position.
DispatchQueue.concurrentPerform(iterations: 40) { index in
    try! PeekShareStore.advanceToldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: other, seq: Int64(index + 4))
}
check((try? PeekShareStore.toldThrough(at: toldFile, key: keyOf, account: acct, retired: nil, mailboxId: other)) == 43, "concurrent writers keep the largest position")
try? FileManager.default.removeItem(at: dir)

// MARK: - F. The page the server answers

do {
    let ok = "{\"ok\":true,\"result\":{\"mailbox_id\":\"x\",\"deposits\":[{\"seq\":5,\"blob\":\"AQID\",\"k\":1,\"deposited_min\":1,\"door_kind\":\"contact\"}],\"pruned_below\":0,\"next_seq\":6,\"more\":true}}"
    let page = try MailboxPeek.parsePage(Data(ok.utf8), httpStatus: 200)
    check(page == .init(deposits: [.init(seq: 5, blob: Data([1, 2, 3]))], more: true), "a page parses")
} catch { check(false, "a page parses: \(error)") }
check((try? MailboxPeek.parsePage(Data("{\"ok\":false,\"error\":{\"code\":\"AUTH_FORBIDDEN\"}}".utf8), httpStatus: 403)) == nil, "a refusal is thrown")
do { _ = try MailboxPeek.parsePage(Data("{\"ok\":false,\"error\":{\"code\":\"RATE_LIMITED\"}}".utf8), httpStatus: 429) } catch {
    check((error as? MailboxPeek.PeekError) == .refused(code: "RATE_LIMITED"), "a refusal carries its code: \(error)")
}
check((try? MailboxPeek.parsePage(Data("<html>".utf8), httpStatus: 502)) == nil, "a non-JSON answer is thrown")
check((try? MailboxPeek.parsePage(Data("{\"ok\":true,\"result\":{\"deposits\":[{\"seq\":0,\"blob\":\"AQ==\"}],\"more\":false}}".utf8), httpStatus: 200)) == nil, "a deposit with no position is refused")

// MARK: - G. The position read

let feedVectors = json("\(root)/tests/vectors/feed-peek.json")["cases"] as! [[String: Any]]
for vector in feedVectors {
    let name = vector["name"] as! String
    let seed = unhex(vector["seed_hex"] as! String)
    let mailboxId = vector["mailbox_id"] as! String
    let topic = vector["topic"] as! String
    let seq = (vector["feed_seq"] as! NSNumber).int64Value
    let atMin = (vector["at_min"] as! NSNumber).int64Value
    let bytes = FeedPeek.canonicalBytes(mailboxId: mailboxId, topic: topic, feedSeq: seq, atMin: atMin)
    check(hex(bytes) == (vector["signed_bytes_hex"] as! String), "\(name): the position's signed bytes")
    let pub = Data(base64Encoded: vector["peek_pub_b64"] as! String)!
    let verifier = try! Curve25519.Signing.PublicKey(rawRepresentation: pub)
    check(verifier.isValidSignature(Data(base64Encoded: vector["sig_b64"] as! String)!, for: bytes),
        "\(name): the Go reference signature verifies here")
    let ours = try! FeedPeek.signature(seed: seed, mailboxId: mailboxId, topic: topic, feedSeq: seq, atMin: atMin)
    check(verifier.isValidSignature(ours, for: bytes), "\(name): our signature verifies")
    // MUTATION: the page's label — a position's signature reads a page.
    check(!verifier.isValidSignature(ours, for: MailboxPeek.canonicalBytes(mailboxId: mailboxId, afterSeq: seq, atMin: atMin)),
        "\(name): a position's signature is no page's")
    let body = try! JSONSerialization.jsonObject(
        with: try! FeedPeek.body(seed: seed, mailboxId: mailboxId, topic: topic, feedSeq: seq, atMin: atMin)) as! [String: Any]
    check(Set(body.keys) == ["mailbox_id", "topic", "feed_seq", "at_min", "sig"], "\(name): the request's fields")
}
do {
    let room = "{\"ok\":true,\"result\":{\"seq\":4,\"kind\":\"message.notice\",\"conversation_id\":\"g\",\"room_conversation_id\":\"r\",\"message_id\":\"m\"}}"
    let item = try FeedPeek.parseItem(Data(room.utf8), httpStatus: 200)
    check(item == .found(keys: ["conversationId": "g", "roomConversationId": "r", "messageId": "m"]), "a room's message: its group, the room, the message")
    let merged = FeedPeek.merged(["v": 1, "type": "message.new", "t": "x", "p": 4], ["conversationId": "g", "messageId": "m"])
    check((merged["conversationId"] as? String) == "g" && (merged["t"] as? String) == "x" && (merged["p"] as? Int) == 4,
        "the ids merged beside what the wake carried")
    // The composer reads the merged keys as it read a wake's before: the generic wording without them.
    let before = WakeComposer.compose(wake: ["v": 1, "type": "message.new", "t": "x", "p": 4], directory: nil)
    if case .generic(let title, _, _) = before { check(title == "AnChat", "no item read: the generic title") } else {
        check(false, "no item read is the generic wording, never the placeholder: \(before)")
    }
    let join = WakeComposer.compose(wake: ["v": 1, "type": "join_request", "t": "x"], directory: nil)
    if case .generic(let title, let body, _) = join {
        check(title == "Join request" && body == "Someone wants to join", "a join request: its generic wording")
    } else { check(false, "a join request composes: \(join)") }
    let filling = WakeComposer.compose(wake: ["v": 1, "type": "mailbox.filling", "t": "x"], directory: nil)
    check(filling == .composed(title: "AnChat", body: "Messages are waiting for you. Open AnChat to receive them."),
        "the filling alert's own wording: \(filling)")
    let reports = WakeComposer.compose(wake: ["v": 1, "type": "reports_pending", "t": "x"], directory: nil)
    check(reports == .composed(title: "AnChat", body: "New report to review"),
        "a reviewer's wake: its own wording, nothing of any report: \(reports)")
} catch { check(false, "a position answer parses: \(error)") }
check((try? FeedPeek.parseItem(Data("{\"ok\":true,\"result\":{\"seq\":4,\"kind\":\"absent\"}}".utf8), httpStatus: 200)) == .absent, "absent")
check((try? FeedPeek.parseItem(Data("{\"ok\":true,\"result\":{\"seq\":4,\"kind\":\"other\"}}".utf8), httpStatus: 200)) == .other(kind: "other"), "other")
check(FeedPeek.topic(ofType: "security_alert") == "account" && FeedPeek.topic(ofType: "message.new") == "feed", "the topic of a type")
check(!FeedPeek.positionTypes.contains("join_request") && !FeedPeek.positionTypes.contains("prekeys_low"), "no position for a join request or a low pool")

// MARK: - H. The range read and the catch-up (APNs keeps one notification for an offline phone)

let feedRoot = json("\(root)/tests/vectors/feed-peek.json")
for vector in feedRoot["range_cases"] as! [[String: Any]] {
    let name = vector["name"] as! String
    let seed = unhex(vector["seed_hex"] as! String)
    let mailboxId = vector["mailbox_id"] as! String
    let topic = vector["topic"] as! String
    let after = (vector["after_seq"] as! NSNumber).int64Value
    let through = (vector["through_seq"] as! NSNumber).int64Value
    let limit = (vector["limit"] as! NSNumber).int64Value
    let atMin = (vector["at_min"] as! NSNumber).int64Value
    let bytes = FeedPeekRange.canonicalBytes(
        mailboxId: mailboxId, topic: topic, afterSeq: after, throughSeq: through, limit: limit, atMin: atMin)
    check(hex(bytes) == (vector["signed_bytes_hex"] as! String), "\(name): the range's signed bytes")
    let verifier = try! Curve25519.Signing.PublicKey(rawRepresentation: Data(base64Encoded: vector["peek_pub_b64"] as! String)!)
    check(verifier.isValidSignature(Data(base64Encoded: vector["sig_b64"] as! String)!, for: bytes),
        "\(name): the Go reference signature verifies here")
    let ours = try! FeedPeekRange.signature(
        seed: seed, mailboxId: mailboxId, topic: topic, afterSeq: after, throughSeq: through, limit: limit, atMin: atMin)
    check(verifier.isValidSignature(ours, for: bytes), "\(name): our signature verifies")
    // MUTATION: the single read's label — a range's signature reads its top position.
    check(!verifier.isValidSignature(ours, for: FeedPeek.canonicalBytes(mailboxId: mailboxId, topic: topic, feedSeq: through, atMin: atMin)),
        "\(name): a range's signature is no single read's")
    let body = try! JSONSerialization.jsonObject(
        with: try! FeedPeekRange.body(
            seed: seed, mailboxId: mailboxId, topic: topic, afterSeq: after, throughSeq: through, limit: limit, atMin: atMin))
        as! [String: Any]
    check(Set(body.keys) == ["mailbox_id", "topic", "after_seq", "through_seq", "limit", "at_min", "sig"], "\(name): the request's fields")
}
// A single read's signature never verifies as a range ending at its position.
for vector in feedRoot["cases"] as! [[String: Any]] {
    let seed = unhex(vector["seed_hex"] as! String)
    let mailboxId = vector["mailbox_id"] as! String, topic = vector["topic"] as! String
    let seq = (vector["feed_seq"] as! NSNumber).int64Value, atMin = (vector["at_min"] as! NSNumber).int64Value
    let verifier = try! Curve25519.Signing.PrivateKey(rawRepresentation: seed).publicKey
    let single = try! FeedPeek.signature(seed: seed, mailboxId: mailboxId, topic: topic, feedSeq: seq, atMin: atMin)
    check(!verifier.isValidSignature(single, for: FeedPeekRange.canonicalBytes(
        mailboxId: mailboxId, topic: topic, afterSeq: seq - 1, throughSeq: seq, limit: 1, atMin: atMin)),
        "\(vector["name"] as! String): a single read's signature is no range's")
}

/// A range answer over (from, through] with `rows` at their positions (absent elsewhere).
func windowAnswer(from: Int64, through: Int64, clipped: Bool = false, _ rows: [Int64: String]) -> Data {
    let items = ((from + 1)...through).map { seq in rows[seq] ?? "{\"seq\":\(seq),\"kind\":\"absent\"}" }
    return Data("{\"ok\":true,\"result\":{\"from_seq\":\(from),\"through_seq\":\(through),\"clipped\":\(clipped),\"items\":[\(items.joined(separator: ","))]}}".utf8)
}
func noticeRow(_ seq: Int64, conv: String, msg: String, room: String? = nil, own: Bool = false, off: Bool = false) -> String {
    var row = "{\"seq\":\(seq),\"kind\":\"message.notice\",\"conversation_id\":\"\(conv)\",\"message_id\":\"\(msg)\""
    if let room { row += ",\"room_conversation_id\":\"\(room)\"" }
    if own { row += ",\"own\":true" }
    if off { row += ",\"notifications_off\":true" }
    return row + "}"
}

do {
    // Parsing: every position, in order; absent named; a window not the one asked is thrown.
    let data = windowAnswer(from: 10, through: 14, [
        11: noticeRow(11, conv: "g", msg: "m1", room: "r"),
        12: "{\"seq\":12,\"kind\":\"other\"}",
        14: noticeRow(14, conv: "g", msg: "m4", own: true),
    ])
    let window = try FeedPeekRange.parseWindow(data, httpStatus: 200, afterSeq: 10, throughSeq: 14)
    check(window.entries.map(\.seq) == [11, 12, 13, 14], "the window's positions")
    check(window.entry(at: 13)?.item == .absent && window.entry(at: 13)?.kind == "absent", "absence is named")
    check(window.entry(at: 11)?.item == .found(keys: ["conversationId": "g", "roomConversationId": "r", "messageId": "m1"]),
        "a room's message: its group and the room")
    check(window.entry(at: 14)?.own == true && window.entry(at: 11)?.own == false, "own is read")
    check(window.entry(at: 10) == nil && window.entry(at: 15) == nil, "nothing outside the window")
    // MUTATION: a shorter window read as "nothing there".
    check((try? FeedPeekRange.parseWindow(windowAnswer(from: 10, through: 13, [:]), httpStatus: 200, afterSeq: 10, throughSeq: 14)) == nil,
        "another top is thrown")
    check((try? FeedPeekRange.parseWindow(windowAnswer(from: 9, through: 14, [:]), httpStatus: 200, afterSeq: 10, throughSeq: 14)) == nil,
        "a floor under the one asked is thrown")
    let skipped = Data("{\"ok\":true,\"result\":{\"from_seq\":10,\"through_seq\":12,\"clipped\":false,\"items\":[{\"seq\":11,\"kind\":\"absent\"},{\"seq\":11,\"kind\":\"absent\"}]}}".utf8)
    check((try? FeedPeekRange.parseWindow(skipped, httpStatus: 200, afterSeq: 10, throughSeq: 12)) == nil, "positions out of order are thrown")
    let clipped = try FeedPeekRange.parseWindow(windowAnswer(from: 300, through: 500, clipped: true, [:]), httpStatus: 200, afterSeq: 3, throughSeq: 500)
    check(clipped.clipped && clipped.entries.count == 200, "a clipped window: the newest 200")
    do { _ = try FeedPeekRange.parseWindow(Data("{\"ok\":false,\"error\":{\"code\":\"AUTH_FORBIDDEN\"}}".utf8), httpStatus: 403, afterSeq: 1, throughSeq: 3) } catch {
        check((error as? MailboxPeek.PeekError) == .refused(code: "AUTH_FORBIDDEN"), "a refusal carries its code")
    }
} catch { check(false, "a range answer parses: \(error)") }

do {
    // The plan: own, off, muted and other left out; the newest posted with the wake's own; a summary.
    let dir = try NotificationDirectory.parse("""
        {"v":1,"conversations":{"g":{"kind":"group","title":"Hikers"},"quiet":{"kind":"group","title":"Muted","mutedUntil":null},"r":{"kind":"room","title":"Trails","parentGroupId":"g"}}}
        """)
    let wake: [String: Any] = ["v": 1, "type": "message.new", "t": "tag", "p": 9]
    let window = try FeedPeekRange.parseWindow(windowAnswer(from: 2, through: 9, [
        3: noticeRow(3, conv: "g", msg: "own", own: true),
        4: noticeRow(4, conv: "g", msg: "off", off: true),
        5: noticeRow(5, conv: "quiet", msg: "muted"),
        6: "{\"seq\":6,\"kind\":\"message.notice\"}",
        7: noticeRow(7, conv: "g", msg: "m7", room: "r"),
        8: "{\"seq\":8,\"kind\":\"receipt.cursor.advanced\",\"conversation_id\":\"g\"}",
        9: noticeRow(9, conv: "g", msg: "m9"),
    ]), httpStatus: 200, afterSeq: 2, throughSeq: 9)
    let plan = FeedCatchUp.plan(wake: wake, p: 9, window: window, directory: dir, directoryProblem: nil, ownShown: true, now: now)
    check(plan.skipped == .init(own: 1, off: 1, muted: 1, other: 1), "own, off, muted and other left out: \(plan.skipped)")
    check(plan.posted.map(\.seq) == [7] && plan.summarized == 0, "the one message of the gap, the wake's own apart: \(plan.posted.map(\.seq))")
    if let shown = plan.posted.first {
        check(shown.title == "Hikers · Trails" || shown.title.hasPrefix("Hikers"), "named from the directory: \(shown.title)")
        check((shown.wake["p"] as? Int64) == 7 && (shown.wake["messageId"] as? String) == "m7"
            && (shown.wake["roomConversationId"] as? String) == "r" && (shown.wake["silent"] as? Bool) == true,
            "the wake it would have been: its own position, the ids, quiet")
        check(shown.thread == "g", "the chat's thread")
    }
    check(plan.badgeItems == 1, "one message told beside the wake")

    // Thirty messages: 4 posted beside the wake's own (5 in all), the older 26 one summary.
    var rows: [Int64: String] = [:]
    for seq in Int64(1)...30 { rows[seq] = noticeRow(seq, conv: "g", msg: "m\(seq)") }
    rows[31] = noticeRow(31, conv: "g", msg: "m31")
    let long = try FeedPeekRange.parseWindow(windowAnswer(from: 0, through: 31, rows), httpStatus: 200, afterSeq: 0, throughSeq: 31)
    check(FeedCatchUp.postedMax == 5, "five posted one by one")
    let many = FeedCatchUp.plan(wake: wake, p: 31, window: long, directory: dir, directoryProblem: nil, ownShown: true, now: now)
    // MUTATION: every caught-up message posted — a phone back from a day asleep posts hundreds.
    check(many.posted.count == 4 && many.summarized == 26 && many.posted.first?.seq == 27 && many.posted.last?.seq == 30,
        "the newest 4 and a summary of 26: \(many.posted.count) \(many.summarized)")
    check(many.badgeItems == 30, "every message counts on the icon")
    let mutedOwn = FeedCatchUp.plan(wake: wake, p: 31, window: long, directory: dir, directoryProblem: nil, ownShown: false, now: now)
    check(mutedOwn.posted.count == 5 && mutedOwn.summarized == 25 && mutedOwn.posted.first?.seq == 26,
        "the wake's own not shown: 5 posted, 25 summed up")
    check(FeedCatchUp.summaryText(1) == "1 new message" && FeedCatchUp.summaryText(11) == "11 new messages", "the summary names nobody")

    // No directory: generic wording, never dropped (a mute cannot be judged).
    let blind = FeedCatchUp.plan(wake: wake, p: 9, window: window, directory: nil, directoryProblem: "no directory", ownShown: true, now: now)
    check(blind.posted.map(\.seq) == [5, 7] && blind.posted.allSatisfy { $0.genericReason != nil }, "no directory: generic, said why")

    // A generic delivered earlier at a posted position is replaced; another account's or type's is not.
    let delivered: [(id: String, wake: [String: Any]?)] = [
        ("a", ["type": "message.new", "t": "tag", "p": 7]),
        ("b", ["type": "message.new", "t": "other-tag", "p": 7]),
        ("c", ["type": "message.pinned", "t": "tag", "p": 7]),
        ("d", ["type": "message.new", "t": "tag", "p": 9]),
        ("e", nil),
    ]
    check(FeedCatchUp.replaced(delivered: delivered, tag: "tag", positions: [7]) == ["a"], "only this account's message at that position")
    check(FeedCatchUp.identifier(account: "acct", seq: 7) == "feed:acct:7", "keyed by position")
} catch { check(false, "the plan: \(error)") }

// The told feed position: none, forward only, digits alone.
do {
    let dir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("feed-told-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let file = dir.appendingPathComponent("acct.feed")
    check((try? PeekShareStore.feedToldThrough(at: file, key: keyOf, account: acct, retired: nil)) == .some(nil), "no record: none")
    try PeekShareStore.advanceFeedToldThrough(at: file, key: keyOf, account: acct, retired: nil, seq: 40)
    try PeekShareStore.advanceFeedToldThrough(at: file, key: keyOf, account: acct, retired: nil, seq: 12)
    check((try? PeekShareStore.feedToldThrough(at: file, key: keyOf, account: acct, retired: nil)) == .some(40), "forward only")
    DispatchQueue.concurrentPerform(iterations: 30) { index in
        try! PeekShareStore.advanceFeedToldThrough(at: file, key: keyOf, account: acct, retired: nil, seq: Int64(index + 30))
    }
    check((try? PeekShareStore.feedToldThrough(at: file, key: keyOf, account: acct, retired: nil)) == .some(59), "concurrent writers keep the largest")
    // A plain file an earlier build left that holds no position throws, never "none".
    let broken = dir.appendingPathComponent("acct.feed.old")
    try Data("x1".utf8).write(to: broken)
    let fresh = dir.appendingPathComponent("none-yet")
    // MUTATION: a broken record read as "none" — the whole feed told again.
    check((try? PeekShareStore.feedToldThrough(at: fresh, key: keyOf, account: acct, retired: broken)) == nil, "a broken record throws")
    check((try? PeekShareStore.advanceFeedToldThrough(at: file, key: keyOf, account: acct, retired: nil, seq: 0)) == nil, "zero is no position")
    try? FileManager.default.removeItem(at: dir)
} catch { check(false, "the told feed position: \(error)") }

// MARK: - G. The small records are sealed, name their account inside, and carry what an earlier build left

do {
    let dir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("records-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let account = "3f2b8c1e-7d4a-4c1b-9e2f-0a1b2c3d4e5f"
    let told = dir.appendingPathComponent("account.told")
    let badge = dir.appendingPathComponent("account.badge")
    let feed = dir.appendingPathComponent("account.feed")

    // Sealed: neither the account nor the mailbox is in the bytes.
    try PeekShareStore.advanceToldThrough(at: told, key: keyOf, account: account, retired: nil, mailboxId: mailbox, seq: 9)
    _ = try PeekShareStore.addToldSinceBase(at: badge, key: keyOf, account: account, retired: nil, baseAt: 1_763_035_200_000, adding: 2)
    try PeekShareStore.advanceFeedToldThrough(at: feed, key: keyOf, account: account, retired: nil, seq: 31)
    for url in [told, badge, feed] {
        let bytes = try Data(contentsOf: url)
        check(bytes.first == 2, "\(url.lastPathComponent): the sealed format")
        let text = String(decoding: bytes, as: UTF8.self)
        // MUTATION: the record written in the clear — the account and the mailbox are read off the file.
        check(!text.contains(account) && !text.contains(mailbox) && !text.contains("1763035200000"), "\(url.lastPathComponent) holds nothing in the clear")
    }
    check((try? PeekShareStore.toldThrough(at: told, key: keyOf, account: account, retired: nil, mailboxId: mailbox)) == 9, "told round trip")
    check((try? PeekShareStore.addToldSinceBase(at: badge, key: keyOf, account: account, retired: nil, baseAt: 1_763_035_200_000, adding: 0)) == 2, "badge round trip")
    check((try? PeekShareStore.feedToldThrough(at: feed, key: keyOf, account: account, retired: nil)) == .some(31), "feed round trip")

    // Another account's record reads as none, and the next write replaces it.
    // MUTATION: the account not compared — another account's position is read for this one.
    check((try? PeekShareStore.feedToldThrough(at: feed, key: keyOf, account: "other", retired: nil)) == .some(nil), "another account's record: none")
    check((try? PeekShareStore.toldThrough(at: told, key: keyOf, account: "other", retired: nil, mailboxId: mailbox)) == 0, "another account's told: 0")
    try PeekShareStore.advanceFeedToldThrough(at: feed, key: keyOf, account: "other", retired: nil, seq: 2)
    check((try? PeekShareStore.feedToldThrough(at: feed, key: keyOf, account: "other", retired: nil)) == .some(2), "replaced for the account that wrote")
    check((try? PeekShareStore.feedToldThrough(at: feed, key: keyOf, account: account, retired: nil)) == .some(nil), "and the first account's is gone")

    // A record that does not open under the key (made anew) reads as none and is replaced.
    let otherKey = SymmetricKey(size: .bits256)
    let newKey: PeekShareStore.KeySource = { _ in otherKey }
    check((try? PeekShareStore.feedToldThrough(at: feed, key: newKey, account: "other", retired: nil)) == .some(nil), "unopened: none")
    try PeekShareStore.advanceFeedToldThrough(at: feed, key: newKey, account: "other", retired: nil, seq: 5)
    check((try? PeekShareStore.feedToldThrough(at: feed, key: newKey, account: "other", retired: nil)) == .some(5), "unopened: replaced")

    // A held key that no longer opens it is asked for again once.
    var asked: [Bool] = []
    let stale: PeekShareStore.KeySource = { fresh in
        asked.append(fresh)
        return fresh ? otherKey : recordKey
    }
    check((try? PeekShareStore.feedToldThrough(at: feed, key: stale, account: "other", retired: nil)) == .some(5), "a stale key is read again")
    check(asked == [false, true], "fresh only after the held key failed")

    // What an earlier build left: read as it is, carried by the first write, then deleted.
    let oldTold = dir.appendingPathComponent("\(account).told.json")
    let oldBadge = dir.appendingPathComponent("\(account).badge.json")
    let oldFeed = dir.appendingPathComponent("\(account).feed")
    try Data("{\"mailboxId\":\"\(mailbox)\",\"seq\":44}".utf8).write(to: oldTold)
    try Data("{\"baseAt\":7,\"told\":3}".utf8).write(to: oldBadge)
    try Data("88".utf8).write(to: oldFeed)
    let told2 = dir.appendingPathComponent("t2")
    let badge2 = dir.appendingPathComponent("b2")
    let feed2 = dir.appendingPathComponent("f2")
    check((try? PeekShareStore.toldThrough(at: told2, key: keyOf, account: account, retired: oldTold, mailboxId: mailbox)) == 44, "the old told read as it is")
    check((try? PeekShareStore.feedToldThrough(at: feed2, key: keyOf, account: account, retired: oldFeed)) == .some(88), "the old feed read as it is")
    check(FileManager.default.fileExists(atPath: oldTold.path), "a read removes nothing")
    try PeekShareStore.advanceToldThrough(at: told2, key: keyOf, account: account, retired: oldTold, mailboxId: mailbox, seq: 40)
    // MUTATION: the old file not carried — the told position starts again from nothing.
    check((try? PeekShareStore.toldThrough(at: told2, key: keyOf, account: account, retired: oldTold, mailboxId: mailbox)) == 44, "carried, never back")
    check(!FileManager.default.fileExists(atPath: oldTold.path), "the old told file is gone once sealed")
    check((try? PeekShareStore.addToldSinceBase(at: badge2, key: keyOf, account: account, retired: oldBadge, baseAt: 7, adding: 1)) == 4, "the old badge count carried")
    check(!FileManager.default.fileExists(atPath: oldBadge.path), "the old badge file is gone once sealed")
    try PeekShareStore.advanceFeedToldThrough(at: feed2, key: keyOf, account: account, retired: oldFeed, seq: 50)
    check((try? PeekShareStore.feedToldThrough(at: feed2, key: keyOf, account: account, retired: oldFeed)) == .some(88), "the old feed carried, never back")
    check(!FileManager.default.fileExists(atPath: oldFeed.path), "the old feed file is gone once sealed")
    // A sealed record wins over a plain file that is still there.
    try Data("999".utf8).write(to: oldFeed)
    check((try? PeekShareStore.feedToldThrough(at: feed2, key: keyOf, account: account, retired: oldFeed)) == .some(88), "the sealed record wins")
} catch { check(false, "the small records: \(error)") }

// MARK: - H. The share item names its account inside

do {
    let item = try PeekShareStore.ShareItem.encode(account: "acct-1", publicJson: goodPublic, secretsJson: goodSecrets)
    let decoded = try PeekShareStore.ShareItem.decode(item)
    check(decoded.account == "acct-1", "the account is inside the item")
    let share = try PeekShare.parse(publicJson: decoded.publicJson, secretsJson: decoded.secretsJson)
    check(share.mailboxId == mailbox && share.ring.count == 2, "the share reads back whole")
    check((try? PeekShareStore.ShareItem.decode(Data("{\"v\":1}".utf8))) == nil, "another version is refused")
    check((try? PeekShareStore.ShareItem.encode(account: "a", publicJson: "nope", secretsJson: goodSecrets)) == nil, "a share that is not JSON is refused")
} catch { check(false, "the share item: \(error)") }

// MARK: - I. The sweeps of an earlier build's layout never take the current one

do {
    let account = "3f2b8c1e-7d4a-4c1b-9e2f-0a1b2c3d4e5f"
    let gone = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
    // The folder as it stands on a phone where the extension told a `message.new` and a deposit,
    // with what an earlier build left for the signed-in account and for one that left.
    let names = [
        "account.feed", "account.told", "account.badge",
        "\(account).json", "\(account).told.json", "\(account).feed",
        "\(gone).json", "\(gone).badge.json", "\(gone).feed",
    ]
    let items = ["account", account, gone]

    // A share write (the app writes the share for the signed-in account).
    let write = PeekShareStore.retiredSweep(
        names: names, keychainAccounts: items, keepingCountersOf: account) { _ in true }
    // MUTATION: the current records not skipped — `account.feed` taken for an earlier build's.
    check(!write.files.contains { $0.hasPrefix("account.") }, "a share write keeps the current records: \(write.files)")
    // MUTATION: the current item not left out — the write deletes the share it just wrote.
    check(!write.items.contains("account"), "a share write keeps the share's own item: \(write.items)")
    check(Set(write.files) == ["\(account).json", "\(gone).json", "\(gone).badge.json", "\(gone).feed"],
          "a share write removes the earlier build's files, the signed-in account's counters carried: \(write.files)")
    check(Set(write.items) == [account, gone], "a share write removes the earlier build's items")

    // The launch sweep, the signed-in account kept.
    let sweep = PeekShareStore.retiredSweep(
        names: names, keychainAccounts: items, keepingCountersOf: nil) { $0 != account }
    check(!sweep.files.contains { $0.hasPrefix("account.") }, "the sweep keeps the current records: \(sweep.files)")
    check(!sweep.items.contains("account"), "the sweep keeps the share's own item: \(sweep.items)")
    check(Set(sweep.files) == ["\(gone).json", "\(gone).badge.json", "\(gone).feed"], "the sweep removes the one that left: \(sweep.files)")
    check(sweep.items == [gone], "the sweep removes the item of the one that left")

    // Nothing kept (nobody signed in): still only the earlier layout; the current one goes unopened elsewhere.
    let all = PeekShareStore.retiredSweep(
        names: names, keychainAccounts: items, keepingCountersOf: nil) { _ in true }
    check(!all.files.contains { $0.hasPrefix("account.") } && !all.items.contains("account"),
          "the earlier layout's sweep never names the current one")
}

// MARK: - J. A record is sealed under the key the keychain holds now, and read whole

do {
    let dir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("records-key-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let account = "3f2b8c1e-7d4a-4c1b-9e2f-0a1b2c3d4e5f"
    let feed = dir.appendingPathComponent("account.feed")

    // A long-lived process holds the key of before a sign-out; the keychain holds a new one.
    let before = SymmetricKey(size: .bits256)
    let now = SymmetricKey(size: .bits256)
    let held: PeekShareStore.KeySource = { fresh in fresh ? now : before }
    try PeekShareStore.advanceFeedToldThrough(at: feed, key: held, account: account, retired: nil, seq: 12)
    // MUTATION: sealed with the held key — a new process reads the record as none.
    check((try? PeekShareStore.feedToldThrough(at: feed, key: { _ in now }, account: account, retired: nil)) == .some(12),
          "a record written after the key changed opens under the new key")

    // A keychain that refuses the directory's key is said as the keychain, with its status.
    let refusing: PeekShareStore.KeySource = { _ in throw NotificationDirectoryStore.StoreError.keychain(-25308) }
    var refusal: Error?
    do { try PeekShareStore.advanceFeedToldThrough(at: feed, key: refusing, account: account, retired: nil, seq: 13) } catch { refusal = error }
    check(refusal.map(DepositTelling.why) == "the keychain refused (OSStatus -25308)",
          "a refused key reads as the keychain's refusal: \(refusal.map(DepositTelling.why) ?? "none")")

    // A read while a writer rewrites the file never finds it empty.
    let told = dir.appendingPathComponent("account.told")
    try PeekShareStore.advanceToldThrough(at: told, key: keyOf, account: account, retired: nil, mailboxId: mailbox, seq: 1)
    let lock = NSLock()
    var misread = 0
    DispatchQueue.concurrentPerform(iterations: 8) { lane in
        for step in 0..<400 {
            if lane == 0 {
                try? PeekShareStore.advanceToldThrough(
                    at: told, key: keyOf, account: account, retired: nil, mailboxId: mailbox, seq: Int64(step + 2))
            } else if (try? PeekShareStore.toldThrough(at: told, key: keyOf, account: account, retired: nil, mailboxId: mailbox)) ?? 0 < 1 {
                lock.lock(); misread += 1; lock.unlock()
            }
        }
    }
    // MUTATION: no shared lock on the read — a read between the truncate and the write is "nothing told".
    check(misread == 0, "a read during a write never reads as nothing told (\(misread) did)")
} catch { check(false, "the records' key and reads: \(error)") }

// MARK: - K. Making the log tag key never holds up a tagged line

do {
    let made = SymmetricKey(size: .bits256)
    var stored: SymmetricKey?
    let load: () -> LogTag.Loaded = { stored.map { .key($0) } ?? .word(LogTag.noKey) }
    let making = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
        try? LogTag.ensure(read: { nil }, make: {
            making.signal()
            release.wait()
            stored = made
            return made
        })
        done.signal()
    }
    making.wait()
    var meanwhile: String?
    let tagged = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
        meanwhile = LogTag.of("call-1", load: load)
        tagged.signal()
    }
    // MUTATION: made under the taggers' lock — this line waits for the keychain.
    check(tagged.wait(timeout: .now() + 2) == .success && meanwhile == LogTag.noKey,
          "a line tagged while the key is made does not wait, and says there is no key")
    release.signal()
    done.wait()
    _ = tagged.wait(timeout: .now() + 5)
    check(LogTag.of("call-1", load: load) == LogTag.tag(key: made, id: "call-1"), "once made, the key tags")
}

print("\(checks) checks, \(failures) failures")
exit(failures == 0 ? 0 : 1)
