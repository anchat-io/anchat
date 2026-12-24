/**
 * Bug-880: `ProfileSync.readOwnUsername` — the readable username the
 * server's copy of THIS account's profile holds, opened with the account's own key through the whole
 * reader rule, and written nowhere. `restoreRefusedUsername` is what puts it back on the row.
 */
import { relationsBy } from "../helpers/profileFixture";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { contentOf, fakeSealer, makeOwner, publishAs } from "../helpers/profileFixture";

const me = makeOwner("me");
let f: LocalDbFixture;
let keys: ProfileKeyRepository;
let answer: Record<string, unknown>;
let asked: unknown[];

beforeAll(() => {
  for (const m of ["log", "info", "warn", "error", "debug"] as const)
    jest.spyOn(console, m).mockImplementation(() => undefined);
});
beforeEach(async () => {
  f = await makeLocalDb();
  keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  asked = [];
  answer = { status: "not_published" };
  await f.db.runInTransaction(tx =>
    keys.saveOwn({ userId: "me", epoch: 1, root: me.root, version: 0, dirty: false }, tx),
  );
});
afterEach(async () => {
  await f.close();
});

const sync = (signerKnown = true) =>
  new ProfileSync({
    selfUserId: () => "me",
    acts: () => true,
    // Nobody here is a contact: every profile is the account plane's.
    readRelationsOf: relationsBy(() => "account"),
    doorProfiles: {
      read: async () => {
        throw new Error("no contact here");
      },
    },
    rpc: {
      invoke: (async (op: string, payload: unknown) => {
        asked.push({ op, payload });
        return { profiles: [{ user_id: "me", ...answer }] };
      }) as never,
    },
    db: f.db,
    keys,
    signerKey: async () => (signerKnown ? me.device.publicKey : null),
    carriedFields: async () => [],
    queueKeyring: async () => undefined,
    run: () => undefined,
    isRunning: () => true,
  });

describe("readOwnUsername", () => {
  it("returns the username inside the server's blob, asking for the account itself with no 'have' hint", async () => {
    const p = publishAs(me, contentOf({ username: "ServerName" }), 1, 3);
    answer = { status: "ok", epoch: 1, version: 3, full_blob: p.full_blob, card_blob: p.card_blob };
    expect(await sync().readOwnUsername()).toBe("ServerName");
    // MUTATION: a 'have' hint answers up_to_date and there is no blob to read.
    expect(asked).toEqual([{ op: "profile.fetch", payload: { user_ids: ["me"], have: {} } }]);
  });

  it("never published: null (the caller's record is then the name), not an error", async () => {
    expect(await sync().readOwnUsername()).toBeNull();
  });

  it("a blob that does not open is an ERROR by name, never 'no name'", async () => {
    const p = publishAs(me, contentOf({ username: "ServerName" }), 1, 3);
    answer = { status: "ok", epoch: 1, version: 3, full_blob: p.full_blob, card_blob: p.card_blob };
    // The signer is not in the verified roster: the reader rule refuses it.
    await expect(sync(false).readOwnUsername()).rejects.toThrow();
    // A status that is neither is a protocol error.
    answer = { status: "no_access" };
    await expect(sync().readOwnUsername()).rejects.toThrow("not readable");
  });

  it("writes nothing: the row is untouched", async () => {
    f.raw
      .prepare(
        `INSERT INTO users (user_id, username, is_active, status, created_at, updated_at) VALUES ('me','Local',1,'OFFLINE','t','t')`,
      )
      .run();
    const p = publishAs(me, contentOf({ username: "ServerName" }), 1, 3);
    answer = { status: "ok", epoch: 1, version: 3, full_blob: p.full_blob, card_blob: p.card_blob };
    await sync().readOwnUsername();
    expect(
      f.raw.prepare(`SELECT username, profile_version FROM users WHERE user_id='me'`).get(),
    ).toEqual({
      username: "Local",
      profile_version: null,
    });
  });
});
