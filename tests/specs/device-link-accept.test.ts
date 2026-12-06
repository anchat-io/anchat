/**
 * The new device's half of a link, against an
 * in-memory relay and an existing phone played step by step.
 *
 * What it must hold, each with the mutation that breaks it:
 *   - no code shown before the reveal is written;
 *   - the ephemeral key zeroed on every exit;
 *   - nothing stored (no import) before the phrase is valid, its I_acct is the
 *     grant's, and the phone does not hold the account already;
 *   - the import erased on link-chain-mismatch, and on nothing that is not the
 *     chain judged: an outage (`link-chain-unreachable`) or a local fault after
 *     the import keeps it, never drawn as the alarm;
 *   - the keys handed to the import are the HELLO's (what the code covered).
 */
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import * as core from "@/data/crypto/core";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { generateDeviceKeys } from "@/data/crypto/v2/deviceIdentity";
import {
  decodeLinkDone,
  decodeLinkHello,
  drawLinkEphemeral,
  drawLinkRendezvous,
  encodeLinkAbort,
  encodeLinkChallenge,
  encodeLinkGrantSlot,
  encodeLinkQr,
  linkRelayAuth,
  linkRelayAuthHash,
  linkSlotKey,
  linkTranscriptHash,
  openLinkSlot,
  sealLinkGrant,
  sealLinkSlot,
  type LinkEphemeralKey,
  type LinkQr,
} from "@/data/crypto/v2/deviceLink";
import type { LinkedDeviceKeys } from "@/data/crypto/v2/linkedDeviceKeys";
import {
  acceptLink,
  LINKED_APPROVAL_WAIT_MS,
  type AcceptLinkDeps,
  type AcceptState,
  type LinkedChainCheck,
  type LinkedJoinEnd,
} from "@/core/use-cases/deviceLink/acceptLink";
import { relayDouble, until, virtualTimer, type RelayDouble } from "../helpers/linkRelayDouble";

beforeAll(() => runRngHealthCheck());

const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const OTHER_PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const USER = "11111111-1111-4111-8111-111111111111";

let accountKey: Uint8Array;
beforeAll(async () => {
  const seed = await core.pbkdf2HmacSha512(
    new TextEncoder().encode(PHRASE),
    new TextEncoder().encode("mnemonic"),
    2048,
    64,
  );
  accountKey = deriveAccountIdentity(seed).publicKey;
});

interface World {
  relay: RelayDouble;
  timer: ReturnType<typeof virtualTimer>;
  qr: LinkQr;
  qrText: string;
  states: AcceptState[];
  calls: string[];
  imported: Array<{ phrase: string; userId: string; device: LinkedDeviceKeys }>;
  eph: LinkEphemeralKey[];
  drawn: LinkedDeviceKeys[];
  deps: AcceptLinkDeps;
  /** The relay's slots as they stood when the code was shown. */
  slotsAtCode: number[] | null;
}

async function world(over: Partial<AcceptLinkDeps> = {}): Promise<World> {
  const relay = relayDouble();
  const timer = virtualTimer();
  const rv = drawLinkRendezvous(timer.nowMs());
  const encoded = encodeLinkQr({ suite: CURRENT_SUITE.id, ...rv });
  const qr: LinkQr = { suite: CURRENT_SUITE.id, ...rv, body: encoded.body };
  await relay.open({
    rvId: qr.rvId,
    authHash: linkRelayAuthHash(qr),
    token: { e: 1, t: "", y: "" },
  });
  const w: World = {
    relay,
    timer,
    qr,
    qrText: encoded.text,
    states: [],
    calls: [],
    imported: [],
    eph: [],
    drawn: [],
    slotsAtCode: null,
    deps: undefined as never,
  };
  w.deps = {
    relay,
    timer,
    isOtherQr: () => false,
    drawDevice: () => {
      const d = { deviceId: "android-0011223344556677", keys: generateDeviceKeys() };
      w.drawn.push(d);
      return d;
    },
    drawEphemeral: () => {
      const k = drawLinkEphemeral();
      w.eph.push(k);
      return k;
    },
    device: { platform: "android", displayName: "Pixel 8" },
    phraseValid: p => p === PHRASE || p === OTHER_PHRASE,
    accountPublicKeyOf: async p => {
      w.calls.push("accountKey");
      return p === PHRASE ? accountKey : new Uint8Array(32).fill(0x77);
    },
    accountHeldHere: async () => {
      w.calls.push("heldHere");
      return false;
    },
    importAndSignIn: async input => {
      w.calls.push("import");
      w.imported.push(input);
    },
    verifyChain: async (): Promise<LinkedChainCheck> => {
      w.calls.push("verifyChain");
      return "ok";
    },
    requestJoin: async () => {
      w.calls.push("requestJoin");
      return "requested";
    },
    awaitJoined: async (): Promise<LinkedJoinEnd> => {
      w.calls.push("awaitJoined");
      return "joined";
    },
    eraseImport: async () => {
      w.calls.push("erase");
    },
    log: () => undefined,
    ...over,
  };
  return w;
}

