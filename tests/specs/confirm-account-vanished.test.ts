/**
 * A vanish is erased on only when it verifies HERE.
 *
 * The account's other devices can no longer read the vanish announcement: the
 * wallets went in the same commit. They ask for the statement a device of the
 * account signed, and wipe only if — from the head THIS device recorded — the
 * served links verify by the chain rule, the head reached is the version the
 * vanish was signed over, the signer is listed there under exactly the served
 * credential, and the signature verifies under it. Everything else is
 * "unverifiable", and nothing is erased on it: that is what a server trying to
 * destroy an account would send.
 */
import nacl from "tweetnacl";

import { confirmAccountVanished } from "@/core/use-cases/deviceIdentity/confirmAccountVanished";
import { vanishBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { toBase64 } from "@/data/crypto/utils/encoding";
import type { OwnRosterSeenRow } from "@/data/repositories/OwnRosterRepository";
import {
  genesis,
  next,
  testAccount,
  testDevice,
  wireOf,
  type TestDevice,
} from "../helpers/rosterChain";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x17);
const self = testDevice(alice, "ios-SELF", 0x51);
const other = testDevice(alice, "android-OTHER", 0x52);
const stranger = testDevice(alice, "android-STRANGER", 0x53);
const NONCE = new Uint8Array(16).fill(7);
const TS = "2026-09-28T10:00:00.000Z";

const g = genesis(alice, other);
const withSelf = next(alice, g, { add: [self], by: other });
const withStranger = next(alice, withSelf, { add: [stranger], by: other });

function recorded(link: SignedRoster): OwnRosterSeenRow {
  return {
    user_id: alice.userId,
    roster_version: link.rosterVersion,
    device_ids: link.devices
      .map(d => d.deviceId)
      .sort()
      .join(","),
    seen_at: TS,
    pending_device_ids: "",
    self_revoked_at: null,
    self_displaced_at: null,
    contested_device_ids: "",
    account_vanished_at: null,
    ...wireOf(link),
    root_hash: toBase64(rosterLinkHash(g)),
  };
}

function statement(
  by: TestDevice,
  version: number,
  over: { sig?: Uint8Array; credential?: TestDevice; deviceId?: string; timestamp?: string } = {},
) {
  const timestamp = over.timestamp ?? TS;
  const signed = vanishBytes({
    suite: CURRENT_SUITE.id,
    userId: alice.userId,
    rosterVersion: version,
    nonce: NONCE,
    timestamp,
  });
  const cred = (over.credential ?? by).credential;
  return {
    user_id: alice.userId,
    device_id: over.deviceId ?? by.deviceId,
    roster_version: version,
    nonce: toBase64(NONCE),
    timestamp,
    device_sig: toBase64(over.sig ?? nacl.sign.detached(signed, by.secretKey)),
    vanished_at: "2026-09-28T10:00:01.000Z",
    credential: {
      suite: cred.suite,
      ed25519_pub: toBase64(cred.ed25519Pub),
      x25519_pub: toBase64(cred.x25519Pub),
      mlkem_pub: toBase64(cred.mlkemPub),
      account_sig: "",
      created_at: cred.createdAt,
      expires_at: cred.expiresAt,
    },
  };
}

function deps(head: SignedRoster, answer: Record<string, unknown>) {
  const asked: unknown[] = [];
  return {
    asked,
    deps: {
      rpc: {
        invoke: async (_op: string, req: unknown) => {
          asked.push(req);
          return answer as never;
        },
      },
      ownRoster: { find: async () => recorded(head) },
      revokedIds: { list: async () => new Set<string>() },
      // The device judging it has a server clock at the signed moment.
      clock: { nowMs: () => Date.parse(TS) },
    },
  };
}

const input = { userId: alice.userId, accountPublicKey: alice.identity.publicKey };
const linksOf = (...links: SignedRoster[]) =>
  links.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) }));

it("verifies a vanish signed at our own head by a device it lists", async () => {
  const h = deps(withSelf, { vanished: true, statement: statement(other, 2), links: [] });

  expect(await confirmAccountVanished(input, h.deps)).toEqual({
    kind: "vanished",
    // The signed timestamp — not the server's `vanished_at`, which it chose.
    vanishedAt: TS,
    byDeviceId: other.deviceId,
  });
  // Asked from the head it holds: only the links it has not verified.
  expect(h.asked).toEqual([{ user_id: alice.userId, after_version: 2 }]);
});

it("walks the served links from our head to the signed version first", async () => {
  const h = deps(withSelf, {
    vanished: true,
    statement: statement(stranger, 3),
    links: linksOf(withStranger),
  });
  expect((await confirmAccountVanished(input, h.deps)).kind).toBe("vanished");
});

it("refuses a vanish its signer signed after it had lapsed", async () => {
  // Genuinely signed by a listed device — one whose credential ran out on
  // A lapsed device speaks for nobody, an erase least of all.
  // MUTATION: dropping the `entryValidAt` check returns "vanished".
  const h = deps(withSelf, {
    vanished: true,
    statement: statement(other, 2, { timestamp: "2027-01-02T10:00:00.000Z" }),
    links: [],
  });
  expect(await confirmAccountVanished(input, h.deps)).toMatchObject({
    kind: "unverifiable",
    reason: expect.stringMatching(/had lapsed/),
  });
});

it("judges a vanish dated ahead of its own server time later, not now", async () => {
  // A lapsed device could otherwise date its vanish past nothing at all.
  // MUTATION: dropping the "ahead" check returns "vanished".
  const h = deps(withSelf, {
    vanished: true,
    statement: statement(other, 2, { timestamp: "2026-09-28T10:10:00.000Z" }),
    links: [],
  });
  expect(await confirmAccountVanished(input, h.deps)).toMatchObject({
    kind: "unverifiable",
    reason: expect.stringMatching(/ahead of server time/),
  });
});

