/**
 * How the profile's writes end — the real flusher and the real repositories
 * over the laned LocalDb.
 *
 *   E5  during signup a `profile.publish` spent its attempts on "no v2 identity" (a plain Error)
 *       and on the server's DEVICE_NOT_REGISTERED: both are now a wait that spends nothing, as
 *       DEVICE_PENDING and ACCOUNT_UNFINISHED are; "no identity yet" is a named type.
 *   B4  a publish refused for good left the local row showing values the server never took, and
 *       nothing was said: the fields it carried go back to the server's, a named message is told,
 *       and `CONFLICT profile_epoch` — a root behind a sibling's rotation — is a wait, not final.
 */
const mockAlert = jest.fn();
let mockInfra: unknown;

// The failure handler is imported for real; only what it reaches outside the
// database is stood in for (the platform alert, the infra, the notices).
jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => mockInfra }));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({
  reconcileConversationParticipants: jest.fn(async () => undefined),
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));
jest.mock("@/features/subscription", () => ({}));
jest.mock("@/features/subscription/components/upgradeCopy", () => ({}));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({
  tellClockAheadOnce: jest.fn(),
}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({
  tellRosterRefusalOnce: () => false,
}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({
  handleRefusedBlock: jest.fn(async () => undefined),
  onGroupBlockKeptMembership: () => () => {},
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleOutboxOpFailed } from "@/presentation/hooks/useOutboxFailureHandler";
import { AVATAR_NONE, type ProfileContent } from "@/data/crypto/v2/profileWire";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  PROFILE_PUBLISH_OP,
  queueProfilePublish,
  readProfilePublishPayload,
} from "@/core/use-cases/profile/publishProfile";
import { restoreRefusedProfile } from "@/core/use-cases/profile/restoreRefusedProfile";
import { restoreOwnProfileFields } from "@/infrastructure/profile/profileRows";
import {
  ProfileRotationSupersededError,
  classifyPublishFailure,
} from "@/infrastructure/profile/ProfilePublisher";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import {
  DEVICE_IDENTITY_PENDING,
  DeviceIdentityPendingError,
  RpcError,
} from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import {
  profileChangeRefused,
  profilePhotoRefused,
  profilePublishRefusal,
  profileSignerRefused,
} from "@/shared/errorMessages";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";

let db: LanedTestDb;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  mockAlert.mockClear();
  jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(logger, "info").mockImplementation(() => {});
  db = await makeLanedTestDb();
  outbox = new OutboxRepository(db as never, "me");
  db.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, bio, profile_picture_url, is_active, status, created_at, updated_at)
       VALUES ('me', 'me', 'New name', 'New bio', 'https://example.test/new.png', 1, 'OFFLINE', 't', 't')`,
    )
    .run();
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await db.close();
  jest.restoreAllMocks();
});

async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (let i = 0; i < ms / 5 && !check(); i++) await new Promise(r => setTimeout(r, 5));
}

const rowOf = (id: string) =>
  db.raw
    .prepare(`SELECT status, attempts, failed_reason, terminal FROM outbox WHERE outbox_id = ?`)
    .get(id) as {
    status: string;
    attempts: number;
    failed_reason: string | null;
    terminal: number;
  };

async function queuePublish(fields: Parameters<typeof queueProfilePublish>[0]["fields"]) {
  const { outbox_id } = await db.runInTransaction(tx =>
    queueProfilePublish({ userId: "me", fields }, { outbox }, tx),
  );
  return outbox_id;
}

function startFlusher(extra: Record<string, unknown>) {
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db,
      rpc: {
        invoke: async () => ({}),
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      ...extra,
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  return flusher.start();
}

describe("a signup's publish waits for the device's identity and registration", () => {
  it("no v2 identity yet: held by name, no attempt spent", async () => {
    const id = await queuePublish(["display_name"]);
    let calls = 0;
    await startFlusher({
      publishProfile: async () => {
        calls++;
        throw new DeviceIdentityPendingError("publish a profile");
      },
    });
    flusher!.kick();
    await until(() => calls > 0 && rowOf(id).failed_reason !== null);
    // MUTATION: the DeviceIdentityPendingError branch removed — the unknown-error path spends
    // an attempt (and parks the row after eight).
    expect(rowOf(id)).toMatchObject({
      status: "PENDING",
      attempts: 0,
      failed_reason: DEVICE_IDENTITY_PENDING,
      terminal: 0,
    });
  });

  it("DEVICE_NOT_REGISTERED: held without an attempt, like DEVICE_PENDING", async () => {
    const id = await queuePublish(["display_name"]);
    let calls = 0;
    await startFlusher({
      publishProfile: async () => {
        calls++;
        throw new RpcError({
          code: "DEVICE_NOT_REGISTERED",
          message: "this device is not registered yet",
          retryable: true,
        });
      },
    });
    flusher!.kick();
    await until(() => calls > 0 && rowOf(id).failed_reason !== null);
    // MUTATION: DEVICE_NOT_REGISTERED dropped from the hold — attempts 1, backoff, parked at 8.
    expect(rowOf(id)).toMatchObject({
      status: "PENDING",
      attempts: 0,
      failed_reason: "DEVICE_NOT_REGISTERED",
    });
  });

  it("the composition root throws the named type, never a plain Error, for an identity not provisioned yet", () => {
    const root = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
      "utf8",
    );
    expect(root).not.toMatch(/new Error\([^)]*no v2 identity/);
    expect(root.match(/new DeviceIdentityPendingError\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });
});

describe("a superseded rotation is moot, by name, and owes nothing", () => {
  it("the row is removed without a failure and nothing is sent", async () => {
    const { outbox_id: id } = await db.runInTransaction(tx =>
      queueProfilePublish({ userId: "me", fields: [], rotateFrom: 1 }, { outbox }, tx),
    );
    let calls = 0;
    await startFlusher({
      publishProfile: async () => {
        calls++;
        throw new ProfileRotationSupersededError(1, 2);
      },
    });
    flusher!.kick();
    // The row goes, then the close is logged: wait for both, never for the first alone.
    const closedLogged = () =>
      (logger.info as jest.Mock).mock.calls.some(
        c => c[0] === "outbox.profile_rotation_superseded",
      );
    await until(() => calls > 0 && !rowOf(id) && closedLogged());
    // MUTATION: the flusher's branch removed — the row is retried and parked as a failure.
    expect(rowOf(id)).toBeUndefined();
    expect(db.emitted.filter(e => e.topic === "outbox_op_failed")).toEqual([]);
    // Closed by its own name at info, never as `outbox.failed`.
    // MUTATION: the failure-log branch removed — `outbox.failed` WARN is logged first.
    expect(
      (logger.warn as jest.Mock).mock.calls.filter(c => c[0] === "outbox.failed"),
    ).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      "outbox.profile_rotation_superseded",
      expect.objectContaining({ rotate_from: 1, server_epoch: 2 }),
    );
  });

  it("a rotation row names the epoch it leaves; one without it is refused by name", () => {
    expect(() =>
      readProfilePublishPayload(JSON.stringify({ user_id: "me", fields: [], rotate: true })),
    ).toThrow("rotate_from");
  });
});

describe("a publish refused for good gives the profile back", () => {
  const held: ProfileContent = {
    username: "me",
    displayName: "Old name",
    bio: "Old bio",
    avatar: { kind: AVATAR_NONE },
    ghostTrail: false,
    screenshotBlock: false,
  };
  const deps = (content: ProfileContent | null) => ({
    db,
    outbox,
    readOwnContent: async () => content,
    restoreOwnFields: restoreOwnProfileFields,
  });
  const local = () =>
    db.raw
      .prepare(`SELECT display_name, bio, profile_picture_url FROM users WHERE user_id = 'me'`)
      .get() as {
      display_name: string | null;
      bio: string | null;
      profile_picture_url: string | null;
    };

  const publishes = () =>
    (
      db.raw
        .prepare(
          `SELECT outbox_id, payload FROM outbox WHERE op = 'profile.publish' AND status = 'PENDING' ORDER BY rowid`,
        )
        .all() as Array<{ outbox_id: string; payload: string }>
    ).map(r => ({ id: r.outbox_id, fields: JSON.parse(r.payload).fields as string[] }));

  it("only the refused field goes back; the row's other fields were queued again where it was closed", async () => {
    const refused = await queuePublish(["display_name", "avatar"]);
    await outbox.markFailed(refused, "CONFLICT: avatar_not_owned");
    const out = await restoreRefusedProfile(refused, "avatar_not_owned", deps(held));
    // MUTATION: `refusedFieldsOf` back to every field — the new name is wiped and never sent.
    expect(out).toEqual({ kind: "restored", fields: ["avatar"], requeued: ["display_name"] });
    expect(local()).toEqual({
      display_name: "New name",
      bio: "New bio",
      profile_picture_url: null,
    });
    // Queued again by the close (`settleEndedPublish`, profile-publish-end-settled.test.ts),
    // never a second time here.
    // MUTATION: requeued here too — the same name published twice.
    expect(publishes()).toEqual([]);
    expect(db.emitted.map(e => e.topic)).toContain("users_changed");
  });

  it("a refusal of the whole request restores its fields, except one a later publish still carries", async () => {
    const refused = await queuePublish(["display_name", "avatar"]);
    await outbox.markFailed(refused, "AUTH_FORBIDDEN: signer_expired");
    await queuePublish(["avatar"]); // a newer photo, still on its way
    const out = await restoreRefusedProfile(refused, "signer_expired", deps(held));
    expect(out).toEqual({ kind: "restored", fields: ["display_name"], requeued: [] });
    // MUTATION: the later-publish filter dropped — the photo the person just chose is wiped.
    expect(local()).toEqual({
      display_name: "Old name",
      bio: "New bio",
      profile_picture_url: "https://example.test/new.png",
    });
  });

  it("a profile never published leaves the row as it is, and says so", async () => {
    const refused = await queuePublish(["display_name"]);
    await outbox.markFailed(refused, "VALIDATION_FAILED: x");
    expect(await restoreRefusedProfile(refused, null, deps(null))).toEqual({
      kind: "nothing-published",
      requeued: [],
    });
    expect(local().display_name).toBe("New name");
  });

  it("another op's row is not a publish", async () => {
    const { outbox_id } = await db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "user-settings.update",
        idempotency_key: "k",
        payload: { user_id: "me" },
      }),
    );
    expect(await restoreRefusedProfile(outbox_id, null, deps(held))).toEqual({
      kind: "not-a-publish",
    });
  });

  it("each refusal is told by its own name", () => {
    expect(profilePublishRefusal("avatar_not_owned")).toBe(profilePhotoRefused);
    expect(profilePublishRefusal("signer_expired")).toBe(profileSignerRefused);
    expect(profilePublishRefusal("profile_signer_not_a_device")).toBe(profileSignerRefused);
    expect(profilePublishRefusal("taken")).toBe(profileChangeRefused);
    expect(profilePublishRefusal(null)).toBe(profileChangeRefused);
  });

  it("the handler sends a refused publish to the restore, except the ends decided elsewhere", async () => {
    mockInfra = {
      db,
      outboxRepo: outbox,
      profileSync: { readOwnContent: async () => held },
    };
    const refused = await queuePublish(["display_name", "avatar"]);
    await outbox.markFailed(refused, "CONFLICT: avatar_not_owned");
    const event = (code: string, reason: string | null) => ({
      op: PROFILE_PUBLISH_OP,
      code,
      message: reason ?? code,
      reason,
      conversationId: null,
      outboxId: refused,
    });

    // The child of a refused rename ends with its parent: nothing restored, nothing said.
    await handleOutboxOpFailed(event("PARENT_FAILED", null));
    expect(mockAlert).not.toHaveBeenCalled();
    expect(local().profile_picture_url).toBe("https://example.test/new.png");

    // MUTATION: the branch removed — a refused publish is untold and the row stays diverged.
    await handleOutboxOpFailed(event("CONFLICT", "avatar_not_owned"));
    expect(local().profile_picture_url).toBeNull();
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toBe("Profile not changed");
    expect(PROFILE_PUBLISH_OP).toBe("profile.publish");
  });

  it("a first publish queued for the person, refused, is not told as the person's change", async () => {
    mockInfra = {
      db,
      outboxRepo: outbox,
      profileSync: { readOwnContent: async () => null },
    };
    const { outbox_id: refused } = await db.runInTransaction(tx =>
      queueProfilePublish(
        { userId: "me", fields: ["display_name", "avatar"], setAt: 0, ifUnpublished: true },
        { outbox },
        tx,
      ),
    );
    await outbox.markFailed(refused, "CONFLICT: avatar_not_owned");
    await handleOutboxOpFailed({
      op: PROFILE_PUBLISH_OP,
      code: "CONFLICT",
      message: "avatar_not_owned",
      reason: "avatar_not_owned",
      conversationId: null,
      outboxId: refused,
    });
    // MUTATION: told — "Profile not changed" for a change nobody made, at every try.
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("CONFLICT profile_epoch is rebuilt (and waits for the root by name), never final", () => {
    const err = (reason: string) =>
      new RpcError({ code: "CONFLICT", message: reason, retryable: false, details: { reason } });
    // MUTATION: `PROFILE_EPOCH_CONFLICT` dropped from the lost-race set — "final", closed for good.
    expect(classifyPublishFailure(err("profile_epoch"))).toBe("lost-race");
    expect(classifyPublishFailure(err("profile_version"))).toBe("lost-race");
    expect(classifyPublishFailure(err("avatar_not_owned"))).toBe("final");
  });
});
