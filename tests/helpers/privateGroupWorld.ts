/**
 * Three accounts, one phone each, running a private group END TO END on the real stack: what a phone runs from the tap to the sender key, wired as the composition root
 * wires it, with only the network and the server stood in.
 *
 * REAL on every phone: the LocalDb (laned, emitting after commit) over SQLite with every local
 * migration; the outbox; the `DoorKeeper` and the group log's `PairDoors` over it (the contact
 * records, the door pool, `door.keys` verified by the real `ServedRosterVerifier`, which pins
 * the account key and records the roster in `peer_trust` and says `PEER_ROSTER_ADVANCED`);
 * `buildGroupLogStack` (applier, builder, reader, writer, reach, member keys, runtime) with
 * `RosterClaimVerifier` and `OwnRosterChain` over real signed rosters (`rosterChain.ts`); the
 * controls' inbox (`GroupLogControlInbox`); the screens' flows (`privateGroupFlows.ts`); the
 * sender keys (`makeGroupBodySealer`, `makeSenderKeyRehander` wired by `wireSenderKeyRehand`,
 * `senderKeyApplier`, `makeGroupPayloadOpener`, `SenderKeyStore`); the trust ask of a send
 * (`groupKeyTrustWanted`); the `grp.control` planner (`groupControlPlanner` over
 * `groupFlowPlanner`) and the catalogue's decode (`decodeDmEvent`); the appliers the deposit
 * pipeline hands a control to (`groupLogControlApplier`, `senderKeyApplier`).
 *
 * STANDING IN (stated):
 * - the server: `GroupLogDouble` (log, slots, boxes, tokens) and a door server that answers
 *   `door.keys` through a token with the issuing account's signed roster and device
 *   credentials;
 * - the mailbox: a due `grp.control` row is planned by the real planner and its plaintext
 *   decoded by the real catalogue and handed to the recipient's real applier with the sender the
 *   certificate would name — the pairwise seal and its opening are left out — and only while
 *   the sender holds an open door from the recipient (`DoorKeeper.openDoorFor`); otherwise the
 *   row stays PENDING (AWAITING_DOOR). A delivered row is marked SYNCED;
 * - a group message's deposit: the payload the real sealer makes (the call the planner makes at
 *   plan time) is handed to each member's real opener under the same door rule, and tried again
 *   while the opener waits for the key;
 * - the job runner: work after a commit (`makeAfterCommit`, real) and the stack's jobs are run in
 *   order by `settle`; a job's failure is recorded (`jobErrors`), never swallowed;
 * - the relation road (`refreshPeerTrustCoalesced`): `relationOf`'s rule over the phone's own
 *   `contacts` (a related state is the door road, through `PairDoors.proveDoor`), and anything
 *   else answered `NoSharedConversationError` — every ask is recorded (`relationAsked`);
 * - the profile key a slot carries: empty bytes.
 *
 * NOTHING here reads a log, runs a reach pass or a daily read by hand: `settle` only runs jobs,
 * pumps the log's outbox rows, and delivers mail.
 */
