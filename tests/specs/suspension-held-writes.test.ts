/**
 * What a suspended account's held writes do,
 * and how they are drawn.
 *
 *   1. A request to someone new (`dm.request`) is HELD while the local
 *      suspension row holds: the delivery plane carries no account, so the
 *      server cannot refuse it, and the blind intro tokens a phone already holds
 *      cannot be revoked (the server refuses only to ISSUE more, intro-issue).
 *      Freed at the lift. Other delivery-plane writes (a contact's message, an
 *      accept) are never held.
 *   2. A held write has a named state: a public group's message whose send the
 *      suspension holds is `send_hold: "SUSPENDED"` in the enriched read (list
 *      and single row alike), drawn SUSPENDED (`receiptStatusOf`, one place) with
 *      its own mark and note; the own profile's held edits are counted for the
 *      Settings hero; a friend QR's held scan says so.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { layReinstated, laySuspension } from "@/data/repositories/AccountSuspensionRepository";
import {
  HELD_FIRST_CONTACT_OPS,
  NOT_ROUTER_OPS,
  isGatedWhileSuspended,
} from "@/shared/suspensionOps";
import { receiptStatusOf } from "@/shared/messageHelpers";
import { statusMarkOf } from "@/ui/MessageStatusIndicator/statusMark";
import { messageSuspendedNote } from "@/shared/errorMessages";
import { suspendedProfileText } from "@/features/reports/suspensionText";
import { pendingOf } from "@/features/friends/hooks/useFriendInviteAccept";
import { PROFILE_WRITE_OPS } from "@/presentation/hooks/useAccountSuspension";

const ROOT = join(__dirname, "..", "..");
const NOTHING_UPLOADING = { kind: "none" } as const;

let f: LocalDbFixture;
let outbox: OutboxRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
});
afterEach(async () => f.close());

const queue = (
  op: string,
  payload: Record<string, unknown> = {},
  key = op + Math.random(),
  conversationId?: string,
) =>
  f.db.runInTransaction(tx =>
    outbox.enqueue(tx, { op, idempotency_key: key, payload, conversation_id: conversationId }),
  );
const due = async () => (await outbox.peekDue(50)).map(r => r.op).sort();
const suspend = (until: number | null = null) =>
  f.db.runInTransaction(tx =>
    laySuspension(tx, { user_id: "me", reason: "spam", until, lifted: false, seq: 5 }),
  );
const lift = () => f.db.runInTransaction(tx => layReinstated(tx, "me", 6));

describe("a request to someone new is held while the account is suspended", () => {
  it("is judged held, unlike every other delivery-plane write", () => {
    // MUTATION: dm.request back among NOT_ROUTER_OPS — a suspended phone spends its token stock.
    expect(isGatedWhileSuspended("dm.request", {}, "me")).toBe(true);
    expect(Object.keys(NOT_ROUTER_OPS)).not.toContain("dm.request");
    for (const why of Object.values(HELD_FIRST_CONTACT_OPS)) expect(why.length).toBeGreaterThan(10);
    expect(isGatedWhileSuspended("dm.send", {}, "me")).toBe(false);
    expect(isGatedWhileSuspended("dm.accept", {}, "me")).toBe(false);
  });

  it("the selector holds it and the lift frees it; a contact's message goes", async () => {
    const request = await queue("dm.request", { peer_user_id: "stranger" }, "r1", "c-new");
    await queue("dm.send", { message_id: "d1" });
    await queue("dm.accept", { peer_user_id: "asker" });
    await suspend();
    expect(await due()).toEqual(["dm.accept", "dm.send"]);
    expect(await outbox.countDueOrInflight()).toBe(2);
    expect(await outbox.isHeldBySuspension(request.outbox_id)).toBe(true);
    await lift();
    expect(await due()).toEqual(["dm.accept", "dm.request", "dm.send"]);
    expect(await outbox.isHeldBySuspension(request.outbox_id)).toBe(false);
  });

  it("a suspension whose until has passed holds no request", async () => {
    await queue("dm.request", { peer_user_id: "stranger" });
    await suspend(Date.now() - 1000);
    expect(await due()).toEqual(["dm.request"]);
  });

  it("the server refuses to issue intro, lookup and verify tokens to a suspended account", () => {
    // The other half: the issue is refused (intro-issue), the stock already held is the client's.
    const fn = readFileSync(join(ROOT, "serverless", "intro-issue", "function.go"), "utf8");
    expect(fn).toMatch(
      /!oh\.TokenPurposeOpenToSuspended\(req\.Purpose\) && !oh\.AckUnlessNotSuspended\(caller\)/,
    );
  });

  it("the compose screen, the sent request and a friend QR's scan say why", () => {
    expect(pendingOf({ status: "PENDING", terminal: 0 }, true)).toBe("suspended");
    // MUTATION: the hold read as nothing — the scan spins on "Adding your friend" until the lift.
    expect(pendingOf({ status: "PENDING", terminal: 0 }, false)).toBeNull();
    expect(pendingOf({ status: "SYNCED", terminal: 0 }, false)).toBe("delivered");
    const card = readFileSync(
      join(ROOT, "src/features/chats/components/SentRequestCard/SentRequestCard.tsx"),
      "utf8",
    );
    expect(card).toContain('sendHold === "SUSPENDED"');
    const requests = readFileSync(
      join(ROOT, "src/presentation/hooks/useMessageRequests.ts"),
      "utf8",
    );
    expect(requests).toMatch(/o\.op = 'dm\.request'[\s\S]*HELD_BY_SUSPENSION\("o"\)/);
    const compose = readFileSync(
      join(ROOT, "src/features/chats/screens/ComposeScreen.tsx"),
      "utf8",
    );
    expect(compose).toContain("SUSPENDED_REQUEST_COMPOSE_TEXT");
  });
});

describe("a held message is drawn as held", () => {
  const ownPending = (id: string, conversationId: string) =>
    f.db.execute(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, client_status)
       VALUES (?, ?, 'me', 'anc3:own', '2026-11-26T10:00:00.000Z', 'PENDING')`,
      [id, conversationId],
    );

  it("the enriched read names the hold, list and single row alike, and the lift clears it", async () => {
    const messages = new MessageRepository(f.db as never);
    await ownPending("m1", "public");
    await queue("message.create", { message_id: "m1" }, "m1", "public");
    await ownPending("d1", "dm");
    await queue("dm.send", { message_id: "d1" }, "d1", "dm");
    await suspend();

    const list = await messages.listByConversationEnriched("public", { lo: 0, hi: null });
    // MUTATION: the hold not read — the message shows a clock forever.
    expect(list.map(r => [r.message_id, r.send_hold])).toEqual([["m1", "SUSPENDED"]]);
    expect((await messages.findByIdEnriched("m1"))!.send_hold).toBe("SUSPENDED");
    expect((await messages.findByIdEnriched("d1"))!.send_hold).toBeNull();

    await lift();
    expect((await messages.findByIdEnriched("m1"))!.send_hold).toBeNull();
    const after = await messages.listByConversationEnriched("public", { lo: 0, hi: null });
    expect(after.map(r => r.send_hold)).toEqual([null]);
  });

  it("is its own status, mark and note — never a clock, a pause or red", () => {
    expect(receiptStatusOf("PENDING", false, "SUSPENDED")).toBe("SUSPENDED");
    expect(receiptStatusOf("PENDING", false)).toBe("SENDING");
    // A hold names only an unsent message: a settled one is drawn by its own state.
    expect(receiptStatusOf("PARKED", false, "SUSPENDED")).toBe("PARKED");
    const mark = statusMarkOf("SUSPENDED", NOTHING_UPLOADING);
    expect(mark.kind).toBe("suspended");
    expect(mark.label).toBe("Not sent — your account is suspended");
    expect(messageSuspendedNote()).toContain("sent automatically when the suspension is lifted");
  });
});

describe("the own profile's held edits", () => {
  it("are counted while the suspension holds, and nothing after the lift", async () => {
    await queue("profile.publish", { user_id: "me", fields: ["bio"] });
    await queue("username.set", { user_id: "me", username: "x" });
    await queue("user-settings.update", { user_id: "me", changes: { theme: "DARK" } });
    expect(await outbox.countHeldBySuspension(PROFILE_WRITE_OPS, "me")).toBe(0);
    await suspend();
    // MUTATION: an open write counted — the hero says changes wait that went out.
    expect(await outbox.countHeldBySuspension(PROFILE_WRITE_OPS, "me")).toBe(2);
    await lift();
    expect(await outbox.countHeldBySuspension(PROFILE_WRITE_OPS, "me")).toBe(0);
  });

  it("says which: changes waiting now, or that changes will wait", () => {
    expect(suspendedProfileText(true)).toContain("not published yet");
    expect(suspendedProfileText(false)).toBe("Profile changes wait until your suspension ends.");
  });
});
