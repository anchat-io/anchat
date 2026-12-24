/**
 * This device's mail: what is taken, what waits, and
 * that each envelope is opened and saved in one transaction.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { drainDeviceMail } from "@/infrastructure/sync/deviceMail";
import { logger } from "@/infrastructure/logger";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { LABEL_SESSION_CONFIRM, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { Tx, TxOptions } from "@/infrastructure/db";

const enc = (text: string) => new TextEncoder().encode(text);

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(() => f.close());

/** A CONFIRM envelope (kind 3) whose second byte names the mail in the fakes. */
const mail = (id: string, kind = "session.confirm", envelopeKind = 3) => ({
  mail_id: id,
  sender_user_id: "alice",
  sender_device_id: "ios-a",
  kind,
  envelope: toBase64(new Uint8Array([envelopeKind, id.length])),
});

type Opened =
  | { ok: true; plaintext: string; confirmed?: boolean }
  | { ok: false; reason: string; recover?: boolean; detail?: string }
  | "throws";

function infra(
  pages: Array<{ mail: unknown[]; has_more?: boolean }>,
  open: (id: number) => Opened,
) {
  const acked: string[][] = [];
  const committed: number[] = [];
  const recovered: number[] = [];
  /** Each page's key hold, each open's key and each take's transaction origin. */
  const holds: HeldWrapKey[] = [];
  const openedWith: Array<HeldWrapKey | undefined> = [];
  const origins: Array<string | undefined> = [];
  let holdsOpen = 0;
  const value = {
    db: {
      runInTransaction: <T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions) => {
        origins.push(opts?.origin);
        // MUTATION: the key read inside a take's transaction — no page hold is open here.
        if (holdsOpen === 0) throw new Error("a take's transaction began with no key held");
        return f.db.runInTransaction(fn, opts);
      },
    },
    holdWrapKey: async <T>(work: (held: HeldWrapKey) => Promise<T>): Promise<T> => {
      const held = new HeldWrapKey("root", new Uint8Array(32).fill(7));
      holds.push(held);
      holdsOpen += 1;
      try {
        return await work(held);
      } finally {
        holdsOpen -= 1;
        held.wipe();
      }
    },
    devicePrekeySecretRepo: { findIdentity: async () => ({ device_id: "pixel-b" }) },
    // Profile mail is its own spec (profile-mail.test.ts); a confirm drain has none to hand on.
    profileDistribution: { afterDrain: () => undefined },
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "device-mail.fetch") {
          expect(payload.device_id).toBe("pixel-b");
          const page = pages.shift();
          if (!page) throw new Error("fetched a page nobody serves");
          return page;
        }
        if (op === "device-mail.ack") {
          acked.push(payload.mail_ids as string[]);
          return { deleted: (payload.mail_ids as string[]).length };
        }
        throw new Error(`unexpected op ${op}`);
      },
    },
    directCrypto: {
      openEnvelopeRaw: async ({ envelope, held }: { envelope: Uint8Array; held?: HeldWrapKey }) => {
        openedWith.push(held);
        const n = envelope[1];
        const o = open(n);
        if (o === "throws") throw new Error("a row that will not open");
        if (o.ok) {
          return {
            ok: true,
            suite: 1,
            // "" is a confirm: content-free, and labelled as one.
            plaintext:
              o.plaintext === "" ? sealLabelled(LABEL_SESSION_CONFIRM, "", 1) : enc(o.plaintext),
            senderDeviceId: "ios-a",
            confirmed: o.confirmed ?? true,
            commit: async () => {
              committed.push(n);
              return async () => undefined;
            },
          };
        }
        return {
          ok: false,
          reason: o.reason,
          ...(o.detail ? { detail: o.detail } : {}),
          ...(o.recover ? { recover: async () => void recovered.push(n) } : {}),
        };
      },
    },
  };
  return { infra: value as never, acked, committed, recovered, holds, openedWith, origins };
}

