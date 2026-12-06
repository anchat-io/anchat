/**
 * The iPhone notification extension: what the app SHARES with it (`PeekShareWriter`,
 * `peekShare.ts`; format in modules/anchat-notify/FORMAT.md, "The peek share").
 *
 *   - the secrets (peek seed, the delivery key ring: current then previous) and the
 *     non-secrets (mailbox id, the peek function's URL) are two texts of fixed shape;
 *   - they are written when something CHANGED, on the emits that announce it (the mailbox
 *     state after its transaction commits, the account's roster topic for a rotation of the
 *     ring), never on a timer; nothing is written before the mailbox exists;
 *   - `told_through` is the app's cursor, written after every change of it, with the mailbox
 *     it belongs to;
 *   - it never writes after `stop()`, and says a failed pass.
 */
import { MAILBOX_STATE_CHANGED } from "@/data/repositories/MailboxStateRepository";
import { deliveryKeyFromSecrets, type DeliveryKeyRing } from "@/data/crypto/v2/deliveryKey";
import {
  peekPublicJson,
  peekSecretsJson,
  PEEK_SHARE_VERSION,
} from "@/infrastructure/notify/peekShare";
import { PeekShareWriter, type PeekShareWriterDeps } from "@/infrastructure/notify/PeekShareWriter";
import { toBase64 } from "@/data/crypto/utils/encoding";

const MAILBOX = "b".repeat(32);
const URL = "https://gateway.example/v1/invoke/example-ns/mailbox-peek";
const key = (x: number, m: number) =>
  deliveryKeyFromSecrets(1, new Uint8Array(32).fill(x), new Uint8Array(64).fill(m));
const SEED = new Uint8Array(32).fill(9);

describe("the two texts", () => {
  const ring: DeliveryKeyRing = { current: key(1, 2), previous: key(3, 4) };
  const input = { mailboxId: MAILBOX, peekUrl: URL, peekSeed: SEED, ring };

  it("the secrets: the seed and the ring, current first, in the shape the Swift reads", () => {
    const parsed = JSON.parse(peekSecretsJson(input));
    expect(parsed.v).toBe(PEEK_SHARE_VERSION);
    expect(parsed.peekSeed).toBe(toBase64(SEED));
    expect(parsed.ring).toEqual([
      {
        keyId: toBase64(ring.current.keyId),
        x25519Secret: toBase64(ring.current.x25519Secret),
        mlkemSeed: toBase64(ring.current.mlkemSeed),
      },
      {
        keyId: toBase64(ring.previous!.keyId),
        x25519Secret: toBase64(ring.previous!.x25519Secret),
        mlkemSeed: toBase64(ring.previous!.mlkemSeed),
      },
    ]);
    // 4, 32 and 64 bytes: what PeekShare.swift checks.
    expect(Buffer.from(parsed.ring[0].keyId, "base64")).toHaveLength(4);
    expect(Buffer.from(parsed.ring[0].x25519Secret, "base64")).toHaveLength(32);
    expect(Buffer.from(parsed.ring[0].mlkemSeed, "base64")).toHaveLength(64);
  });

  it("a ring with no previous key is one entry", () => {
    const parsed = JSON.parse(
      peekSecretsJson({ ...input, ring: { current: key(1, 2), previous: null } }),
    );
    expect(parsed.ring).toHaveLength(1);
  });

  it("the public file holds the mailbox and the URL and nothing secret", () => {
    const text = peekPublicJson(input);
    expect(JSON.parse(text)).toEqual({ v: PEEK_SHARE_VERSION, mailboxId: MAILBOX, peekUrl: URL });
    expect(text).not.toContain(toBase64(SEED));
    expect(text).not.toContain(toBase64(ring.current.x25519Secret));
  });
});

