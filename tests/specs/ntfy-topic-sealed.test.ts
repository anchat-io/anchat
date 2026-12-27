/**
 * The APK's ntfy topic is a secret: it is kept sealed in the secure store, never in plain storage.
 *
 * One item for the phone with every account's topic; one chain for reads and writes, so two
 * callers at start get one topic; the plain value an earlier build left is carried in and removed
 * only once the item is written; a sign-out and the launch sweep forget the topics.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ITEM = "anchat-ntfy-topics-v1";
const RETIRED = "@anchat:ntfy-topic:v1:";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

let mockDraws = 0;
jest.mock("@/data/crypto/core", () => ({
  randomBytes: (n: number) => new Uint8Array(n).fill(++mockDraws),
}));

const mockStop = jest.fn(async (): Promise<void> => undefined);
jest.mock("anchat-ntfy", () => ({
  ...jest.requireActual("anchat-ntfy"),
  startNtfySubscription: async () => undefined,
  stopNtfySubscription: () => mockStop(),
}));

interface Stores {
  secure: {
    __store: Map<string, string>;
    __failWrites: (message: string | null, only?: string | null) => void;
  };
  plain: {
    __store: Map<string, string>;
  };
}

function stores(): Stores {
  return {
    secure: jest.requireActual("expo-secure-store") as Stores["secure"],
    plain: (
      jest.requireActual("@react-native-async-storage/async-storage") as {
        default: Stores["plain"];
      }
    ).default,
  };
}

type Topics = typeof import("@/channels/direct/ntfyTopics");

/** The module as a new process loads it: nothing held in memory. Storage is kept. */
function freshProcess(): Topics {
  const secure = jest.requireActual("expo-secure-store");
  const plain = jest.requireActual("@react-native-async-storage/async-storage");
  let mod: Topics | undefined;
  jest.isolateModules(() => {
    // The phone's storage outlives the process: the new registry is handed the same stores.
    jest.doMock("expo-secure-store", () => secure);
    jest.doMock("@react-native-async-storage/async-storage", () => plain);
    mod = jest.requireActual("@/channels/direct/ntfyTopics") as Topics;
  });
  return mod!;
}

const itemTopics = (s: Stores): Record<string, string> | null => {
  const raw = s.secure.__store.get(ITEM);
  return raw === undefined ? null : (JSON.parse(raw) as { topics: Record<string, string> }).topics;
};

beforeEach(() => {
  const s = stores();
  s.secure.__store.clear();
  s.secure.__failWrites(null);
  s.plain.__store.clear();
});

describe("the topic", () => {
  it("is made once, sealed, and read back by a new process", async () => {
    const s = stores();
    const first = await freshProcess().topicFor(A);
    expect(first).toMatch(/^anchat_[0-9a-f]{32}$/);
    expect(await freshProcess().topicFor(A)).toBe(first);
    expect(itemTopics(s)).toEqual({ [A]: first });
    // Nothing of it in plain storage.
    expect([...s.plain.__store.keys()]).toEqual([]);
  });

  it("two callers at once get one topic", async () => {
    const topics = freshProcess();
    const [one, two] = await Promise.all([topics.topicFor(A), topics.topicFor(A)]);
    // MUTATION: no chain — two topics, the service on one and the gateway on the other.
    expect(two).toBe(one);
    expect(itemTopics(stores())).toEqual({ [A]: one });
  });

  it("each account has its own", async () => {
    const topics = freshProcess();
    const a = await topics.topicFor(A);
    const b = await topics.topicFor(B);
    expect(b).not.toBe(a);
    expect(itemTopics(stores())).toEqual({ [A]: a, [B]: b });
  });
});