it("refuses a vanish dated before the head it names", async () => {
  // MUTATION: dropping the lower bound lets a signer date it to any moment
  // before the head, widening the backdating gap.
  const h = deps(withSelf, {
    vanished: true,
    statement: statement(other, 2, { timestamp: "2026-09-01T00:00:00.000Z" }),
    links: [],
  });
  expect(await confirmAccountVanished(input, h.deps)).toMatchObject({
    kind: "unverifiable",
    reason: expect.stringMatching(/before the head/),
  });
});

it("accepts the signer's credential from another window: the same keys, the same device", async () => {
  // A renewal moves only the window; the statement may carry either copy.
  // MUTATION: matching the statement's credential by hash refuses it.
  const otherWindow = {
    ...other,
    credential: { ...other.credential, expiresAt: "2026-11-30T00:00:00.000Z" },
  };
  const h = deps(withSelf, {
    vanished: true,
    statement: statement(other, 2, { credential: otherWindow }),
    links: [],
  });
  expect((await confirmAccountVanished(input, h.deps)).kind).toBe("vanished");
});

it("says so when nothing was vanished", async () => {
  const h = deps(withSelf, { vanished: false });
  expect(await confirmAccountVanished(input, h.deps)).toEqual({ kind: "not-vanished" });
});

describe("erases nothing on a statement that does not verify", () => {
  it("a signature not by the listed device's key", async () => {
    const forged = nacl.sign.detached(
      vanishBytes({
        suite: CURRENT_SUITE.id,
        userId: alice.userId,
        rosterVersion: 2,
        nonce: NONCE,
        timestamp: TS,
      }),
      stranger.secretKey,
    );
    const h = deps(withSelf, {
      vanished: true,
      statement: statement(other, 2, { sig: forged }),
      links: [],
    });
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({ kind: "unverifiable" });
  });

  it("a credential that is not the one the roster lists for the signer", async () => {
    // The server's own key, served as the signer's credential and signing
    // for it: the roster names a different key for that device.
    const h = deps(withSelf, {
      vanished: true,
      statement: statement(stranger, 2, { credential: stranger, deviceId: other.deviceId }),
      links: [],
    });
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({
      kind: "unverifiable",
      reason: "the keys are not the ones the roster lists",
    });
  });

  it("a signer the roster does not list at that version", async () => {
    const h = deps(withSelf, { vanished: true, statement: statement(stranger, 2), links: [] });
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({ kind: "unverifiable" });
  });

  it("a version other than the head the served chain reaches", async () => {
    // Signed over v3, with no link to get there from our v2.
    const h = deps(withSelf, { vanished: true, statement: statement(other, 3), links: [] });
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({ kind: "unverifiable" });
  });

  it("a vanish the server says happened at no time is still recorded at the signed one", async () => {
    // An empty record would read as "not vanished" and never stop the device.
    const h = deps(withSelf, {
      vanished: true,
      statement: { ...statement(other, 2), vanished_at: "" },
      links: [],
    });
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({
      kind: "vanished",
      vanishedAt: TS,
    });
  });

  it("served links the chain rule refuses", async () => {
    const forged = next(alice, withSelf, { add: [stranger], by: stranger });
    const h = deps(withSelf, {
      vanished: true,
      statement: statement(stranger, 3),
      links: linksOf(forged),
    });
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({ kind: "unverifiable" });
  });
});

describe("the served chain arrives in pages", () => {
  const withMore = next(alice, withStranger, { remove: [stranger.deviceId], by: other });

  function pages(head: SignedRoster, ...answers: Array<Record<string, unknown>>) {
    const asked: unknown[] = [];
    return {
      asked,
      deps: {
        rpc: {
          invoke: async (_op: string, req: unknown) => {
            asked.push(req);
            const answer = answers.shift();
            if (!answer) throw new Error("asked for a page that was not served");
            return answer as never;
          },
        },
        ownRoster: { find: async () => recorded(head) },
        revokedIds: { list: async () => new Set<string>() },
        clock: { nowMs: () => Date.parse(TS) },
      },
    };
  }

  it("asks again from each verified head until the signed version", async () => {
    const st = statement(other, 4);
    const h = pages(
      withSelf,
      { vanished: true, statement: st, links: linksOf(withStranger) },
      { vanished: true, statement: st, links: linksOf(withMore) },
    );

    expect((await confirmAccountVanished(input, h.deps)).kind).toBe("vanished");
    expect(h.asked).toEqual([
      { user_id: alice.userId, after_version: 2 },
      { user_id: alice.userId, after_version: 3 },
    ]);
  });

  it("stops, unverified, on a page that does not move the head", async () => {
    const st = statement(other, 4);
    const h = pages(
      withSelf,
      { vanished: true, statement: st, links: linksOf(withStranger) },
      { vanished: true, statement: st, links: [] },
    );
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({
      kind: "unverifiable",
      reason: "the chain stopped at v3, before the signed v4",
    });
  });

  it("stops, unverified, when the vanish disappears between pages", async () => {
    const h = pages(
      withSelf,
      { vanished: true, statement: statement(other, 4), links: linksOf(withStranger) },
      { vanished: false },
    );
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({
      kind: "unverifiable",
      reason: "the vanish disappeared between pages",
    });
  });

  it("stops, unverified, when the statement changes between pages", async () => {
    const h = pages(
      withSelf,
      { vanished: true, statement: statement(other, 4), links: linksOf(withStranger) },
      { vanished: true, statement: statement(stranger, 3), links: [] },
    );
    expect(await confirmAccountVanished(input, h.deps)).toMatchObject({
      kind: "unverifiable",
      reason: "the statement changed between pages",
    });
  });
});
