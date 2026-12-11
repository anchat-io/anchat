/**
 * The read path asks for the key reconcile ONCE per (conversation, key), and again only after a
 * fact that may change the answer (`keyReconcileAsk.ts`).
 *
 * A key the vanished account minted could be handed over by nobody, and the chat asked for it on
 * every render behind a 5 s floor per conversation: a timer, not a fact, so the phone ran the
 * reconcile and published a want every 5 s for as long as the chat was open. Now a render loop
 * over an awaiting row asks once; a new key id, a key of the conversation collected, a reconnect
 * or a wants wake asks again.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { awaitedKeyOf, keyReconcileAsker } from "@/infrastructure/crypto/keyReconcileAsk";

const SRC = join(__dirname, "..", "..", "src");

const FLOOR_MS = 5000;

/** `asked`: the immediate door; `retried`: the floored one, held to one per 5 s per conversation. */
function harness() {
  const asked: string[] = [];
  const retried: string[] = [];
  const lastRetry = new Map<string, number>();
  const asker = keyReconcileAsker(
    conversationId => void asked.push(conversationId),
    conversationId => {
      const last = lastRetry.get(conversationId) ?? -Infinity;
      if (Date.now() - last < FLOOR_MS) return false;
      lastRetry.set(conversationId, Date.now());
      retried.push(conversationId);
      return true;
    },
  );
  return { asked, retried, asker };
}

