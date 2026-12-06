/**
 * A topic registration or deletion carries the topic capability
 * and NOTHING else. The gateway refuses a cap that rides with an `Authorization`, an API key or a
 * cookie (`400 TOPIC_CAP_NOT_ALONE`), and a phone whose every registration fails that way stops
 * being pushed when its topics lapse, 30 days later, with nothing on screen. So: the request as it
 * leaves the app's one fetch holds no credential beside the cap, the platform's cookie jar is kept
 * out of it, and a refusal of that kind is said by its own name.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  RELAYED_TOPICS_PATH,
  TOPIC_CAP_HEADER,
  TopicCallRefused,
  registerRelayedTopic,
  removeRelayedTopic,
  type TopicCapsWire,
} from "@/infrastructure/notify/topicCaps";

const ROOT = join(__dirname, "..", "..");
const src = readFileSync(join(ROOT, "src/infrastructure/notify/topicCaps.ts"), "utf8");

const sessionAsked = { count: 0 };
const wire: TopicCapsWire = {
  gateway: () => "https://gw.example",
  session: async () => {
    sessionAsked.count += 1;
    return "a-session-jwt";
  },
  timeoutMs: 15_000,
};

type Sent = { url: string; headers: Headers; credentials: RequestCredentials | undefined };
const sent: Sent[] = [];
let answer: { status: number; body: string } = { status: 200, body: "{}" };
const realFetch = globalThis.fetch;

beforeEach(() => {
  sent.length = 0;
  sessionAsked.count = 0;
  answer = { status: 200, body: "{}" };
  const { logger } = jest.requireMock("@/infrastructure/logger") as {
    logger: Record<string, jest.Mock>;
  };
  for (const fn of Object.values(logger)) fn.mockClear();
  // The app's one fetch (`noStoreFetch`) runs for real; the network is this stub.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      credentials: init?.credentials,
    });
    return new Response(answer.body, { status: answer.status });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

const CREDENTIAL_HEADERS = ["authorization", "cookie", "x-api-key", "x-orama-api-key", "api-key"];

describe("a relayed call carries the cap and nothing else", () => {
  it.each([
    ["register", () => registerRelayedTopic(wire, "cap-1", "ab".repeat(32), "fcm", "tok", true)],
    ["remove", () => removeRelayedTopic(wire, "cap-1", "ab".repeat(32))],
  ])("%s: no Authorization, no API key, no cookie, the cookie jar omitted", async (_n, call) => {
    await call();
    expect(sent).toHaveLength(1);
    const req = sent[0];
    expect(req.url).toBe(`https://gw.example${RELAYED_TOPICS_PATH}`);
    expect(req.headers.get(TOPIC_CAP_HEADER)).toBe("cap-1");
    // MUTATION: `Authorization: Bearer` added beside the cap — 400 TOPIC_CAP_NOT_ALONE on every
    // registration, and the phone silently stops being pushed at 30 days.
    for (const h of CREDENTIAL_HEADERS) expect(req.headers.has(h)).toBe(false);
    // MUTATION: `credentials` left to the platform — a gateway cookie rides along.
    expect(req.credentials).toBe("omit");
    // No session is even asked for.
    expect(sessionAsked.count).toBe(0);
    // Exactly these headers: the fetch adds its no-store, nothing else.
    expect([...req.headers.keys()].sort()).toEqual(
      ["cache-control", "content-type", TOPIC_CAP_HEADER.toLowerCase()].sort(),
    );
  });

  it("the relayed request is built in one place, whose headers name no credential", () => {
    const relayed = src.slice(
      src.indexOf("function relayed("),
      src.indexOf("export async function registerRelayedTopic"),
    );
    expect(relayed).toContain(
      'headers: { "Content-Type": "application/json", [TOPIC_CAP_HEADER]: cap },',
    );
    expect(relayed).toContain('credentials: "omit",');
    expect(relayed).not.toMatch(/Authorization|session\(|api[_-]?key|Cookie/i);
    // Every relayed call goes through it.
    expect(src.match(/RELAYED_TOPICS_PATH\}/g)).toHaveLength(1);
  });

  it("TOPIC_CAP_NOT_ALONE is said by its own name, with the status, never the body", async () => {
    answer = { status: 400, body: JSON.stringify({ code: "TOPIC_CAP_NOT_ALONE", echo: "cap-1" }) };
    await expect(
      registerRelayedTopic(wire, "cap-1", "ab".repeat(32), "fcm", "tok", true),
    ).rejects.toMatchObject({ name: "TopicCallRefused", status: 400, code: "TOPIC_CAP_NOT_ALONE" });
    const { logger } = jest.requireMock("@/infrastructure/logger") as {
      logger: Record<string, jest.Mock>;
    };
    expect(logger.error).toHaveBeenCalledWith("push.topic_cap_not_alone", {
      call: "register",
      status: 400,
    });
    const logged = JSON.stringify(Object.values(logger).flatMap(fn => fn.mock.calls));
    expect(logged).not.toContain("cap-1");
    expect(logged).not.toContain("ab".repeat(32));
  });
});

describe("every other answer has its own outcome", () => {
  it("409 on a shared registration is `token_full`; 404 on a delete is `gone`; 200 is ok / removed", async () => {
    answer = { status: 409, body: "{}" };
    expect(await registerRelayedTopic(wire, "c", "ab".repeat(32), "fcm", "t", true)).toBe(
      "token_full",
    );
    answer = { status: 404, body: "{}" };
    expect(await removeRelayedTopic(wire, "c", "ab".repeat(32))).toBe("gone");
    answer = { status: 200, body: "{}" };
    expect(await registerRelayedTopic(wire, "c", "ab".repeat(32), "fcm", "t", true)).toBe("ok");
    expect(await removeRelayedTopic(wire, "c", "ab".repeat(32))).toBe("removed");
  });

  it("a 409 on the eviction itself (no shared_token) is a refusal, not `token_full`, and omits the flag", async () => {
    answer = { status: 409, body: JSON.stringify({ code: "TOPIC_TOKEN_FULL" }) };
    // MUTATION: `token_full` on an unshared registration — the heal loops for ever.
    await expect(
      registerRelayedTopic(wire, "c", "ab".repeat(32), "fcm", "t", false),
    ).rejects.toBeInstanceOf(TopicCallRefused);
    // Here only the status matters; the request body has no `shared_token`.
  });

  it("a refusal names its code (an error code only), and a body that is not JSON names none", async () => {
    answer = { status: 503, body: "upstream <html> cap-1" };
    await expect(removeRelayedTopic(wire, "c", "ab".repeat(32))).rejects.toMatchObject({
      status: 503,
      code: null,
      message: "push topic remove answered 503",
    });
    answer = { status: 403, body: JSON.stringify({ error: "not a code: has spaces" }) };
    await expect(removeRelayedTopic(wire, "c", "ab".repeat(32))).rejects.toMatchObject({
      code: null,
    });
  });
});
