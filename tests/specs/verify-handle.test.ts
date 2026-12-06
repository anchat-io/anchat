/**
 * The `@handle` inside a profile blob is
 * its owner's CLAIM. It is drawn only after it is confirmed —
 * without sending the name: the tag the account's door states is compared
 * with the tag a private evaluation of the claimed name gives.
 *
 * Real SQLite, the real crypto core, an in-process RFC 9497 evaluator
 * (`helpers/voprfServer.ts`) behind the anonymous call, and a scripted door. The
 * drawn text is `verifiedHandle` alone: every `@name` of another person goes
 * through it (see the static spec below).
 */
import * as core from "@/data/crypto/core";
import { directoryInput, directoryTag } from "@/data/crypto/v2/directoryLookup";
import type { IntroToken } from "@/data/crypto/v2/introToken";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { AnonymousInvoke } from "@/core/use-cases/directory/privateLookup";
import {
  forgetHandleMismatches,
  verifyHandle,
  type VerifyHandleDeps,
} from "@/core/use-cases/directory/verifyHandle";
import { TokensExhaustedError } from "@/infrastructure/tokens/TokenWallet";
import { unverifiedClaimsKey } from "@/shared/handleClaims";
import {
  holdsProfile,
  knownPeerName,
  peerDisplayName,
  verifiedHandle,
} from "@/shared/formatters/userDisplay";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { blindEvaluateBatch, evaluate, voprfKeyFromScalar } from "../helpers/voprfServer";

jest.mock("@deployment/directoryKeys", () => {
  const { voprfKeyFromScalar: k } = require("../helpers/voprfServer");
  const pk = k(Uint8Array.from(Buffer.from("0b".repeat(31) + "05", "hex"))).pk;
  return { "devnet/test-ns": { public_key: Buffer.from(pk).toString("base64") } };
});
const KEY = voprfKeyFromScalar(Uint8Array.from(Buffer.from("0b".repeat(31) + "05", "hex")));
const OTHER_KEY = voprfKeyFromScalar(Uint8Array.from(Buffer.from("0d".repeat(31) + "05", "hex")));

/** The tag the server stores for a registered name (its non-blinded evaluation). */
const storedTag = (name: string) => directoryTag(evaluate(KEY, directoryInput("username", name)));

let db: TestDb;
beforeAll(() => core.rngHealthCheck());
beforeEach(() => {
  db = makeTestDb();
  forgetHandleMismatches();
});
afterEach(() => db.close());

