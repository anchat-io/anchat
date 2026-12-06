/**
 * The handshake's confirm on a suite-2 session:
 * sealed by the session's own ratchet (`sessionOps`), so it carries the braid's block
 * and counts as a sent message, and its labelled plaintext names the session's suite,
 * which the initiator's reader compares with its own session's.
 */
import nacl from "tweetnacl";

import {
  isSessionConfirmPlaintext,
  prepareSessionConfirm,
} from "@/core/use-cases/session/sessionConfirm";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { decodeConfirmEnvelope, decodeRatchetEnvelope } from "@/data/crypto/v2/directEnvelope";
import { decryptSession, type AnySessionState } from "@/data/crypto/v2/sessionOps";
import { asSuite2, readS2, sayS2, suite2Pair, x25519RatchetPair } from "../helpers/suite2Session";

const NOW = 1_790_000_000_000;

it("a suite-2 responder's confirm is a braid message naming suite 2, read by the initiator's session", async () => {
  const pair = suite2Pair();
  // The initiator's first message opens the responder's session (the handshake's chain).
  const first = sayS2(pair.alice, "hello", NOW);
  const bobRead = readS2(pair.bob, first.message, NOW);
  const bob = {
    ...bobRead.state,
    sendConfirmation: nacl.randomBytes(32),
    confirmationSeal: nacl.randomBytes(32),
  };
  let saved: AnySessionState | null = null;
  const prepared = await prepareSessionConfirm(
    {
      mailId: "mail-1",
      request: { peerUserId: "alice", peerDeviceId: "alice-device", sessionId: bob.sessionId },
    },
    async () => undefined,
    {
      sessions: {
        loadVersioned: async () => ({ version: 1, state: bob, writtenAt: "" }),
        sealInto: async (_tx: unknown, w: { state: AnySessionState }) => {
          saved = w.state;
          return { raise: async () => undefined };
        },
      } as never,
      selfUserId: "bob",
      presenceShared: async () => true,
      db: { runInTransaction: work => work({} as never) },
      freshRatchetKeys: () => {
        throw new Error("a suite-2 session drew suite 1's ratchet keys");
      },
      freshRatchetKeysS2: x25519RatchetPair,
      deviceNowMs: () => NOW,
    },
  );
  if (prepared.kind !== "sealed") throw new Error(`moot: ${prepared.reason}`);
  // MUTATION: the confirm sealed beside the session's ratchet — it would not count.
  expect(asSuite2(saved).totalSent).toBe(bob.totalSent + 1);

  const { ratchetEnvelope } = decodeConfirmEnvelope(fromBase64(prepared.wire.envelope));
  const opened = decryptSession(first.state, decodeRatchetEnvelope(ratchetEnvelope), NOW);
  if (!opened.ok) throw new Error(`refused: ${opened.reason}`);
  // MUTATION: the confirm's plaintext under `CURRENT_SUITE` — the initiator's suite-2
  // session takes it for something else, and keeps carrying its handshake.
  expect(isSessionConfirmPlaintext(opened.plaintext, opened.state.suite)).toBe(true);
  expect(opened.state.suite).toBe(2);
  expect(isSessionConfirmPlaintext(opened.plaintext, 1)).toBe(false);
});

it("a suite-2 session holding a small-order peer ratchet key makes the confirm moot by name", async () => {
  const pair = suite2Pair();
  const first = sayS2(pair.alice, "hello", NOW);
  const bobRead = readS2(pair.bob, first.message, NOW);
  // A key stored before keys were judged on receipt: the confirm's turn meets it.
  const bob = {
    ...bobRead.state,
    peerRatchetPublic: new Uint8Array(32),
    sendConfirmation: nacl.randomBytes(32),
    confirmationSeal: nacl.randomBytes(32),
  };
  // MUTATION: `encryptSession` lets suite 2's `DegenerateAgreementError` through — this rejects
  //   instead of answering moot.
  const prepared = await prepareSessionConfirm(
    {
      mailId: "mail-2",
      request: { peerUserId: "alice", peerDeviceId: "alice-device", sessionId: bob.sessionId },
    },
    async () => undefined,
    {
      sessions: {
        loadVersioned: async () => ({ version: 1, state: bob, writtenAt: "" }),
        sealInto: async () => {
          throw new Error("nothing is sealed for a moot confirm");
        },
      } as never,
      selfUserId: "bob",
      presenceShared: async () => true,
      db: { runInTransaction: work => work({} as never) },
      freshRatchetKeys: () => {
        throw new Error("a suite-2 session drew suite 1's ratchet keys");
      },
      freshRatchetKeysS2: x25519RatchetPair,
      deviceNowMs: () => NOW,
    },
  );
  expect(prepared).toEqual({ kind: "moot", reason: "ratchet-key-invalid" });
});