it("holds the wrap key once per page for every take of it, each take labelled device-mail", async () => {
  const {
    infra: i,
    committed,
    holds,
    openedWith,
    origins,
  } = infra(
    [
      { mail: [mail("m1"), mail("m22")], has_more: true },
      { mail: [mail("m333")], has_more: false },
    ],
    () => ({ ok: true, plaintext: "" }),
  );
  await drainDeviceMail(i);
  expect(committed).toEqual([2, 3, 4]);
  // MUTATION: a hold per mail, or none — the Keychain asked per take, inside its transaction.
  expect(holds).toHaveLength(2);
  expect(openedWith).toEqual([holds[0], holds[0], holds[1]]);
  expect(holds.every(h => !h.held())).toBe(true);
  // MUTATION: unlabelled — the drain's turns read as "unlabelled" in the lane's log.
  expect(origins).toEqual(["device-mail", "device-mail", "device-mail"]);
});

it("opens each confirm, saves its session, and acknowledges what it took", async () => {
  const {
    infra: i,
    acked,
    committed,
  } = infra([{ mail: [mail("m1"), mail("m22")], has_more: false }], () => ({
    ok: true,
    suite: 1,
    plaintext: "",
  }));
  await drainDeviceMail(i);
  expect(committed).toEqual([2, 3]);
  expect(acked).toEqual([["m1", "m22"]]);
});

it("opens a profile mail with the page's wrap key too", async () => {
  const {
    infra: i,
    holds,
    openedWith,
    origins,
  } = infra([{ mail: [mail("m1", "profile.grant")], has_more: false }], () => ({
    ok: false,
    reason: "no-session",
  }));
  await drainDeviceMail(i);
  // MUTATION (`takeProfileMail` not handed the key): its open reads the Keychain inside its
  //   transaction.
  expect(openedWith).toEqual([holds[0]]);
  expect(origins).toEqual(["device-mail"]);
});

it("keeps mail from a device it cannot judge yet, and takes the rest", async () => {
  const { infra: i, acked } = infra(
    [{ mail: [mail("m1"), mail("m22"), mail("m333")], has_more: false }],
    n =>
      n === 3
        ? { ok: false, reason: "initiator-unverified" }
        : n === 4
          ? { ok: false, reason: "no-session" }
          : { ok: true, plaintext: "" },
  );
  await drainDeviceMail(i);
  // MUTATION: everything acknowledged — a confirm from a device a roster
  // refresh would list is lost.
  // MUTATION: nothing refused acknowledged — a dead one served forever.
  expect(acked).toEqual([["m1", "m333"]]);
});

it("runs the recovery a refusal owes", async () => {
  const {
    infra: i,
    recovered,
    acked,
  } = infra([{ mail: [mail("m1")] }], () => ({
    ok: false,
    reason: "key-confirmation-failed",
    recover: true,
  }));
  await drainDeviceMail(i);
  expect(recovered).toEqual([2]);
  expect(acked).toEqual([["m1"]]);
});

it("acknowledges a kind it does not know without opening it", async () => {
  const {
    infra: i,
    acked,
    committed,
  } = infra([{ mail: [mail("m1", "something-newer")] }], () => {
    throw new Error("must not be opened");
  });
  await drainDeviceMail(i);
  expect(committed).toEqual([]);
  expect(acked).toEqual([["m1"]]);
});

it("stops at a page that is all waiting rather than fetching it again", async () => {
  const { infra: i, acked } = infra([{ mail: [mail("m1")], has_more: true }], () => ({
    ok: false,
    reason: "initiator-unlisted",
  }));
  // MUTATION: has_more followed anyway — the same page fetched forever.
  await drainDeviceMail(i);
  expect(acked).toEqual([]);
});