const seed = (
  over: { username?: string | null; version?: number; verifiedFor?: string | null } = {},
) =>
  db.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at,
                          profile_version, handle_verified_for)
       VALUES ('u1', ?, 'Name', 1, 'OFFLINE', 't', 't', ?, ?)`,
    )
    .run(
      over.username === undefined ? "support" : over.username,
      over.version ?? 1,
      over.verifiedFor ?? null,
    );

const TOKEN: IntroToken = {
  purpose: "verify",
  keyEpoch: 202611,
  nonce: new Uint8Array(32).fill(1),
  output: new Uint8Array(64).fill(2),
  tokenHash: "aa".repeat(32),
};

/**
 * The door states `tags` in turn (a string, null = no username, an Error = no
 * read); the evaluator answers under `key`. Every evaluation sent is recorded.
 */
function world(tags: Array<string | null | Error>, key = KEY) {
  const evaluated: unknown[] = [];
  const doorReads: string[] = [];
  const taken: string[] = [];
  const clock = { now: Date.UTC(2026, 10, 22, 10) };
  const invoke: AnonymousInvoke = async <Req extends Record<string, unknown>, Res>(
    op: string,
    payload: Req,
    options: { withoutSession: true; timeoutMs: number },
  ): Promise<Res> => {
    expect(op).toBe("directory.evaluate");
    expect(options.withoutSession).toBe(true);
    evaluated.push(payload);
    const out = blindEvaluateBatch(key, (payload.blinded as string[]).map(fromBase64));
    return { evaluated: out.evaluated.map(toBase64), proof: toBase64(out.proof) } as Res;
  };
  const d: VerifyHandleDeps = {
    account: "me",
    now: () => clock.now,
    directory: {
      namespace: "devnet/test-ns",
      invoke,
      tokens: {
        take: async purpose => {
          taken.push(purpose);
          return { ...TOKEN, purpose };
        },
        refused: () => undefined,
      },
    },
    usernameTags: {
      usernameTagOf: async (userId: string) => {
        doorReads.push(userId);
        const next = tags.shift();
        if (next instanceof Error) throw next;
        if (next === undefined) throw new Error("the door was asked more often than scripted");
        return next;
      },
    },
    db,
  };
  return { d, evaluated, doorReads, taken, clock };
}

const verifiedFor = () =>
  (
    db.raw.prepare(`SELECT handle_verified_for AS v FROM users WHERE user_id = 'u1'`).get() as {
      v: string | null;
    }
  ).v;

describe("the handle in a blob is a claim until its tag is the account's", () => {
  it("equal tags: written to the row, and the handle is then drawn; the name is never sent", async () => {
    seed();
    const { d, evaluated } = world([storedTag("support")]);
    expect(await verifyHandle("u1", d)).toBe("verified");
    expect(evaluated).toHaveLength(1);
    // MUTATION: send the claimed name (the deleted username.verify did) and the server
    // learns which name this device is checking for which account.
    expect(JSON.stringify(evaluated)).not.toContain("support");
    expect(verifiedFor()).toBe("support");
    const row = db.raw
      .prepare(`SELECT username, handle_verified_for FROM users WHERE user_id = 'u1'`)
      .get() as never;
    expect(verifiedHandle(row)).toBe("@support");
  });

  it("a claim compared case-insensitively, as the server tags it", async () => {
    seed({ username: "Support" });
    const { d } = world([storedTag("support")]);
    expect(await verifyHandle("u1", d)).toBe("verified");
    expect(verifiedFor()).toBe("Support");
  });

  it("DIFFERENT tags are username-unverified: never drawn, and the same lie spends no second token", async () => {
    // MUTATION: treating unequal tags as verified draws "@support" for an account registered as another name.
    seed();
    const { d, evaluated } = world([storedTag("mallory"), storedTag("mallory")]);
    expect(await verifyHandle("u1", d)).toBe("username-unverified");
    expect(verifiedFor()).toBeNull();
    expect(await verifyHandle("u1", d)).toBe("username-unverified");
    expect(evaluated).toHaveLength(1);
  });

  it("an account with no username behind its door: the claim is a lie, remembered, no token spent", async () => {
    seed();
    const { d, evaluated } = world([null]);
    expect(await verifyHandle("u1", d)).toBe("username-unverified");
    expect(evaluated).toHaveLength(0);
    expect(await verifyHandle("u1", d)).toBe("username-unverified");
  });

  it("a claim that is not a username at all is never sent anywhere", async () => {
    seed({ username: "not a name!" });
    const { d, evaluated, doorReads } = world([]);
    expect(await verifyHandle("u1", d)).toBe("username-unverified");
    expect(evaluated).toHaveLength(0);
    expect(doorReads).toHaveLength(0);
  });

  it("a new profile version is a new question: the remembered mismatch is per (user, username, version)", async () => {
    seed({ version: 1 });
    const { d, evaluated } = world([storedTag("mallory"), storedTag("support")]);
    await verifyHandle("u1", d);
    db.raw.prepare(`UPDATE users SET profile_version = 2 WHERE user_id = 'u1'`).run();
    expect(await verifyHandle("u1", d)).toBe("verified");
    expect(evaluated).toHaveLength(2);
  });

  it("no door to read is username-unverified and NOT remembered: asking again is allowed", async () => {
    seed();
    const { d } = world([new Error("no door for u1"), storedTag("support")]);
    expect(await verifyHandle("u1", d)).toBe("username-unverified");
    expect(verifiedFor()).toBeNull();
    expect(await verifyHandle("u1", d)).toBe("verified");
  });

  it("a check pays with a VERIFY token, never a lookup token", async () => {
    // MUTATION: take a lookup token and a screen of members spends the person's searches
    // (LOOKUP_TOKENS_EXHAUSTED on the search before anyone was looked up).
    seed();
    const w = world([storedTag("support")]);
    expect(await verifyHandle("u1", w.d)).toBe("verified");
    expect(w.taken).toEqual(["verify"]);
  });

  it("verify tokens spent: remembered for this account until the next issuance, nothing asked before it", async () => {
    seed();
    const w = world([storedTag("support"), storedTag("support"), storedTag("support")]);
    const until = w.clock.now + 3_600_000;
    let empty = true;
    w.d.directory.tokens = {
      refused: () => undefined,
      take: async purpose => {
        w.taken.push(purpose);
        if (empty) {
          empty = false;
          throw new TokensExhaustedError("verify", until, null);
        }
        return { ...TOKEN, purpose };
      },
    };
    expect(await verifyHandle("u1", w.d)).toBe("username-unverified");
    expect(w.doorReads).toHaveLength(1);
    // MUTATION: drop the gate and every re-render reads the door and knocks on the empty wallet again.
    expect(await verifyHandle("u1", w.d)).toBe("username-unverified");
    expect(w.doorReads).toHaveLength(1);
    expect(w.taken).toHaveLength(1);
    // Another own account (a switch) is not held by this one's spent day.
    expect(await verifyHandle("u1", { ...w.d, account: "other" })).toBe("verified");
    db.raw.prepare(`UPDATE users SET handle_verified_for = NULL WHERE user_id = 'u1'`).run();
    // At the server's next issuance the gate opens.
    w.clock.now = until;
    expect(await verifyHandle("u1", w.d)).toBe("verified");
    expect(w.doorReads).toHaveLength(3);
  });

  it("an exhaustion with no known time is NOT remembered", async () => {
    seed();
    const w = world([storedTag("support"), storedTag("support")]);
    let empty = true;
    w.d.directory.tokens = {
      refused: () => undefined,
      take: async purpose => {
        if (empty) {
          empty = false;
          throw new TokensExhaustedError("verify", null, null);
        }
        return { ...TOKEN, purpose };
      },
    };
    expect(await verifyHandle("u1", w.d)).toBe("username-unverified");
    expect(await verifyHandle("u1", w.d)).toBe("verified");
  });

  it("a proof under another key is DIRECTORY_PROOF_INVALID, never 'unverified'", async () => {
    // MUTATION: fold the proof failure into username-unverified and a server evaluating
    // under a key of its own reads as a contact with a wrong name.
    seed();
    const { d } = world([storedTag("support")], OTHER_KEY);
    await expect(verifyHandle("u1", d)).rejects.toMatchObject({ code: "DIRECTORY_PROOF_INVALID" });
    expect(verifiedFor()).toBeNull();
  });

  it("an already confirmed username asks nothing", async () => {
    seed({ verifiedFor: "support" });
    const { d, evaluated, doorReads } = world([]);
    expect(await verifyHandle("u1", d)).toBe("verified");
    expect(evaluated).toHaveLength(0);
    expect(doorReads).toHaveLength(0);
  });

  it("a rename invalidates the confirmation by construction: it is for a USERNAME, not for the account", async () => {
    seed({ verifiedFor: "support" });
    db.raw.prepare(`UPDATE users SET username = 'admin' WHERE user_id = 'u1'`).run();
    const row = db.raw
      .prepare(`SELECT username, handle_verified_for FROM users WHERE user_id = 'u1'`)
      .get() as never;
    // MUTATION: keying the confirmation on the account would keep drawing @admin after a rename.
    expect(verifiedHandle(row)).toBeNull();
    const { d } = world([storedTag("support")]);
    expect(await verifyHandle("u1", d)).toBe("username-unverified");
  });

  it("an answer that arrives after the profile changed does not confirm the NEW name", async () => {
    seed();
    const w = world([storedTag("support")]);
    const read = w.d.usernameTags.usernameTagOf;
    w.d.usernameTags = {
      usernameTagOf: async id => {
        // The profile is applied between the question and the write.
        db.raw.prepare(`UPDATE users SET username = 'root' WHERE user_id = 'u1'`).run();
        return read(id);
      },
    };
    await verifyHandle("u1", w.d);
    // MUTATION: dropping `AND username = ?` from the UPDATE confirms "root" on the answer for "support".
    expect(verifiedFor()).toBeNull();
  });

  it("a stub (no username) has no claim at all", async () => {
    seed({ username: null });
    const { d, doorReads } = world([]);
    expect(await verifyHandle("u1", d)).toBe("no-claim");
    expect(doorReads).toHaveLength(0);
  });

  it("a door that states something that is not a tag is an error, not a mismatch", async () => {
    seed();
    const { d } = world(["yes"]);
    await expect(verifyHandle("u1", d)).rejects.toThrow("not 64 hex characters");
  });
});

describe("the helpers every screen uses", () => {
  it("verifiedHandle draws nothing for a claim, a stub, or a vanished account", () => {
    expect(verifiedHandle({ username: "a", handle_verified_for: "a" })).toBe("@a");
    expect(verifiedHandle({ username: "a", handle_verified_for: null })).toBeNull();
    expect(verifiedHandle({ username: "a", handle_verified_for: "b" })).toBeNull();
    expect(verifiedHandle({ username: null, handle_verified_for: null })).toBeNull();
    expect(verifiedHandle({ username: "[deleted]", handle_verified_for: "[deleted]" })).toBeNull();
    expect(verifiedHandle(null)).toBeNull();
  });

  it("a claimed username is never a NAME: the display name, a verified handle, else the named state", () => {
    // MUTATION: `display_name || username` (the old line) draws "support" as the person's name.
    expect(
      peerDisplayName({ display_name: "", username: "support", handle_verified_for: null }),
    ).toBe("User");
    expect(
      peerDisplayName({
        display_name: "",
        username: "support",
        handle_verified_for: null,
        profile_state: "profile-grant-missing",
      }),
    ).toBe("User");
    expect(peerDisplayName({ display_name: "", username: "bob", handle_verified_for: "bob" })).toBe(
      "bob",
    );
    expect(peerDisplayName({ display_name: "Bob", username: "x", handle_verified_for: null })).toBe(
      "Bob",
    );
    expect(
      knownPeerName({ display_name: "", username: "support", handle_verified_for: null }),
    ).toBe(null);
    expect(knownPeerName({ display_name: "", username: "bob", handle_verified_for: "bob" })).toBe(
      "bob",
    );
  });

  it("holdsProfile is true only for a row that holds one: absent columns are 'does not'", () => {
    expect(holdsProfile({ profile_state: null, profile_version: 3 })).toBe(true);
    expect(holdsProfile({ profile_state: "profile-grant-missing", profile_version: null })).toBe(
      false,
    );
    expect(holdsProfile({ profile_state: "profile-key-stale", profile_version: 3 })).toBe(false);
    // A projection that did not select the columns must not read as "holds one".
    expect(holdsProfile({})).toBe(false);
    expect(holdsProfile(null)).toBe(false);
  });

  it("a screen asks for at most a dozen handles, only the unconfirmed, and re-asks when the set changes", () => {
    const users = Array.from({ length: 20 }, (_, i) => ({
      user_id: `u${i}`,
      username: `n${i}`,
      handle_verified_for: i === 0 ? "n0" : null,
      profile_version: 1,
    }));
    const key = unverifiedClaimsKey(users);
    expect(key.split(",")).toHaveLength(12);
    expect(key).not.toContain("u0|");
    expect(unverifiedClaimsKey([{ user_id: "u9", username: null }])).toBe("");
    expect(unverifiedClaimsKey([{ ...users[1], profile_version: 2 }])).not.toBe(
      unverifiedClaimsKey([users[1]]),
    );
  });
});
