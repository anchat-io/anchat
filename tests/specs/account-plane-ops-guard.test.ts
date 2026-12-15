/**
 * AnChat — EVERY ACCOUNT-PLANE OP THAT CAN NAME ANOTHER ACCOUNT IS HELD
 * TO `relationOf`, OR SAYS WHY IT NEED NOT BE.
 *
 * The server must not learn who a user's DM contacts are, nor whom they looked
 * up. An authenticated call may name ANOTHER account only when `relationOf`
 * answers `account`; a `delivery` account is reached through its door; a `none`
 * account is asked nothing. `account-plane-names-no-stranger.test.ts` holds two
 * calls to that in depth. This spec holds the whole surface, so the next op
 * someone adds cannot leak without a line here:
 *
 * 1. THE SERVER'S SIDE. Every function a client can call (behind the router, or
 *    direct) whose `function.go` has a field that carries an account id is on
 *    exactly one side: GUARDED (its client callers filter by `relationOf`) or
 *    EXEMPT with the reason. A function on neither side, on both, or listed and
 *    gone, fails.
 * 2. THE CLIENT'S SIDE. For each guarded op, every source file that names the
 *    op, and every file that calls a function carrying it, is listed with what
 *    it does; a guarded site shows its filter in its code. A new call site
 *    fails until it is listed.
 * 3. BEHAVIOUR. The real deciders over real SQLite and the real `relationOf`:
 *    one contact, one group co-member, one looked-up stranger.
 *
 * The shape (every item on exactly one side, with a reason) is
 * `outbox-order.test.ts`'s and `oramahost/finished_sites_test.go`'s.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { bindPlaneOf, readRelationOf, relationOf } from "@/infrastructure/delivery/planeOf";
import {
  prekeyBundleByRelation,
  rosterRefreshByRelation,
  servedSignedPrekeyByRelation,
} from "@/infrastructure/delivery/keysByRelation";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { RetryRequestQueue } from "@/infrastructure/sync/retryRequests";
import { DM_CONTROL_OP } from "@/infrastructure/delivery/doorKeeper";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { PROFILE_WANTED } from "@/data/repositories/userStub";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");
const SERVERLESS = join(ROOT, "serverless");

/** The code of a source file: comments say what a rule is, the scan reads what the code does. */
const code = (path: string) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}
const SOURCES = sourceFiles(SRC).map(path => ({ file: relative(SRC, path), code: code(path) }));
const sourceOf = (file: string) => {
  const found = SOURCES.find(s => s.file === file);
  if (!found) throw new Error(`no source file ${file}`);
  return found.code;
};

// ── 1. The server's side ────────────────────────────────────────────────────

/**
 * A JSON field of a function that carries an account id: `user_id` / `user_ids`
 * under any prefix (`recipient_user_id`, `target_user_id`, `callee_user_id`…),
 * and the few that name accounts without the word (`member_ids`, `invitees`,
 * `sender_id`, a share's `member`, a relayed frame's `to`, `owner`). A new way
 * to name an account in a request goes in this pattern.
 */
const ACCOUNT_FIELD =
  /json:"((?:[a-z0-9_]*_)?(?:user_id|user_ids|member_ids|invitees|sender_id)|member|to|owner)[",]/g;

/** Every function a client can call whose code has such a field. */
function functionsNamingAnAccount(): string[] {
  const direct = JSON.parse(
    readFileSync(join(SERVERLESS, "direct-invocable.json"), "utf8"),
  ) as Record<string, string>;
  return readdirSync(SERVERLESS)
    .filter(dir => {
      const yaml = join(SERVERLESS, dir, "function.yaml");
      const go = join(SERVERLESS, dir, "function.go");
      if (!existsSync(yaml) || !existsSync(go)) return false;
      const callable = /^invocable_by:/m.test(readFileSync(yaml, "utf8")) || dir in direct;
      return callable && [...readFileSync(go, "utf8").matchAll(ACCOUNT_FIELD)].length > 0;
    })
    .sort();
}