it("stops when its infra is torn down", async () => {
  let live = true;
  const { infra: i, committed } = infra([{ mail: [mail("m1"), mail("m22")] }], () => {
    live = false;
    return { ok: true, plaintext: "" };
  });
  await drainDeviceMail(i, () => live);
  expect(committed).toEqual([2]);
});

it("takes a CONFIRM and nothing else", async () => {
  const {
    infra: i,
    acked,
    committed,
  } = infra(
    [{ mail: [mail("m1", "session.confirm", 4), mail("m22", "session.confirm", 2)] }],
    () => {
      throw new Error("must not be opened");
    },
  );
  await drainDeviceMail(i);
  // MUTATION: any envelope opened — a mailed handshake answered outside every
  // conversation guard, spending a one-time prekey.
  expect(committed).toEqual([]);
  expect(acked).toEqual([["m1", "m22"]]);
});

it("saves nothing for a confirm no session of ours was waiting for", async () => {
  const {
    infra: i,
    acked,
    committed,
  } = infra([{ mail: [mail("m1")] }], () => ({
    ok: true,
    suite: 1,
    plaintext: "",
    confirmed: false,
  }));
  await drainDeviceMail(i);
  // MUTATION: committed anyway — a chain stepped for a message shown nowhere.
  expect(committed).toEqual([]);
  expect(acked).toEqual([["m1"]]);
});

it("leaves a mail that throws and takes the rest", async () => {
  const {
    infra: i,
    acked,
    committed,
  } = infra([{ mail: [mail("m1"), mail("m22"), mail("m333")], has_more: false }], n =>
    n === 3 ? "throws" : { ok: true, plaintext: "" },
  );
  // MUTATION: no per-mail guard — the drain stops at m22 and acknowledges
  // nothing, on every connect.
  await drainDeviceMail(i);
  expect(committed).toEqual([2, 4]);
  expect(acked).toEqual([["m1", "m333"]]);
});

it("takes only a labelled confirm, and commits nothing for anything else", async () => {
  const {
    infra: i,
    acked,
    committed,
  } = infra([{ mail: [mail("m1")] }], () => ({ ok: true, plaintext: "a message body" }));
  await drainDeviceMail(i);
  // MUTATION: any plaintext accepted with the proof — a chain stepped for
  // content shown nowhere, and the initiator settled by something not a confirm.
  expect(committed).toEqual([]);
  expect(acked).toEqual([["m1"]]);
});

describe("a mail that waits for a verdict", () => {
  const waitingInfra = (reason: string, detail?: string) =>
    infra([{ mail: [mail("m1", "profile.grant")], has_more: false }], () => ({
      ok: false,
      reason,
      detail,
    }));

  it("says each waiting take at info with its outcome, why, mail, kind and sender device", async () => {
    const info = jest.spyOn(logger, "info");
    const { infra: i, acked } = waitingInfra("initiator-unlisted", "ios-a: not in roster v7");
    await drainDeviceMail(i);
    // MUTATION: the waiting take not logged — a mail kept on the server for good, and the log silent.
    expect(info).toHaveBeenCalledWith("device_mail.waiting", {
      mailId: "m1",
      kind: "profile.grant",
      senderDeviceId: "ios-a",
      outcome: "initiator-unlisted",
      detail: "ios-a: not in roster v7",
    });
    // The two facts stay apart: a roster that lacks the device, and no roster at all.
    const { infra: j } = waitingInfra(
      "initiator-unverified",
      "ios-a: no verified roster for the account",
    );
    await drainDeviceMail(j);
    expect(info).toHaveBeenCalledWith(
      "device_mail.waiting",
      expect.objectContaining({
        outcome: "initiator-unverified",
        detail: "ios-a: no verified roster for the account",
      }),
    );
    expect(acked).toEqual([]);
    info.mockRestore();
  });

  it("asks again about an unlisted sender on the first fetch of a connection, once", async () => {
    const asked: string[] = [];
    const { infra: i } = waitingInfra("initiator-unlisted", "ios-a: not in roster v7");
    await drainDeviceMail(i, () => true, { onConnect: { recheckSender: u => void asked.push(u) } });
    // MUTATION: no recheck on a connect — the sender stays unlisted for the life of the process.
    expect(asked).toEqual(["alice"]);
  });

  it("asks nothing on a drain that is not a connect's", async () => {
    const { infra: i } = waitingInfra("initiator-unlisted", "ios-a: not in roster v7");
    // The wake and the refresh's own follow-up take the mail without a connect: a loop otherwise.
    await expect(drainDeviceMail(i)).resolves.toBeUndefined();
  });

  it("does not ask about a sender that is only unverified (its refresh is already queued)", async () => {
    const asked: string[] = [];
    const { infra: i } = waitingInfra(
      "initiator-unverified",
      "ios-a: no verified roster for the account",
    );
    await drainDeviceMail(i, () => true, { onConnect: { recheckSender: u => void asked.push(u) } });
    expect(asked).toEqual([]);
  });
});

