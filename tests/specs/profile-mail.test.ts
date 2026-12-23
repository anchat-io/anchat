/**
 * Profile mail is SEALED WHEN SENT and only if
 * still owed, and RECEIVED through the one opener the device's mail goes through.
 *
 * The first half drives `prepareProfileMail` (what the outbox flusher calls); the
 * second drives `drainDeviceMail` end to end with a fake opener and the real
 * ProfileDistribution over real SQLite, so the A9 refusals are proved where the
 * mail actually arrives.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { inSessionSendLane } from "@/data/crypto/v2/sessionSendLane";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { LABEL_SESSION_CONFIRM, openLabelled, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { ConcurrentStateWrite } from "@/data/repositories/ConcurrentStateWrite";
import {
  LABEL_PROFILE_GRANT,
  LABEL_PROFILE_KEYS,
  LABEL_PROFILE_WANT,
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_KEYS,
  MAIL_KIND_PROFILE_WANT,
  decodeOwnRoot,
  decodeProfileGrant,
  decodeProfileWant,
  encodeOwnRoot,
  encodeProfileGrant,
} from "@/data/crypto/v2/profileGrant";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { drainDeviceMail } from "@/infrastructure/sync/deviceMail";
import { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import {
  mailPayload,
  prepareProfileMail,
  readProfileMail,
  type PrepareProfileMailDeps,
  type ProfileMailRequest,
} from "@/infrastructure/profile/profileMail";
import {
  SELF,
  SELF_DEVICE,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.db.close());

const key = (n: number) => new Uint8Array(32).fill(n);

describe("sealing a row when it is sent", () => {
  let sealedPlaintexts: Uint8Array[];
  let sealCalls: number;
  let commitFailures: number;
  let stored: Array<Record<string, unknown>>;
  let targetFor: (u: string, d: string) => { target: unknown | null };
  let audience: { value: { tier: 1 | 2 } | null };

  function deps(over: Partial<PrepareProfileMailDeps> = {}): PrepareProfileMailDeps {
    return {
      selfUserId: SELF,
      selfDeviceId: async () => SELF_DEVICE,
      keys: h.keys,
      audienceOf: async () =>
        audience.value
          ? {
              userId: "bob",
              tier: audience.value.tier,
              acceptedDirect: true,
              askedByOwner: false,
              coMember: false,
              blocked: false,
            }
          : null,
      pairCode: async () => ({ code: "ABC234", seq: 7 }),
      isIncognito: async () => false,
      directCrypto: {
        deviceTarget: (async (u: string, d: string) => ({
          trust: {},
          ...targetFor(u, d),
        })) as never,
        sealToDevices: (async (input: {
          targets: Array<{ deviceId: string }>;
          plaintext: Uint8Array | ((suite: number) => Uint8Array);
        }) => {
          sealCalls += 1;
          // Resolved for a suite-1 session: the mail names its own session's suite.
          sealedPlaintexts.push(
            typeof input.plaintext === "function" ? input.plaintext(1) : input.plaintext,
          );
          return {
            envelopes: new Map(input.targets.map(t => [t.deviceId, new Uint8Array([2, 9, 9])])),
            sessions: [],
            refused: [],
          };
        }) as never,
        commitSessions: (async () => {
          if (commitFailures > 0) {
            commitFailures -= 1;
            throw new ConcurrentStateWrite("a session");
          }
          return async () => undefined;
        }) as never,
      },
      db: h.db,
      deviceNowMs: () => Date.parse("2026-11-02T12:00:00.000Z"),
      ...over,
    };
  }
  const store = async (_tx: unknown, sealed: Record<string, unknown>) => void stored.push(sealed);
  const grantReq = (over: Partial<ProfileMailRequest> = {}): ProfileMailRequest => ({
    mailId: "m1",
    recipientUserId: "bob",
    recipientDeviceId: "bob-1",
    intent: { kind: MAIL_KIND_PROFILE_GRANT, epoch: 2, tier: PROFILE_TIER_FULL, recordedAt: "t0" },
    ...over,
  });

  beforeEach(() => {
    sealedPlaintexts = [];
    sealCalls = 0;
    commitFailures = 0;
    stored = [];
    audience = { value: { tier: PROFILE_TIER_FULL } };
    targetFor = (u, d) => ({ target: { userId: u, deviceId: d } });
  });

  it("a grant is sealed under its own label with the key derived NOW from the root, and stored in the row", async () => {
    const root = await h.giveRoot(2, 6);
    const out = await prepareProfileMail(grantReq(), store, deps());
    expect(out.kind).toBe("sealed");
    expect(stored).toHaveLength(1);
    expect(stored[0].envelope).toBe(toBase64(new Uint8Array([2, 9, 9])));
    const g = decodeProfileGrant(openLabelled(sealedPlaintexts[0], LABEL_PROFILE_GRANT, 1));
    expect(g.key).toEqual(deriveProfileKey(root, PROFILE_TIER_FULL, SELF, 2));
    expect([g.ownerDeviceId, g.recipientDeviceId, g.versionHint]).toEqual([
      SELF_DEVICE,
      "bob-1",
      6,
    ]);
    // The stored row is the intent plus the envelope: still no key.
    expect(JSON.stringify(stored[0])).not.toContain(Buffer.from(g.key).toString("base64"));
  });

  it("Seals in the device's send lane, after a step already in it has raised its anchor", async () => {
    await h.giveRoot(2, 6);
    let release!: () => void;
    const held = new Promise<void>(r => {
      release = r;
    });
    // Another send step to the same device (a deposit seal), between its commit and its raise.
    const other = inSessionSendLane(SELF, "bob", "bob-1", () => held);
    const out = prepareProfileMail(grantReq(), store, deps());
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    // MUTATION: no lane in `prepareProfileMail` — sealed (and committed) beside the other step.
    expect(sealCalls).toBe(0);
    release();
    await other;
    expect((await out).kind).toBe("sealed");
    expect(sealCalls).toBe(1);
  });

  it("Another account's step to the same device does not hold it", async () => {
    await h.giveRoot(2, 6);
    let release!: () => void;
    const held = new Promise<void>(r => {
      release = r;
    });
    const other = inSessionSendLane("another-account", "bob", "bob-1", () => held);
    // MUTATION: lanes keyed on the peer device alone — held by the old account's step.
    expect((await prepareProfileMail(grantReq(), store, deps())).kind).toBe("sealed");
    release();
    await other;
  });

  it("a row sealed once is read back sealed: the flusher sends the same bytes on a retry, never a second seal", async () => {
    await h.giveRoot(2);
    await prepareProfileMail(grantReq(), store, deps());
    const again = readProfileMail(stored[0]);
    expect(again.sealed?.envelope).toBe(stored[0].envelope);
    expect(sealCalls).toBe(1);
  });

  it("a session that moved under the seal restarts it from the top and stores once", async () => {
    await h.giveRoot(2);
    commitFailures = 1;
    const out = await prepareProfileMail(grantReq(), store, deps());
    expect(out.kind).toBe("sealed");
    expect(sealCalls).toBe(2);
    expect(stored).toHaveLength(1);
  });

  it.each([
    [
      "the account is no longer in the audience (blocked)",
      () => (audience.value = null),
      "not-in-audience",
    ],
    [
      "the audience now gives another tier",
      () => (audience.value = { tier: PROFILE_TIER_CARD }),
      "audience-changed",
    ],
  ])("a grant is moot when %s, and nothing is sealed", async (_n, change, reason) => {
    await h.giveRoot(2);
    change();
    expect(await prepareProfileMail(grantReq(), store, deps())).toEqual({ kind: "moot", reason });
    expect(sealCalls).toBe(0);
    expect(stored).toEqual([]);
  });

  it("a grant for an epoch the account has left is moot (the rotation queued its own)", async () => {
    await h.giveRoot(3);
    expect(await prepareProfileMail(grantReq(), store, deps())).toEqual({
      kind: "moot",
      reason: "epoch-superseded",
    });
  });

  it("no root, no grant", async () => {
    expect(await prepareProfileMail(grantReq(), store, deps())).toEqual({
      kind: "moot",
      reason: "nothing-to-send",
    });
  });

  it("a device the roster no longer lists is moot", async () => {
    await h.giveRoot(2);
    targetFor = () => ({ target: null });
    expect(await prepareProfileMail(grantReq(), store, deps())).toEqual({
      kind: "moot",
      reason: "device-gone",
    });
  });

  it("a want is sealed as a want, naming the requester device", async () => {
    const req: ProfileMailRequest = {
      mailId: "m2",
      recipientUserId: "bob",
      recipientDeviceId: "bob-1",
      intent: {
        kind: MAIL_KIND_PROFILE_WANT,
        ownerUserId: "bob",
        tier: PROFILE_TIER_CARD,
        epochHeld: 1,
      },
    };
    expect((await prepareProfileMail(req, store, deps())).kind).toBe("sealed");
    const w = decodeProfileWant(openLabelled(sealedPlaintexts[0], LABEL_PROFILE_WANT, 1));
    expect(w).toMatchObject({
      requesterUserId: SELF,
      requesterDeviceId: SELF_DEVICE,
      ownerUserId: "bob",
      epochHeld: 1,
    });
  });

  it("a root mail goes only to this account's own devices, and carries the root and the pair code and NO contact key", async () => {
    const root = await h.giveRoot(2, 4);
    await h.db.runInTransaction(tx =>
      h.keys.storeInbound(
        { ownerUserId: "bob", tier: PROFILE_TIER_CARD, epoch: 1, key: key(5) },
        "t",
        tx,
      ),
    );
    const req: ProfileMailRequest = {
      mailId: "m3",
      recipientUserId: SELF,
      recipientDeviceId: "dev-me-2",
      intent: { kind: MAIL_KIND_PROFILE_KEYS },
    };
    expect((await prepareProfileMail(req, store, deps())).kind).toBe("sealed");
    const plaintext = openLabelled(sealedPlaintexts[0], LABEL_PROFILE_KEYS, 1);
    const m = decodeOwnRoot(plaintext);
    expect(m.root).toEqual({ key: root, epoch: 2, version: 4 });
    expect(m.pairCode).toBe("ABC234");
    expect(m.pairCodeSeq).toBe(7);
    // bob's key is held by this device and is nowhere in the mail: it travels in the keyring.
    expect(Buffer.from(plaintext).includes(Buffer.from(key(5)))).toBe(false);
    // Not to anyone else's device, whatever the row says.
    expect(await prepareProfileMail({ ...req, recipientUserId: "bob" }, store, deps())).toEqual({
      kind: "moot",
      reason: "not-an-own-device",
    });
  });

  it("a device with no root has nothing to send", async () => {
    expect(
      await prepareProfileMail(
        {
          mailId: "m4",
          recipientUserId: SELF,
          recipientDeviceId: "dev-me-2",
          intent: { kind: MAIL_KIND_PROFILE_KEYS },
        },
        store,
        deps(),
      ),
    ).toEqual({ kind: "moot", reason: "nothing-to-send" });
  });

  it("a pair-code mail goes from a device with no root, with the code at its server seq", async () => {
    // MUTATION: the pair-code mail moot without a root (as the root's mail is) — a device in
    // recovery that rotates the code never hands it on, and its siblings keep a dead one.
    const req: ProfileMailRequest = {
      mailId: "m5",
      recipientUserId: SELF,
      recipientDeviceId: "dev-me-2",
      intent: { kind: MAIL_KIND_PROFILE_KEYS, pairCode: true },
    };
    expect((await prepareProfileMail(req, store, deps())).kind).toBe("sealed");
    const m = decodeOwnRoot(openLabelled(sealedPlaintexts[0], LABEL_PROFILE_KEYS, 1));
    expect(m).toEqual({ root: null, pairCode: "ABC234", pairCodeSeq: 7 });
    // The intent survives the row.
    expect(readProfileMail(mailPayload(req)).request).toEqual(req);
    // A code this device drew and the server has not accepted (no seq) is no one's to hand on.
    expect(
      await prepareProfileMail(
        { ...req, mailId: "m6" },
        store,
        deps({ pairCode: async () => ({ code: "", seq: 0 }) }),
      ),
    ).toEqual({ kind: "moot", reason: "nothing-to-send" });
  });

  it("a row payload names the intent and survives read -> write", () => {
    const req = grantReq();
    expect(readProfileMail(mailPayload(req)).request).toEqual(req);
    expect(() => readProfileMail({ ...mailPayload(req), kind: "session.confirm" })).toThrow();
  });
});

describe("receiving through the device's mail drain, A9", () => {
  const ratchet = (id: string) => ({
    envelope: toBase64(new Uint8Array([2, id.length])),
  });
  type Mail = {
    mail_id: string;
    sender_user_id: string;
    sender_device_id: string;
    kind: string;
    envelope: string;
  };
  const mail = (id: string, kind: string, over: Partial<Mail> = {}): Mail => ({
    mail_id: id,
    sender_user_id: "bob",
    sender_device_id: "bob-1",
    kind,
    ...ratchet(id),
    ...over,
  });

  function infraFor(
    rows: Mail[],
    open: (
      n: number,
    ) =>
      { ok: true; plaintext: Uint8Array; senderDeviceId?: string } | { ok: false; reason: string },
  ) {
    const acked: string[][] = [];
    const committed: number[] = [];
    const value = {
      db: h.db,
      // The page's wrap key, as the stack holds it (`withWrapKeyHeld`); the fake opener reads none.
      holdWrapKey: <T>(work: (held: HeldWrapKey) => Promise<T>) =>
        work(new HeldWrapKey("root", new Uint8Array(32))),
      devicePrekeySecretRepo: { findIdentity: async () => ({ device_id: SELF_DEVICE }) },
      profileDistribution: h.dist,
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) => {
          if (op === "device-mail.fetch") return { mail: rows.splice(0), has_more: false };
          if (op === "device-mail.ack") {
            acked.push(payload.mail_ids as string[]);
            return {};
          }
          throw new Error(`unexpected op ${op}`);
        },
      },
      directCrypto: {
        openEnvelopeRaw: async ({ envelope }: { envelope: Uint8Array }) => {
          const o = open(envelope[1]);
          if (!o.ok) return o;
          return {
            ok: true,
            suite: 1,
            plaintext: o.plaintext,
            senderDeviceId: o.senderDeviceId ?? "bob-1",
            confirmed: false,
            commit: async () => {
              committed.push(envelope[1]);
              return async () => undefined;
            },
          };
        },
      },
    };
    return { infra: value as never, acked, committed };
  }

  const grantMail = (over: Parameters<typeof encodeProfileGrant>[0]) =>
    sealLabelled(LABEL_PROFILE_GRANT, encodeProfileGrant(over), 1);
  const honest = {
    ownerUserId: "bob",
    ownerDeviceId: "bob-1",
    recipientUserId: SELF,
    recipientDeviceId: SELF_DEVICE,
    tier: PROFILE_TIER_FULL as 1,
    epoch: 2,
    key: key(4),
    versionHint: 1,
  };

  it("an honest grant is stored, its session committed in the same transaction, and the mail acknowledged", async () => {
    const { infra, acked, committed } = infraFor([mail("g1", "profile.grant")], () => ({
      ok: true,
      suite: 1,
      plaintext: grantMail(honest),
    }));
    await drainDeviceMail(infra);
    expect(committed).toEqual([2]);
    expect(acked).toEqual([["g1"]]);
    expect((await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL))?.key).toEqual(key(4));
    expect(h.profileReads).toEqual([{ ids: ["bob"], reason: "grant-stored" }]);
  });

  it("a forged grant (the session proves bob, the payload names victim) stores nothing and is still taken, not served for ever", async () => {
    const { infra, acked } = infraFor([mail("g1", "profile.grant")], () => ({
      ok: true,
      suite: 1,
      plaintext: grantMail({ ...honest, ownerUserId: "victim", ownerDeviceId: "victim-1" }),
    }));
    await drainDeviceMail(infra);
    expect(await h.keys.getInboundFresh("victim", PROFILE_TIER_FULL)).toBeNull();
    expect(acked).toEqual([["g1"]]);
  });

  it("the identity judged is the SESSION'S device, not the sender_device_id column the server serves", async () => {
    const { infra } = infraFor(
      [mail("g1", "profile.grant", { sender_device_id: "bob-1" })],
      () => ({ ok: true, plaintext: grantMail(honest), senderDeviceId: "mallory-device" }),
    );
    await drainDeviceMail(infra);
    expect(await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL)).toBeNull();
  });

  it("a mail sealed under another kind's label is committed to nothing", async () => {
    const { infra, committed } = infraFor([mail("g1", "profile.grant")], () => ({
      ok: true,
      suite: 1,
      plaintext: sealLabelled(LABEL_SESSION_CONFIRM, "", 1),
    }));
    await drainDeviceMail(infra);
    expect(committed).toEqual([]);
    expect(await h.keys.listInbound()).toEqual([]);
  });

  it("a CONFIRM envelope is a profile mail: the responder's messages carry the proof until a reply", async () => {
    // The grant answering a want that arrived as a handshake
    // came back as a CONFIRM, and refusing it dropped the grant for good.
    const { infra, committed, acked } = infraFor(
      [mail("g1", "profile.grant", { envelope: toBase64(new Uint8Array([3, 2])) })],
      () => ({ ok: true, plaintext: grantMail(honest) }),
    );
    await drainDeviceMail(infra);
    expect(committed).toEqual([2]);
    expect(acked).toEqual([["g1"]]);
  });

  it("mail from a device that cannot be judged yet stays for the next fetch", async () => {
    const { infra, acked } = infraFor([mail("g1", "profile.grant")], () => ({
      ok: false,
      reason: "initiator-unverified",
    }));
    await drainDeviceMail(infra);
    expect(acked).toEqual([]);
  });

  it("a root mail from a device that is not this account's is refused whole; one from its own is applied", async () => {
    const chunk = sealLabelled(
      LABEL_PROFILE_KEYS,
      encodeOwnRoot({ root: { key: key(1), epoch: 3, version: 2 }, pairCode: "", pairCodeSeq: 0 }),
      1,
    );
    const forged = infraFor([mail("k1", "profile.keys")], () => ({ ok: true, plaintext: chunk }));
    await drainDeviceMail(forged.infra);
    expect(await h.keys.getOwnFresh(SELF)).toBeNull();
    const own = infraFor(
      [mail("k2", "profile.keys", { sender_user_id: SELF, sender_device_id: "dev-me-2" })],
      () => ({ ok: true, plaintext: chunk, senderDeviceId: "dev-me-2" }),
    );
    await drainDeviceMail(own.infra);
    expect((await h.keys.getOwnFresh(SELF))?.epoch).toBe(3);
  });

  it("the keys that arrived are NOT mailed to this account's other devices: one keyring row covers any number of mails", async () => {
    h.setDevices(SELF, ["dev-me-2"]);
    const { infra } = infraFor([mail("g1", "profile.grant"), mail("g22", "profile.grant")], n => ({
      ok: true,
      suite: 1,
      plaintext: grantMail({ ...honest, ownerUserId: "bob", epoch: n }),
    }));
    await h.giveRoot(1);
    await drainDeviceMail(infra);
    await h.settle();
    // The contacts' keys reach the other devices through the keyring object, never through mail.
    expect(h.mail().filter(m => m.kind === MAIL_KIND_PROFILE_KEYS)).toHaveLength(0);
    const rows = h.db.raw.prepare(`SELECT op FROM outbox WHERE op = 'keyring.publish'`).all();
    expect(rows).toHaveLength(1);
  });

  it("an owner whose conversation is not shared still can't make us store a key we weren't granted: a want is not a grant", async () => {
    conversation(h, "d", "DIRECT", SELF);
    member(h, "d", SELF);
    member(h, "d", "bob");
    const { infra } = infraFor([mail("w1", "profile.want")], () => ({
      ok: true,
      suite: 1,
      plaintext: sealLabelled(LABEL_PROFILE_WANT, new Uint8Array(0), 1),
    }));
    await drainDeviceMail(infra);
    expect(await h.keys.listInbound()).toEqual([]);
  });
});