describe("what an earlier build left", () => {
  it("is carried into the item, then its plain key removed", async () => {
    const s = stores();
    const old = "anchat_0123456789abcdef0123456789abcdef";
    s.plain.__store.set(RETIRED + A, old);
    expect(await freshProcess().topicFor(A)).toBe(old);
    expect(itemTopics(s)).toEqual({ [A]: old });
    expect(s.plain.__store.has(RETIRED + A)).toBe(false);
  });

  it("stays where it is when the item cannot be written: nothing is lost", async () => {
    const s = stores();
    const old = "anchat_0123456789abcdef0123456789abcdef";
    s.plain.__store.set(RETIRED + A, old);
    s.secure.__failWrites("keychain refused", ITEM);
    await expect(freshProcess().topicFor(A)).rejects.toThrow("keychain refused");
    // MUTATION: the plain key removed before the item is written — the topic is lost.
    expect(s.plain.__store.get(RETIRED + A)).toBe(old);
    s.secure.__failWrites(null);
    expect(await freshProcess().topicFor(A)).toBe(old);
  });

  it("a plain value that is no topic is replaced by a new one, and removed", async () => {
    const s = stores();
    s.plain.__store.set(RETIRED + A, "not/a topic");
    const topic = await freshProcess().topicFor(A);
    expect(topic).toMatch(/^anchat_[0-9a-f]{32}$/);
    expect(s.plain.__store.has(RETIRED + A)).toBe(false);
  });

  it("an item entry that is no topic is not served", async () => {
    const s = stores();
    s.secure.__store.set(ITEM, JSON.stringify({ v: 1, topics: { [A]: "bad topic!" } }));
    expect(await freshProcess().topicFor(A)).toMatch(/^anchat_[0-9a-f]{32}$/);
  });
});

describe("forgetting", () => {
  it("with null, every topic goes: the item and any plain key", async () => {
    const s = stores();
    const topics = freshProcess();
    const a = await topics.topicFor(A);
    s.plain.__store.set(RETIRED + B, "anchat_0123456789abcdef0123456789abcdef");
    await topics.forgetTopics(null);
    expect(s.secure.__store.has(ITEM)).toBe(false);
    expect(s.plain.__store.has(RETIRED + B)).toBe(false);
    // The copy in memory went with it: the next ask makes a new topic.
    expect(await topics.topicFor(A)).not.toBe(a);
  });

  it("with a set, only those accounts keep theirs", async () => {
    const s = stores();
    const topics = freshProcess();
    const a = await topics.topicFor(A);
    await topics.topicFor(B);
    s.plain.__store.set(RETIRED + B, "anchat_0123456789abcdef0123456789abcdef");
    s.plain.__store.set("@anchat:other", "kept");
    await topics.forgetTopics(new Set([A]));
    expect(itemTopics(s)).toEqual({ [A]: a });
    expect(s.plain.__store.has(RETIRED + B)).toBe(false);
    expect(s.plain.__store.get("@anchat:other")).toBe("kept");
    expect(await freshProcess().topicFor(A)).toBe(a);
  });

  it("the APK's channel stops its receiver, then forgets every topic", async () => {
    const s = stores();
    const { pushChannel } = jest.requireActual("@/channels/direct/push") as {
      pushChannel: import("@/channels/pushTypes").PushChannel;
    };
    await pushChannel.forgetRegistrations(null);
    await pushChannel.resolveRegistration(A);
    expect(itemTopics(s)).not.toBeNull();
    await pushChannel.stopReceiver();
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(s.secure.__store.has(ITEM)).toBe(false);
    // A stop that fails still forgets: the secret never outlives the sign-out.
    await pushChannel.resolveRegistration(A);
    mockStop.mockRejectedValueOnce(new Error("service refused"));
    await expect(pushChannel.stopReceiver()).rejects.toThrow("service refused");
    expect(s.secure.__store.has(ITEM)).toBe(false);
  });
});

it("the channel's file no longer keeps anything in plain storage", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "..", "src", "channels", "direct", "push.ts"),
    "utf8",
  );
  expect(source).not.toMatch(/AsyncStorage|async-storage/);
  expect(source).toMatch(
    /function getOrCreateNtfyTopic\(userId: string\): Promise<string> \{\s*return topicFor\(userId\);/,
  );
});