const rvHex = (w: World) => w.relay.onlyRendezvous();

function start(w: World) {
  const handle = acceptLink(w.qrText, w.deps, s => {
    if (s.kind === "show-code")
      w.slotsAtCode = [1, 2, 3, 4, 5].filter(i => w.relay.slot(rvHex(w), i as 1) !== null);
    w.states.push(s);
  });
  return handle;
}

/** The existing phone, by hand: challenge once the HELLO is there, then `slot4` once the reveal is. */
async function playExisting(
  w: World,
  slot4: (t: Uint8Array, hello: ReturnType<typeof decodeLinkHello>) => Uint8Array,
) {
  const rv = rvHex(w);
  await until(() => w.relay.slot(rv, 1) !== null);
  const hello = decodeLinkHello(openLinkSlot(linkSlotKey(w.qr, 1), w.relay.slot(rv, 1)!)!);
  const nonceA = new Uint8Array(32).fill(0x55);
  w.relay.inject(rv, 2, sealLinkSlot(linkSlotKey(w.qr, 2), encodeLinkChallenge(nonceA)));
  await until(() => w.relay.slot(rv, 3) !== null);
  const reveal = openLinkSlot(linkSlotKey(w.qr, 3), w.relay.slot(rv, 3)!)!;
  const nonceD = reveal.slice(reveal.length - 32);
  const t = linkTranscriptHash(w.qr.body, hello.body, nonceA, nonceD);
  w.relay.inject(rv, 4, sealLinkSlot(linkSlotKey(w.qr, 4), slot4(t, hello)));
  return { hello, t };
}

const grantFor =
  (w: World, over: { phrase?: string; accountPublicKey?: Uint8Array } = {}) =>
  (t: Uint8Array, hello: ReturnType<typeof decodeLinkHello>) =>
    encodeLinkGrantSlot(
      sealLinkGrant({
        suite: w.qr.suite,
        transcriptHash: t,
        recipient: { x25519Pub: hello.ephX25519Pub, mlkemPub: hello.ephMlkemPub },
        content: {
          userId: USER,
          accountPublicKey: over.accountPublicKey ?? accountKey,
          genesisHash: new Uint8Array(32).fill(0x21),
          headVersion: 3,
          headHash: new Uint8Array(32).fill(0x22),
          phrase: over.phrase ?? PHRASE,
        },
      }),
    );

const zeroed = (k: LinkEphemeralKey) =>
  k.x25519Secret.every(b => b === 0) && k.mlkemSeed.every(b => b === 0);

