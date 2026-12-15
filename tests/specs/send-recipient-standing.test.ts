/**
 * A friend's held wallet address is offered to a send only while the friend is shown to be there.
 *
 * Seen on a phone: three friends whose accounts were gone (vanished, forgotten) were still listed
 * on Send for Solana, Ethereum, Base and Bitcoin, with the addresses they shared while alive. A
 * contact that answered is never asked again and an account that is gone never announces, so the
 * last answer was held, and offered, for ever: a send there can lose the funds.
 *
 * Now the answer is offered only while this device holds an open door from the friend, in the
 * relation the answer was given in, and the contact is active (`recipientStanding.ts`). A friend
 * who returns is offered again; nothing is erased. Right before step-up the recipient is
 * confirmed once more: read again, one read through its door, read again
 * (`confirmSendRecipient`).
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { askContactsForWallets } from "@/core/use-cases/wallets/contactWallets";
import {
  confirmSendRecipient,
  doorClockMin,
  recipientStandings,
  type ConfirmRecipientDeps,
  type DoorLiveness,
  type HeldRecipient,
} from "@/core/use-cases/wallets/recipientStanding";
import { loadFriendWallets, readHeldRecipient } from "@/features/wallet/hooks/friendRows";
import { FRIEND_ROW_TOPICS, watchFriendWallets } from "@/features/wallet/hooks/friendWalletsReader";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { friendsOnChain, unconfirmedOnChain } from "@/features/wallet/sendRecipient";
import type { FriendWallet } from "@/features/wallet/hooks/useFriendWallets";
import { DOORS_CHANGED, readContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const SOL = "So1anaAddre55So1anaAddre55So1anaAddre55";
const ETH = "0x00000000000000000000000000000000000000aa";

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

/** Alice (paid, SOL and ETH) and Bob are friends, and Bob holds Alice's answer. */
async function answeredFriends(): Promise<{ A: Party; B: Party }> {
  const A = makeParty("alice");
  const B = makeParty("bob");
  await goLive(A);
  await goLive(B);
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
  const ins = A.db.raw.prepare(
    `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at) VALUES (?, ?, ?, ?, ?, 't')`,
  );
  ins.run("w1", A.userId, "SOL", SOL, 1);
  ins.run("w2", A.userId, "ETH", ETH, 0);
  A.db.raw
    .prepare(`INSERT INTO user_settings (user_id, wallet_cloak_enabled) VALUES (?, 0)`)
    .run(A.userId);
  await askContactsForWallets({
    db: B.db as never,
    outbox: B.deps.outbox,
    doors: B.doors,
    now: () => B.clock.now,
  });
  await deliver(B, A);
  await deliver(A, B);
  return { A, B };
}

const nowOf = (p: Party) => doorClockMin(p.clock.now);

/** Bob's send picker list, as `useFriendWallets` builds it, at `nowMin`. */
async function picker(B: Party, nowMin = nowOf(B)): Promise<FriendWallet[]> {
  return (await loadFriendWallets(B.db as never, B.userId, { nowMin })).map(r => ({
    userId: r.user_id,
    username: r.username,
    handle: "",
    displayName: r.display_name,
    profilePictureUrl: null,
    avatarEncryptionKey: null,
    isCustomAvatar: false,
    conversationId: r.conversation_id,
    addresses: r.addresses,
    walletShare: r.walletShare,
    standing: r.standing,
  }));
}

/** The minute after every door Bob holds from Alice ran out. */
async function afterDoorsExpire(A: Party, B: Party): Promise<number> {
  const contact = await readContact(B.db as never, A.userId);
  const last = Math.max(...(contact?.doors_from_peer ?? []).map(d => d.expires_min));
  return last + 1;
}

