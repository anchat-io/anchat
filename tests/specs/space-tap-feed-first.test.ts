/**
 * A Space push tap reads the account feed first.
 *
 * After the tap the app reconnected and the owed queue
 * (6.3 s on devnet) ran ahead of the feed, so `space.started` — the event that
 * makes the Space "live" — landed late. The tap is recorded as a fact
 * (`spaceTapRequest`), `wireOwedDrain` serves it before it starts the drains.
 *
 * The owed queue left with its server function (a DM's and a private group's
 * messages are deposits in the mailbox). What a connect still starts is the public
 * archive bodies the feed's notices left to fetch ("archive") and the device mail
 * ("mail"): the feed still goes before both.
 */
import { wireOwedDrain } from "@/infrastructure/sync/owedDrainWiring";
import { noteSpaceTap, takeSpaceTap } from "@/shared/spaceTapRequest";

const calls: string[] = [];
const logs: Array<{ msg: string; fields?: Record<string, unknown> }> = [];

jest.mock("@/infrastructure/logger", () => ({
  logger: {
    info: (msg: string, fields?: Record<string, unknown>) => logs.push({ msg, fields }),
    warn: (msg: string, fields?: Record<string, unknown>) => logs.push({ msg, fields }),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock("@/infrastructure/sync/messageBodyFetcher", () => ({
  fetchOwedArchiveBodies: async () => {
    calls.push("archive");
  },
}));
jest.mock("@/infrastructure/sync/deviceMail", () => ({
  drainDeviceMail: async () => {
    calls.push("mail");
  },
}));

const jobs = {
  run: (_label: string, work: () => Promise<unknown>, onFailure: (e: unknown) => void) => {
    void work().catch(onFailure);
  },
};
const settle = () => new Promise(r => setTimeout(r, 0));

function fixture(opts: { live?: boolean; throwOnWatch?: boolean } = {}) {
  const throwOnWatch = opts.throwOnWatch ?? false;
  const handlers = new Set<() => void>();
  let live = opts.live ?? false;
  const infra = {
    selfUserId: () => "u1",
    syncEngine: {
      prioritizeTopic: async (topic: string) => {
        calls.push(`feed:${topic}`);
      },
    },
    spaceRepo: {
      findOpenByConversation: async () =>
        live ? { ended_at: null, ends_at: null, space_id: "s1" } : null,
    },
    emitter: {
      on: (t: string, h: () => void) => {
        // The wiring also listens for feed notices; only the
        // Space's own topic is the watch these cases are about.
        if (!t.startsWith("spaces_changed:")) return () => undefined;
        if (throwOnWatch) throw new Error("emitter broke");
        handlers.add(h);
        return () => {
          handlers.delete(h);
        };
      },
    },
  };
  let state = "connected";
  let stateHandler: (s: string) => void = () => undefined;
  const rpc = {
    getConnectionState: () => state,
    onStateChange: (h: (s: string) => void) => {
      stateHandler = h;
      return () => undefined;
    },
  };
  return {
    infra,
    rpc,
    goLive: () => {
      live = true;
      for (const h of [...handlers]) h();
    },
    watching: () => handlers.size > 0,
    watchers: () => handlers.size,
    connect: () => {
      state = "connected";
      stateHandler("connected");
    },
    setState: (s: string) => {
      state = s;
    },
  };
}

const unwires: Array<() => void> = [];
const wire = (f: ReturnType<typeof fixture>, getInfra: () => unknown = () => f.infra) => {
  const unwire = wireOwedDrain(
    f.rpc,
    () => getInfra() as never,
    () => true,
    () => () => undefined,
    jobs as never,
    () => undefined,
  );
  unwires.push(unwire);
  return unwire;
};

afterEach(() => {
  jest.restoreAllMocks();
  while (unwires.length) unwires.pop()!();
});

beforeEach(() => {
  calls.length = 0;
  logs.length = 0;
  takeSpaceTap();
});

const spaceTap = { type: "space_started", conversationId: "g1" };

describe("a Space tap reads the account feed first", () => {
  it("issues the feed pull before the archive fetch and the mail drain on connect", async () => {
    const f = fixture();
    noteSpaceTap(spaceTap, "u1", 1_000);
    wire(f);
    await settle();
    expect(calls[0]).toBe("feed:user/u1/feed");
    expect(calls).toEqual(expect.arrayContaining(["archive", "mail"]));
  });

  it("honours a cold-start tap recorded before the infra was connected", async () => {
    const f = fixture();
    f.setState("connecting");
    noteSpaceTap(spaceTap, "u1", 1_000);
    wire(f);
    await settle();
    expect(calls).toEqual([]);
    f.connect();
    await settle();
    expect(calls[0]).toBe("feed:user/u1/feed");
    expect(takeSpaceTap()).toBeNull();
  });

  it("pulls at once for a tap while connected, alongside a drain already running", async () => {
    const f = fixture();
    wire(f);
    await settle();
    calls.length = 0;
    noteSpaceTap(spaceTap, "u1", 1_000);
    expect(calls).toEqual(["feed:user/u1/feed"]);
  });

  it("changes nothing for a tap that is not a Space", async () => {
    const f = fixture();
    noteSpaceTap({ type: "message.new", conversationId: "g1" }, "u1", 1_000);
    noteSpaceTap({ type: "call.missed", conversationId: "g1" }, "u1", 1_000);
    noteSpaceTap({ type: "space_started" }, "u1", 1_000);
    wire(f);
    await settle();
    expect(calls.some(c => c.startsWith("feed:"))).toBe(false);
    expect(calls).toEqual(expect.arrayContaining(["archive", "mail"]));
  });
});

describe("tap → live timing", () => {
  it("logs space.tap_to_live once, when the Space row turns live", async () => {
    const f = fixture();
    jest.spyOn(Date, "now").mockReturnValue(1_250);
    noteSpaceTap(spaceTap, "u1", 1_000);
    wire(f);
    await settle();
    expect(logs.filter(l => l.msg === "space.tap_to_live")).toEqual([]);
    f.goLive();
    f.goLive();
    await settle();
    const timing = logs.filter(l => l.msg === "space.tap_to_live");
    expect(timing).toEqual([
      { msg: "space.tap_to_live", fields: { ms: 250, already_live: false } },
    ]);
    expect(f.watching()).toBe(false);
  });

  it("logs it at once when the Space row is already live", async () => {
    const f = fixture({ live: true });
    jest.spyOn(Date, "now").mockReturnValue(1_040);
    noteSpaceTap(spaceTap, "u1", 1_000);
    wire(f);
    await settle();
    expect(logs.filter(l => l.msg === "space.tap_to_live")).toEqual([
      { msg: "space.tap_to_live", fields: { ms: 40, already_live: true } },
    ]);
  });
});

describe("the tap is bound to its account and to the stack's life", () => {
  it("serves a tap addressed to this account", async () => {
    const f = fixture();
    noteSpaceTap(spaceTap, "u1", 1_000);
    wire(f);
    await settle();
    expect(calls[0]).toBe("feed:user/u1/feed");
  });

  it("drops another account's tap, said at info, and watches nothing", async () => {
    const f = fixture();
    noteSpaceTap(spaceTap, "u2", 1_000);
    wire(f);
    await settle();
    expect(calls.some(c => c.startsWith("feed:"))).toBe(false);
    expect(f.watching()).toBe(false);
    expect(logs.some(l => l.msg === "space.tap_other_account")).toBe(true);
  });

  it("ends the watch and stops listening at teardown; its own tap is forgotten, another's kept", async () => {
    const f = fixture();
    const unwire = wire(f);
    await settle();
    noteSpaceTap(spaceTap, "u1", 1_000);
    expect(f.watching()).toBe(true);
    unwire();
    expect(f.watching()).toBe(false);
    calls.length = 0;
    noteSpaceTap(spaceTap, "u1", 2_000);
    expect(calls).toEqual([]); // the listener is gone
    expect(takeSpaceTap()).not.toBeNull();
    noteSpaceTap(spaceTap, "u1", 2_000);
    const g = fixture();
    g.setState("connecting");
    wire(g)();
    expect(takeSpaceTap()).toBeNull(); // discarded with its account's infra
    noteSpaceTap(spaceTap, "u2", 2_000);
    wire(g)();
    expect(takeSpaceTap()).not.toBeNull();
  });

  it("lets a second tap supersede the first watch", async () => {
    const f = fixture();
    wire(f);
    await settle();
    jest.spyOn(Date, "now").mockReturnValue(3_000);
    noteSpaceTap(spaceTap, "u1", 1_000);
    noteSpaceTap({ ...spaceTap, conversationId: "g2" }, "u1", 2_000);
    expect(f.watchers()).toBe(1);
    f.goLive();
    await settle();
    expect(logs.filter(l => l.msg === "space.tap_to_live")).toEqual([
      { msg: "space.tap_to_live", fields: { ms: 1_000, already_live: false } },
    ]);
  });

  it("does not throw when the infra is gone, and does not swallow a serving failure", async () => {
    let gone = false;
    const f = fixture();
    wire(f, () => {
      if (gone) throw new Error("this infra is not assembled yet or is shutting down");
      return f.infra;
    });
    await settle();
    gone = true;
    expect(() => noteSpaceTap(spaceTap, "u1", 1_000)).not.toThrow();
    expect(takeSpaceTap()).not.toBeNull(); // still recorded for teardown to discard

    const broken = fixture({ throwOnWatch: true });
    wire(broken);
    await settle();
    expect(() => noteSpaceTap(spaceTap, "u1", 1_000)).toThrow("emitter broke");
  });
});
