/**
 * The archive message on the wire.
 *
 * What must hold: the payload names its suite and its key, a reader can find
 * out WHICH key a row needs without holding it, and the sniffer claims a row it
 * cannot open so the reader that can explain it is the one that gets it.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant stated in
 * `archiveEnvelope.ts` or `cipherSuite.ts`.
 */
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  archiveKeyIdOf,
  encodeArchivePayload,
  isArchivePayload,
  parseArchivePayload,
} from "@/data/crypto/v2/archiveEnvelope";
import type { ArchiveMessage } from "@/data/crypto/v2/archiveKey";

const KEY_ID = new Uint8Array(32).fill(5);

const message = (): ArchiveMessage => ({
  context: {
    suite: CURRENT_SUITE.id,
    groupId: "group-1",
    keyId: KEY_ID,
    senderUserId: "alice",
    senderDeviceId: "alice-phone",
  },
  nonce: new Uint8Array(24).fill(3),
  ciphertext: new Uint8Array([1, 2, 3]),
  signature: new Uint8Array(64).fill(4),
});

function patched(field: string, value: unknown): string {
  const obj = JSON.parse(encodeArchivePayload(message())) as Record<string, unknown>;
  if (value === undefined) delete obj[field];
  else obj[field] = value;
  return JSON.stringify(obj);
}

describe("encoding", () => {
  it("names its suite and its own version", () => {
    const raw = JSON.parse(encodeArchivePayload(message()));
    expect(raw.type).toBe("archive");
    // The payload's own version, independent of the column (7 since a plaintext
    // carries its binding).
    expect(raw.v).toBe(7);
    expect(raw.suite).toBe(CURRENT_SUITE.id);
  });

  it("round-trips every field the key derivation depends on", () => {
    // Each of these is an input to the derived message key or to the signature,
    // so a field that survives the trip changed is a message that will not open
    // for a reason no check reports.
    const verdict = parseArchivePayload(encodeArchivePayload(message()));
    if (!verdict.ok) throw new Error(verdict.detail);
    const parsed = verdict.message;
    expect(parsed.context.groupId).toBe("group-1");
    expect([...parsed.context.keyId]).toEqual([...KEY_ID]);
    expect(parsed.context.senderUserId).toBe("alice");
    expect(parsed.context.senderDeviceId).toBe("alice-phone");
    expect([...parsed.nonce]).toEqual([...new Uint8Array(24).fill(3)]);
    expect([...parsed.ciphertext]).toEqual([1, 2, 3]);
    expect([...parsed.signature]).toEqual([...new Uint8Array(64).fill(4)]);
  });
});

describe("reading one back", () => {
  it("refuses a payload of another type", () => {
    expect(parseArchivePayload(patched("type", "group"))).toMatchObject({
      ok: false,
      reason: "archive-payload-malformed",
    });
  });

  it("refuses an unknown suite by name, not as a malformed payload", () => {
    expect(parseArchivePayload(patched("suite", 42))).toMatchObject({
      ok: false,
      reason: "unsupported-suite",
      suite: 42,
    });
  });

  it("refuses a missing field rather than substituting one", () => {
    for (const field of ["group_id", "key_id", "sender_user_id", "nonce", "ciphertext"]) {
      expect(parseArchivePayload(patched(field, undefined))).toMatchObject({
        ok: false,
        reason: "archive-payload-malformed",
      });
    }
  });
});

describe("finding out which key a row needs", () => {
  it("reads the key id without opening anything", () => {
    // This is how a device discovers it is missing a key: the row is here, the
    // id is here, the key is not. Publishing a want needs only this much.
    const id = archiveKeyIdOf(encodeArchivePayload(message()));
    expect(id).not.toBeNull();
    expect([...(id as Uint8Array)]).toEqual([...KEY_ID]);
  });

  it("answers null for a row that is not an archive message", () => {
    expect(archiveKeyIdOf("not json")).toBeNull();
    expect(archiveKeyIdOf(JSON.stringify({ type: "group", v: 5 }))).toBeNull();
  });

  it("still names the key of a row whose suite it cannot read", () => {
    // A device too old to open the body can still say which key it is missing,
    // and a want it posts is still useful to everyone else.
    const id = archiveKeyIdOf(patched("suite", 42));
    expect([...(id as Uint8Array)]).toEqual([...KEY_ID]);
  });
});

describe("which reader owns the row", () => {
  it("claims a row whose suite it cannot read", () => {
    // Answering false would send it to another reader, and the user would hear
    // that the message is broken instead of that this build is too old.
    expect(isArchivePayload(patched("suite", 42))).toBe(true);
  });

  it("does not claim a group or direct payload", () => {
    expect(isArchivePayload(JSON.stringify({ type: "group", v: 5 }))).toBe(false);
    expect(isArchivePayload(JSON.stringify({ type: "direct", v: 4 }))).toBe(false);
  });

  it("never throws on a row it cannot parse", () => {
    expect(isArchivePayload("{")).toBe(false);
    expect(isArchivePayload("")).toBe(false);
  });
});