describe("a sender's follow-up opens that sender's waiting mail only", () => {
  const from = (id: string, sender: string) => ({ ...mail(id), sender_user_id: sender });

  it("after a whole round, another sender's follow-up fetches nothing and opens nothing", async () => {
    let opens = 0;
    let fetched = 0;
    const pages = [
      { mail: [from("m1", "alice")], has_more: false },
      { mail: [from("m1", "alice")], has_more: false },
    ];
    const h = infra(pages, () => {
      opens += 1;
      return { ok: false, reason: "initiator-unverified" };
    });
    const invoke = (h.infra as { rpc: { invoke: (...a: never[]) => unknown } }).rpc.invoke;
    (h.infra as { rpc: { invoke: unknown } }).rpc.invoke = (op: never, p: never) => {
      if (op === "device-mail.fetch") fetched += 1;
      return invoke(op, p);
    };
    await drainDeviceMail(h.infra);
    expect([fetched, opens]).toEqual([1, 1]);
    await drainDeviceMail(h.infra, () => true, { sender: "bob" });
    // MUTATION (the whole drain): a fetch and a failed open per waiting mail, per follow-up.
    expect([fetched, opens]).toEqual([1, 1]);
    expect(h.acked).toEqual([]);
  });

  it("its own sender's follow-up opens it, and leaves another sender's waiting mail unopened", async () => {
    const opened: number[] = [];
    let aliceListed = false;
    const pages = [
      { mail: [from("m1", "alice"), from("m22", "bob")], has_more: false },
      { mail: [from("m1", "alice"), from("m22", "bob")], has_more: false },
    ];
    const h = infra(pages, n => {
      opened.push(n);
      if (n === 2 && aliceListed) return { ok: true, plaintext: "" };
      return { ok: false, reason: "initiator-unlisted" };
    });
    await drainDeviceMail(h.infra);
    expect(opened).toEqual([2, 3]);
    aliceListed = true;
    await drainDeviceMail(h.infra, () => true, { sender: "alice" });
    // MUTATION (not opened): the grant waits for the next connect.
    expect(h.acked).toEqual([["m1"]]);
    // Bob's mail was not opened again by Alice's follow-up.
    expect(opened).toEqual([2, 3, 2]);
  });

  it("a connect opens every waiting mail", async () => {
    const opened: number[] = [];
    const pages = [
      { mail: [from("m1", "alice"), from("m22", "bob")], has_more: false },
      { mail: [from("m1", "alice"), from("m22", "bob")], has_more: false },
    ];
    const h = infra(pages, n => {
      opened.push(n);
      return { ok: false, reason: "initiator-unverified" };
    });
    await drainDeviceMail(h.infra);
    await drainDeviceMail(h.infra, () => true, { onConnect: { recheckSender: () => undefined } });
    expect(opened).toEqual([2, 3, 2, 3]);
  });

  it("before any whole round, a sender's follow-up fetches and opens that sender's mail only", async () => {
    const opened: number[] = [];
    const h = infra([{ mail: [from("m1", "alice"), from("m22", "bob")], has_more: false }], n => {
      opened.push(n);
      return { ok: true, plaintext: "" };
    });
    await drainDeviceMail(h.infra, () => true, { sender: "bob" });
    expect(opened).toEqual([3]);
    expect(h.acked).toEqual([["m22"]]);
  });

  it("a round for one sender cut short leaves every follow-up fetching again", async () => {
    let fetched = 0;
    let go = true;
    const page = () => ({ mail: [from("m1", "alice"), from("m22", "bob")], has_more: false });
    const h = infra([page(), page(), page(), page()], n => {
      // Cut short while Alice's own round reads its page.
      if (n === 2) go = false;
      return { ok: false, reason: "initiator-unverified" };
    });
    const invoke = (h.infra as { rpc: { invoke: (...a: never[]) => unknown } }).rpc.invoke;
    (h.infra as { rpc: { invoke: unknown } }).rpc.invoke = (op: never, p: never) => {
      if (op === "device-mail.fetch") fetched += 1;
      return invoke(op, p);
    };
    await drainDeviceMail(h.infra);
    go = true;
    await drainDeviceMail(h.infra, () => go, { sender: "alice" });
    go = true;
    const before = fetched;
    await drainDeviceMail(h.infra, () => true, { sender: "alice" });
    // MUTATION (the sender forgotten after a cut round): nothing fetched, the mail waits.
    expect(fetched - before).toBe(1);
  });

  it("a whole round that stopped at a page all waiting, with more behind it, knows no sender for sure", async () => {
    let fetched = 0;
    const waiting = { mail: [from("m1", "alice")], has_more: true };
    const h = infra([waiting, { mail: [from("m1", "alice")], has_more: false }], () => ({
      ok: false,
      reason: "initiator-unverified",
    }));
    const invoke = (h.infra as { rpc: { invoke: (...a: never[]) => unknown } }).rpc.invoke;
    (h.infra as { rpc: { invoke: unknown } }).rpc.invoke = (op: never, p: never) => {
      if (op === "device-mail.fetch") fetched += 1;
      return invoke(op, p);
    };
    await drainDeviceMail(h.infra);
    // Bob's mail may sit on the page behind: his follow-up fetches.
    // MUTATION (the round counted whole): Bob's follow-up fetches nothing.
    await drainDeviceMail(h.infra, () => true, { sender: "bob" });
    expect(fetched).toBe(2);
  });

  it("a sender's follow-up while a whole round runs is served by one more round", async () => {
    const opened: number[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>(r => (release = r));
    const page = () => ({ mail: [from("m1", "alice"), from("m22", "bob")], has_more: false });
    const h = infra([page(), page()], n => {
      opened.push(n);
      return { ok: false, reason: "initiator-unverified" };
    });
    const invoke = (h.infra as { rpc: { invoke: (...a: never[]) => Promise<unknown> } }).rpc.invoke;
    let first = true;
    (h.infra as { rpc: { invoke: unknown } }).rpc.invoke = async (op: never, p: never) => {
      if (op === "device-mail.fetch" && first) {
        first = false;
        await gate;
      }
      return invoke(op, p);
    };
    const whole = drainDeviceMail(h.infra);
    const follow = drainDeviceMail(h.infra, () => true, { sender: "alice" });
    release();
    await Promise.all([whole, follow]);
    // The whole round opened both; the follow-up's own round opened Alice's only.
    expect(opened).toEqual([2, 3, 2]);
  });

  it("the waiting reasons are the sender's two (a third must be a sender fact, or widen the rule)", () => {
    const source = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "../../src/infrastructure/sync/deviceMail.ts"),
      "utf8",
    ) as string;
    expect(source).toContain(
      'const WAITS = new Set(["initiator-unverified", "initiator-unlisted"]);',
    );
  });
});