/** Why an op that has an account field need not ask `relationOf`. */
type Exempt =
  /** The account named is the caller's own. */
  | "own"
  /**
   * The request is about ONE conversation the server hosts (a group, a room, a
   * Space) and names its members, or the accounts being made its members. The
   * server holds that membership; a DM never reaches these ops (it has no
   * server conversation).
   */
  | "hosted"
  /** A call: an authenticated op. */
  | "call"
  /** It names an account the server itself named to this device in what it answers. */
  | "served"
  /** Not on the account plane: a door socket's op (the delivery plane). */
  | "door"
  /** The field is not another account's id (a wallet address, an answer's field). */
  | "not-an-account";

/** The ops whose client callers must filter by `relationOf` (part 2 of this file). */
const GUARDED = new Set([
  "device-mail-send",
  "prekeys-fetch",
  "profile-fetch",
  "roster-chain",
  "roster-fetch",
  "user-tiers",
  "users-reconcile",
]);

const EXEMPT: Record<string, [Exempt, string]> = {
  "account-vanish": ["own", "the account that vanishes is the caller's"],
  "account-vanish-status": [
    "own",
    "whether THIS account's vanish landed, read against its own roster (confirmAccountVanished)",
  ],
  "archivekey-distribute": ["hosted", "an archive key handed to members of one public group"],
  "archivekey-fetch-shares": ["hosted", "the shares of one group's archive keys, by their sender"],
  "archivekey-link": [
    "own",
    "the caller's own account, in the digest of its write; the request names no account",
  ],
  "archivekey-want": ["hosted", "a member's want of one group's archive key"],
  "archivekey-wants": ["served", "the open wants the server lists for one group"],
  "attachment-fetch-caps": [
    "not-an-account",
    "`member` is the read's 0/1 flag that the caller is a member of the public group; the request names a group and a file",
  ],
  "attachment-reserve": ["own", "`sender_id` is the uploader, the caller"],
  "attachment-upload-meta": ["own", "`sender_id` is the uploader, the caller; a group's message"],
  "block-group": ["own", "the caller blocks a GROUP; `user_id` is the caller"],
  "block-group-remove": ["own", "the caller unblocks a GROUP; `user_id` is the caller"],
  "conversation-create-group": ["hosted", "the members a new group is created with"],
  "conversation-delete": ["own", "`user_id` is the caller, deleting or leaving a hosted group"],
  "conversation-participants-snapshot": [
    "served",
    "the members of one group, as the server lists them",
  ],
  "conversation-privacy-exception-set": [
    "hosted",
    "a GROUP's exception; a DM's is the account's own record and a deposit (contactSignals.ts)",
  ],
  "conversation-transfer-owner": ["hosted", "the new owner is a member of the group handed over"],
  "device-mail-fetch": ["served", "the mail the server holds for this device, with its senders"],
  "device-register": ["own", "the caller's own device"],
  "device-revoke-self": ["own", "a Forget's own removal from its own roster"],
  "group-ban": ["hosted", "a member (or former member) of the group banned from it"],
  "group-card-publish": ["own", "the caller's own sealed card key in one public group"],
  "group-cards-fetch": [
    "hosted",
    "the sealed card keys of members of one public group, read by a member of it",
  ],
  "group-state-fetch": ["hosted", "one group's state chain and its authors"],
  "group-state-publish": ["hosted", "a link of one group's state chain; the author is the caller"],
  "group-unban": ["hosted", "an account on one group's ban list"],
  "join-request-approve": ["hosted", "a requester the server listed to this group's admins"],
  "join-request-create": ["own", "the caller asks to join a group"],
  "join-request-reject": ["hosted", "a requester the server listed to this group's admins"],
  "keyring-fetch": ["own", "the caller's own profile keyring"],
  "keyring-publish": ["own", "the caller's own profile keyring"],
  "profile-escrow-fetch": ["own", "the caller's own profile-root escrow"],
  "mailbox-deposit": ["door", "a deposit on a door socket: the server never learns the sender"],
  "mailbox-peek": [
    "own",
    "`user_id` is the owner of the mailbox the peek key signed for, read back to name its own feed",
  ],
  "mailbox-relay": [
    "door",
    "a 1:1 call's frame relayed on a door socket: `user_id` is the door's own account",
  ],
  "message-create": ["own", "`sender_id` is the caller; a group's message (a DM is `dm.send`)"],
  "message-delete": ["own", "`sender_id` is the caller; a group's message (a DM is `dm.delete`)"],
  "message-edit": ["own", "`sender_id` is the caller; a group's message (a DM is `dm.edit`)"],
  "message-request-accept": ["own", "the caller accepts its own invitation to a hosted group"],
  "nft-reconcile": ["own", "the caller's own tier from its own wallet"],
  "participant-add": ["hosted", "the accounts admitted to one group"],
  "participant-demote": ["hosted", "a member of one group"],
  "participant-promote": ["hosted", "a member of one group"],
  "participant-remove": ["hosted", "a member of one group, or the caller leaving it"],
  "profile-publish": ["own", "the caller's own profile"],
  "reaction-add": [
    "own",
    "`user_id` is the reacting caller; a group's message (a DM is `dm.react`)",
  ],
  "reaction-remove": ["own", "`user_id` is the caller; a group's message (a DM is `dm.react`)"],
  "receipt-cursor-update": [
    "own",
    "the caller's own read cursor in a hosted group (a DM is `dm.receipt`)",
  ],
  "rpc-evm": ["not-an-account", "`owner` is a wallet address of an EVM call, not an account id"],
  "space-kick": ["hosted", "a seated member of one Space"],
  "space-mute": ["hosted", "a seated member of one Space"],
  "space-stage": ["hosted", "a seated member of one Space"],
  "subscription-crypto-confirm": [
    "own",
    "`user_id` is a field of the caller's own quote row it reads back; the request names a quote and a signature",
  ],
  "user-create": ["own", "signup: the account being created"],
  "user-finalize": ["own", "signup: the account being finished"],
  "user-find-by-wallet": ["own", "the caller's own account, from its own wallet, at sign-in"],
  "user-settings-rotate-stealth-code": ["own", "the caller's own pair code"],
  "user-settings-update": ["own", "the caller's own settings"],
  "user-snapshot": ["own", "the caller's own row, at the bootstrap sync"],
  "username-set": ["own", "the caller's own username"],
};