/** A copy of Alice's contact record on Bob's device, under another kind, key or body. */
function layRecord(B: Party, from: string, kind: string, key: string, body: string): void {
  const row = B.db.raw
    .prepare(`SELECT * FROM account_records_local WHERE kind = 'contact' AND key = ? LIMIT 1`)
    .get(from) as Record<string, unknown>;
  const copy = { ...row, record_id: `${kind}:${key}:test`, kind, key, body, deleted: 0 };
  const cols = Object.keys(copy);
  B.db.raw
    .prepare(
      `INSERT OR REPLACE INTO account_records_local (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    )
    .run(...cols.map(c => copy[c as keyof typeof copy] as never));
}

describe("the picker offers a friend's address only while a door from them is open", () => {
  it("a live friend is offered on every chain it shared", async () => {
    const { B } = await answeredFriends();
    const list = await picker(B);
    expect(list[0]).toMatchObject({ standing: "confirmed", addresses: { SOL, ETH } });
    expect(friendsOnChain(list, "SOL").map(f => f.userId)).toEqual(["alice"]);
    expect(friendsOnChain(list, "ETH").map(f => f.userId)).toEqual(["alice"]);
  });

  it("a friend whose every door ran out is listed apart on SOL and ETH, its address kept", async () => {
    const { A, B } = await answeredFriends();
    const list = await picker(B, await afterDoorsExpire(A, B));
    // MUTATION (recipientStanding.standingOf, the door not checked): the gone friend is offered.
    expect(list[0]).toMatchObject({ standing: "unconfirmed", addresses: { SOL, ETH } });
    for (const chain of ["SOL", "ETH"] as const) {
      expect(friendsOnChain(list, chain)).toEqual([]);
      expect(unconfirmedOnChain(list, chain).map(f => f.userId)).toEqual(["alice"]);
    }
  });

  it("a friend whose doors were all recorded closed is not offered", async () => {
    const { A, B } = await answeredFriends();
    const contact = await readContact(B.db as never, A.userId);
    for (const d of contact?.doors_from_peer ?? [])
      await B.doors.markClosedNow(A.userId, d.door_id);
    expect((await picker(B))[0].standing).toBe("unconfirmed");
  });

  it("an answer given in another relation is not offered", async () => {
    const { A, B } = await answeredFriends();
    // As if the relation ended and was formed again: the held answer names the old one.
    B.db.raw
      .prepare(`UPDATE wallet_asks SET conversation_id = 'an-earlier-dm' WHERE peer_user_id = ?`)
      .run(A.userId);
    // MUTATION (recipientStanding.standingOf, the conversation not compared): offered.
    expect((await picker(B))[0].standing).toBe("unconfirmed");
  });

  it("a friend that never answered is not offered", async () => {
    const { A, B } = await answeredFriends();
    B.db.raw
      .prepare(`UPDATE wallet_asks SET answered_ms = NULL WHERE peer_user_id = ?`)
      .run(A.userId);
    expect((await picker(B))[0].standing).toBe("unconfirmed");
  });

  it("the standing is read per friend, unknown ids unconfirmed", async () => {
    const { A, B } = await answeredFriends();
    const standings = await recipientStandings(B.db as never, [A.userId, "nobody"], nowOf(B));
    expect([...standings]).toEqual([
      [A.userId, "confirmed"],
      ["nobody", "unconfirmed"],
    ]);
  });

  it("one unreadable contact record makes that friend unconfirmed, and keeps the list", async () => {
    const { A, B } = await answeredFriends();
    // Another friend whose contact record is not JSON.
    layRecord(B, A.userId, "contact", "nobody", "{not json");
    // MUTATION (recipientStandings, rethrown): one bad record empties the picker.
    const standings = await recipientStandings(B.db as never, ["nobody", A.userId], nowOf(B));
    expect(standings.get("nobody")).toBe("unconfirmed");
    expect(standings.get(A.userId)).toBe("confirmed");
  });

  it("a blocked contact is not offered", async () => {
    const { A, B } = await answeredFriends();
    layRecord(B, A.userId, "block", A.userId, '{"blocked":true}');
    // MUTATION (recipientStanding.judgeStanding, the block not read): offered.
    expect((await picker(B))[0].standing).toBe("unconfirmed");
  });

  it("the picker reads again when a door is handed over or closed", async () => {
    // MUTATION (friendWalletsReader.FRIEND_ROW_TOPICS without DOORS_CHANGED): a returning
    // friend stays unreachable until the sheet is opened again.
    expect(FRIEND_ROW_TOPICS).toContain(DOORS_CHANGED);
    const emitter = new ChangeEmitter();
    const fired: Array<() => void> = [];
    let reads = 0;
    const w = watchFriendWallets({
      emitter,
      load: async () => {
        reads++;
        return [];
      },
      publish: () => undefined,
      fail: () => undefined,
      timers: {
        set: fn => fired.push(fn),
        clear: () => undefined,
      },
    });
    emitter.emit(DOORS_CHANGED, { userId: "alice" });
    await new Promise<void>(r => setImmediate(r));
    expect(fired).toHaveLength(1);
    fired[0]();
    await Promise.resolve();
    expect(reads).toBe(1);
    w.dispose();
  });

  it("the confirm-time read sees the held address and standing through the given reader", async () => {
    const { A, B } = await answeredFriends();
    expect(await readHeldRecipient(B.db as never, A.userId, nowOf(B))).toEqual({
      standing: "confirmed",
      addresses: { SOL, ETH },
    });
    expect(
      (await readHeldRecipient(B.db as never, A.userId, await afterDoorsExpire(A, B))).standing,
    ).toBe("unconfirmed");
  });
});

describe("a friend recipient is confirmed once more before step-up", () => {
  const input = { peerUserId: "alice", chain: "ETH", address: ETH };
  const live: HeldRecipient = { standing: "confirmed", addresses: { ETH } };

  function deps(opts: {
    held?: HeldRecipient[];
    door?: DoorLiveness | Error;
  }): ConfirmRecipientDeps & { doorCalls: number } {
    const helds = [...(opts.held ?? [live, live])];
    const d = {
      doorCalls: 0,
      async readHeld() {
        return helds.length > 1 ? helds.shift()! : helds[0];
      },
      async askDoor() {
        d.doorCalls++;
        const door = opts.door ?? "answered";
        if (door instanceof Error) throw door;
        return door;
      },
    };
    return d;
  }

  it("a reachable friend at the picked address is confirmed, with one door read", async () => {
    const d = deps({});
    expect(await confirmSendRecipient(input, d)).toBe("confirmed");
    expect(d.doorCalls).toBe(1);
  });

  it("a friend no longer confirmed locally is unreachable, and its door is not asked", async () => {
    const d = deps({ held: [{ standing: "unconfirmed", addresses: { ETH } }] });
    expect(await confirmSendRecipient(input, d)).toBe("unreachable");
    expect(d.doorCalls).toBe(0);
  });

  it("an address replaced since the pick is not sent to", async () => {
    const other = { standing: "confirmed" as const, addresses: { ETH: "0xbb" } };
    expect(await confirmSendRecipient(input, deps({ held: [other] }))).toBe("changed");
    // MUTATION (recipientStanding.judge, not read again): an announce landing during the door
    // read leaves the old address sent to.
    expect(await confirmSendRecipient(input, deps({ held: [live, other] }))).toBe("changed");
  });

  it("every door answered closed: unreachable", async () => {
    const gone = { standing: "unconfirmed" as const, addresses: { ETH } };
    expect(await confirmSendRecipient(input, deps({ door: "no-door", held: [live, gone] }))).toBe(
      "unreachable",
    );
    // Even if the local read has not caught up, no door that opens means no send.
    expect(await confirmSendRecipient(input, deps({ door: "no-door" }))).toBe("unreachable");
  });

  it("a failed local read is unconfirmed, never a throw that leaves the sheet waiting", async () => {
    const broken: ConfirmRecipientDeps = {
      readHeld: async () => {
        throw new Error("database closed");
      },
      askDoor: async () => "answered",
    };
    // MUTATION (recipientStanding.heldOrUnconfirmed, rethrown): the confirm rejects.
    await expect(confirmSendRecipient(input, broken)).resolves.toBe("unconfirmed");
  });

  it("a proven vanish is gone; an unproven one or a failed read is unconfirmed", async () => {
    expect(await confirmSendRecipient(input, deps({ door: "vanished" }))).toBe("gone");
    expect(await confirmSendRecipient(input, deps({ door: "unverifiable" }))).toBe("unconfirmed");
    // MUTATION (recipientStanding.judge, an error read as confirmed): the send goes blind.
    expect(await confirmSendRecipient(input, deps({ door: new Error("offline") }))).toBe(
      "unconfirmed",
    );
  });
});

describe("both send sheets confirm a friend recipient before step-up", () => {
  const { readFileSync } = jest.requireActual<typeof import("node:fs")>("node:fs");
  const { join } = jest.requireActual<typeof import("node:path")>("node:path");
  const root = join(__dirname, "..", "..", "src", "features", "wallet");

  it.each([["components/SendSheet.tsx"], ["components/SendNFTSheet.tsx"]])("%s", file => {
    const src = readFileSync(join(root, file), "utf8");
    const confirm = src.indexOf("await confirmRecipient(");
    const stepUp = src.indexOf("await requireStepUp(");
    // MUTATION (a sheet without the confirm, or after step-up): a gone friend is sent to.
    expect(confirm).toBeGreaterThan(0);
    expect(confirm).toBeLessThan(stepUp);
    // The dimmed list of friends that cannot be confirmed is shown, never picked.
    expect(src).toContain("unreachable={unreachableFriends}");
  });
});
