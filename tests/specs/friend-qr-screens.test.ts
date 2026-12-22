/**
 * The friend QR screens run on the delivery plane, and the
 * server-registered friend code they replace is gone whole — no dual path:
 *
 *   show   useFriendInviteCode mints a QR door (`relations.doors.mintQrDoor()`),
 *          shows `friendQrUrl(...)` for the QR's own ten minutes, renewed before they end,
 *          withdraws a code it stops showing (`withdrawQr`), and learns the code
 *          was used from the records (`contacts_changed` → `qrUse`);
 *   scan   useFriendInviteAccept turns a parsed code (`parseFriendQr` /
 *          `parseFriendQrParams`) into `requestDm` via "qr" (`requestByFriendQr`)
 *          and follows the relation (`contacts_changed` → `readRelationHere`);
 *   link   `<scheme>://friend?u=…` is the route `/friend` (src/app/friend/index.tsx).
 *
 * The behaviour under these screens is held in dm-request-flow.test.ts; this file
 * holds the screens to it and the old flow to its absence.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { DomainError } from "@/core/use-cases/messages";
import { DOORS_NOT_READY } from "@/infrastructure/delivery/doorKeeper";
import { doorsNotReady, friendQrRequestRefusal, isDoorsNotReady } from "@/shared/errorMessages";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const CODE_HOOK = "src/features/friends/hooks/useFriendInviteCode.ts";
const ACCEPT_HOOK = "src/features/friends/hooks/useFriendInviteAccept.ts";
const QR_SCREEN = "src/features/friends/screens/FriendQrScreen.tsx";
const CONFIRM = "src/features/friends/screens/FriendInviteConfirmScreen.tsx";

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) out.push(...sources(rel));
    else if (/\.(ts|tsx)$/.test(name)) out.push(rel);
  }
  return out;
}

describe("showing a code (useFriendInviteCode)", () => {
  const hook = read(CODE_HOOK);

  it("mints a QR door and shows its link, looked at on the QR's own end", () => {
    // MUTATION: a code drawn any other way (a server-registered invite) is the old flow back.
    expect(read("src/core/use-cases/friends/friendCodeOnShow.ts")).toContain(
      "await account.doors.mintQrDoor()",
    );
    expect(hook).toMatch(/friendQrUrl\(\s*\{\s*userId: selfUserId,\s*deviceId: doors\.deviceId,/);
    expect(hook).toContain("const left = codeLeftOrFailure(qr, serverNowMs);");
  });

  it("withdraws the screen's codes when the screen ends them: left, replaced or used (the holder's own spec)", () => {
    // MUTATION: no withdrawal on close → a code nobody looks at stays live until it runs out.
    expect(hook).toContain("void holder.leave(codeAccountFor);");
    expect(hook).toContain("void holder.used(account, use.doorId);");
    expect(hook).toContain("await holder.newCode(account)");
    expect(read("src/core/use-cases/friends/friendCodeOnShow.ts")).toContain(
      "await account.doors.withdrawQr(doorIds);",
    );
  });

  it("waits for the delivery plane by its fact before minting, in a named state", () => {
    // MUTATION: the mint reached before the relations are built → the screen opened
    // at launch fails `friend_qr.mint_failed` with RelationsNotWiredError.
    const wait = hook.indexOf("await infra.whenRelationsWired()");
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThan(hook.indexOf("const doors = infra.relations.doors;"));
    expect(wait).toBeLessThan(hook.indexOf("infra.relations.friendQr.ownFingerprint()"));
    expect(hook).toContain('setState({ phase: "waiting_for_delivery" });');
    // MUTATION: a torn-down stack read as wired → the relations read throws.
    expect(hook).toMatch(
      /if \(!wired\) \{\s*logger\.info\("friend_qr\.delivery_never_wired"\);\s*return;/,
    );
    // MUTATION: the screen draws nothing for the wait → a blank screen at launch.
    expect(read(QR_SCREEN)).toContain('state.phase === "waiting_for_delivery"');
  });

  it("learns the code was used from the records, not from a server event", () => {
    // MUTATION: listening to anything else never turns the screen into the result.
    expect(hook).toMatch(
      /infra\.emitter\.on\("contacts_changed", \(\) => \{[\s\S]*?\.qrUse\(doorIds\)/,
    );
  });
});

describe("scanning a code (useFriendInviteAccept, the confirm screen)", () => {
  it("requests through the QR's door and follows the relation", () => {
    const hook = read(ACCEPT_HOOK);
    // MUTATION: an RPC instead of the local request → a scan offline is lost.
    expect(hook).toContain(
      "await requestByFriendQr(qr, infra.relations.relation, ownFingerprint, {",
    );
    expect(hook).toMatch(/infra\.emitter\.on\("contacts_changed", look\)/);
    // The relation AND whether this phone holds its chat (`readRelationHere`).
    expect(hook).toContain("await readRelationHere(infra.relations.relation, followed.peer)");
  });

  it("reads or sends nothing until the account is ready, waiting only while it is coming", () => {
    const hook = read(ACCEPT_HOOK);
    const until = hook.indexOf("const until = Date.now() + DOOR_READY_WAIT_MS;");
    const wired = hook.indexOf("await infra.whenRelationsComing(until)");
    const ready = hook.indexOf("await infra.relations.doors.doorReady(until);");
    const check = hook.indexOf("await infra.relations.friendQr.check(qr)");
    // MUTATION: the code checked before the gate — its door is read while nothing can answer.
    // MUTATION: two deadlines — 15 s for the relations, then 15 s more for the doors.
    expect(until).toBeGreaterThan(0);
    expect(wired).toBeGreaterThan(until);
    expect(ready).toBeGreaterThan(wired);
    expect(check).toBeGreaterThan(ready);
    // Not coming, or not built in time: the notice, and nothing after it.
    expect(hook).toMatch(
      /if \(!\(await infra\.whenRelationsComing\(until\)\)\) \{[\s\S]{0,120}?setState\(\{ phase: "refused", error: doorsNotReady \}\);\s*return;/,
    );
    // What "coming" is: the serving run begun, or the start's socket (`StartSocket`, its states
    // held in relations-coming.test.ts), which sees every change of state.
    const root = read("src/infrastructure/CompositionRoot.ts");
    // MUTATION: the socket's state not asked through the start — offline, a scan spins.
    expect(root).toMatch(
      /const relationsComing = \(\): boolean =>\s*servingBegun \|\| startSocket\.comingWith\(rpc\.getConnectionState\(\)\);/,
    );
    expect(root).toMatch(/rpc\.onStateChange\(state => \{\s*startSocket\.seen\(state\);/);
    expect(root).toMatch(/startSocket\.begin\(rpc\.getConnectionState\(\)\);/);
  });

  it("a gate that is not ready shows the notice: one text for request, accept and unblock", () => {
    // MUTATION: DOORS_NOT_READY left to the default — "Couldn't save your request" (FRD-009).
    expect(friendQrRequestRefusal("DOORS_NOT_READY")).toBe(doorsNotReady);
    expect(doorsNotReady).toEqual({
      message: "AnChat is still getting ready. Try again in a moment.",
      code: "FRD-019",
      retryable: true,
    });
    expect(isDoorsNotReady(new DomainError(DOORS_NOT_READY))).toBe(true);
    expect(isDoorsNotReady(new DomainError("DM_ALREADY_CONTACT"))).toBe(false);
    for (const path of [
      "src/features/chats/screens/ComposeScreen.tsx",
      "src/features/chats/screens/MessageRequestsScreen.tsx",
      "src/features/chats/screens/ChatScreen.tsx",
      "src/features/settings/screens/BlockedUsersScreen.tsx",
      "src/features/profile/hooks/useBlockUser.ts",
      "src/features/profile/hooks/useCallBlock.ts",
    ]) {
      // MUTATION: one screen left without it — the refusal falls to its generic error.
      expect([path, read(path)]).toEqual([
        path,
        expect.stringContaining('showAlert("Try again", formatUserError(doorsNotReady))'),
      ]);
    }
  });

  it("checks the code's fingerprint first: a mismatch sends nothing, a match verifies", () => {
    const hook = read(ACCEPT_HOOK);
    const check = hook.indexOf("await infra.relations.friendQr.check(qr)");
    const request = hook.indexOf(
      "await requestByFriendQr(qr, infra.relations.relation, ownFingerprint, {",
    );
    // MUTATION: the request written before (or without) the comparison — a code
    // whose door proves another identity still makes a "friend".
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(request);
    expect(hook).toMatch(
      /check\.kind === "fingerprint-mismatch"\) \{\s*setState\(\{ phase: "refused", error: friendQrFingerprintMismatch \}\);\s*return;/,
    );
    // MUTATION: the match not recorded — the in-person verification dropped.
    expect(hook).toMatch(/if \(check\.kind === "matched"\) \{[\s\S]*?\.markVerified\(qr\.userId\)/);
  });

  it("sends its own fingerprint only after a match, and says what the check came to", () => {
    const hook = read(ACCEPT_HOOK);
    // MUTATION: the fingerprint sent whatever the check said — a scan that could
    // not compare would vouch for itself on the showing phone.
    expect(hook).toMatch(
      /check\.kind === "matched" \? await infra\.relations\.friendQr\.ownFingerprint\(\) : null/,
    );
    // MUTATION: the outcome not logged by name — a device test cannot tell a
    // skipped comparison from a match.
    expect(hook).toContain('logger.info("friend_qr.check_outcome"');
    expect(hook).toContain('logger.info("friend_qr.scan_result"');
  });

  it("spins until the friendship is made, as on main: no 'Request sent', no sent request", () => {
    const screen = read(CONFIRM);
    const spinner = screen.slice(
      screen.indexOf('state.phase === "sending" || state.phase === "waiting"'),
      screen.indexOf('state.phase === "done"'),
    );
    // MUTATION: the waiting phase drawn as its own "request" screen again — the
    // scanner is told a request was sent for a friend it just made.
    expect(spinner).toContain("<Spinner");
    expect(spinner).toContain("Adding your friend. If you are offline this finishes when you are");
    expect(screen).not.toMatch(/Request sent|Sent requests|when they accept/);
    // MUTATION: the result reached by anything but the relation turning active.
    expect(read(ACCEPT_HOOK)).toMatch(
      /rel\.state === "active"\) \{\s*setState\(\{\s*phase: "done"/,
    );
  });

  it("spins only while the scan has not left this phone: every other wait has a name", () => {
    const hook = read(ACCEPT_HOOK);
    const screen = read(CONFIRM);
    // MUTATION: the request's settling not heard — a request the other phone never
    // accepts leaves the scanner on the spinner for good.
    expect(hook).toContain('infra.emitter.on("dm_request_settled", look)');
    expect(hook).toContain('if (row.status === "SYNCED") return "delivered";');
    expect(hook).toContain('if (row.status === "FAILED" && row.terminal === 0) return "held";');
    // MUTATION: only `closed` read as an end — a co-member's record goes back to
    // `co_member`, and its refused request spins for good.
    expect(hook).toContain(
      'if (rel.state !== "requested_out" || rel.conversationId !== followed.conversationId) {',
    );
    expect(hook).toContain("undelivered ? friendQrNotDelivered : friendQrDeclined");
    const pending = screen.slice(
      screen.indexOf('state.phase === "pending"'),
      screen.indexOf('state.phase === "done"'),
    );
    // The pending screen is an end of its own: words and a way out, no spinner.
    expect(pending).toContain("PENDING_TEXT[state.why]");
    expect(pending).toContain("onPress={close}");
    expect(pending).not.toContain("ActivityIndicator");
  });

  it("an older read never draws over a newer one: the scanner reaches the result", () => {
    const hook = read(ACCEPT_HOOK);
    // MUTATION: the stale-read guard removed — a read started before the accept landed
    // finishes last and draws "pending" over the three-option result.
    expect(hook).toContain("const mine = ++latest;");
    expect(hook).toContain("if (gone || mine !== latest || !rel) return;");
    expect(hook).toContain("if (gone || mine !== latest) return;");
  });

  it("the showing phone's result carries the verification line the device recorded", () => {
    const screen = read(QR_SCREEN);
    // MUTATION: the line dropped — only the scanner's phone says "Verified", where main said it on both.
    expect(screen).toContain('verification={shownVerified ? "verified" : undefined}');
    expect(screen).toContain('trust.status.kind === "verified"');
  });

  it("the scan and the opened link land on one route, read by one parser", () => {
    const qrScreen = read(QR_SCREEN);
    expect(qrScreen).toContain("const parsed = parseFriendQr(text);");
    expect(qrScreen).toContain("router.replace(friendQrRoute(parsed.qr) as never);");
    // MUTATION: the confirm screen parsing a path segment again → a QR link opens nothing.
    expect(read(CONFIRM)).toContain("const parsed = parseFriendQrParams(name => {");
    expect(read("src/app/friend/index.tsx")).toContain(
      'export { default } from "@/features/friends/screens/FriendInviteConfirmScreen";',
    );
    const layout = read("src/app/_layout.tsx");
    expect(layout).toContain('name="friend/index"');
    expect(layout).not.toContain('name="friend/[code]"');
  });
});

describe("the server-registered friend code is gone, whole", () => {
  it("its files are deleted", () => {
    for (const gone of [
      "src/app/friend/[code].tsx",
      "src/core/use-cases/friends/friendInvite.ts",
      "src/core/use-cases/friends/heldFriendInvites.ts",
      "src/core/use-cases/friends/verifyFriendInvite.ts",
      "src/core/use-cases/friends/followFriendInvite.ts",
      "src/core/use-cases/friends/watchFriendInvite.ts",
      "src/features/friends/hooks/friendIdentity.ts",
      "src/shared/friendInvite.ts",
      "src/data/crypto/v2/friendInvite.ts",
      "src/infrastructure/sync/applyHandlers/friendInvites.ts",
    ]) {
      // MUTATION: restoring any of them keeps a second way a code becomes a friend.
      expect(existsSync(join(ROOT, gone))).toBe(false);
    }
  });

  it("nothing in the app names its ops, its event or its refusals", () => {
    const hits = sources("src").filter(f =>
      /friend\.invite-(accept|create)|friend-invite\.used|FRIEND_INVITE_|FRIEND_ALREADY/.test(
        read(f),
      ),
    );
    // MUTATION: a branch for `friend.invite-accept` left in the flusher or the failure handler.
    expect(hits).toEqual([]);
  });
});

describe("the Friends screen's empty state", () => {
  it("opens the add-friend chooser, as the header + does, not the search alone", () => {
    const screen = read("src/features/friends/screens/FriendsScreen.tsx");
    // MUTATION: the empty state back on the search modal — a person with no
    // friends is offered no QR code.
    expect(screen).toContain('emptyStateAction={{ label: "Add friend", onPress: openAddFriend }}');
    expect(screen).toContain('router.push("/friend/add" as never)');
    expect(screen).not.toContain("UserSearchModal");
  });
});

describe("a code of a friend already made", () => {
  // MUTATION: the flag dropped from the already-contact branch — the scanner reads
  // "You are now friends" for a friendship this scan did not make.
  it("the scan says so, never 'now friends'", () => {
    const hook = read(ACCEPT_HOOK);
    const branch = hook.slice(hook.indexOf("err.code === DM_ALREADY_CONTACT"));
    expect(branch.slice(0, branch.indexOf("return;"))).toContain("alreadyFriends: true");
    expect(read(CONFIRM)).toContain("alreadyFriends={state.alreadyFriends === true}");
    const result = read("src/features/friends/components/FriendAddedResult.tsx");
    expect(result).toContain("You're already friends with ${name}.");
    expect(result).toContain('"You\'re already friends."');
  });
});