describe("the server's side: every op that can name an account is guarded or exempt", () => {
  const universe = functionsNamingAnAccount();

  it("finds the functions (the scan is not empty, and knows the ops it must find)", () => {
    // MUTATION: a field pattern that matches nothing — the spec passes over an empty list.
    expect(universe.length).toBeGreaterThan(60);
    for (const fn of ["profile-fetch", "users-reconcile", "user-tiers", "roster-chain"]) {
      expect(universe).toContain(fn);
    }
  });

  it("each is on exactly one side", () => {
    const neither = universe.filter(fn => !GUARDED.has(fn) && !(fn in EXEMPT));
    const both = universe.filter(fn => GUARDED.has(fn) && fn in EXEMPT);
    // MUTATION: a new function with a `*_user_id` field and no line here — it
    // can name a contact or a stranger to the server and nothing says so.
    expect(neither).toEqual([]);
    expect(both).toEqual([]);
  });

  it("nothing is listed that the server no longer has (or that names no account)", () => {
    const listed = [...GUARDED, ...Object.keys(EXEMPT)].sort();
    expect(listed.filter(fn => !universe.includes(fn))).toEqual([]);
  });

  it("every exemption says why", () => {
    for (const [fn, [kind, why]] of Object.entries(EXEMPT)) {
      expect({ fn, kind, said: why.trim().length > 15 }).toEqual({ fn, kind, said: true });
    }
  });
});

// ── 2. The client's side ────────────────────────────────────────────────────

/** What a source file that names a guarded op (or calls its carrier) does with it. */
interface Site {
  /**
   * `guarded`: it filters by `relationOf`, and `shows` is that filter in its
   * code. Any other kind names why this file cannot name a contact or a
   * stranger; `shows`, when given, is the code that makes it so.
   */
  kind: "guarded" | "own" | "hosted" | "served" | "carrier" | "not-a-sender";
  why: string;
  shows?: RegExp[];
}