describe("acceptLink", () => {
  it("links: code after the reveal, the HELLO's keys to the import, the chain, the request, DONE joined", async () => {
    const w = await world();
    const handle = start(w);
    const { hello } = await playExisting(w, grantFor(w));
    const end = await handle.done;
    expect(end).toEqual({ kind: "joined" });
    // MUTATION: the code shown before the reveal is written.
    expect(w.slotsAtCode).toEqual([1, 2, 3]);
    expect(w.calls).toEqual([
      "accountKey",
      "heldHere",
      "import",
      "verifyChain",
      "requestJoin",
      "awaitJoined",
    ]);
    expect(w.imported[0].phrase).toBe(PHRASE);
    expect(w.imported[0].userId).toBe(USER);
    expect(w.imported[0].device.deviceId).toBe(hello.deviceId);
    expect(w.imported[0].device.keys.ed25519.publicKey).toEqual(hello.ed25519Pub);
    expect(w.imported[0].device.keys.x25519.publicKey).toEqual(hello.x25519Pub);
    expect(w.imported[0].device.keys.mlkem.publicKey).toEqual(hello.mlkemPub);
    expect(zeroed(w.eph[0])).toBe(true);
    const done = openLinkSlot(linkSlotKey(w.qr, 5), w.relay.slot(rvHex(w), 5)!);
    expect(decodeLinkDone(done!)).toBe("joined");
    // The phrase's ciphertext went with the DONE (slot 5 erases 1-4).
    expect(w.relay.slot(rvHex(w), 4)).toBeNull();
  });

  it("stores nothing when the phrase's I_acct is not the grant's, and zeroes the keys", async () => {
    // MUTATION: the wallet stored before the I_acct check.
    const w = await world();
    const handle = start(w);
    await playExisting(w, grantFor(w, { phrase: OTHER_PHRASE }));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-account-mismatch" });
    expect(w.calls).not.toContain("import");
    expect(w.calls).not.toContain("erase");
    expect(zeroed(w.eph[0])).toBe(true);
    expect(w.drawn[0].keys.ed25519.seed.every(b => b === 0)).toBe(true);
  });

  it("stores nothing for an invalid phrase", async () => {
    const w = await world({ phraseValid: () => false });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-phrase-invalid" });
    expect(w.calls).toEqual([]);
  });

  it("stores nothing when this phone already holds the account", async () => {
    const w = await world({
      accountHeldHere: async () => true,
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-account-exists-here" });
    expect(w.calls).not.toContain("import");
  });

  it("erases the import when the chain does not reach A's head, and tells A why", async () => {
    // MUTATION: a chain mismatch that leaves the import on the phone.
    const w = await world({
      verifyChain: async () => {
        w.calls.push("verifyChain");
        return "mismatch";
      },
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-chain-mismatch" });
    expect(w.calls).toContain("erase");
    expect(w.calls).not.toContain("requestJoin");
    const done = openLinkSlot(linkSlotKey(w.qr, 5), w.relay.slot(rvHex(w), 5)!);
    expect(decodeLinkDone(done!)).toBe("link-chain-mismatch");
  });

  it("asks a chain that is behind again, and goes on once it reaches A's head", async () => {
    let n = 0;
    const w = await world({
      verifyChain: async () => (++n < 3 ? "behind" : "ok"),
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toEqual({ kind: "joined" });
    expect(n).toBe(3);
  });

  it("erases the import when the wallet's account is not the grant's", async () => {
    const w = await world();
    w.deps.importAndSignIn = async () => {
      w.calls.push("import");
      const { DeviceLinkError } = await import("@/data/crypto/v2/deviceLink");
      throw new DeviceLinkError("link-account-mismatch");
    };
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-account-mismatch" });
    expect(w.calls).toContain("erase");
  });

  it("an abort in slot 4 ends with the other side's reason, keys zeroed, nothing stored", async () => {
    const w = await world();
    const handle = start(w);
    await playExisting(w, () => encodeLinkAbort("link-code-mismatch"));
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-peer-aborted",
      peerReason: "link-code-mismatch",
    });
    expect(zeroed(w.eph[0])).toBe(true);
    expect(w.calls).toEqual([]);
  });

  it("an abort naming the day's join quota ends with that reason: no phrase came", async () => {
    // MUTATION: link-join-quota left out of DEVICE_LINK_REASONS — decoded as an unnamed abort.
    const w = await world();
    const handle = start(w);
    await playExisting(w, () => encodeLinkAbort("link-join-quota"));
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-peer-aborted",
      peerReason: "link-join-quota",
    });
    expect(w.calls).toEqual([]);
  });

  it("a grant sealed for another transcript is refused, keys zeroed", async () => {
    const w = await world();
    const handle = start(w);
    await playExisting(w, (t, hello) => grantFor(w)(new Uint8Array(32).fill(0x66), hello));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-grant-not-mine" });
    expect(zeroed(w.eph[0])).toBe(true);
  });

  it("names a second writer of slot 1: link-slot-taken, and shows no code", async () => {
    const w = await world();
    w.relay.inject(rvHex(w), 1, sealLinkSlot(linkSlotKey(w.qr, 1), new Uint8Array(10)));
    const end = await start(w).done;
    expect(end).toMatchObject({ kind: "failed", reason: "link-slot-taken" });
    expect(w.states.some(s => s.kind === "show-code")).toBe(false);
    expect(zeroed(w.eph[0])).toBe(true);
  });

  it("30 s without the approval: the join goes on as an ordinary one, by name", async () => {
    let release: (end: LinkedJoinEnd) => void = () => undefined;
    const w = await world({
      awaitJoined: () =>
        new Promise<LinkedJoinEnd>(resolve => {
          release = resolve;
        }),
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    await until(() => w.states.some(s => s.kind === "finishing"));
    await until(() => w.calls.includes("requestJoin"));
    await new Promise(r => setImmediate(r));
    w.timer.advance(LINKED_APPROVAL_WAIT_MS);
    await until(() => w.states.some(s => s.kind === "ordinary"));
    expect(w.states.at(-1)).toEqual({ kind: "ordinary", reason: "link-approval-interrupted" });
    release("joined");
    expect(await handle.done).toEqual({ kind: "joined" });
  });

  it("a join refused by the server (the day's quota) tells A by DONE, so A stops waiting", async () => {
    // MUTATION: the join-phase catch returns without writing slot 5 — A sat on
    // "Adding new device" for the whole approval window.
    const w = await world({
      requestJoin: async () => {
        w.calls.push("requestJoin");
        throw new Error("join_quota");
      },
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toEqual({ kind: "ordinary", reason: "link-approval-interrupted" });
    const done = openLinkSlot(linkSlotKey(w.qr, 5), w.relay.slot(rvHex(w), 5)!);
    expect(decodeLinkDone(done!)).toBe("link-approval-interrupted");
    expect(w.calls).not.toContain("awaitJoined");
  });

  it("a join not requested (its own state) tells A by DONE as well", async () => {
    // MUTATION: the not-requested branch returns without writing slot 5.
    const w = await world({
      requestJoin: async () => {
        w.calls.push("requestJoin");
        return "other";
      },
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toEqual({ kind: "ordinary", reason: "link-approval-interrupted" });
    const done = openLinkSlot(linkSlotKey(w.qr, 5), w.relay.slot(rvHex(w), 5)!);
    expect(decodeLinkDone(done!)).toBe("link-approval-interrupted");
  });

  it("refuses a friend code by name, touching no relay", async () => {
    const w = await world({ isOtherQr: () => true });
    const end = await acceptLink("anchat://friend?u=1", w.deps, () => undefined).done;
    expect(end).toMatchObject({ kind: "failed", reason: "link-qr-wrong-kind" });
    expect(w.drawn).toHaveLength(0);
  });
});

describe("An outage is named apart from a hostile chain", () => {
  it("a chain that cannot be read for the whole window keeps the import: ordinary, by name, A not told", async () => {
    // MUTATION: an unreadable chain read as "behind" — at the window's end it is
    // link-chain-mismatch, the alarm, and the import is erased.
    const w = await world({
      verifyChain: async () => {
        w.calls.push("verifyChain");
        return "unreachable";
      },
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toEqual({ kind: "ordinary", reason: "link-chain-unreachable" });
    expect(w.calls).not.toContain("erase");
    expect(w.calls).not.toContain("requestJoin");
    // No DONE: A's approval still takes the join the code covered.
    expect(w.relay.slot(rvHex(w), 5)).toBeNull();
  });

  it("an outage that passes: the chain is asked again and the link goes on", async () => {
    let n = 0;
    const w = await world({ verifyChain: async () => (++n < 3 ? "unreachable" : "ok") });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toEqual({ kind: "joined" });
    expect(n).toBe(3);
  });

  it("a chain that stays behind A's head to the window's end is the alarm, and erases", async () => {
    const w = await world({
      verifyChain: async () => {
        w.calls.push("verifyChain");
        return "behind";
      },
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-chain-mismatch" });
    expect(w.calls).toContain("erase");
  });

  it("a local fault in the chain check keeps the import and is named as this phone's", async () => {
    // MUTATION: every throw after the import erases it and is drawn as the sign-in.
    const w = await world({
      verifyChain: async () => {
        throw new Error("a local fault");
      },
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toEqual({ kind: "ordinary", reason: "link-internal-error" });
    expect(w.calls).not.toContain("erase");
  });

  it("a local fault before the import is this phone's own, never the relay", async () => {
    // MUTATION: any non-link throw before the import named link-relay-unavailable.
    const w = await world({
      accountHeldHere: async () => {
        throw new Error("the keychain refused");
      },
    });
    const handle = start(w);
    await playExisting(w, grantFor(w));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-internal-error" });
    expect(w.calls).not.toContain("import");
  });
});

// A NETWORK failure of the import's own sign-in is an outage,
// not hostility. The import is kept and tried again on the owner's word, as the
// typed restore is (its error on the screen, the restore sent again); only an
// answer about the account erases (`link-sign-in-failed`, `link-account-mismatch`).
describe("The import's sign-in — an outage keeps the import, a refusal erases it", () => {
  const networkDown = () =>
    Object.assign(new Error("Network request failed"), {
      name: "NetworkError",
      code: "NETWORK_ERROR",
    });
  const refused = () =>
    Object.assign(new Error("AUTH_SIGNATURE_INVALID"), {
      code: "AUTH_SIGNATURE_INVALID",
      httpStatus: 401,
    });

  it("an outage: kept, said by name, and tried again with the same keys on the owner's word", async () => {
    let n = 0;
    const devices: unknown[] = [];
    const w = await world();
    w.deps.importAndSignIn = async input => {
      w.calls.push("import");
      devices.push(input.device);
      if (++n === 1) throw networkDown();
    };
    const handle = start(w);
    await playExisting(w, grantFor(w));
    await until(() => w.states.some(s => s.kind === "sign-in-retry"));
    // MUTATION: an outage erased as link-sign-in-failed — the phone loses an
    // account the gateway never said a word about.
    expect(w.states.at(-1)).toEqual({ kind: "sign-in-retry", reason: "link-sign-in-unreachable" });
    expect(w.calls).not.toContain("erase");
    handle.retrySignIn();
    expect(await handle.done).toEqual({ kind: "joined" });
    expect(n).toBe(2);
    // The keys the code covered, both times: the join still matches A's pin.
    expect(devices[1]).toBe(devices[0]);
  });

  it("an outage the owner leaves: the import is kept, and A is told why", async () => {
    const w = await world();
    w.deps.importAndSignIn = async () => {
      w.calls.push("import");
      throw networkDown();
    };
    const handle = start(w);
    await playExisting(w, grantFor(w));
    await until(() => w.states.some(s => s.kind === "sign-in-retry"));
    handle.cancel();
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-sign-in-unreachable",
      peerReason: null,
    });
    expect(w.calls).not.toContain("erase");
    const done = openLinkSlot(linkSlotKey(w.qr, 5), w.relay.slot(rvHex(w), 5)!);
    expect(decodeLinkDone(done!)).toBe("link-sign-in-unreachable");
  });

  it("a refusal of the sign-in erases, by name — through a wrapper's cause too", async () => {
    for (const make of [refused, () => Object.assign(new Error("wrapped"), { cause: refused() })]) {
      const w = await world();
      w.deps.importAndSignIn = async () => {
        w.calls.push("import");
        throw make();
      };
      const handle = start(w);
      await playExisting(w, grantFor(w));
      // MUTATION: a refusal kept as an outage — an account the gateway refused stays.
      expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-sign-in-failed" });
      expect(w.calls).toContain("erase");
    }
  });

  it("a fault of this phone keeps the import too, named as its own", async () => {
    const w = await world();
    w.deps.importAndSignIn = async () => {
      w.calls.push("import");
      throw new Error("the keychain refused");
    };
    const handle = start(w);
    await playExisting(w, grantFor(w));
    await until(() => w.states.some(s => s.kind === "sign-in-retry"));
    expect(w.states.at(-1)).toEqual({ kind: "sign-in-retry", reason: "link-internal-error" });
    handle.cancel();
    await handle.done;
    expect(w.calls).not.toContain("erase");
  });
});

describe("signInFailureKind", () => {
  it("tells a refusal, an outage and a local fault apart, through causes", async () => {
    const { signInFailureKind } = await import("@/auth/signInFailure");
    const { NetworkError, SDKError } = await import("@orama-network/orama");
    expect(signInFailureKind(new NetworkError("down"))).toBe("transient");
    expect(signInFailureKind(SDKError.fromResponse(403, { code: "SIGN_IN_CLOSED" }))).toBe(
      "refused",
    );
    expect(signInFailureKind(SDKError.fromResponse(503, { code: "UNAVAILABLE" }))).toBe(
      "transient",
    );
    // Ask again: a spent challenge is no refusal.
    expect(signInFailureKind(SDKError.fromResponse(401, { code: "AUTH_MESSAGE_EXPIRED" }))).toBe(
      "transient",
    );
    expect(signInFailureKind({ code: "STORAGE_ERROR", retryable: true })).toBe("transient");
    expect(
      signInFailureKind(
        Object.assign(new Error("Error getting user by wallet"), {
          cause: new NetworkError("down"),
        }),
      ),
    ).toBe("transient");
    expect(signInFailureKind(new Error("a local fault"))).toBe("local");
  });

  it("an import tried again holds the same keys, never zeroed by its own hold", async () => {
    const { holdLinkedDeviceKeys, takeLinkedDeviceKeys } = await import(
      "@/data/crypto/v2/linkedDeviceKeys"
    );
    const linked = { deviceId: "android-0011223344556677", keys: generateDeviceKeys() };
    holdLinkedDeviceKeys("root-x", linked);
    // MUTATION: the second hold drops (zeroes) the set it is handed again.
    holdLinkedDeviceKeys("root-x", linked);
    const taken = takeLinkedDeviceKeys("root-x", linked.deviceId);
    expect(taken?.ed25519.seed.some(b => b !== 0)).toBe(true);
  });
});