describe("one ask per (conversation, key)", () => {
  let now = 1_760_000_000_000;
  beforeEach(() => {
    jest.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it("ten renders of one awaiting row, minutes apart, ask once", () => {
    const { asked, asker } = harness();
    for (let i = 0; i < 10; i++) {
      asker.ask("g-1", "archive:k1");
      // Past any time floor: a timer would let each of these through.
      now += 6_000;
    }
    // MUTATION: the `keys?.has(key)` gate replaced by a 5 s floor — the count grows to ten.
    expect(asked).toEqual(["g-1"]);
  });

  it("a key this device sees for the first time asks at once, as does another conversation", () => {
    const { asked, asker } = harness();
    asker.ask("g-1", "archive:k1");
    asker.ask("g-1", "archive:k2");
    asker.ask("g-2", "archive:k1");
    asker.ask("g-1", "archive:k2");
    expect(asked).toEqual(["g-1", "g-1", "g-2"]);
  });

  it("a key of the conversation collected lets its awaiting rows ask again; other conversations stay asked", () => {
    const { asked, asker } = harness();
    asker.ask("g-1", "archive:k1");
    asker.ask("g-2", "archive:k1");
    asker.collected("g-1");
    asker.ask("g-1", "archive:k1");
    asker.ask("g-2", "archive:k1");
    // MUTATION: `collected` releasing nothing — a row still waiting after a key landed never asks.
    expect(asked).toEqual(["g-1", "g-2", "g-1"]);
  });

  it("a reconnect or a wants wake lets every awaiting row ask again", () => {
    const { asked, asker } = harness();
    asker.ask("g-1", "archive:k1");
    asker.ask("g-2", "sender:u:d:3");
    asker.releaseAll();
    asker.ask("g-1", "archive:k1");
    asker.ask("g-2", "sender:u:d:3");
    expect(asked).toEqual(["g-1", "g-2", "g-1", "g-2"]);
  });
});

describe("a failed reconcile, and the app back at the front", () => {
  let now = 1_760_000_000_000;
  beforeEach(() => {
    jest.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it("a failed reconcile releases the ask; the next render asks again on the floored door, never the immediate one", () => {
    const { asked, retried, asker } = harness();
    asker.ask("g-1", "archive:k1");
    asker.failed("g-1");
    // MUTATION (`failed` releases nothing): the row never asks again until a reopen.
    asker.ask("g-1", "archive:k1");
    // MUTATION (the immediate door after a failure): `asked` grows on every render.
    expect(asked).toEqual(["g-1"]);
    expect(retried).toEqual(["g-1"]);
    // It fails again at once: the floor holds the next renders back, and spends no ask.
    asker.failed("g-1");
    for (let i = 0; i < 5; i++) {
      asker.ask("g-1", "archive:k1");
      now += 500;
    }
    expect(retried).toEqual(["g-1"]);
    now += FLOOR_MS;
    asker.ask("g-1", "archive:k1");
    expect(retried).toEqual(["g-1", "g-1"]);
    // That one succeeded: the key is asked once again, renders ask nothing more.
    for (let i = 0; i < 5; i++) {
      now += FLOOR_MS;
      asker.ask("g-1", "archive:k1");
    }
    expect(retried).toEqual(["g-1", "g-1"]);
    expect(asked).toEqual(["g-1"]);
  });

  it("the app back at the front releases every ask onto the immediate door", () => {
    const { asked, asker } = harness();
    asker.ask("g-1", "archive:k1");
    asker.releaseAll();
    asker.ask("g-1", "archive:k1");
    expect(asked).toEqual(["g-1", "g-1"]);
  });
});

describe("the key a row waits for", () => {
  it("an archive row names its key id; a sender-key row its sender device and epoch", () => {
    const keyId = new Uint8Array(32).fill(9);
    expect(
      awaitedKeyOf(JSON.stringify({ type: "archive", v: 7, key_id: toBase64(keyId), body: "x" })),
    ).toBe(`archive:${toBase64(keyId)}`);
    expect(
      awaitedKeyOf(
        JSON.stringify({
          type: "group",
          v: 6,
          suite: "unknown-suite",
          sender_user_id: "u1",
          sender_device_id: "d1",
          epoch: 4,
        }),
      ),
    ).toBe("sender:u1:d1:4");
    expect(awaitedKeyOf(JSON.stringify({ type: "archive", v: 7 }))).toBeNull();
    expect(awaitedKeyOf("not json")).toBeNull();
    // A group-shaped payload that is not otherwise one: null, never a throw from the decode path.
    expect(awaitedKeyOf('{"type":"group","v":6,"epoch":"x"}')).toBeNull();
  });
});

describe("the wiring", () => {
  const read = (file: string) =>
    readFileSync(join(SRC, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");

  it("the chat's read path asks through the once-per-key door; only a row naming no key takes the floored one", () => {
    const hook = read("presentation/hooks/useMessages.ts");
    // MUTATION: `infra.requestKeyReconcile(row.conversation_id)` for a named key — the 5 s loop returns.
    expect(hook).toMatch(
      /if \(key\) infra\.requestKeyReconcileFor\(row\.conversation_id, key\);\s*else \{[\s\S]{0,600}?infra\.requestKeyReconcile\(row\.conversation_id\);\s*\}/,
    );
    expect(hook.match(/infra\.requestKeyReconcile\(/g)).toHaveLength(1);
  });

  it("each fact that may change the answer releases the asks", () => {
    const root = read("infrastructure/CompositionRoot.ts");
    expect(root).toMatch(
      /keyReconcileAsker\(\s*conversationId => void requestKeyReconcile\(conversationId, \{ immediate: true \}\),\s*conversationId => requestKeyReconcile\(conversationId\),\s*\)/,
    );
    // A failed reconcile, for every outcome but a close.
    // MUTATION (not called from the drain's catch): a failure spends the ask for good.
    expect(root).toMatch(
      /if \(outcome !== "closed_meanwhile"\) keyAsker\.failed\(conversationId\);/,
    );
    // The user back at the app (the standing's return: a held excursion is none).
    expect(root).toMatch(
      /onAppStanding\(edge => \{\s*if \(edge === "return"\) keyAsker\.releaseAll\(\);/,
    );
    // A reconnect.
    expect(root).toMatch(
      /rpc\.onStateChange\(\(state: string\) => \{\s*if \(state === "connected"\) keyAsker\.releaseAll\(\);/,
    );
    // A key collected, or a sender key landed.
    expect(root).toMatch(
      /emitter\.on\(ARCHIVE_KEYS_COLLECTED, payload => \{[\s\S]{0,200}?keyAsker\.collected\(conversationId\);/,
    );
    expect(root).toMatch(
      /keyLanded: conversationId => \{\s*keyAsker\.collected\(conversationId\);/,
    );
    // A wants wake.
    expect(root).toMatch(/answerPendingArchiveWants: async \(\) => \{\s*keyAsker\.releaseAll\(\);/);
  });
});