/** A guarded op, by the string the client names it with. */
const OP_SITES: Record<string, Record<string, Site>> = {
  "profile.fetch": {
    "infrastructure/profile/ProfileSync.ts": {
      kind: "guarded",
      why: "fetchBatch asks profile.fetch for the `account` ids and this account alone",
      shows: [
        /\(relation === "delivery" \? viaDoor : viaAccount\)\.push\(id\);/,
        /relation === "none" \|\| relation === undefined\) \{[\s\S]*?continue;/,
      ],
    },
    "infrastructure/profile/ProfileDistribution.ts": {
      kind: "own",
      why: "the server's copy of this account's own profile",
      shows: [/invoke\("profile\.fetch", \{ user_ids: \[self\], have: \{\} \}\)/],
    },
    "infrastructure/profile/ProfilePublisher.ts": {
      kind: "own",
      why: "the publisher reads this account's own blob before it writes it",
      shows: [/invoke\("profile\.fetch", \{\s*user_ids: \[userId\],\s*have: \{\},\s*\}\)/],
    },
    "core/use-cases/deviceIdentity/profileAtRemoval.ts": {
      kind: "own",
      why: "the removing device verifies its OWN account's profile, which its roster removals commit to; the id is the session's own (the spec below)",
      shows: [
        /invoke\("profile\.fetch", \{\s*user_ids: \[deps\.userId\],\s*have: \{\},\s*\}\)/,
        // Opened under this account's own root: another account's blob could not open here.
        /deriveProfileKey\(own\.root, PROFILE_TIER_FULL, deps\.userId, own\.epoch\)/,
      ],
    },
  },
  "users.reconcile": {
    "infrastructure/sync/reconcilePurgedUsers.ts": {
      kind: "guarded",
      why: "only ids `readRelationOf` calls `account` are asked about",
      shows: [
        /if \(user_id && \(await readRelationOf\(user_id\)\) === "account"\) ids\.push\(user_id\);/,
      ],
    },
  },
  "user.tiers": {
    "features/subscription/services/SubscriptionService.ts": {
      kind: "guarded",
      why: "askTiers names the `account` ids alone; the strict read of this account names itself",
      shows: [/else if \(relation === "account"\) viaAccount\.push\(id\);/],
    },
  },
  "roster.chain": {
    "core/use-cases/deviceIdentity/fetchRosterChain.ts": {
      kind: "carrier",
      why: "`fetchRosterChain` sends it for whoever its caller names: held below, by caller",
    },
    "infrastructure/sync/types.ts": {
      kind: "not-a-sender",
      why: "the list of ops sent on any build (SENT_ON_ANY_BUILD)",
    },
  },
  "roster.fetch": {
    "core/use-cases/deviceIdentity/refreshOwnRoster.ts": {
      kind: "own",
      why: "the version of this account's own roster the server serves",
      shows: [/export async function servedOwnRosterVersion\(/],
    },
  },
  "prekeys.fetch": {
    "core/use-cases/session/establishSession.ts": {
      kind: "carrier",
      why: "`rpcPrekeyBundle` and `servedSignedPrekeyId` send it for whoever is named: held below",
    },
    "core/use-cases/deviceIdentity/ownServedSignedPrekey.ts": {
      kind: "own",
      why: "the signed prekey the server serves for THIS device",
    },
    "infrastructure/CompositionRoot.ts": {
      kind: "guarded",
      why: "the profile signer's credential: asked for this account and for `account` alone",
      shows: [
        /if \(userId === opts\.currentUserId\) return accountSignerKey\(userId, deviceId, at\);/,
        /if \(relation === "none"\) \{\s*logger\.info\("profile\.signer_not_asked"[\s\S]{0,80}?return null;/,
        /if \(relation === "account"\) return accountSignerKey\(userId, deviceId, at\);/,
      ],
    },
  },
  "device-mail.send": {
    "core/use-cases/session/sessionConfirm.ts": {
      kind: "guarded",
      why: "a confirm is device mail only for `account`; `none` queues nothing",
      shows: [
        /if \(relation === "none"\) \{[\s\S]{0,200}?return;\s*\}\s*if \(relation === "delivery"\) \{/,
      ],
    },
    "infrastructure/profile/profileMail.ts": {
      kind: "guarded",
      why: "profile mail is device mail only for `account`; `none` queues nothing and forgets the grant",
      shows: [
        /if \(relation === "none"\) \{\s*await queue\.forgetGrant\(request, tx\);[\s\S]{0,260}?return null;\s*\}\s*if \(relation === "account"\) \{/,
      ],
    },
    "infrastructure/sync/outboxLanes.ts": { kind: "not-a-sender", why: "the lanes table" },
    "infrastructure/sync/outboxOrder.ts": { kind: "not-a-sender", why: "the ordering table" },
    "infrastructure/sync/outboxVersion.ts": { kind: "not-a-sender", why: "the version table" },
  },
};

/** A function (or op constant) that carries a guarded op for whoever its caller names. */
const CARRIER_SITES: Record<string, Record<string, Site>> = {
  fetchRosterChain: {
    "core/use-cases/deviceIdentity/fetchRosterChain.ts": { kind: "carrier", why: "defines it" },
    "core/use-cases/deviceIdentity/refreshOwnRoster.ts": {
      kind: "own",
      why: "this account's own chain",
    },
    "core/use-cases/deviceIdentity/runRosterIntent.ts": {
      kind: "own",
      why: "this account's own chain",
    },
    "core/use-cases/deviceLink/verifyLinkedChain.ts": {
      kind: "own",
      why:
        "a QR-linked phone's own account chain: asked only after its own " +
        "sign-in, whose `user.find-by-wallet` must answer the grant's user id (else " +
        "`link-account-mismatch`), so the id it names is the session's own account; the link " +
        "names no other account before or after admission",
      shows: [/fetchRosterChain\(grant\.userId, 0, \{ rpc, clock: deps\.clock \}\)/],
    },
    "core/use-cases/peerTrust/refreshPeerTrust.ts": {
      kind: "carrier",
      why: "`refreshPeerTrust`: held by its callers",
    },
    "infrastructure/CompositionRoot.ts": {
      kind: "own",
      why: "this account's own chain: the group log's claims carry its links (`OwnRosterChain`)",
    },
  },
  refreshPeerTrust: {
    "core/use-cases/peerTrust/refreshPeerTrust.ts": { kind: "carrier", why: "defines it" },
    "presentation/hooks/peerTrustRefreshGate.ts": {
      kind: "guarded",
      why: "the gate every screen and sender refreshes a peer through: the account road of `rosterRefreshByRelation`",
      shows: [
        /rosterRefreshByRelation\(\{\s*selfUserId: infra\.selfUserId\(\),\s*readRelationOf: committedReadRelationOf,\s*account: id =>\s*refreshPeerTrust\(/,
        /return infra\.relations\.rosterViaDoor\(id\);/,
      ],
    },
    "core/use-cases/groupState/extendGroupState.ts": {
      kind: "hosted",
      why: "a member of the group whose state link this device signs, never met before",
    },
    "infrastructure/crypto/GroupMessageCryptoAdapter.ts": {
      kind: "hosted",
      why: "the author of a group's chain head and the members a group message is sealed to",
    },
  },
  rpcPrekeyBundle: {
    "core/use-cases/session/establishSession.ts": { kind: "carrier", why: "defines it" },
    "infrastructure/CompositionRoot.ts": {
      kind: "guarded",
      why: "only as the account road of `prekeyBundleByRelation`",
      shows: [
        /prekeyBundleByRelation\(\{\s*selfUserId: userId,\s*readRelationOf: committedReadRelationOf,\s*account: rpcPrekeyBundle\(rpc\),/,
      ],
    },
  },
  servedSignedPrekeyId: {
    "core/use-cases/session/establishSession.ts": { kind: "carrier", why: "defines it" },
    "infrastructure/CompositionRoot.ts": {
      kind: "guarded",
      why: "only as the account road of `servedSignedPrekeyByRelation`",
      shows: [
        /servedSignedPrekeyByRelation\(\{\s*selfUserId: userId,\s*readRelationOf: committedReadRelationOf,\s*account: \(peerUserId, peerDeviceId\) => servedSignedPrekeyId\(rpc, peerUserId, peerDeviceId\),/,
      ],
    },
  },
};

/** The files whose code names `needle` (a quoted op, or a call of an identifier). */
function filesNaming(needle: RegExp): string[] {
  return SOURCES.filter(s => needle.test(s.code))
    .map(s => s.file)
    .sort();
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function holdSites(found: string[], sites: Record<string, Site>): void {
  // MUTATION: a new file that sends the op (or calls its carrier) — it is not
  // in the list, and the spec names it before it ships.
  expect(found).toEqual(Object.keys(sites).sort());
  for (const [file, site] of Object.entries(sites)) {
    expect({ file, said: site.why.trim().length > 8 }).toEqual({ file, said: true });
    // A guarded site shows its filter: a claim without the code is not a guard.
    if (site.kind === "guarded") expect(site.shows?.length ?? 0).toBeGreaterThan(0);
    for (const shows of site.shows ?? []) {
      // MUTATION: the filter removed from the site (`none` or `delivery` let
      // through) — its pattern no longer matches.
      expect({ file, shows: String(shows), found: shows.test(sourceOf(file)) }).toEqual({
        file,
        shows: String(shows),
        found: true,
      });
    }
  }
}

describe("the client's side: every site of a guarded op is listed with what it does", () => {
  it("a removal's profile read names only the session's own account", () => {
    // MUTATION: the carrier called from anywhere else, or with an id other than the account the
    // infra was built for — an own-account site that could name someone else.
    expect(filesNaming(/\breadVerifiedProfileCommitment\(/)).toEqual([
      "core/use-cases/deviceIdentity/profileAtRemoval.ts",
      "infrastructure/CompositionRoot.ts",
    ]);
    expect(sourceOf("infrastructure/CompositionRoot.ts")).toMatch(
      /const userId = opts\.currentUserId;[\s\S]{0,160}return readVerifiedProfileCommitment\(\{\s*userId,/,
    );
  });

  it("every guarded function has its op held here", () => {
    const held = Object.keys(OP_SITES)
      .map(op => op.replace(/\./g, "-"))
      .sort();
    // MUTATION: an op moved to GUARDED with no sites — "guarded" with nothing guarding it.
    expect(held).toEqual([...GUARDED].sort());
  });

  it.each(Object.keys(OP_SITES))("%s", op => {
    holdSites(filesNaming(new RegExp(`["\`]${escaped(op)}["\`]`)), OP_SITES[op]);
  });

  it.each(Object.keys(CARRIER_SITES))("the callers of %s", name => {
    holdSites(filesNaming(new RegExp(`(?<![\\w.])${name}\\(`)), CARRIER_SITES[name]);
  });

  it("user.tiers is given one list, filled from the relation, and this account's own id", () => {
    const service = sourceOf("features/subscription/services/SubscriptionService.ts");
    const named = [...service.matchAll(/"user\.tiers", \{ user_ids: ([^}]+?) \}/g)]
      .map(m => m[1].trim())
      .sort();
    // MUTATION: `user_ids: ids` — every id asked about, strangers with them.
    expect(named).toEqual(["[userId]", "viaAccount"]);
    const fills = [...service.matchAll(/[^\n]*viaAccount\.push\([^\n]*/g)].map(m => m[0].trim());
    expect(fills).toEqual(['else if (relation === "account") viaAccount.push(id);']);
  });

  it("the direct adapter never fetches a bundle by itself", () => {
    const adapter = sourceOf("infrastructure/crypto/DirectMessageCryptoAdapter.ts");
    // MUTATION: `rpcPrekeyBundle(config.rpc)` back in `sealToDevices` — a call's
    // control frame or a hand-over to a contact names it in `prekeys.fetch`. (The
    // DM fan-out that was the second site is deleted.)
    expect(adapter).not.toMatch(/config\.rpc\b/);
    expect(adapter.match(/prekeyBundle: config\.prekeyBundle,/g)).toHaveLength(1);
    expect(adapter.match(/servedSignedPrekeyId: config\.servedSignedPrekey,/g)).toHaveLength(1);
  });
});

// ── 3. Behaviour: a contact, a group co-member, a looked-up stranger ────────

describe("the deciders, over real SQLite and the real relationOf", () => {
  const ME = "me";
  let f: LocalDbFixture;
  let unbind: () => void;

  beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  beforeEach(async () => {
    f = await makeLocalDb();
    unbind = bindPlaneOf({ selfUserId: ME, db: f.db, closing: () => false });
    const user = f.raw.prepare(
      `INSERT INTO users (user_id, is_active, status, created_at, updated_at)
       VALUES (?, 1, 'OFFLINE', 't', 't')`,
    );
    for (const id of [ME, "carol", "gus", "priv", "stranger", "dana"]) user.run(id);
    // carol: a contact. gus: a member of a PUBLIC group the server hosts (an account-plane
    // relation). priv: a co-member of a PRIVATE group, which the server never saw: this device's
    // `co_member` record, reached through a door like a contact.
    // stranger: the stub a private lookup left, and nothing else.
    f.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES ('carol', 'dm-carol', 1, 'active', 0)`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES ('g1', 'GROUP', 'ACTIVE', 'me', 't', 't', 'archive'),
                ('gp', 'GROUP', 'ACTIVE', 'me', 't', 't', 'sender-keys')`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms, via_groups)
         VALUES ('priv', '', 0, 'co_member', 0, '["gp"]')`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
         VALUES ('gp:priv', 'gp', 'priv', 'MEMBER', 'ACCEPTED', 't')`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
         VALUES ('g1:gus', 'g1', 'gus', 'MEMBER', 'ACCEPTED', 't')`,
      )
      .run();
    // dana: a member of the PUBLIC group whom this account asked to be friends with, unanswered
    // (`requested_out`): it holds only the door the request went through, never one to read by.
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
         VALUES ('g1:dana', 'g1', 'dana', 'MEMBER', 'ACCEPTED', 't')`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES ('dana', 'dm-dana', 1, 'requested_out', 0)`,
      )
      .run();
  });

  afterEach(async () => {
    unbind();
    await f.close();
  });

  const noRelation = { name: "NoSharedConversationError", reason: "no-relation" };

  it("a roster: roster.chain for a public group's member, the door for a contact and a private co-member, nothing for the stranger", async () => {
    const account: string[] = [];
    const door: string[] = [];
    const verdict = { anchor: "matched", roster: "unchanged", rosterVersion: 1 } as const;
    const refresh = rosterRefreshByRelation({
      selfUserId: ME,
      readRelationOf,
      account: async id => (account.push(id), verdict),
      door: async id => (door.push(id), verdict),
    });
    await refresh("gus");
    await refresh("carol");
    await refresh("priv");
    // A requested co-member's roster is read as the public group's member it is: it holds no door to read through.
    await refresh("dana");
    // MUTATION: `none` treated as `account` — the stranger is named in roster.chain.
    await expect(refresh("stranger")).rejects.toMatchObject(noRelation);
    // MUTATION: `delivery` treated as `account` — the contact, or a private group's co-member
    // (a pair the server never saw), is named in roster.chain.
    expect(account).toEqual(["gus", "dana"]);
    expect(door).toEqual(["carol", "priv"]);
  });

  it("a prekey bundle and the served signed prekey take the same roads", async () => {
    const account: string[] = [];
    const door: string[] = [];
    const bundle = prekeyBundleByRelation({
      selfUserId: ME,
      readRelationOf,
      account: async id => (account.push(`bundle:${id}`), { ok: false, reason: "unreadable" }),
      door: async id => (door.push(`bundle:${id}`), { ok: false, reason: "unreadable" }),
    });
    const served = servedSignedPrekeyByRelation({
      selfUserId: ME,
      readRelationOf,
      account: async id => (account.push(`spk:${id}`), { kind: "expired" }),
      door: async id => (door.push(`spk:${id}`), { kind: "expired" }),
    });
    for (const id of ["gus", "carol", "priv", ME]) {
      await bundle(id, "d", "msg");
      await served(id, "d");
    }
    await expect(bundle("stranger", "d", "msg")).rejects.toMatchObject(noRelation);
    await expect(served("stranger", "d")).rejects.toMatchObject(noRelation);
    // This account's own devices are its own plane's: they name no other account.
    // MUTATION: a contact's bundle from `prekeys.fetch` — the pair is named.
    expect(account).toEqual(["bundle:gus", "spk:gus", `bundle:${ME}`, `spk:${ME}`]);
    expect(door).toEqual(["bundle:carol", "spk:carol", "bundle:priv", "spk:priv"]);
  });

  it("a tier: user.tiers names the public group's member alone", async () => {
    const asked: string[][] = [];
    const doorReads: string[] = [];
    setLocalFirstInfra({
      db: { getAll: async () => [] },
      rpc: {
        invoke: async (op: string, payload: { user_ids: string[] }) => {
          expect(op).toBe("user.tiers");
          asked.push(payload.user_ids);
          return { tiers: { gus: "PREMIUM", carol: "VIP", stranger: "VIP" } };
        },
      },
      selfUserId: () => "me",
      isThisDeviceMember: () => true,
      whenRelationsWired: async () => true,
      relations: {
        relationOf,
        profiles: {
          read: async (id: string) => {
            doorReads.push(id);
            return { kind: "no-door" };
          },
        },
      },
    } as never);
    const tiers = await subscriptionService.resolveTiersForUsers([
      { user_id: "gus" },
      { user_id: "carol" },
      { user_id: "priv" },
      { user_id: "stranger" },
      { user_id: "dana" },
    ]);
    // MUTATION: `user.tiers` naming a contact, or a stranger — the server learns
    // who this account's contacts are, or whom it looked up. The requested co-member is
    // asked as the public group's member it is.
    expect(asked).toEqual([["gus", "dana"]]);
    expect(doorReads).toEqual(["carol", "priv"]);
    // Unknown is absent, never FREE: the stranger, the contact and the co-member with no door.
    expect([...tiers.entries()]).toEqual([["gus", "PREMIUM"]]);
  });

  it("a member whose participant row landed before its conversation is no relation, until the conversation's row asks again", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
         VALUES ('g2:early', 'g2', 'early', 'MEMBER', 'ACCEPTED', 't')`,
      )
      .run();
    // The conversation's type is not known yet: it may be a DM, so not asked.
    expect(await relationOf("early")).toBe("none");
    let wanted = 0;
    const off = f.emitter.on(PROFILE_WANTED, () => void (wanted += 1));
    const conversations = new ConversationRepository(f.db as never);
    const land = (
      id: string,
      type: "GROUP" | "DIRECT",
      model: "archive" | "sender-keys" = "archive",
    ) =>
      f.db.runInTransaction(tx =>
        conversations.upsertFromSync(
          {
            conversation_id: id,
            conversation_type: type,
            status: "ACTIVE",
            server_seq: 1,
            crypto_model: model,
          } as never,
          tx,
        ),
      );
    await land("g2", "GROUP");
    expect(await relationOf("early")).toBe("account");
    // MUTATION: no wake when the row that completes the relation lands — the
    // member's profile waits for the next foreground or boot.
    expect(wanted).toBe(1);
    // The same row again makes no relation: nothing is asked again.
    await land("g2", "GROUP");
    // A DM's row is this device's own projection: no account-plane relation.
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
         VALUES ('dm9:peer', 'dm9', 'peer9', 'MEMBER', 'ACCEPTED', 't')`,
      )
      .run();
    await land("dm9", "DIRECT");
    expect(wanted).toBe(1);
    // A private group's row is this device's projection of a chain too: no relation.
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
         VALUES ('g3:late', 'g3', 'late', 'MEMBER', 'ACCEPTED', 't')`,
      )
      .run();
    await land("g3", "GROUP", "sender-keys");
    // MUTATION: `crypto_model = 'archive'` dropped from the relation — a private group's member is an account.
    // (The row's landing may still wake the profile pass; the pass reads "none" and asks nothing.)
    expect(await relationOf("late")).toBe("none");
    off();
  });

  it("a DM-class retry: a deposit for a contact or a private co-member, refused by name for a public group's member (no server queue), nothing for the stranger", async () => {
    const queued: OutboxOpInput[] = [];
    const queue = new RetryRequestQueue(
      {
        enqueue: async (_tx, op) => {
          queued.push(op);
          return { outbox_id: `ob-${queued.length}` };
        },
        findFreshPendingIn: async () => [],
        replacePendingPayload: async () => false,
      },
      relationOf,
    );
    const note = (senderUserId: string) =>
      f.db.runInTransaction(tx =>
        queue.note(tx, {
          conversationId: `c-${senderUserId}`,
          senderUserId,
          retryClass: "session",
          items: [{ message_id: "m1", version_id: "v1" }],
          userActionAt: null,
        }),
      );
    // MUTATION: the account plane read as a queue — a request goes where no function answers it.
    await expect(note("gus")).rejects.toThrow(/retry-on-account-plane/);
    expect(await note("carol")).toHaveLength(1);
    expect(await note("priv")).toHaveLength(1);
    // MUTATION: `none` read as a relation — a closed contact is asked through a door it
    // no longer holds; and it is recorded as asked.
    expect(await note("stranger")).toEqual([]);
    expect(queued.map(q => q.op)).toEqual([DM_CONTROL_OP, DM_CONTROL_OP]);
  });
});
