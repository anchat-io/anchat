/**
 * A private group's deposit opened by the REAL deposit opener (`makeGroupDepositOpener`) over a
 * group log world device's REAL membership port (`makeGroupMembershipSource` on its store): what
 * the device decides of a co-member's message — read, wait, or refused by name.
 *
 * STANDING IN (stated): the chain's open (scripted to open, so what is judged is everything before
 * it: the certificate, the sender, the membership), the sender's standing (`heldStandingOf`, which
 * the caller spies), and the ids. This world's account ids are not ids a sender certificate
 * carries, so each account gets a UUID on the wire, translated at the membership port; the port's
 * answers are the device's own, unchanged.
 */
import { ed25519KeyPairFromSeed } from "@/data/crypto/core";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_TELL, openDeposit } from "@/data/crypto/v2/deposit";
import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { encodeGroupMessage } from "@/data/crypto/v2/groupEvent";
import { makeGroupMembershipSource } from "@/infrastructure/delivery/groupChainRead";
import { makeGroupDepositOpener, wrapGroupDeposit } from "@/infrastructure/delivery/groupDeposit";
import type {
  DepositTarget,
  GroupMembershipSource,
  OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { CONV, USERS, accountOf, type Device, type User } from "./groupLogWorld";

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
/** The device key every sender certificate here is signed with (what `heldStandingOf` answers). */
export const DEPOSIT_SIGNING = ed25519KeyPairFromSeed(fill(32, 9));
const recipientKeys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));

export const wireIdOf = (u: User): string =>
  `00000000-0000-4000-8000-${(USERS.indexOf(u) + 1).toString(16).padStart(12, "0")}`;
const userOfWire = (id: string): User | undefined => USERS.find(u => wireIdOf(u) === id);

/** The device's real membership port, speaking wire ids. */
export function wirePort(d: Device): GroupMembershipSource {
  const real = makeGroupMembershipSource({ store: d.store });
  const toAccount = (id: string) => {
    const u = userOfWire(id);
    return u ? accountOf(u) : id;
  };
  return {
    ...real,
    head: async (conv, tx) => {
      const h = await real.head(conv, tx);
      if (!h) return null;
      return {
        members: h.members.map(m => {
          const u = USERS.find(x => accountOf(x) === m.userId);
          return { ...m, userId: u ? wireIdOf(u) : m.userId };
        }),
      };
    },
    removedAtMs: (conv, id, tx) => real.removedAtMs(conv, toAccount(id), tx),
  };
}

/**
 * A deposit from `sender`'s device `senderDevice` to `d` (an account `self`'s device `selfDevice`),
 * sealed at `sealedAtMs`, deposited the same minute, as the real opener opens it at `nowMs`.
 */
export async function openGroupDeposit(input: {
  d: Device;
  self: User;
  selfDevice?: string;
  sender: User;
  senderDevice?: string;
  sealedAtMs: number;
  nowMs: number;
  messageId?: string;
}): Promise<OpenOutcome> {
  const selfDevice = input.selfDevice ?? "d1";
  const senderDevice = input.senderDevice ?? "d1";
  const target: DepositTarget = {
    userId: wireIdOf(input.self),
    deviceId: selfDevice,
    credentialSuite: 1,
    deliveryX25519Pub: recipientKeys.x25519Pub,
    deliveryMlkemPub: recipientKeys.mlkemPub,
    deliveryKeysHash: recipientKeys.hash,
    mailboxId: "0".repeat(31) + "1",
    prekeyBundle: {} as never,
  };
  const from = wireIdOf(input.sender);
  const payload = new TextEncoder().encode(
    encodeGroupPayload({
      context: {
        suite: CURRENT_SUITE.id,
        groupId: CONV,
        epoch: 1,
        senderUserId: from,
        senderDeviceId: senderDevice,
        messageNumber: 0,
      },
      ciphertext: fill(48, 5),
      signature: fill(64, 6),
    }),
  );
  const { blob } = wrapGroupDeposit({
    payload,
    target,
    self: {
      deviceSigningKey: DEPOSIT_SIGNING.secretKey,
      ownRosterVersion: 1,
      serverNowMs: input.sealedAtMs,
    },
    sender: { userId: from, deviceId: senderDevice },
    told: DEPOSIT_TELL.MESSAGE,
  });
  const deposit = openDeposit(blob, target.mailboxId, { current: recipientKeys, previous: null });
  const plaintext = encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: from,
      conversationId: CONV,
      messageId: input.messageId ?? "m-held",
      versionId: "a".repeat(32),
      purpose: "message",
      sentAtMs: input.sealedAtMs,
      addressed: [],
      rosterVersions: [],
    },
    {
      text: "said while the device was not reading",
      position: input.sealedAtMs * 1024,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );
  const opener = makeGroupDepositOpener({
    selfUserId: wireIdOf(input.self),
    selfDeviceId: selfDevice,
    groups: {
      sealer: {} as never,
      opener: { open: async () => ({ kind: "opened", plaintext }) },
      membership: wirePort(input.d),
    },
    servedKeys: { get: () => ({}) as never },
    clock: { nowMs: () => input.nowMs },
    heldRosterVersion: async () => 1,
    onRosterBehind: () => undefined,
    ownSeal: {
      seal: async b => Buffer.from(b).toString("base64"),
      open: async s => new Uint8Array(Buffer.from(s, "base64")),
    },
  });
  return input.d.db.runInTransaction(tx =>
    opener.open(
      { deposit, mailboxSeq: 1, depositedMin: Math.floor(input.sealedAtMs / 60_000) },
      tx,
    ),
  );
}