describe("PeekShareWriter", () => {
  function harness(over: Partial<PeekShareWriterDeps> = {}) {
    const handlers = new Map<string, () => void>();
    const shares: Array<{ accountId: string; publicJson: string; secretsJson: string }> = [];
    const told: Array<{ accountId: string; mailboxId: string; seq: number }> = [];
    const failures: unknown[] = [];
    const state: {
      mailbox: { mailbox_id: string; after_seq: number } | null;
      ring: DeliveryKeyRing;
    } = {
      mailbox: null,
      ring: { current: key(1, 2), previous: null },
    };
    const gate = { holdShare: false, release: (): void => undefined };
    const deps: PeekShareWriterDeps = {
      accountId: "acct",
      rosterTopic: "user/acct/roster",
      readMailbox: async () => state.mailbox,
      readRing: async () => state.ring,
      peekSeed: async () => SEED,
      peekUrl: URL,
      writeShare: async (accountId, publicJson, secretsJson) => {
        if (gate.holdShare) await new Promise<void>(r => (gate.release = r));
        shares.push({ accountId, publicJson, secretsJson });
      },
      advanceToldThrough: async (accountId, mailboxId, seq) =>
        void told.push({ accountId, mailboxId, seq }),
      subscribe: (topic, handler) => {
        handlers.set(topic, handler);
        return () => handlers.delete(topic);
      },
      run: (_label, work, onFailure) => void work().catch(err => onFailure(err)),
      ...over,
    };
    const writer = new PeekShareWriter(deps);
    const settle = async () => {
      for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
    };
    return {
      writer,
      handlers,
      shares,
      told,
      state,
      failures,
      gate,
      settle,
      fire: (t: string) => handlers.get(t)?.(),
    };
  }

  it("listens on the mailbox state and the roster topic, and nothing else", async () => {
    const h = harness();
    h.writer.start();
    await h.settle();
    expect([...h.handlers.keys()].sort()).toEqual(
      [MAILBOX_STATE_CHANGED, "user/acct/roster"].sort(),
    );
  });

  it("writes nothing before the mailbox exists, and everything when its register emits", async () => {
    const h = harness();
    h.writer.start();
    await h.settle();
    expect(h.shares).toEqual([]);
    expect(h.told).toEqual([]);
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 0 };
    h.fire(MAILBOX_STATE_CHANGED);
    await h.settle();
    expect(h.shares).toHaveLength(1);
    expect(h.shares[0].accountId).toBe("acct");
    expect(JSON.parse(h.shares[0].publicJson).mailboxId).toBe(MAILBOX);
    expect(h.told).toEqual([{ accountId: "acct", mailboxId: MAILBOX, seq: 0 }]);
  });

  it("an app that starts with a mailbox already registered writes at once, with no emit", async () => {
    const h = harness();
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 12 };
    h.writer.start();
    await h.settle();
    expect(h.shares).toHaveLength(1);
    expect(h.told).toEqual([{ accountId: "acct", mailboxId: MAILBOX, seq: 12 }]);
  });

  it("after every pull the cursor is written as told_through, with its mailbox; the share is not rewritten", async () => {
    const h = harness();
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 3 };
    h.writer.start();
    await h.settle();
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 9 };
    h.fire(MAILBOX_STATE_CHANGED);
    await h.settle();
    // MUTATION: told_through never written after a pull — the extension tells what the app already laid in.
    expect(h.told.map(t => t.seq)).toEqual([3, 9]);
    expect(h.shares).toHaveLength(1);
    // A change that moved nothing writes nothing.
    h.fire(MAILBOX_STATE_CHANGED);
    await h.settle();
    expect(h.told).toHaveLength(2);
    expect(h.shares).toHaveLength(1);
  });

  it("a rotation of the ring (the roster topic) rewrites the secrets, previous key included", async () => {
    const h = harness();
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 1 };
    h.writer.start();
    await h.settle();
    h.state.ring = { current: key(5, 6), previous: key(1, 2) };
    // MUTATION: only the mailbox topic is listened to — the extension keeps a ring that no sender seals to.
    h.fire("user/acct/roster");
    await h.settle();
    expect(h.shares).toHaveLength(2);
    expect(JSON.parse(h.shares[1].secretsJson).ring).toHaveLength(2);
    expect(JSON.parse(h.shares[1].secretsJson).ring[0].keyId).toBe(toBase64(key(5, 6).keyId));
  });

  it("the share is in place before the position that names its mailbox", async () => {
    const order: string[] = [];
    const h = harness({
      writeShare: async () => void order.push("share"),
      advanceToldThrough: async () => void order.push("told"),
    });
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 1 };
    h.writer.start();
    await h.settle();
    expect(order).toEqual(["share", "told"]);
  });

  it("an emit during a write makes one more pass, not a parallel one", async () => {
    const h = harness();
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 1 };
    h.gate.holdShare = true;
    h.writer.start();
    await h.settle();
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 2 };
    h.fire(MAILBOX_STATE_CHANGED);
    h.gate.holdShare = false;
    h.gate.release();
    await h.settle();
    expect(h.told.map(t => t.seq)).toEqual([1, 2]);
  });

  it("writes nothing after stop(), and stop() waits for the write in flight", async () => {
    const h = harness();
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 1 };
    h.gate.holdShare = true;
    h.writer.start();
    await h.settle();
    let stopped = false;
    const stopping = h.writer.stop().then(() => void (stopped = true));
    await h.settle();
    expect(stopped).toBe(false);
    h.gate.release();
    await stopping;
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 5 };
    h.fire(MAILBOX_STATE_CHANGED);
    await h.settle();
    // MUTATION: a pass that ignores `stopped` — a late write puts the secrets back behind an erase.
    expect(h.told.map(t => t.seq)).not.toContain(5);
    expect(h.handlers.size).toBe(0);
  });

  it("does not write what it read before stop() came", async () => {
    let release: () => void = () => undefined;
    const h = harness({
      readRing: async () => {
        await new Promise<void>(r => (release = r));
        return { current: key(1, 2), previous: null };
      },
    });
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 1 };
    h.writer.start();
    await h.settle();
    const stopping = h.writer.stop();
    release();
    await stopping;
    // MUTATION: no check of `stopped` after the reads — the secrets are put back behind the erase.
    expect(h.shares).toEqual([]);
    expect(h.told).toEqual([]);
  });

  it("writes again after a stop and a start (the share may have been erased)", async () => {
    const h = harness();
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 1 };
    h.writer.start();
    await h.settle();
    await h.writer.stop();
    h.writer.start();
    await h.settle();
    expect(h.shares).toHaveLength(2);
  });

  it("a ring that cannot be read is reported by name and nothing partial is written; the next emit tries again", async () => {
    const failures: unknown[] = [];
    let broken = true;
    const h = harness({
      run: (_l, work, onFailure) => void work().catch(err => (failures.push(err), onFailure(err))),
      readRing: async () => {
        if (broken)
          throw new Error("delivery key: this device holds no key its credential commits to");
        return { current: key(1, 2), previous: null };
      },
    });
    h.state.mailbox = { mailbox_id: MAILBOX, after_seq: 1 };
    h.writer.start();
    await h.settle();
    expect(failures).toHaveLength(1);
    expect(h.shares).toEqual([]);
    expect(h.told).toEqual([]);
    broken = false;
    h.fire(MAILBOX_STATE_CHANGED);
    await h.settle();
    expect(h.shares).toHaveLength(1);
  });
});

describe("peekFunctionUrl", () => {
  it("is the direct-invoke route of the public mailbox-peek function on the primary gateway", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { peekFunctionUrl } = require("@/infrastructure/notify/peekUrl");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ENV } = require("@/config/env");
    const url = peekFunctionUrl();
    expect(url).toBe(`${ENV.GATEWAY_URL}/v1/invoke/${ENV.NAMESPACE}/mailbox-peek`);
    expect(url.startsWith("https://")).toBe(true);
    // The name the server registers it under.
    expect(
      JSON.stringify(
        require("fs").readFileSync(
          require("path").join(
            __dirname,
            "..",
            "..",
            "serverless",
            "mailbox-peek",
            "function.yaml",
          ),
          "utf8",
        ),
      ),
    ).toContain("mailbox-peek");
  });
});