import { heldAccountSigner } from "./accountSigner";
import { randomBytes, sha256 } from "@/data/crypto/core";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { hexOf } from "@/data/crypto/v2/glogWire";
import { rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { decodeDmEvent } from "@/data/crypto/v2/dmEvent";
import { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import {
  getWrapKey,
  openArchiveKeyBytes,
  openSenderKeyCopy,
  sealArchiveKeyBytes,
  sealSenderKeyCopy,
} from "@/data/crypto/v2/secretStore";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupMessageOneShotKeyRepository } from "@/data/repositories/GroupMessageOneShotKeyRepository";
import { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { GroupMessageKeyRepository } from "@/data/repositories/RetryRecordRepositories";
import { drainConversationWipes } from "@/core/use-cases/conversations/wipeConversation";
import { localMemberTrust } from "@/core/use-cases/deviceIdentity/memberTrust";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import type { GroupFlowsRuntime } from "@/core/use-cases/groups/groupFlowsRuntime";
import { groupFlowPlanner } from "@/core/use-cases/groups/groupFlowAppliers";
import {
  makeGroupBodySealer,
  type GroupBodySealerDeps,
} from "@/infrastructure/crypto/groupBodySealer";
import { makeGroupPayloadOpener } from "@/infrastructure/crypto/groupPayloadOpener";
import {
  makeSenderKeyRehander,
  wireSenderKeyRehand,
} from "@/infrastructure/crypto/senderKeyRehander";
import {
  DoorKeeper,
  handedEntry,
  newContact,
  projectHandedDoor,
  readContact,
  type ContactBody,
} from "@/infrastructure/delivery/doorKeeper";
import { makeAfterCommit, type AfterCommit } from "@/infrastructure/delivery/deliveryPorts";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { groupControlOthers, groupLogControlApplier } from "@/infrastructure/delivery/groupPlane";
import { privateChainVerdict, privateNoStateYet } from "@/infrastructure/delivery/groupChainRead";
import type { DepositApplier, DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import { groupControlPlanner, senderKeyApplier } from "@/infrastructure/delivery/senderKeyCarrier";
import { ServedRosterVerifier } from "@/infrastructure/delivery/servedRosterVerifier";
import { GROUP_LOG_CONTROL_TYPES, GroupLogControlInbox } from "@/infrastructure/grouplog/control";
import { groupKeyTrustWanted } from "@/infrastructure/grouplog/keyTrust";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { GROUP_LOG_APPEND_OP } from "@/infrastructure/grouplog/GroupLogWriter";
import { deviceSignerOf, OwnRosterChain } from "@/infrastructure/grouplog/ownDevice";
import { PairDoors } from "@/infrastructure/grouplog/pairDoors";
import { RosterClaimVerifier } from "@/infrastructure/grouplog/rosterClaims";
import { buildGroupLogStack, type GroupLogStack } from "@/infrastructure/grouplog/wiring";
import type { LocalDb } from "@/infrastructure/db/LocalDb";
import type { Tx } from "@/infrastructure/db";
import { ServerClock } from "@/infrastructure/time/ServerClock";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { GRP_CONTROL_OP } from "@/infrastructure/delivery/coMemberContact";

import { cert, iso, T0, TIER_KEY } from "./groupFixtures";
import { GroupLogDouble, TEST_GLOG_RECEIPT_PUB } from "./groupLogDouble";
import { makeLocalDb, type LocalDbFixture } from "./localDb";
import {
  cosignerOf,
  genesis,
  testAccount,
  testDevice,
  wireOf,
  type TestAccount,
  type TestDevice,
} from "./rosterChain";
import { addW1Tables, RecordListDouble, RecordsDouble } from "./w1Relations";
import { GROUP_INVITATION_LAID_IN } from "@/infrastructure/delivery/openedTeller";
import { plainOwnSeal } from "./ownSealDouble";

export type Name = "A" | "B" | "C";
export const NAMES: readonly Name[] = ["A", "B", "C"];

const SEED: Record<Name, number> = { A: 0x31, B: 0x45, C: 0x59 };
/** Long ids, as the server's are. */
export const ACCOUNT: Record<Name, string> = {
  A: "a1a1a1a1-0000-4000-8000-00000000000a",
  B: "b2b2b2b2-0000-4000-8000-00000000000b",
  C: "c3c3c3c3-0000-4000-8000-00000000000c",
};
const DEVICE: Record<Name, string> = { A: "a-pixel", B: "b-iphone", C: "c-seeker" };

const DAY = 86_400_000;
const POOL_SIZE = 48;

export interface Phone {
  name: Name;
  account: string;
  deviceId: string;
  chainAccount: TestAccount;
  chainDevice: TestDevice;
  roster: SignedRoster;
  f: LocalDbFixture;
  db: LocalDb;
  records: RecordsDouble;
  outbox: OutboxRepository;
  keeper: DoorKeeper;
  pairDoors: PairDoors;
  peerTrust: PeerTrustRepository;
  store: GroupLogStore;
  stack: GroupLogStack;
  inbox: GroupLogControlInbox;
  rt: GroupFlowsRuntime;
  sealer: ReturnType<typeof makeGroupBodySealer>;
  opener: ReturnType<typeof makeGroupPayloadOpener>;
  planner: DmRowPlanner;
  appliers: Map<string, DepositApplier>;
  /** Every user the relation road was asked for, and how it answered. */
  relationAsked: Array<{ userId: string; answer: "door" | "no-relation" }>;
  /** The texts this phone opened, by sender account. */
  opened: Array<{ from: string; text: string }>;
  /**
   * The invitations this phone told the person of, in order: `laid-in` at the deposit
   * (`GROUP_INVITATION_LAID_IN`), `judged` by the runtime after its read (`tellInvitation`).
   */
  told: Array<{ conversationId: string; how: "laid-in" | "judged" }>;
}

interface PendingMessage {
  from: Name;
  to: Name;
  payload: Uint8Array;
  tries: number;
}

export class PrivateGroupWorld {
  clock = T0;
  readonly double = new GroupLogDouble(() => this.clock);
  readonly phones = new Map<Name, Phone>();
  /** A door's token → the account that issued it (what the door server answers `door.keys` for). */
  private readonly doorIssuer = new Map<string, Name>();
  private readonly jobs: Array<{ label: string; work: () => Promise<unknown> }> = [];
  readonly jobErrors: Array<{ label: string; error: string }> = [];
  private readonly messages: PendingMessage[] = [];
  /** Messages a recipient's opener refused, with its reason. */
  readonly unopened: Array<{ from: Name; to: Name; reason: string }> = [];
  /** A due `grp.control` row this answers true for is held back (a phone offline for it). */
  holdControl: ((from: Name, to: Name, type: string) => boolean) | null = null;
  /** Run the queued jobs of all phones together (they interleave at each await). */
  concurrent = false;
  /** Every control delivered: from, to, type. */
  readonly delivered: Array<{ from: Name; to: Name; type: string }> = [];
  /** Every account holds a paid plan's certificate (a promotion or a hand-over asks one). */
  paid = false;

  phone(n: Name): Phone {
    const p = this.phones.get(n);
    if (!p) throw new Error(`no phone ${n}`);
    return p;
  }

  private nameOf(account: string): Name {
    const n = NAMES.find(x => ACCOUNT[x] === account);
    if (!n) throw new Error(`no account ${account}`);
    return n;
  }

  // ── the door server ─────────────────────────────────────────────────────

  /** `door.keys` through a token: the issuing account's chain and its device, as served. */
  private doorKeys(token: string, op: string): unknown {
    if (op !== "door.keys") throw new Error(`unexpected door op ${op}`);
    const issuer = this.doorIssuer.get(token);
    if (!issuer) throw Object.assign(new Error("DOOR_CLOSED"), { code: "DOOR_CLOSED" });
    const p = this.phone(issuer);
    const c = signDeviceCredential(p.chainDevice.credential, p.chainAccount.identity);
    return {
      user_id: p.account,
      roster: {
        links: [{ roster_version: p.roster.rosterVersion, ...wireOf(p.roster) }],
        latest_version: p.roster.rosterVersion,
        account_public_key: toBase64(p.chainAccount.identity.publicKey),
        succession_version: 1,
      },
      devices: [
        {
          device_id: p.deviceId,
          mailbox_id: `mb-${p.deviceId}`,
          cred_suite: c.suite,
          ed25519_pub: toBase64(c.ed25519Pub),
          x25519_pub: toBase64(c.x25519Pub),
          mlkem_pub: toBase64(c.mlkemPub),
          delivery_keys_hash: toBase64(c.deliveryKeysHash),
          delivery_x25519_pub: toBase64(new Uint8Array(32)),
          delivery_mlkem_pub: toBase64(new Uint8Array(1184)),
          account_sig: toBase64(c.accountSig),
          cred_created_at: c.createdAt,
          expires_at: c.expiresAt,
          spk_suite: c.suite,
          spk_id: "spk-1",
          spk_seq: 1,
          session_suites: 1,
          x25519_spk_pub: toBase64(new Uint8Array(32)),
          mlkem_spk_pub: toBase64(new Uint8Array(1184)),
          device_sig: toBase64(new Uint8Array(64)),
          spk_created_at: c.createdAt,
        },
      ],
    };
  }

  // ── a phone ─────────────────────────────────────────────────────────────

  /**
   * One account's phone, its stack built. `attached: false` leaves the group log's runtime
   * unattached to the controls' inbox (the device has not finished starting): `attach` does it.
   */
  async addPhone(name: Name, opts: { attached?: boolean } = {}): Promise<Phone> {
    const account = ACCOUNT[name];
    const deviceId = DEVICE[name];
    const chainAccount = testAccount(account, SEED[name]);
    const chainDevice = testDevice(chainAccount, deviceId, SEED[name] + 1, iso(T0 - 2 * DAY));
    const roster = genesis(
      chainAccount,
      chainDevice,
      chainAccount.recovery.publicKey,
      iso(T0 - 3_600_000),
      iso(T0 + 20 * DAY),
    );
    const f = await makeLocalDb();
    addW1Tables(f.raw);
    const db = f.db;
    const nowMs = () => this.clock;
    const records = new RecordsDouble(account, nowMs);
    const outbox = new OutboxRepository(db as never, account);
    const ac = makeAfterCommit(f.emitter, new InfraLifetime());
    // Work after a commit is queued for `settle`, never run inside the commit's own turn.
    const afterCommit: AfterCommit = (tx, work, label) =>
      ac.afterCommit(
        tx,
        async () => {
          this.jobs.push({ label, work });
        },
        label,
      );
    const run = (label: string, work: () => Promise<unknown>) => {
      this.jobs.push({ label, work });
    };
    const keeper = new DoorKeeper({
      db: db as never,
      records,
      recordList: new RecordListDouble(db as never),
      rpc: {
        invoke: async (op: string) => {
          throw new Error(`no rpc in this world: ${op}`);
        },
      },
      outbox,
      selfUserId: account,
      deviceId,
      isPrimary: async () => true,
      ghostTrailOn: async () => false,
      republishDirectory: async () => undefined,
      // The account's records root, for its ring keys.
      recordsRoot: { withRoot: async work => work(new Uint8Array(32).fill(7)) },
      // One device per account here: the own roster lists it alone.
      ownDeviceIds: async () => new Set([deviceId]),
      ownStanding: async () => ({ primary: true, ownDeviceIds: new Set([deviceId]) }),
      heldPeerRosterVersion: async () => null,
      peerRosterDeviceIds: async () => null,
      timing: { doorEpochMs: 3 * DAY },
      now: nowMs,
      serverNowMs: nowMs,
      serverTimeMeasured: () => true,
    });
    const serverClock = new ServerClock(() => this.clock);
    serverClock.observe(T0, T0, T0);
    const peerTrust = new PeerTrustRepository(db as never);
    const verifier = new ServedRosterVerifier({
      selfUserId: account,
      db: db as never,
      peerTrust,
      sessions: new RatchetSessionRepository(db as never),
      revokedIds: new RosterRevokedIdRepository(db as never),
      clock: serverClock,
    });
    const pairDoors = new PairDoors({
      selfUserId: account,
      deviceId,
      doors: keeper,
      records,
      outbox,
      callWithToken: async (token, op) => this.doorKeys(token, op),
      verifier,
      db: db as never,
      nowMs,
      random: () => 0.5,
    });
    // The door pool this device hands doors from, each registered with the door server.
    const nowMin = Math.floor(T0 / 60_000);
    const pool = Array.from({ length: POOL_SIZE }, (_, i) => {
      const token = `tok-${name}-${i}-${hexOf(randomBytes(6))}`;
      this.doorIssuer.set(token, name);
      return {
        door_id: hexOf(sha256(new TextEncoder().encode(token))).slice(0, 32),
        token,
        kind: "contact",
        expires_min: nowMin + 7 * 1440,
      };
    });
    const ownRoster = new OwnRosterRepository(db as never);
    await db.runInTransaction(async tx => {
      await records.put("door-pool", deviceId, { doors: pool }, tx);
      await ownRoster.record(
        {
          user_id: account,
          roster_version: roster.rosterVersion,
          device_ids: deviceId,
          seen_at: iso(T0),
          pending_device_ids: "",
          self_revoked_at: null,
          ...wireOf(roster),
          root_hash: toBase64(rosterLinkHash(roster)),
          self_displaced_at: null,
          contested_device_ids: "",
          account_vanished_at: null,
        },
        tx,
      );
    });
    const rosterChain = new OwnRosterChain({
      selfUserId: account,
      deviceId,
      fetchLinks: async () => [roster],
      accountPublicKey: chainAccount.identity.publicKey,
      recorded: async () => ({
        rosterBlob: serializeRosterBlob(roster),
        accountSig: toBase64(roster.accountSig),
        cosig: toBase64(roster.cosig),
        rootHash: toBase64(rosterLinkHash(roster)),
      }),
      nowMs,
    });
    await rosterChain.refresh();
    const store = new GroupLogStore();
    const senderKeyRepo = new SenderKeyRepository(db as never);
    const phone = {
      name,
      account,
      deviceId,
      chainAccount,
      chainDevice,
      roster,
      f,
      db,
      records,
      outbox,
      keeper,
      pairDoors,
      peerTrust,
      store,
      relationAsked: [],
      opened: [],
      told: [],
    } as unknown as Phone;
    f.emitter.declareCommand(GROUP_INVITATION_LAID_IN);
    f.emitter.on(GROUP_INVITATION_LAID_IN, payload => {
      const { conversationId } = payload as { conversationId: string };
      phone.told.push({ conversationId, how: "laid-in" });
    });
    phone.stack = buildGroupLogStack({
      db,
      store,
      outbox,
      transport: this.double,
      tokens: {
        writeTokens: async n => this.double.issue(n),
        readToken: async () => this.double.issue(1)[0],
      },
      identity: heldAccountSigner(chainAccount.identity),
      selfUserId: account,
      claims: new RosterClaimVerifier({ nowMs }),
      roster: rosterChain,
      device: deviceSignerOf(cosignerOf(chainAccount, chainDevice)),
      groupKeys: {
        current: () => ({ kind: "none" }),
        index: () => null,
        reload: async () => undefined,
      } as never,
      peers: pairDoors,
      ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
      receiptKeys: () => [TEST_GLOG_RECEIPT_PUB],
      profile: async () => ({ bytes: new Uint8Array(0), stamp: "" }),
      onPeerProfile: async () => ({ after: () => undefined }),
      ownDeviceKey: async () => ({ kind: "unknown" as const }),
      nowMs,
      random: () => 0.5,
      afterCommit,
      ownSeal: plainOwnSeal,
      senderKeys: senderKeyRepo,
      readdress: async () => undefined,
      tellInvitation: async conversationId => {
        phone.told.push({ conversationId, how: "judged" });
      },
      run,
      after: () => () => undefined,
      onFailed: f => {
        this.jobErrors.push({ label: `glog.failed:${f.intent}`, error: f.code });
      },
    });
    phone.inbox = new GroupLogControlInbox({ db, nowMs });
    if (opts.attached !== false) await phone.inbox.attach(phone.stack.runtime);
    phone.rt = {
      db,
      selfUserId: account,
      accountPublicKey: chainAccount.identity.publicKey,
      store,
      outbox,
      log: async () => phone.stack,
      ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
      // As the composition root: the key pinned for a contact.
      accountKeyOf: async userId => {
        if (userId === account) return chainAccount.identity.publicKey;
        const pin = await peerTrust.findAccountIdentity(userId, "fresh");
        if (!pin) throw new Error(`no pinned key for ${userId}`);
        return fromBase64(pin.account_public_key);
      },
      // As the composition root: the roster held verified, else `door.keys` through the door.
      verifiedRosterHead: async userId => {
        const held = await localMemberTrust(
          userId,
          {
            selfUserId: account,
            selfAccountPublicKey: chainAccount.identity.publicKey,
            peerTrust,
            ownRoster,
          },
          "fresh",
        );
        if (held) return { version: held.roster.rosterVersion, hash: rosterLinkHash(held.roster) };
        return (await pairDoors.proveDoor(null, userId)).rosterHead;
      },
      certOf: async userId =>
        this.paid ? cert(userId, "PREMIUM", { fromMs: T0 - 3_600_000 }) : null,
      records: records as never,
      now: nowMs,
    };

    // ── the sender keys, as the composition root wires them ──
    const rootId = `root-${name}`;
    const wrapKey = await getWrapKey(rootId);
    const senderKeys = new SenderKeyStore(senderKeyRepo, rootId);
    const recipients = new SenderKeyRecipientRepository(db as never);
    const chainFor = (conversationId: string, tx: Tx) =>
      privateChainVerdict({ store }, conversationId, tx);
    const sealerDeps: GroupBodySealerDeps = {
      keys: senderKeys,
      selfUserId: account,
      selfDeviceId: deviceId,
      refuseIfStopped: async () => undefined,
      chainFor,
      serverClock: { measured: () => true, nowMs },
      nowIso: () => iso(this.clock),
      trust: {
        selfAccountPublicKey: chainAccount.identity.publicKey,
        peerTrust,
        ownRoster,
      },
      senderKeyRecipients: recipients,
      groupMessageKeys: new GroupMessageKeyRepository(db as never),
      outbox,
      sealKeyBytes: key => sealArchiveKeyBytes(key, wrapKey),
      sealSenderKeyCopy: copy => sealSenderKeyCopy(copy, wrapKey),
      freshChainMaterial: () => ({ chainKey: randomBytes(32), signingSeed: randomBytes(32) }),
      newDistributionId: () => hexOf(randomBytes(16)),
      trustWanted: groupKeyTrustWanted({
        afterCommit,
        runtime: async () => phone.stack.runtime,
        // `relationOf`'s rule over this phone's contacts; the door road is `door.keys`.
        relationRoad: async userId => {
          const related = await db.getFresh<{ c: number }>(
            `SELECT 1 AS c FROM contacts WHERE peer_user_id = ?
               AND state IN ('active', 'requested_in', 'requested_out', 'co_member')`,
            [userId],
          );
          if (!related) {
            phone.relationAsked.push({ userId, answer: "no-relation" });
            throw new NoSharedConversationError(userId, "no-relation");
          }
          phone.relationAsked.push({ userId, answer: "door" });
          await pairDoors.proveDoor(null, userId);
        },
        run: (label, work, onError) =>
          run(label, async () => {
            try {
              await work();
            } catch (err) {
              onError(err);
              this.jobErrors.push({
                label,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }),
      }),
    };
    phone.sealer = makeGroupBodySealer(sealerDeps);
    const rehander = makeSenderKeyRehander({
      ...sealerDeps,
      senderKeyRecipients: recipients,
      db,
      conversationIds: () => senderKeyRepo.listOwnConversationIds(account, deviceId),
    });
    wireSenderKeyRehand({ emitter: f.emitter, rehander, run });
    phone.opener = makeGroupPayloadOpener({
      keys: senderKeys,
      nowIso: () => iso(this.clock),
      // The one-shot keys of messages behind a re-handed chain, over this phone's database.
      oneShot: new GroupMessageOneShotKeyRepository(),
      openKey: sealed => openArchiveKeyBytes(sealed, wrapKey),
    });
    phone.planner = groupControlPlanner({
      openSelfSealed: sealed => openSenderKeyCopy(sealed, wrapKey),
      openMessageKey: sealed => openArchiveKeyBytes(sealed, wrapKey),
      recipients,
      nowIso: () => iso(this.clock),
      others: groupControlOthers({
        groupFlows: groupFlowPlanner(),
        contacts: {
          plan: async () => {
            throw new Error("no contact control in this world");
          },
          onPeerJobsSettled: async () => undefined,
        },
      }),
    });
    phone.appliers = new Map<string, DepositApplier>();
    for (const type of GROUP_LOG_CONTROL_TYPES) {
      phone.appliers.set(type, groupLogControlApplier(type, phone.inbox));
    }
    phone.appliers.set(
      "group.sender-key",
      senderKeyApplier({
        keys: senderKeys,
        chainFor,
        selfUserId: account,
        noStateYet: (conversationId, tx) => privateNoStateYet({ store }, conversationId, tx),
        // The world keeps a parked deposit as its unsent row (applied again on a later round):
        // nothing is filed, so there is nothing to count or replace.
        noStateParks: { count: async () => 0, drop: async () => undefined },
        // As the composition root: a key bound to a head not read yet reads the log after the commit.
        askForState: async (conversationId, _from, tx) => {
          afterCommit(
            tx,
            async () => {
              for (const r of await phone.stack.reader.catchUp(conversationId)) {
                await phone.stack.runtime.afterReport(conversationId, r);
              }
            },
            "glog.read_for_key",
          );
        },
        keyLanded: () => undefined,
        afterCommit: (tx, work) =>
          afterCommit(
            tx,
            async () => {
              work();
            },
            "group.sender_key_landed",
          ),
      }),
    );
    this.phones.set(name, phone);
    return phone;
  }

  /** Attach a phone's runtime to its inbox (its start finished): the held controls are handed on. */
  async attach(name: Name): Promise<number> {
    const p = this.phone(name);
    return p.inbox.attach(p.stack.runtime);
  }

  /**
   * Two accounts that are DM friends: an `active` contact record each way, each holding a
   * live door the other handed it, and each holding the other's roster, proved through that door.
   */
  async befriend(x: Name, y: Name): Promise<void> {
    const px = this.phone(x);
    const py = this.phone(y);
    const nowMin = Math.floor(this.clock / 60_000);
    const doorOf = (issuer: Phone) => {
      const token = `friend-${issuer.name}-${hexOf(randomBytes(6))}`;
      this.doorIssuer.set(token, issuer.name);
      return {
        door_id: hexOf(sha256(new TextEncoder().encode(token))).slice(0, 32),
        token,
        expires_min: nowMin + 7 * 1440,
      };
    };
    const xToY = doorOf(px);
    const yToX = doorOf(py);
    const lay = async (self: Phone, peer: Phone, handed: typeof xToY, held: typeof xToY) => {
      await self.db.runInTransaction(async tx => {
        const base = newContact({
          conversationId: `dm-${[self.name, peer.name].sort().join("")}`,
          generation: 1,
          state: "active",
          at: this.clock,
          previous: null,
        });
        const body: ContactBody = {
          ...base,
          doors_from_peer: [{ ...held, issuer_device: peer.deviceId }],
          doors_to_peer: [
            handedEntry({ ...handed, kind: "contact" } as never, self.deviceId, this.clock, base),
          ],
        };
        await self.records.put("contact", peer.account, body, tx);
        await projectHandedDoor(tx, handed.door_id, peer.account);
      });
    };
    await lay(px, py, xToY, yToX);
    await lay(py, px, yToX, xToY);
    await px.pairDoors.proveDoor(null, py.account);
    await py.pairDoors.proveDoor(null, px.account);
    // The proof's emits (a roster landed) run their jobs; nothing is owed yet.
    await this.settle();
  }

  // ── what the phones do on their own ─────────────────────────────────────

  private async flush(): Promise<void> {
    // The emitter dispatches after commit through microtasks; let them land.
    for (let i = 0; i < 3; i++) await new Promise<void>(r => setImmediate(r));
  }

  /** Run one due `grp.log-append` row through the real writer. */
  private async pump(p: Phone): Promise<boolean> {
    const row = await p.db.getFresh<OutboxRow>(
      `SELECT * FROM outbox o WHERE o.op = ? AND o.user_id = ? AND o.status IN ('PENDING', 'INFLIGHT')
          AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
          AND NOT EXISTS (
            SELECT 1 FROM outbox h
             WHERE o.order_key IS NOT NULL AND h.user_id = o.user_id AND h.order_key = o.order_key
               AND h.status IN ('PENDING', 'INFLIGHT', 'FAILED')
               AND (h.status <> 'FAILED' OR h.terminal = 0)
               AND h.rowid < o.rowid)
        ORDER BY o.enqueued_at, o.rowid LIMIT 1`,
      [GROUP_LOG_APPEND_OP, p.account, iso(this.clock)],
    );
    if (!row) return false;
    if (row.status === "INFLIGHT") {
      await p.db.execute(`UPDATE outbox SET status = 'PENDING' WHERE outbox_id = ?`, [
        row.outbox_id,
      ]);
    }
    await p.outbox.claimForStart(row.outbox_id);
    const fresh = await p.outbox.findById(row.outbox_id);
    if (!fresh) return false;
    await p.stack.writer.run(fresh);
    return true;
  }

  /** Each due `grp.control` row of every phone, delivered while its sender holds a door. */
  private async deliverControls(): Promise<number> {
    let n = 0;
    for (const p of this.phones.values()) {
      const rows = await p.db.getAllFresh<OutboxRow>(
        `SELECT * FROM outbox WHERE op = ? AND status = 'PENDING'
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
          ORDER BY enqueued_at, rowid`,
        [GRP_CONTROL_OP, iso(this.clock)],
      );
      for (const row of rows) {
        const payload = JSON.parse(row.payload) as {
          type: string;
          peer_user_id: string;
          own_copy?: boolean;
        };
        if (payload.own_copy) {
          // One phone per account: no sibling to deposit to.
          await p.outbox.markSynced(row.outbox_id);
          continue;
        }
        const to = this.nameOf(payload.peer_user_id);
        if (this.holdControl?.(p.name, to, payload.type)) continue;
        // AWAITING_DOOR: the scheduler deposits only through a door the recipient handed.
        if (!(await p.keeper.openDoorFor(payload.peer_user_id))) continue;
        const plan = await p.db.runInTransaction(tx => p.planner.plan(row, tx));
        const read = decodeDmEvent(plan.event.body as Uint8Array, 1);
        const recipient = this.phone(to);
        const applier = recipient.appliers.get(plan.event.type);
        if (!applier) throw new Error(`no applier for ${plan.event.type}`);
        const out = await recipient.db.runInTransaction(tx =>
          applier.apply(
            {
              type: plan.event.type,
              eventId: plan.event.eventId,
              conversationId: plan.event.conversationId,
              body: read,
              sender: { userId: p.account, deviceId: p.deviceId },
              depositedMin: Math.floor(this.clock / 60_000),
              mailboxSeq: 0,
              depositKind: 0,
            } as never,
            tx,
          ),
        );
        if (out && "park" in out) continue; // kept, applied again on a later round
        await p.outbox.markSynced(row.outbox_id);
        this.delivered.push({ from: p.name, to, type: payload.type });
        n++;
      }
    }
    return n;
  }

  /** Each pending group message, opened by its recipient once its sender holds the door. */
  private async deliverMessages(): Promise<number> {
    let n = 0;
    for (const m of [...this.messages]) {
      const from = this.phone(m.from);
      const to = this.phone(m.to);
      if (!(await from.keeper.openDoorFor(to.account))) continue;
      const out = await to.db.runInTransaction(tx =>
        to.opener.open(
          { payload: m.payload, sender: { userId: from.account, deviceId: from.deviceId } },
          tx,
        ),
      );
      m.tries++;
      if (out.kind === "wait") continue;
      this.messages.splice(this.messages.indexOf(m), 1);
      if (out.kind !== "opened") {
        // What the deposit pipeline would store unopened, with its reason (the retry flow's
        // to answer: `retryClassOf`). Said here, never dropped.
        this.unopened.push({ from: m.from, to: m.to, reason: out.reason });
        continue;
      }
      to.opened.push({ from: from.account, text: new TextDecoder().decode(out.plaintext) });
      n++;
    }
    return n;
  }

  /**
   * Until nothing moves: the jobs after each commit, the log's outbox rows, the mail. Nothing
   * else — no read, no reach pass, no daily read is run here by hand.
   */
  async settle(maxRounds = 200): Promise<void> {
    for (let round = 0; round < maxRounds; round++) {
      let moved = false;
      await this.flush();
      while (this.jobs.length > 0) {
        moved = true;
        // In order, or — `concurrent` — every queued job at once, as three phones run theirs:
        // the jobs interleave at each await, against the one server.
        const batch = this.concurrent ? this.jobs.splice(0) : [this.jobs.shift()!];
        await Promise.all(
          batch.map(async job => {
            try {
              await job.work();
            } catch (err) {
              this.jobErrors.push({
                label: job.label,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }),
        );
        await this.flush();
      }
      for (const p of this.phones.values()) {
        while (await this.pump(p)) {
          moved = true;
          await this.flush();
        }
      }
      if ((await this.deliverControls()) > 0) moved = true;
      if ((await this.deliverMessages()) > 0) moved = true;
      await this.flush();
      if (!moved && this.jobs.length === 0) return;
    }
    throw new Error("the world did not settle");
  }

  /** A message a member sends: the real sealer's payload, queued for every other member. */
  async send(from: Name, conversationId: string, text: string): Promise<void> {
    const p = this.phone(from);
    const sealed = await p.db.runInTransaction(tx =>
      p.sealer.seal(tx, { conversationId, plaintext: new TextEncoder().encode(text) }),
    );
    const s = await p.db.runInTransaction(tx => p.store.load(conversationId, tx));
    for (const m of s?.head?.link.members ?? []) {
      if (m.userId === p.account || m.status !== "ACCEPTED") continue;
      this.messages.push({ from, to: this.nameOf(m.userId), payload: sealed.payload, tries: 0 });
    }
  }

  /**
   * What a phone does once its sync settled: carry out the erases its log armed (a removal's,
   * `drainConversationWipes`). The world's messages carry no attachments, so no file is named.
   */
  async carryOutWipes(n: Name): Promise<{ wiped: number; reopened: number }> {
    const p = this.phone(n);
    const r = await drainConversationWipes({
      db: p.db,
      outbox: p.outbox,
      filesOf: () => {
        throw new Error("no attachment in this world");
      },
      mediaAccount: () => p.account,
      removeFile: async () => undefined,
      forgetCacheKeys: async () => undefined,
      unsubscribe: () => undefined,
      forgetFromMemory: () => undefined,
      dismissNotifications: async () => undefined,
      now: () => iso(this.clock),
    });
    if (r.failed > 0 || r.pending > 0) throw new Error(`${n}'s erase did not finish`);
    // As the composition does after the drain: a held invitation waiting for this
    // erase is followed now.
    if (r.wiped > 0) await p.stack.runtime.wipesCarriedOut();
    return { wiped: r.wiped, reopened: r.reopened };
  }

  /** Messages still waiting (no door, or no key). */
  pendingMessages(): Array<{ from: Name; to: Name; tries: number }> {
    return this.messages.map(m => ({ from: m.from, to: m.to, tries: m.tries }));
  }

  async close(): Promise<void> {
    for (const p of this.phones.values()) await p.f.close();
  }

  /** The contact record a phone holds for another account. */
  async contactOf(n: Name, peer: Name): Promise<ContactBody | null> {
    const p = this.phone(n);
    return p.db.runInTransaction(tx => readContact(tx, ACCOUNT[peer]));
  }
}
